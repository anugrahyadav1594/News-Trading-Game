"""HTTP-level acceptance for the unified SELL and the replay/impact payload.

Covers the contract the browser actually consumes:

* ``GET /positions/{symbol}/sell-preview`` tells the ticket whether a SELL is a
  long sale or a short sale, and refuses an oversized quantity with 422-style
  detail rather than letting the excess become a short;
* ``POST /orders`` with ``action="SELL"`` executes the right transaction;
* the market payload publishes reference and live price separately, plus the
  replay position and the impact inputs.
"""

from decimal import Decimal

import pytest
from sqlalchemy import select

from tests.test_square_off import _http_game


async def _market_row(api_client, game_id: str, headers: dict, symbol: str) -> dict:
    state = await api_client.get(f"/api/v1/games/{game_id}/state", headers=headers)
    assert state.status_code == 200, state.text
    return next(row for row in state.json()["stocks"] if row["symbol"] == symbol)


@pytest.mark.asyncio
async def test_sell_preview_reports_a_long_sale_when_shares_are_held(api_client, db_session):
    tag = "usp1"
    game_id, headers, seat_id, symbol = await _http_game(api_client, db_session, tag=tag)

    preview = await api_client.get(
        f"/api/v1/games/{game_id}/positions/{symbol}/sell-preview?quantity=10",
        headers=headers,
    )
    assert preview.status_code == 200, preview.text
    body = preview.json()
    assert body["accepted"] is True
    assert body["resolved_intent"] == "SELL_LONG"
    assert body["side_effect"] == "SELL_POSITION"
    assert body["label"] == "SELL POSITION"
    assert body["long_available_quantity"] >= 10
    assert body["maximum_long_quantity"] == body["long_available_quantity"]


@pytest.mark.asyncio
async def test_sell_preview_refuses_more_than_the_long_position(api_client, db_session):
    tag = "usp2"
    game_id, headers, seat_id, symbol = await _http_game(api_client, db_session, tag=tag)

    preview = await api_client.get(
        f"/api/v1/games/{game_id}/positions/{symbol}/sell-preview?quantity=101",
        headers=headers,
    )
    assert preview.status_code == 200, preview.text
    body = preview.json()
    assert body["accepted"] is False
    assert body["resolved_intent"] is None
    assert body["side_effect"] is None
    assert body["long_available_quantity"] == 100
    assert "will not be converted into a short" in body["reason"]


@pytest.mark.asyncio
async def test_sell_preview_reports_a_short_sale_when_the_position_is_flat(api_client, db_session):
    tag = "usp3"
    game_id, headers, seat_id, symbol = await _http_game(api_client, db_session, tag=tag)

    # Sell the seeded long out through the unified SELL...
    sold = await api_client.post(
        f"/api/v1/games/{game_id}/orders",
        headers=headers,
        json={"symbol": symbol, "action": "SELL", "price_type": "MARKET", "quantity": 100},
    )
    assert sold.status_code == 200, sold.text
    assert sold.json()["intent"] == "SELL_LONG"

    # ...so the very next SELL on the same instrument is a short sale.
    preview = await api_client.get(
        f"/api/v1/games/{game_id}/positions/{symbol}/sell-preview?quantity=5",
        headers=headers,
    )
    assert preview.status_code == 200, preview.text
    body = preview.json()
    assert body["accepted"] is True
    assert body["resolved_intent"] == "SHORT_SELL"
    assert body["side_effect"] == "SHORT_SELL"
    assert body["label"] == "SHORT SELL"
    assert body["long_available_quantity"] == 0
    assert "short" in body["reason"]


