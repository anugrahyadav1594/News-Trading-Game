from datetime import datetime, timedelta, timezone
from decimal import Decimal
import uuid

import pytest
from sqlalchemy import select

from app.db.session import get_session_factory
from app.models.game import Game
from app.models.market import MarketReferencePrice
from app.models.stock import Stock
from app.modules.auth.service import ensure_admin_user
from app.modules.market_data.playback import market_elapsed_seconds, playback_stock
from app.modules.scenarios.exchange import process_scenario_open_orders
from app.modules.tournament.schemas import CreateGameRequest
from app.modules.tournament.service import create_game


@pytest.mark.asyncio
async def test_player_journey_randomized_allocation_live_market_and_rbac(api_client, db_session):
    tag = uuid.uuid4().hex[:8]
    async with db_session.begin():
        admin = await ensure_admin_user(
            db_session,
            email=f"admin_{tag}@mtt.in",
            username=f"admin_{tag}",
            password="AdminPass123!",
        )
        game = await create_game(
            db_session,
            CreateGameRequest(name=f"Acceptance {tag}", code=f"AC-{tag.upper()}"),
            admin_user=admin,
        )
        game_id = game.id

    admin_login = await api_client.post("/api/v1/auth/login", json={
        "identifier": f"admin_{tag}@mtt.in", "password": "AdminPass123!"
    })
    assert admin_login.status_code == 200, admin_login.text
    admin_token = admin_login.json()["access_token"]
    assert admin_login.json()["user"]["role"] == "ADMIN"
    admin_headers = {"Authorization": f"Bearer {admin_token}"}
    # Scenario configuration is retired with scenario execution: a session is
    # quoted only from the CSV datasets mapped to it. The endpoints that used to
    # author and attach a synthetic trajectory must be gone, not merely unused.
    for retired in (
        "/api/v1/admin/scenarios",
        f"/api/v1/admin/games/{game_id}/scenario",
    ):
        gone = await api_client.get(retired, headers=admin_headers)
        assert gone.status_code in (404, 405), (
            f"{retired} must be retired, got {gone.status_code}"
        )

    player_tokens = []
    for idx in range(2):
        registered = await api_client.post("/api/v1/auth/register", json={
            "email": f"player{idx}_{tag}@mtt.in",
            "username": f"player{idx}_{tag}",
            "password": "PlayerPass123!",
            "display_name": f"Player {idx} {tag}",
        })
        assert registered.status_code == 200, registered.text
        assert registered.json()["user"]["role"] == "PLAYER"
        login = await api_client.post("/api/v1/auth/login", json={
            "identifier": f"player{idx}_{tag}@mtt.in", "password": "PlayerPass123!"
        })
        assert login.status_code == 200, login.text
        player_tokens.append(login.json()["access_token"])

    # Each logged-in player independently receives the same authoritative market and seat grant.
    seat_data = []
    join_results = []
    market_data = []
    historical = []
    for token in player_tokens:
        headers = {"Authorization": f"Bearer {token}"}
        joined = await api_client.post(f"/api/v1/games/{game_id}/join", headers=headers)
        assert joined.status_code == 200, joined.text
        join_results.append(joined.json())
        seat_data.append(await api_client.get(f"/api/v1/games/{game_id}/lobby", headers=headers))
        markets = await api_client.get(f"/api/v1/games/{game_id}/stocks", headers=headers)
        assert markets.status_code == 200, markets.text
        market_data.append(markets.json())
        series = await api_client.get(
            f"/api/v1/games/{game_id}/stocks/RELIANCE/candles?interval_sec=60&window=session&limit=1000",
            headers=headers,
        )
        assert series.status_code == 200, series.text
        historical.append(series.json())

    first_market = market_data[0]
    assert len(first_market) == 5
    assert all(Decimal(result["available_cash"]) == Decimal("500000.0000") for result in join_results)
    assert all(Decimal(result["long_market_value"]) == Decimal("0.0000") for result in join_results)
    assert all(Decimal(result["initial_net_worth"]) == Decimal("500000.0000") for result in join_results)
    prices = [Decimal(stock["opening_price"]) for stock in first_market]
    assert len(set(prices)) == 5
    assert all(stock["initial_allocation_shares"] == 0 for stock in first_market)
    assert all(stock["opening_price"] == other["opening_price"]
               for stock, other in zip(market_data[0], market_data[1]))
    assert len(historical[0]) >= 100
    assert historical[0] == historical[1]
    assert all(point["is_pre_session"] for point in historical[0])
    stock_histories = []
    for stock in first_market:
        response = await api_client.get(
            f"/api/v1/games/{game_id}/stocks/{stock['symbol']}/candles?interval_sec=60&window=session&limit=1000",
            headers={"Authorization": f"Bearer {player_tokens[0]}"},
        )
        assert response.status_code == 200
        stock_histories.append([point["ref_price"] for point in response.json()])
    assert len({tuple(history) for history in stock_histories}) == 5
    assert seat_data[0].json()["initial_allocations"] == seat_data[1].json()["initial_allocations"]

    allocations = [row for row in seat_data[0].json()["initial_allocations"] if row["asset_type"] == "STOCK"]
    assert len(allocations) == 5
    assert sum(Decimal(row["valuation_at_open"]) for row in allocations) == Decimal("0.0000")
    assert all(row["quantity"] == 0 for row in allocations)
    cash_alloc = next(row for row in seat_data[0].json()["initial_allocations"] if row["asset_type"] == "CASH")
    assert Decimal(cash_alloc["cash_amount"]) == Decimal("500000.0000")

    # The player is forbidden from reaching administrator functionality by direct API calls.
    player_headers = {"Authorization": f"Bearer {player_tokens[0]}"}
    forbidden = await api_client.get(f"/api/v1/admin/games/{game_id}/surveillance", headers=player_headers)
    assert forbidden.status_code == 403
    player_leaderboard = await api_client.get(
        f"/api/v1/games/{game_id}/leaderboard", headers=player_headers
    )
    assert player_leaderboard.status_code == 403

    from tests.conftest import map_datasets_via_api

    await map_datasets_via_api(api_client, game_id, admin_headers)
    started = await api_client.post(
        f"/api/v1/admin/games/{game_id}/lifecycle/start",
        headers={"Authorization": f"Bearer {admin_token}"},
        json={"reason": "Acceptance test"},
    )
    assert started.status_code == 200, started.text
    assert started.json()["status"] == "MAIN_TRADING"
    admin_order = await api_client.post(
        f"/api/v1/games/{game_id}/orders",
        headers={"Authorization": f"Bearer {admin_token}"},
        json={"symbol": first_market[0]["symbol"], "intent": "BUY_LONG", "price_type": "LIMIT",
              "quantity": 1, "limit_price": first_market[0]["opening_price"]},
    )
    assert admin_order.status_code == 403

    # The synthetic random-walk market tick is gone: replaying the dataset is now
    # the only thing that moves the reference price, and it is deterministic. Two
    # replays of the same clock instant must produce byte-identical prices.
    factory = get_session_factory()
    async with factory() as session:
        async with session.begin():
            game_row = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one()
            stock_rows = (await session.execute(select(Stock).where(Stock.game_id == game_id))).scalars().all()
            first_stock = stock_rows[0]
            ref = (await session.execute(select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game_id, MarketReferencePrice.stock_id == first_stock.id
            ).with_for_update())).scalar_one()
            opening_ltp = ref.last_traded_price
            now = (game_row.trading_started_at or datetime.now(timezone.utc)) + timedelta(seconds=10)
            elapsed = market_elapsed_seconds(game_row, now)
            first_read = await playback_stock(
                session, game=game_row, stock=first_stock, elapsed_sec=elapsed,
                now=now, reference_row=ref, persist=False,
            )
            second_read = await playback_stock(
                session, game=game_row, stock=first_stock, elapsed_sec=elapsed,
                now=now, reference_row=ref, persist=False,
            )
            assert first_read.market_price == second_read.market_price
            assert first_read.market_price > 0
            # Replay never fabricates a trade: the last traded price is untouched.
            assert ref.last_traded_price == opening_ltp
            # With no participant executions the live price carries no impact. It is
            # the reference snapped to the instrument tick, so it may differ from the
            # raw source close by less than one tick -- never by an impact term.
            drift = abs(first_read.live_price - first_read.market_price)
            assert drift <= Decimal(str(first_stock.tick_size)), (
                f"live price moved {drift} from the reference with no fills"
            )
            assert first_read.impact is not None
            assert Decimal(str(first_read.impact.impact_fraction)) == 0

    for window in ("1m", "5m"):
        recent = await api_client.get(
            f"/api/v1/games/{game_id}/stocks/{first_stock.symbol}/candles?window={window}",
            headers=player_headers,
        )
        assert recent.status_code == 200, recent.text
        assert recent.json()

    # A market buy executes immediately against the independent simulated exchange,
    # without another player supplying the opposite order.
    symbol = first_market[0]["symbol"]
    buy = await api_client.post(
        f"/api/v1/games/{game_id}/orders",
        headers={"Authorization": f"Bearer {player_tokens[0]}"},
        json={"symbol": symbol, "intent": "BUY_LONG", "price_type": "MARKET", "quantity": 1},
    )
    assert buy.status_code == 200, buy.text
    assert buy.json()["status"] == "FILLED"
    executions = await api_client.get(f"/api/v1/games/{game_id}/trades", headers=player_headers)
    assert executions.status_code == 200, executions.text
    assert executions.json()[0]["counterparty_code"] == "SIMULATED-LIQUIDITY"

    # A nonmarketable limit rests, then fills on the authoritative simulated quote
    # trigger. The limit is derived from the current tape as a FRACTION of it rather
    # than a fixed offset: the replay advances a candle every ten seconds, and under
    # load this test can straddle such a boundary, so a 50-point offset could become
    # marketable and fill immediately. Half the tape price cannot be crossed by one
    # ten-second record.
    async with factory() as session:
        resting_stock = (await session.execute(select(Stock).where(
            Stock.game_id == game_id, Stock.symbol == symbol,
        ))).scalar_one()
        current_ref = (await session.execute(select(MarketReferencePrice).where(
            MarketReferencePrice.game_id == game_id,
            MarketReferencePrice.stock_id == resting_stock.id,
        ))).scalar_one()
        tick = Decimal(str(resting_stock.tick_size))
        reference_px = Decimal(str(current_ref.fundamental_ref_price or 0))
        assert reference_px > 0
        resting_limit = ((reference_px * Decimal("0.5")) / tick).to_integral_value(
            rounding="ROUND_FLOOR"
        ) * tick
        assert resting_limit > 0
    resting = await api_client.post(f"/api/v1/games/{game_id}/orders",
        headers={"Authorization": f"Bearer {player_tokens[0]}"},
        json={"symbol": symbol, "intent": "BUY_LONG", "price_type": "LIMIT",
              "quantity": 1, "limit_price": str(resting_limit), "time_in_force": "GTC"})
    assert resting.status_code == 200, resting.text
    assert resting.json()["status"] == "OPEN"
    async with factory() as session:
        async with session.begin():
            scenario_game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one()
            scenario_stock = (await session.execute(select(Stock).where(Stock.id == resting_stock.id))).scalar_one()
            scenario_quote = (await session.execute(select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game_id,
                MarketReferencePrice.stock_id == resting_stock.id,
            ).with_for_update())).scalar_one()
            scenario_quote.best_bid = resting_limit - scenario_stock.tick_size
            scenario_quote.best_ask = resting_limit
            # The quote policy validates a dealer quote against the tape reference: a
            # quote far from the reference is treated as stale and cannot print. The
            # resting limit was set at 50% of the opening tape, so the tape must have
            # moved to that price for the quote to be a live one. Move the reference
            # with the quote -- which is what a real 50% move would be -- rather than
            # leaving a synthetic quote that the policy would (correctly) refuse.
            scenario_quote.fundamental_ref_price = resting_limit
            fills = await process_scenario_open_orders(session, game=scenario_game,
                stock=scenario_stock, now=datetime.now(timezone.utc))
            assert any(fill.order_id == uuid.UUID(resting.json()["id"]) and fill.price == resting_limit
                       for fill in fills)

    portfolio = await api_client.get(f"/api/v1/games/{game_id}/portfolio", headers=player_headers)
    assert portfolio.status_code == 200, portfolio.text
    orders = await api_client.get(f"/api/v1/games/{game_id}/orders", headers=player_headers)
    assert orders.status_code == 200, orders.text
