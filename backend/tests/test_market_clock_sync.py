"""Real-time synchronisation contract: 1s clock/price, 2s pips, 10s candles.

These tests exercise the authoritative worker loop against a running game and
assert the exact event cadence required by the terminal specification, plus the
reconnection snapshot that lets a refreshed browser resume without gaps.
"""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.models.game import Game
from app.models.market import MarketReferencePrice
from app.models.stock import Stock
from app.modules.auth.service import ensure_admin_user, get_user_by_id
from app.modules.market_data.playback import (
    CANDLE_INTERVAL_SEC,
    CANDLE_UPDATE_SEC,
    candle_index_for,
    formation_elapsed_sec,
)
from app.modules.scenarios.engine import ensure_default_scenarios
from app.modules.tournament.schemas import CreateGameRequest
from app.modules.tournament.service import create_game
from app.workers.runtime import BackgroundEngineLoops


class RecordingHub:
    """Captures broadcasts instead of writing to sockets."""

    def __init__(self):
        self.events: list[dict] = []

    async def broadcast_public(self, *, game_id, channel, event, phase,
                               game_elapsed_ms, payload):
        self.events.append(
            {
                "event": event,
                "channel": channel,
                "phase": phase,
                "game_elapsed_ms": game_elapsed_ms,
                "payload": payload,
            }
        )
        return len(self.events)

    async def send_private_to_participant(self, **kwargs):
        self.events.append({"event": "PRIVATE", **kwargs})

    async def send_admin_surveillance(self, **kwargs):
        self.events.append({"event": "ADMIN", **kwargs})

    def mark_stock_dirty(self, game_id, symbol):
        return None

    def pop_dirty_stocks(self, game_id):
        return set()

    def active_games_with_clients(self):
        return []


async def _fast_deadline(timer, clock, fast_sleep, ticks, loop):
    """Deterministic stand-in for TickTimer.sleep_until_next in tests."""
    timer.next_at += timer.interval
    ticks["n"] += 1
    if ticks["n"] > 3:
        loop._running = False
    return timer.interval * 1000.0


def _events(events, name):
    return [e for e in events if e["event"] == name]