@pytest.mark.asyncio
async def test_sell_action_executes_a_long_sale_then_a_short(api_client, db_session):
    tag = "usp4"
    game_id, headers, seat_id, symbol = await _http_game(api_client, db_session, tag=tag)

    portfolio = await api_client.get(f"/api/v1/games/{game_id}/portfolio", headers=headers)
    assert portfolio.status_code == 200, portfolio.text
    owned = next(
        h["total_shares"] for h in portfolio.json()["long_holdings"] if h["symbol"] == symbol
    )
    assert owned == 100

    # 1. SELL the whole long position.
    sold = await api_client.post(
        f"/api/v1/games/{game_id}/orders",
        headers=headers,
        json={"symbol": symbol, "action": "SELL", "price_type": "MARKET", "quantity": owned},
    )
    assert sold.status_code == 200, sold.text
    body = sold.json()
    assert body["intent"] == "SELL_LONG"
    assert body["status"] == "FILLED"
    assert "long shares" in (body["sell_resolution"] or "")

    after = await api_client.get(f"/api/v1/games/{game_id}/portfolio", headers=headers)
    remaining = next(
        h["total_shares"] for h in after.json()["long_holdings"] if h["symbol"] == symbol
    )
    assert remaining == 0

    # 2. The same SELL now opens a short.
    preview = await api_client.get(
        f"/api/v1/games/{game_id}/positions/{symbol}/sell-preview?quantity=10",
        headers=headers,
    )
    assert preview.json()["resolved_intent"] == "SHORT_SELL"
    assert preview.json()["label"] == "SHORT SELL"

    shorted = await api_client.post(
        f"/api/v1/games/{game_id}/orders",
        headers=headers,
        json={"symbol": symbol, "action": "SELL", "price_type": "MARKET", "quantity": 10},
    )
    assert shorted.status_code == 200, shorted.text
    assert shorted.json()["intent"] == "SHORT_SELL"
    assert shorted.json()["status"] == "FILLED"

    final = await api_client.get(f"/api/v1/games/{game_id}/portfolio", headers=headers)
    short_row = next(
        s for s in final.json()["short_positions"] if s["symbol"] == symbol
    )
    assert short_row["borrowed_shares"] == 10


@pytest.mark.asyncio
async def test_oversized_sell_action_is_rejected_with_422_and_leaves_the_position(api_client, db_session):
    tag = "usp5"
    game_id, headers, seat_id, symbol = await _http_game(api_client, db_session, tag=tag)

    rejected = await api_client.post(
        f"/api/v1/games/{game_id}/orders",
        headers=headers,
        json={"symbol": symbol, "action": "SELL", "price_type": "MARKET", "quantity": 150},
    )
    assert rejected.status_code == 422, rejected.text
    error = rejected.json()["error"]
    assert error["code"] == "SELL_EXCEEDS_LONG_POSITION"
    assert error["details"]["long_available_quantity"] == 100
    assert error["details"]["excess_would_be_short"] is False

    portfolio = await api_client.get(f"/api/v1/games/{game_id}/portfolio", headers=headers)
    owned = next(
        h["total_shares"] for h in portfolio.json()["long_holdings"] if h["symbol"] == symbol
    )
    assert owned == 100  # untouched
    shorts = [s for s in portfolio.json()["short_positions"] if s["symbol"] == symbol]
    assert all(s["borrowed_shares"] == 0 for s in shorts)


@pytest.mark.asyncio
async def test_market_payload_separates_reference_live_price_and_replay(api_client, db_session):
    tag = "usp6"
    game_id, headers, seat_id, symbol = await _http_game(api_client, db_session, tag=tag)

    row = await _market_row(api_client, game_id, headers, symbol)
    # Both representations are published, and neither is a placeholder.
    assert Decimal(row["reference_price"]) > 0
    assert Decimal(row["live_price"]) > 0
    assert row["impact"] is not None
    assert "normalised_imbalance" in row["impact"]
    assert Decimal(row["impact"]["impact_alpha"]) < Decimal("0.05")
    assert row["replay"] is not None
    assert row["replay"]["interval_sec"] == 10

    # With no participant fill on this symbol the live price equals the reference.
    assert Decimal(row["live_price"]) == Decimal(row["reference_price"])
    assert Decimal(row["impact"]["net_executed_quantity"]) == 0


@pytest.mark.asyncio
async def test_a_fill_moves_the_live_price_but_not_the_reference(api_client, db_session):
    tag = "usp7"
    game_id, headers, seat_id, symbol = await _http_game(api_client, db_session, tag=tag)

    before = await _market_row(api_client, game_id, headers, symbol)
    bought = await api_client.post(
        f"/api/v1/games/{game_id}/orders",
        headers=headers,
        json={"symbol": symbol, "action": "BUY", "price_type": "MARKET", "quantity": 40},
    )
    assert bought.status_code == 200, bought.text
    assert bought.json()["status"] == "FILLED"

    after = await _market_row(api_client, game_id, headers, symbol)
    # Participant flow moved the live price up...
    assert Decimal(after["live_price"]) > Decimal(after["reference_price"])
    assert Decimal(after["impact"]["net_executed_quantity"]) > 0
    assert Decimal(after["impact"]["executed_buy_quantity"]) > 0
    # ...and the impact stayed inside the 5% bound.
    change = Decimal(after["live_price"]) / Decimal(after["reference_price"]) - Decimal(1)
    assert abs(change) < Decimal("0.05")
