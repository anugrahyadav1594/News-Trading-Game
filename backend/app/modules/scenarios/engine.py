from __future__ import annotations

import hashlib
import math
import random
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.decimal_utils import round_to_tick, to_dec
from app.models.enums import GameStatus
from app.models.game import Game
from app.models.market import MarketPriceHistory, MarketReferencePrice
from app.models.scenario import MarketScenario, MarketTrajectoryPoint, ScenarioNewsSchedule
from app.models.stock import CompanyProfile, Stock

STEP_SEC = 5


def scenario_elapsed_seconds(game: Game, now: datetime) -> int:
    """Scenario clock excludes administrator pauses and runs through short settlement."""
    if game.trading_started_at is None:
        return 0
    current_phase = game.previous_active_phase if game.status == GameStatus.PAUSED.value else game.status
    if current_phase == GameStatus.SHORT_SETTLEMENT.value and game.settlement_started_at is not None:
        elapsed = game.trading_duration_sec + max(0.0, (now - game.settlement_started_at).total_seconds())
        pause_ms = int(game.settlement_pause_ms or 0)
        if game.status == GameStatus.PAUSED.value and game.paused_at is not None:
            pause_ms += max(0, int((now - game.paused_at).total_seconds() * 1000))
        return max(0, int(elapsed - pause_ms / 1000))
    elapsed = max(0.0, (now - game.trading_started_at).total_seconds())
    pause_ms = int(game.accumulated_pause_ms or 0)
    if game.status == GameStatus.PAUSED.value and game.paused_at is not None:
        pause_ms += max(0, int((now - game.paused_at).total_seconds() * 1000))
    return min(game.trading_duration_sec, max(0, int(elapsed - pause_ms / 1000)))


def _stable_seed(seed: int, key: str) -> int:
    return int.from_bytes(hashlib.sha256(f"{seed}:{key}".encode()).digest()[:8], "big")


def _regime_at(stock_cfg: dict[str, Any], elapsed_sec: int) -> dict[str, Any]:
    for regime in stock_cfg.get("regimes", []):
        if int(regime.get("start_sec", 0)) <= elapsed_sec < int(regime.get("end_sec", 2**31)):
            return regime
    return {"name": "BASE", "drift_multiplier": 1.0, "volatility_multiplier": 1.0}


