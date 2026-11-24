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
from app.modules.pricing.service import apply_stochastic_market_tick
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
    assert all(Decimal(result["long_market_value"]) == Decimal("500000.0000") for result in join_results)
    assert all(Decimal(result["initial_net_worth"]) == Decimal("1000000.0000") for result in join_results)
    prices = [Decimal(stock["opening_price"]) for stock in first_market]
    assert len(set(prices)) == 5
    assert all((Decimal(stock["opening_price"]) * stock["initial_allocation_shares"]) == Decimal("100000.0000")
               for stock in first_market)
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
    assert sum(Decimal(row["valuation_at_open"]) for row in allocations) == Decimal("500000.0000")
    assert all(row["quantity"] > 0 for row in allocations)
    cash_alloc = next(row for row in seat_data[0].json()["initial_allocations"] if row["asset_type"] == "CASH")
    assert Decimal(cash_alloc["cash_amount"]) == Decimal("500000.0000")

    # The player is forbidden from reaching administrator functionality by direct API calls.
    player_headers = {"Authorization": f"Bearer {player_tokens[0]}"}
    forbidden = await api_client.get(f"/api/v1/admin/games/{game_id}/surveillance", headers=player_headers)
    assert forbidden.status_code == 403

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

    # Invoke the same deterministic server engine tick used by the worker. It moves
    # reference prices and stored market history without fabricating a trade/LTP.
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
            old_ref = ref.fundamental_ref_price
            now = datetime.now(timezone.utc)
            now += timedelta(seconds=(5 - int(now.timestamp()) % 5) % 5 + 0.1)
            changed = await apply_stochastic_market_tick(
                session, game=game_row, stock=first_stock, ref_row=ref, now=now
            )
            assert changed
            assert ref.last_traded_price == opening_ltp
            assert ref.fundamental_ref_price > 0
            assert ref.fundamental_ref_price != old_ref
            new_ref = ref.fundamental_ref_price
            assert not await apply_stochastic_market_tick(
                session, game=game_row, stock=first_stock, ref_row=ref, now=now + timedelta(seconds=1)
            )
            assert ref.fundamental_ref_price == new_ref

    for window in ("1m", "5m"):
        recent = await api_client.get(
            f"/api/v1/games/{game_id}/stocks/{first_stock.symbol}/candles?window={window}",
            headers=player_headers,
        )
        assert recent.status_code == 200, recent.text
        assert recent.json()

    # Matching real player orders executes one genuine P2P trade, then portfolio and order APIs work.
    symbol = first_market[0]["symbol"]
    px = Decimal(first_market[0]["opening_price"])
    sell = await api_client.post(
        f"/api/v1/games/{game_id}/orders",
        headers={"Authorization": f"Bearer {player_tokens[0]}"},
        json={"symbol": symbol, "intent": "SELL_LONG", "price_type": "LIMIT", "quantity": 1, "limit_price": str(px)},
    )
    assert sell.status_code == 200, sell.text
    buy = await api_client.post(
        f"/api/v1/games/{game_id}/orders",
        headers={"Authorization": f"Bearer {player_tokens[1]}"},
        json={"symbol": symbol, "intent": "BUY_LONG", "price_type": "LIMIT", "quantity": 1, "limit_price": str(px)},
    )
    assert buy.status_code == 200, buy.text
    assert buy.json()["status"] == "FILLED"

    portfolio = await api_client.get(f"/api/v1/games/{game_id}/portfolio", headers=player_headers)
    assert portfolio.status_code == 200, portfolio.text
    orders = await api_client.get(f"/api/v1/games/{game_id}/orders", headers=player_headers)
    assert orders.status_code == 200, orders.text
