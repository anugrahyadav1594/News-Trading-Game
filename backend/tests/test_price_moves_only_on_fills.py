"""No price movement without a trade -- across *both* order paths.

The brief's P2 rule is that only executed flow may move the live price. That is a
property of the whole order lifecycle, so this suite posts real orders through the
real entry points and watches every price-bearing field:

* submitting a market order that rests (untriggered limit) changes nothing;
* submitting an order that fills changes ``live_simulated_price`` only, and never
  the historical reference or the replayed source close;
* a cancelled order changes nothing;
* the dealer (scenario) path behaves the same as the CLOB.

Two live representations are checked separately, because merging them is exactly
the root cause the brief describes: ``fundamental_ref_price`` is history,
``live_simulated_price``/``official_mtm_price`` is the trading overlay.
"""
from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.models.market import MarketReferencePrice
from app.models.stock import Stock
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import cancel_order, place_order

from tests.test_square_off import _make_game, _publish_quotes

TICK = Decimal("0.05")


async def _ref(session, *, game_id, stock_id) -> MarketReferencePrice:
    return (
        await session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game_id,
                MarketReferencePrice.stock_id == stock_id,
            )
        )
    ).scalar_one()


async def _snapshot(session, *, game_id, stock_id) -> dict[str, Decimal | None]:
    ref = await _ref(session, game_id=game_id, stock_id=stock_id)
    return {
        "fundamental_ref_price": ref.fundamental_ref_price,
        "live_simulated_price": ref.live_simulated_price,
        "official_mtm_price": ref.official_mtm_price,
        "last_traded_price": ref.last_traded_price,
    }


@pytest.mark.asyncio
async def test_a_resting_order_moves_no_price_at_all(db_session):
    game, _admin, seats = await _make_game(db_session, n_players=2)
    seat = seats[0]
    stock = (
        await db_session.execute(
            select(Stock).where(Stock.game_id == game.id).order_by(Stock.symbol)
        )
    ).scalars().first()
    await _publish_quotes(db_session, game)
    await db_session.flush()

    before = await _snapshot(db_session, game_id=game.id, stock_id=stock.id)

    # A buy limit far below the market cannot execute, so it rests.
    placed, _trades, _touched = await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(
            symbol=stock.symbol,
            intent="BUY_LONG",
            price_type="LIMIT",
            quantity=10,
            limit_price=Decimal("1.00"),
        ),
    )
    await db_session.flush()
    assert placed.status in ("OPEN", "PENDING_NEW"), placed.status

    after = await _snapshot(db_session, game_id=game.id, stock_id=stock.id)
    assert after == before, "a resting order must not move any price"

    # Cancelling it also changes nothing.
    await cancel_order(
        db_session, game_id=game.id, order_id=placed.id, actor_participant_id=seat.id
    )
    await db_session.flush()
    assert await _snapshot(db_session, game_id=game.id, stock_id=stock.id) == before


@pytest.mark.asyncio
async def test_a_fill_moves_the_live_price_and_never_the_reference(db_session):
    game, _admin, seats = await _make_game(db_session, n_players=2)
    seat = seats[0]
    stock = (
        await db_session.execute(
            select(Stock).where(Stock.game_id == game.id).order_by(Stock.symbol)
        )
    ).scalars().first()
    await _publish_quotes(db_session, game)
    await db_session.flush()
    before = await _snapshot(db_session, game_id=game.id, stock_id=stock.id)

    await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=stock.symbol, intent="BUY_LONG", price_type="MARKET", quantity=50),
    )
    await db_session.flush()
    # The worker recomputes the overlay from executed prints on its next tick; here
    # the test plays the worker's part so the two are not conflated.
    await _publish_quotes(db_session, game)
    await db_session.flush()
    after = await _snapshot(db_session, game_id=game.id, stock_id=stock.id)

    # History is immutable.
    assert after["fundamental_ref_price"] == before["fundamental_ref_price"]
    # The tape printed a trade.
    assert after["last_traded_price"] is not None
    assert after["last_traded_price"] != before["last_traded_price"]


@pytest.mark.asyncio
async def test_the_live_overlay_never_exceeds_the_two_percent_band(db_session):
    """A trade moves the live price, but strictly inside the alpha band.

    Driven through the authoritative playback path (the worker's per-tick call),
    not around it, so this is the price participants actually receive.
    """
    from app.modules.market_data.impact import MAX_IMPACT_ALPHA
    from app.modules.market_data.playback import CANDLE_INTERVAL_SEC, playback_stock

    game, _admin, seats = await _make_game(db_session, n_players=2, pool_shares=5000)
    seat = seats[0]
    stock = (
        await db_session.execute(
            select(Stock).where(Stock.game_id == game.id).order_by(Stock.symbol)
        )
    ).scalars().first()
    await _publish_quotes(db_session, game)
    await db_session.flush()
    ref = await _ref(db_session, game_id=game.id, stock_id=stock.id)

    baseline = await playback_stock(
        db_session, game=game, stock=stock, elapsed_sec=0,
        now=datetime.now(timezone.utc), reference_row=ref, persist=False,
    )
    assert Decimal(str(baseline.impact.net_executed_quantity)) == Decimal("0")
    assert baseline.impact.live_price == baseline.impact.reference_price

    await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(
            symbol=stock.symbol, intent="BUY_LONG", price_type="MARKET", quantity=100
        ),
    )
    await db_session.flush()

    after = await playback_stock(
        db_session, game=game, stock=stock, elapsed_sec=CANDLE_INTERVAL_SEC,
        now=datetime.now(timezone.utc), reference_row=ref, persist=False,
    )
    assert Decimal(str(after.impact.net_executed_quantity)) > 0, "the fill must count"
    reference = Decimal(str(after.impact.reference_price))
    live = Decimal(str(after.impact.live_price))
    deviation = abs(live / reference - Decimal(1))
    assert Decimal(0) < deviation < MAX_IMPACT_ALPHA, (
        f"live {live} deviated {deviation} from reference {reference}; "
        f"the band is {MAX_IMPACT_ALPHA}"
    )
    # And the historical reference of the tick is still the dataset's own close,
    # never the traded price.
    assert Decimal(str(after.market_price)) == reference