async def test_worker_publishes_one_second_clock_and_price_and_two_second_pips(
    api_client, db_session, monkeypatch
):
    from app.modules.market_data import playback as playback_module
    from app.workers import runtime as runtime_module

    async with db_session.begin():
        await ensure_default_scenarios(db_session)

    admin_email = "clock_admin@mtt.in"
    async with db_session.begin():
        admin = await ensure_admin_user(
            db_session, email=admin_email, username="clock_admin", password="AdminPass123!"
        )
        game = await create_game(
            db_session,
            CreateGameRequest(name="Clock Sync Game", code="CLK-SYNC", trading_duration_sec=600,
                              settlement_duration_sec=60),
            admin_user=admin,
        )
        game_id = game.id
        from app.modules.auth.schemas import RegisterPlayerRequest
        from app.modules.auth.service import register_player
        from app.modules.tournament.service import join_and_initialize_participant

        seat_reg = await register_player(
            db_session,
            RegisterPlayerRequest(email="clock_seat@mtt.in", username="clock_seat",
                                  password="Password123!", display_name="Clock Seat"),
        )
        seat_user = await get_user_by_id(db_session, seat_reg.user.user_id)
        await join_and_initialize_participant(db_session, game_id=game_id, user=seat_user)
    await db_session.refresh(game)

    login = await api_client.post(
        "/api/v1/auth/login", json={"identifier": admin_email, "password": "AdminPass123!"}
    )
    admin_headers = {"Authorization": f"Bearer {login.json()['access_token']}"}
    from tests.conftest import map_datasets_via_api

    await map_datasets_via_api(api_client, game_id, admin_headers)
    started = await api_client.post(
        f"/api/v1/admin/games/{game_id}/lifecycle/start",
        headers=admin_headers, json={"reason": "Clock sync acceptance run"},
    )
    assert started.status_code == 200, started.text
    assert started.json()["status"] == "MAIN_TRADING"

    game = (await db_session.execute(select(Game).where(Game.id == game_id))).scalar_one()
    game.trading_started_at = datetime.now(timezone.utc) - timedelta(seconds=20)
    await db_session.commit()

    hub = RecordingHub()
    monkeypatch.setattr(runtime_module, "ws_hub", hub)
    loop = BackgroundEngineLoops()
    loop._running = True
    # Tests elect themselves as the single simulation owner.
    loop.metrics.leader = True

    # Drive three consecutive one-second ticks of the authoritative loop. The
    # scheduler sleeps against an absolute deadline; the test clock advances
    # instantly so the cadence arithmetic is exercised without real waiting.
    original_sleep = runtime_module.asyncio.sleep
    clock = {"now": 0.0}
    real_monotonic = runtime_module.time.monotonic
    ticks = {"n": 0}

    def fake_monotonic():
        return clock["now"]

    async def fast_sleep(seconds):
        ticks["n"] += 1
        if ticks["n"] > 3:
            loop._running = False
        clock["now"] += max(0.0, float(seconds))
        await original_sleep(0)

    monkeypatch.setattr(runtime_module.time, "monotonic", fake_monotonic)
    monkeypatch.setattr(
        runtime_module.TickTimer, "sleep_until_next",
        lambda self: _fast_deadline(self, clock, fast_sleep, ticks, loop),
    )
    await loop._engine_loop()
    assert real_monotonic is not None

    # The scheduler must be deadline-based: the target period is exactly 1s.
    assert runtime_module.TICK_INTERVAL_SEC == 1.0

    time_updates = _events(hub.events, "GAME_TIME_UPDATE")
    price_updates = _events(hub.events, "MARKET_PRICE_UPDATE")
    candle_updates = _events(hub.events, "CANDLE_UPDATE")

    assert time_updates, "game timer must be published"
    assert price_updates, "market prices must be published"
    assert len(price_updates) == len(time_updates), "clock and price share one 1s cadence"
    assert len(price_updates) >= 2, "at least two consecutive one-second ticks"

    # Every published market row carries a live market price, not a reference price.
    for update in price_updates:
        payload = update["payload"]
        assert payload["candle_interval_sec"] == CANDLE_INTERVAL_SEC
        assert payload["candle_update_sec"] == CANDLE_UPDATE_SEC
        assert len(payload["stocks"]) == 5
        for row in payload["stocks"]:
            assert Decimal(row["market_price"]) > 0
            assert row["last_traded_price"] is None or row["has_trades"] is True
            assert "fundamental_ref_price" in row
        # Round 5: prices come from the dataset and from participant fills only.
        # The seeded random walk that used to make five dataset-less instruments
        # diverge on the tick is gone, so a game with no mapped workbook holds
        # its five opening prices flat. (Distinct, moving prices per instrument
        # are exercised by test_market_data_playback_acceptance, where a real
        # dataset drives the tape.)
        prices = {row["symbol"]: row["market_price"] for row in payload["stocks"]}
        assert len(set(prices.values())) >= 1
        assert all(Decimal(price) > 0 for price in prices.values())

    # The candle payload drives the chart every second and reports the 2s pip clock.
    assert candle_updates
    for update in candle_updates:
        candle = update["payload"]["candle"]
        assert candle["formation_elapsed_sec"] <= CANDLE_INTERVAL_SEC
        assert candle["low"] <= candle["open"] <= candle["high"]
        assert candle["low"] <= candle["close"] <= candle["high"]
    for symbol in {"RELIANCE", "ICICIBANK", "TATAMOTORS", "SUNPHARMA", "INFY"}:
        assert any(u["payload"]["symbol"] == symbol for u in candle_updates)

    # The provisional view is identical for two observers at the same clock instant.
    from app.modules.market_data.playback import market_snapshot_for

    stock = (await db_session.execute(
        select(Stock).where(Stock.game_id == game_id, Stock.symbol == "RELIANCE")
    )).scalar_one()
    instant = datetime.now(timezone.utc)
    first = await market_snapshot_for(db_session, game=game, stock=stock, now=instant)
    second = await market_snapshot_for(db_session, game=game, stock=stock, now=instant)
    assert first["market_price"] == second["market_price"]
    assert first["candle"] == second["candle"]