def generate_price_trajectory(
    *,
    symbol: str,
    opening_price: Decimal,
    tick_size: Decimal,
    duration_sec: int,
    seed: int,
    definition: dict[str, Any],
    volatility_scale: Decimal = Decimal("1"),
    sentiment_scale: Decimal = Decimal("1"),
) -> list[dict[str, Any]]:
    """Generate a reproducible path once. Runtime playback reads stored points only."""
    stock_cfg = dict(definition.get("stocks", {}).get(symbol, {}))
    if not stock_cfg:
        raise ValueError(f"Scenario is missing stock parameters for {symbol}.")
    events = sorted(definition.get("events", []), key=lambda e: int(e.get("at_sec", 0)))
    events_by_time: dict[int, list[dict[str, Any]]] = {}
    for event in events:
        at = max(0, min(duration_sec, int(event.get("at_sec", 0))))
        events_by_time.setdefault((at // STEP_SEC) * STEP_SEC, []).append(event)

    own_rng = random.Random(_stable_seed(seed, f"stock:{symbol}"))
    common_rng = random.Random(_stable_seed(seed, "market-common"))
    sentiment = float(definition.get("market_sentiment", 0.0)) * float(sentiment_scale)
    mu_hour = float(stock_cfg.get("drift_pct_per_hour", 0.0)) / 100.0
    sigma_hour = max(0.0, float(stock_cfg.get("volatility_pct_per_hour", 1.0)) / 100.0) * float(volatility_scale)
    price = max(float(opening_price), float(tick_size))
    anchor = price
    prior_abs_return = 0.0
    points = [{"elapsed_sec": 0, "price": round_to_tick(Decimal(str(price)), tick_size), "regime": "OPEN", "event_ids": []}]
    n_steps = max(1, math.ceil(duration_sec / STEP_SEC))

    for index in range(1, n_steps + 1):
        elapsed = min(index * STEP_SEC, duration_sec)
        dt_h = (elapsed - (index - 1) * STEP_SEC) / 3600.0
        regime = _regime_at(stock_cfg, elapsed)
        drift_multiplier = float(regime.get("drift_multiplier", 1.0))
        vol_multiplier = float(regime.get("volatility_multiplier", 1.0))
        cluster_multiplier = 1.0 + min(2.0, prior_abs_return * 80.0)
        shared_return = common_rng.gauss(0.0, 0.00045 * math.sqrt(max(dt_h, 0.0)))
        idio = own_rng.gauss(0.0, sigma_hour * vol_multiplier * cluster_multiplier * math.sqrt(max(dt_h, 0.0)))
        reversion = -0.035 * math.log(max(price, 0.001) / anchor) * dt_h
        shock = (mu_hour * drift_multiplier + sentiment * 0.003) * dt_h + shared_return + idio + reversion
        event_keys: list[str] = []
        for event in events_by_time.get(elapsed, []):
            shock += float(event.get("price_shocks", {}).get(symbol, 0.0))
            event_keys.append(str(event.get("key", "event")))
        shock = max(-0.12, min(0.12, shock))
        prior_abs_return = abs(shock)
        price = max(float(tick_size), price * math.exp(shock))
        points.append({
            "elapsed_sec": elapsed,
            "price": max(tick_size, round_to_tick(Decimal(str(price)), tick_size)),
            "regime": str(regime.get("name", "BASE")),
            "event_ids": event_keys,
        })
    return points


def generate_pre_session_history(
    *, symbol: str, opening_price: Decimal, tick_size: Decimal, minutes: int,
    seed: int, definition: dict[str, Any], volatility_scale: Decimal = Decimal("1"),
) -> list[tuple[int, Decimal]]:
    """Build stock-specific pre-game history with a final point exactly at the open."""
    cfg = definition.get("stocks", {}).get(symbol, {})
    rng = random.Random(_stable_seed(seed, f"history:{symbol}"))
    n = max(2, minutes)
    sigma = max(0.0, float(cfg.get("volatility_pct_per_hour", 1.0)) / 100.0)
    mu = float(cfg.get("drift_pct_per_hour", 0.0)) / 100.0
    sentiment = float(definition.get("market_sentiment", 0.0))
    raw = [1.0]
    for _ in range(n - 1):
        ret = (mu + sentiment * 0.003) / 60.0 + rng.gauss(0.0, sigma * float(volatility_scale) / math.sqrt(60.0))
        raw.append(raw[-1] * math.exp(max(-0.08, min(0.08, ret))))
    normalizer = raw[-1]
    result: list[tuple[int, Decimal]] = []
    for i, val in enumerate(raw):
        px = round_to_tick(opening_price * Decimal(str(val / normalizer)), tick_size)
        result.append((i, max(tick_size, px)))
    result[-1] = (n - 1, opening_price)
    return result


async def ensure_default_scenarios(session: AsyncSession) -> None:
    """Seed data templates idempotently; administrator-authored versions remain untouched."""
    from app.modules.scenarios.catalog import starter_scenarios

    for item in starter_scenarios():
        found = (await session.execute(select(MarketScenario.id).where(
            MarketScenario.scenario_key == item["scenario_key"], MarketScenario.version == item["version"]
        ))).scalar_one_or_none()
        if found is None:
            session.add(MarketScenario(**item))
    await session.flush()


async def initialize_game_scenario(session: AsyncSession, *, game: Game, now: datetime) -> None:
    """Persist history, full reference trajectory, and the frozen scenario-news schedule."""
    if game.scenario_id is None:
        raise ValueError("A scenario must be selected before this game can start.")
    scenario = (await session.execute(select(MarketScenario).where(MarketScenario.id == game.scenario_id).with_for_update())).scalar_one_or_none()
    if scenario is None or scenario.status != "APPROVED":
        raise ValueError("Selected market scenario does not exist or is not approved.")
    if game.trajectory_generated_at is not None:
        return
    seed = int(game.scenario_seed if game.scenario_seed is not None else scenario.default_seed)
    game.scenario_seed = seed
    game.scenario_version = scenario.version
    game.market_history_minutes = scenario.history_minutes
    definition = scenario.definition or {}
    stocks = (await session.execute(select(Stock).where(Stock.game_id == game.id).order_by(Stock.symbol).with_for_update())).scalars().all()
    if len(stocks) != 5:
        raise ValueError("Scenario initialization requires all five configured equities.")

    for stock in stocks:
        cfg = definition.get("stocks", {}).get(stock.symbol)
        if cfg is None:
            raise ValueError(f"Selected scenario has no trajectory configuration for {stock.symbol}.")
        ref = (await session.execute(select(MarketReferencePrice).where(
            MarketReferencePrice.game_id == game.id, MarketReferencePrice.stock_id == stock.id
        ).with_for_update())).scalar_one()
        opening = to_dec(stock.opening_price)
        ref.fundamental_ref_price = opening
        ref.official_mtm_price = opening
        ref.last_traded_price = opening
        ref.best_bid = None
        ref.best_ask = None

        await session.execute(delete(MarketTrajectoryPoint).where(
            MarketTrajectoryPoint.game_id == game.id, MarketTrajectoryPoint.stock_id == stock.id
        ))
        path = generate_price_trajectory(
            symbol=stock.symbol, opening_price=opening, tick_size=stock.tick_size,
            duration_sec=game.trading_duration_sec + game.settlement_duration_sec, seed=seed, definition=definition,
            volatility_scale=to_dec(game.simulation_volatility_scale),
            sentiment_scale=to_dec(game.simulation_sentiment_scale),
        )
        session.add_all([MarketTrajectoryPoint(
            game_id=game.id, stock_id=stock.id, elapsed_sec=p["elapsed_sec"],
            reference_price=p["price"], volatility_regime=p["regime"], event_ids=p["event_ids"],
        ) for p in path])

        # Replace pre-game synthetic points once, before start, with the selected scenario's history.
        await session.execute(delete(MarketPriceHistory).where(
            MarketPriceHistory.game_id == game.id, MarketPriceHistory.stock_id == stock.id,
            MarketPriceHistory.is_pre_session.is_(True),
        ))
        history = generate_pre_session_history(
            symbol=stock.symbol, opening_price=opening, tick_size=stock.tick_size,
            minutes=scenario.history_minutes, seed=seed, definition=definition,
            volatility_scale=to_dec(game.simulation_volatility_scale),
        )
        first_bucket = now.replace(second=0, microsecond=0) - timedelta(minutes=scenario.history_minutes - 1)
        session.add_all([MarketPriceHistory(
            game_id=game.id, stock_id=stock.id, interval_sec=60,
            bucket_start=first_bucket + timedelta(minutes=i), open_price=px,
            high_price=px, low_price=px, close_price=px, ref_price_close=px,
            mtm_price_close=px, volume=0, trade_count=0, is_pre_session=True,
            event_markers=[],
        ) for i, px in history])

    await session.execute(delete(ScenarioNewsSchedule).where(ScenarioNewsSchedule.game_id == game.id))
    for event in definition.get("events", []):
        session.add(ScenarioNewsSchedule(
            game_id=game.id, scenario_id=scenario.id, event_key=str(event["key"]),
            scheduled_game_sec=int(event.get("at_sec", 0)), event_snapshot=dict(event),
        ))
    game.trajectory_generated_at = now
    await session.flush()


async def replay_reference_at(session: AsyncSession, *, game: Game, stock: Stock, elapsed_sec: int) -> Decimal | None:
    """Read the last persisted trajectory point at or before authoritative game time."""
    point = (await session.execute(select(MarketTrajectoryPoint.reference_price).where(
        MarketTrajectoryPoint.game_id == game.id,
        MarketTrajectoryPoint.stock_id == stock.id,
        MarketTrajectoryPoint.elapsed_sec <= max(0, elapsed_sec),
    ).order_by(MarketTrajectoryPoint.elapsed_sec.desc()).limit(1))).scalar_one_or_none()
    return to_dec(point) if point is not None else None