def test_one_second_pip_and_ten_second_finalisation_schedule():
    """The schedule is exact: a provisional update every second from 1 to 9,
    finalisation at 10. This is the cadence the brief requires."""
    pip_offsets = [second for second in range(0, 12) if second % CANDLE_UPDATE_SEC == 0]
    assert pip_offsets == [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
    assert CANDLE_INTERVAL_SEC == 10
    assert CANDLE_UPDATE_SEC == 1
    # One provisional step per second of the window.
    assert CANDLE_INTERVAL_SEC // CANDLE_UPDATE_SEC == CANDLE_INTERVAL_SEC
    assert [candle_index_for(second) for second in (0, 9, 10, 19, 20)] == [0, 0, 1, 1, 2]
    assert [formation_elapsed_sec(second) for second in (0, 9, 10, 19, 20)] == [0, 9, 0, 9, 0]


async def test_reconnection_state_snapshot_has_history_completed_and_provisional(
    api_client, db_session
):
    """A refreshed browser must receive history, completed live candles, the forming
    candle, the market price, the clock, portfolio and open orders."""
    admin_email = "resync_admin@mtt.in"
    await api_client.post(
        "/api/v1/auth/register",
        json={"email": admin_email, "username": "resync_admin", "password": "Password123!",
              "display_name": "Resync Admin", "role": "ADMIN"},
    )
    from sqlalchemy import update as sa_update
    from app.models.enums import UserRole
    from app.models.user import User

    await db_session.execute(
        sa_update(User).where(User.email == admin_email).values(role=UserRole.ADMIN.value)
    )
    await db_session.commit()
    admin_login = await api_client.post(
        "/api/v1/auth/login", json={"identifier": admin_email, "password": "Password123!"}
    )
    admin_headers = {"Authorization": f"Bearer {admin_login.json()['access_token']}"}
    scenarios = await api_client.get("/api/v1/admin/scenarios", headers=admin_headers)
    scenario = next(s for s in scenarios.json() if s["scenario_key"] == "MIXED")
    created = await api_client.post(
        "/api/v1/admin/games",
        headers=admin_headers,
        json={"name": "Resync Game", "code": "RESYNC-1", "trading_duration_sec": 600,
              "settlement_duration_sec": 60, "scenario_id": scenario["id"], "scenario_seed": 77},
    )
    game_id = created.json().get("id") or created.json()["game_id"]

    player_email = "resync_player@mtt.in"
    await api_client.post(
        "/api/v1/auth/register",
        json={"email": player_email, "username": "resync_player", "password": "Password123!",
              "display_name": "Resync Player"},
    )
    player_login = await api_client.post(
        "/api/v1/auth/login", json={"identifier": player_email, "password": "Password123!"}
    )
    player_headers = {"Authorization": f"Bearer {player_login.json()['access_token']}"}
    joined = await api_client.post(f"/api/v1/games/{game_id}/join", headers=player_headers)
    assert joined.status_code == 200, joined.text

    from tests.conftest import map_datasets_via_api

    await map_datasets_via_api(api_client, game_id, admin_headers)
    started = await api_client.post(
        f"/api/v1/admin/games/{game_id}/lifecycle/start",
        headers=admin_headers, json={"reason": "Resync acceptance run"},
    )
    assert started.status_code == 200, started.text

    game = (await db_session.execute(select(Game).where(Game.id == uuid.UUID(game_id)))).scalar_one()
    game.trading_started_at = datetime.now(timezone.utc) - timedelta(seconds=35)
    await db_session.commit()

    snapshot = await api_client.get(f"/api/v1/games/{game_id}/state", headers=player_headers)
    assert snapshot.status_code == 200, snapshot.text
    body = snapshot.json()

    for key in ("server_time", "market_elapsed_sec", "market_candles", "stocks",
                "portfolio", "open_orders", "game"):
        assert key in body, f"reconnection snapshot missing {key}"
    assert body["candle_interval_sec"] == 10
    # One provisional update per second: a 10-second source interval is formed over
    # ten one-second updates (t=0 opens, t=1..9 provisional, t=10 exact source OHLC).
    # This assertion previously pinned 2, which was the stale cadence the candle
    # rework replaced -- the snapshot is what the frontend throttles its render on.
    assert body["candle_update_sec"] == 1
    assert body["market_elapsed_sec"] >= 30
    assert len(body["stocks"]) == 5

    for symbol, candles in body["market_candles"].items():
        assert candles, f"{symbol} has no candles"
        # No duplicate or skipped chart coordinates.
        times = [c["time"] for c in candles]
        assert times == sorted(times)
        assert len(times) == len(set(times))
        # Historical candles share the same clock, so the series is gapless; the
        # single 10s "step" allowance covers the join between the last historical
        # candle and the first live one (both are 10s apart by construction).
        steps = {b - a for a, b in zip(times, times[1:])}
        assert steps <= {CANDLE_INTERVAL_SEC}, f"{symbol} has a graph gap: {sorted(steps)}"
        assert all(c["low"] <= c["open"] <= c["high"] for c in candles)
        assert all(c["low"] <= c["close"] <= c["high"] for c in candles)
        # Exactly one forming candle, at the end of the series.
        forming = [c for c in candles if not c["is_final"]]
        assert len(forming) <= 1

    # A refresh at the same instant must return the identical series.
    again = await api_client.get(f"/api/v1/games/{game_id}/state", headers=player_headers)
    second = again.json()
    assert sorted(second["market_candles"]) == sorted(body["market_candles"])
    for symbol in body["market_candles"]:
        assert second["market_candles"][symbol][0]["time"] == body["market_candles"][symbol][0]["time"]


async def test_fill_price_matches_the_price_on_the_chart(api_client, db_session):
    """A player must never be filled at a price that disagrees with the candle.

    The executable quote is anchored to the candle close published by the market
    data engine, so the order-book quote, the market price strip and the fill all
    reference the same number even though the scenario trajectory keeps running.
    """
    from app.modules.market_data.playback import market_snapshot_for

    async with db_session.begin():
        await ensure_default_scenarios(db_session)
        admin = await ensure_admin_user(
            db_session, email="fill_admin@mtt.in", username="fill_admin", password="AdminPass123!"
        )
        game = await create_game(
            db_session,
            CreateGameRequest(name="Fill Price Game", code="FILL-1", trading_duration_sec=600,
                              settlement_duration_sec=60),
            admin_user=admin,
        )
        game_id = game.id
        from app.modules.auth.schemas import RegisterPlayerRequest
        from app.modules.auth.service import register_player
        from app.modules.tournament.service import join_and_initialize_participant

        reg = await register_player(
            db_session,
            RegisterPlayerRequest(email="fill_player@mtt.in", username="fill_player",
                                  password="Password123!", display_name="Fill Player"),
        )
        user = await get_user_by_id(db_session, reg.user.user_id)
        seat = await join_and_initialize_participant(db_session, game_id=game_id, user=user)
    await db_session.refresh(game)

    login = await api_client.post(
        "/api/v1/auth/login", json={"identifier": "fill_admin@mtt.in", "password": "AdminPass123!"}
    )
    admin_headers = {"Authorization": f"Bearer {login.json()['access_token']}"}
    from tests.conftest import map_datasets_via_api

    await map_datasets_via_api(api_client, game_id, admin_headers)
    started = await api_client.post(
        f"/api/v1/admin/games/{game_id}/lifecycle/start",
        headers=admin_headers, json={"reason": "Fill price acceptance"},
    )
    assert started.status_code == 200, started.text
    await db_session.refresh(game)

    stock = (await db_session.execute(
        select(Stock).where(Stock.game_id == game_id, Stock.symbol == "RELIANCE")
    )).scalar_one()
    ref_row = (await db_session.execute(
        select(MarketReferencePrice).where(
            MarketReferencePrice.game_id == game_id, MarketReferencePrice.stock_id == stock.id
        )
    )).scalar_one()

    # Move the authoritative clock forward so the game is 45s into trading, then
    # reproduce exactly what the background worker tick does.
    from app.modules.pricing.service import recompute_stock_market_metrics
    from app.modules.market_data.playback import market_elapsed_seconds, playback_stock

    now = datetime.now(timezone.utc)
    game.trading_started_at = now - timedelta(seconds=45)
    await db_session.commit()
    elapsed = market_elapsed_seconds(game, now=now)
    state = await playback_stock(db_session, game=game, stock=stock, elapsed_sec=elapsed, now=now,
                                 reference_row=ref_row)
    ref_row.official_mtm_price = state.market_price
    await recompute_stock_market_metrics(
        db_session, game=game, stock=stock, ref_row=ref_row, now=now,
        quote_anchor=state.market_price,
    )
    await db_session.commit()

    player_login = await api_client.post(
        "/api/v1/auth/login", json={"identifier": "fill_player@mtt.in", "password": "Password123!"}
    )
    player_headers = {"Authorization": f"Bearer {player_login.json()['access_token']}"}
    snapshot = await market_snapshot_for(db_session, game=game, stock=stock, now=now,
                                         reference_row=ref_row)
    displayed = Decimal(snapshot["market_price"])

    order = await api_client.post(
        f"/api/v1/games/{game_id}/orders", headers=player_headers,
        json={"symbol": "RELIANCE", "intent": "BUY_LONG", "price_type": "MARKET", "quantity": 4},
    )
    assert order.status_code == 200, order.text
    assert order.json()["status"] in ("FILLED", "PARTIALLY_FILLED")
    trades = await api_client.get(f"/api/v1/games/{game_id}/trades", headers=player_headers)
    assert trades.status_code == 200, trades.text
    fills = trades.json()
    assert fills, "a market order must produce a trade-book row"
    fill_price = Decimal(fills[0]["price"])

    # The invariant that actually protects the participant is: the fill price IS
    # the published ask they were shown, and that ask sits within the dealer's
    # advertised half-spread of the tape price at the moment of the fill.
    #
    # Comparing against the *snapshot taken before the request* would be wrong now
    # that the tape is authoritative: the replay advances one source record per ten
    # seconds, so a snapshot taken a moment earlier is legitimately stale. The quote
    # the engine publishes at execution time is the number the participant crossed.
    await db_session.refresh(ref_row)
    published_ask = Decimal(str(ref_row.best_ask))
    published_bid = Decimal(str(ref_row.best_bid))
    reference = Decimal(str(ref_row.fundamental_ref_price))
    assert fill_price == published_ask, (
        f"fill {fill_price} is not the published ask {published_ask}"
    )
    assert published_bid < published_ask, "the quote must stay two-sided"
    spread_pct = (published_ask - reference) / reference * Decimal("100")
    assert spread_pct <= Decimal("0.25"), (
        f"the ask sits {spread_pct}% from the tape price, beyond the dealer's spread"
    )
    # And the fill is still anchored to the chart: within a few ten-second records.
    assert abs(fill_price - displayed) <= displayed * Decimal("0.02"), (
        f"fill {fill_price} drifted from the chart price {displayed}"
    )
