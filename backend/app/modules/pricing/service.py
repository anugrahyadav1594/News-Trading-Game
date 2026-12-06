import hashlib
import math
import random
import uuid
from typing import Any
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from sqlalchemy import desc, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.decimal_utils import HUNDRED, ONE, ZERO, round_to_tick, to_dec
from app.models.enums import OrderSide, OrderStatus
from app.models.game import Game
from app.models.market import MarketPriceHistory, MarketReferencePrice
from app.models.news import EventImpactMapping, NewsEvent
from app.models.scenario import MarketScenario
from app.modules.scenarios.engine import replay_reference_at, scenario_elapsed_seconds
from app.models.order import Order, Trade
from app.models.stock import CompanyProfile, Stock

MAX_CUMULATIVE_LOG_SHIFT = Decimal("0.850000")  # Caps extreme single-game price range (~[₹427, ₹2,340])


def _floor_bucket(ts: datetime, interval_sec: int) -> datetime:
    epoch = int(ts.timestamp())
    floored = (epoch // interval_sec) * interval_sec
    return datetime.fromtimestamp(floored, tz=timezone.utc)


def compute_current_ref_price(
    *,
    opening_price: Decimal,
    tick_size: Decimal,
    permanent_log_shift: Decimal,
    transient_impulses: list[dict],
    now: datetime,
) -> tuple[Decimal, list[dict], Decimal]:
    """
    Evaluate P_ref(t) = round_tick(P_0 * exp(X(t))) from permanent log shift
    plus decaying transient impulses, pruning negligible decayed terms.
    Returns (ref_price, active_transients, active_abs_impulse_300s).
    """
    total_log = float(permanent_log_shift)
    active_list: list[dict] = []
    rolling_abs_recent = 0.0

    for item in transient_impulses:
        released_ts = datetime.fromisoformat(item["released_at"])
        dt_sec = max(0.0, (now - released_ts).total_seconds())
        half_life = max(10.0, float(item.get("duration_sec", 300)))
        amp = float(item["transient_log"])
        full_applied = float(item.get("applied_log", amp))
        decayed = amp * math.exp(-math.log(2.0) * dt_sec / half_life)
        if abs(decayed) > 1e-5 or dt_sec <= 300.0:
            total_log += decayed
            active_list.append(item)
        if dt_sec <= 300.0:
            rolling_abs_recent += abs(full_applied)

    max_bound = float(MAX_CUMULATIVE_LOG_SHIFT)
    clamped_log = max(-max_bound, min(max_bound, total_log))
    raw_px = Decimal(str(float(opening_price) * math.exp(clamped_log)))
    ref_px = round_to_tick(raw_px, tick_size)
    return ref_px, active_list, Decimal(str(round(rolling_abs_recent, 6)))


def calculate_event_stock_impacts(
    *,
    game: Game,
    stocks_with_profiles: list[tuple[Stock, CompanyProfile]],
    event: NewsEvent,
) -> list[dict]:
    """
    Deterministically compute direct, indirect, and sector/macro factor exposure
    and raw log-return impulses for all 5 stocks (Section 6.2 & Section 8).
    """
    gamma_max = float(game.max_single_event_log_move)
    severity = float(event.severity)
    credibility = float(event.credibility)
    surprise = float(event.surprise_factor)

    direct_map = {k: float(v) for k, v in (event.direct_weights or {}).items()}
    indirect_map = {k: float(v) for k, v in (event.indirect_weights or {}).items()}
    factor_shocks = {k: float(v) for k, v in (event.factor_shocks or {}).items()}

    results: list[dict] = []
    for stock, profile in stocks_with_profiles:
        d_w = direct_map.get(stock.symbol, 0.0)
        u_w = indirect_map.get(stock.symbol, 0.0)
        exposures = profile.factor_exposures or {}

        macro_dot = 0.0
        for factor_key, shock_val in factor_shocks.items():
            beta = float(exposures.get(factor_key, 0.0))
            macro_dot += beta * shock_val
        macro_dot = max(-1.25, min(1.25, macro_dot))

        combined = (1.0 * d_w) + (0.55 * u_w) + (0.65 * macro_dot)
        combined = max(-1.5, min(1.5, combined))

        raw_log = gamma_max * combined * severity * credibility * surprise
        est_pct = (math.exp(raw_log) - 1.0) * 100.0

        results.append(
            {
                "stock_id": stock.id,
                "symbol": stock.symbol,
                "direct_exposure": Decimal(str(round(d_w, 4))),
                "indirect_exposure": Decimal(str(round(u_w, 4))),
                "macro_sensitivity": Decimal(str(round(macro_dot, 4))),
                "combined_exposure": Decimal(str(round(combined, 4))),
                "raw_log_impulse": Decimal(str(round(raw_log, 6))),
                "estimated_pct_delta": Decimal(str(round(est_pct, 4))),
            }
        )
    return results


async def apply_stochastic_market_tick(
    session: AsyncSession,
    *,
    game: Game,
    stock: Stock,
    ref_row: MarketReferencePrice,
    now: datetime,
    profile_row: CompanyProfile | None = None,
    defer_metrics: bool = False,
    skip_internal_metrics: bool = False,
) -> bool:
    """Apply one deterministic, stock-specific simulated reference-price tick.

    The hash-seeded five-second factor draw makes retries/replays deterministic;
    a persisted bucket cursor prevents duplicate application after reconnect/restart.
    This only moves the reference/official mark, never the last-traded price.
    """
    bucket = _floor_bucket(now, 5)
    # A market-data game publishes its tape from the workbook candles: the hidden
    # reference trajectory must never move the mark or the quotes, otherwise a fill
    # could print at a price that is not on the chart.
    from app.modules.market_data.configure import instrument_uses_market_data

    if not await instrument_uses_market_data(session, game.id, stock.id):
        if ref_row.last_simulation_bucket is not None and ref_row.last_simulation_bucket >= bucket:
            return False
        if game.scenario_id is not None and game.trajectory_generated_at is not None:
            previous = to_dec(ref_row.fundamental_ref_price)
            elapsed = scenario_elapsed_seconds(game, now)
            trajectory_price = await replay_reference_at(
                session, game=game, stock=stock, elapsed_sec=elapsed
            )
            if trajectory_price is None:
                return False
            ref_row.fundamental_ref_price = trajectory_price
            ref_row.official_mtm_price = trajectory_price
            ref_row.last_simulation_bucket = bucket
            if not defer_metrics and not skip_internal_metrics:
                await recompute_stock_market_metrics(
                    session, game=game, stock=stock, ref_row=ref_row, now=now
                )
            return trajectory_price != previous
    profile = profile_row or (await session.execute(
        select(CompanyProfile).where(CompanyProfile.stock_id == stock.id)
    )).scalar_one_or_none()
    if profile is None:
        return False

    market_seed = int.from_bytes(
        hashlib.sha256(f"{game.id}:market:{int(bucket.timestamp())}".encode()).digest()[:8], "big"
    )
    market_rng = random.Random(market_seed)
    stock_seed = int.from_bytes(
        hashlib.sha256(f"{game.id}:{stock.symbol}:{int(bucket.timestamp())}".encode()).digest()[:8], "big"
    )
    stock_rng = random.Random(stock_seed)
    exposures = profile.factor_exposures or {}
    factor_keys = (
        "fii_inflows", "interest_rate_hike", "usd_inr_depreciation",
        "geopolitical_supply_shock", "domestic_capex_policy", "retail_consumer_demand",
        "global_it_spending", "crude_oil_spike", "auto_demand", "pharma_export_demand",
    )
    shared_factor_shocks = {
        key: market_rng.gauss(0.0, 0.00010 * float(game.simulation_sentiment_scale))
        for key in factor_keys
    }
    factor_impulse = sum(
        float(exposures.get(key, 0.0)) * shock for key, shock in shared_factor_shocks.items()
    )
    market_sentiment = market_rng.gauss(0.0, 0.00018 * float(game.simulation_sentiment_scale))
    volatility = max(0.005, float(profile.base_volatility))
    idiosyncratic = stock_rng.gauss(
        0.0, volatility * float(game.simulation_volatility_scale) * math.sqrt(5.0 / 3600.0)
    )
    current = max(float(ref_row.fundamental_ref_price), 0.05)
    opening = max(float(stock.opening_price), 0.05)
    mean_reversion = -0.000015 * math.log(current / opening)

    # Small pressure from actual, recently executed peer trades only.
    recent = (await session.execute(
        select(Trade.aggressor_side, Trade.quantity).where(
            Trade.game_id == game.id,
            Trade.stock_id == stock.id,
            Trade.executed_at >= now - timedelta(seconds=5),
        )
    )).all()
    signed_volume = sum(int(qty) * (1 if side == "BUY" else -1) for side, qty in recent)
    total_volume = sum(int(qty) for _, qty in recent)
    trade_pressure = 0.00045 * signed_volume / total_volume if total_volume else 0.0

    simulated_return = max(-0.0035, min(0.0035,
        idiosyncratic + market_sentiment + factor_impulse + mean_reversion + trade_pressure
    ))
    ref_row.permanent_log_shift = Decimal(str(round(
        max(-0.85, min(0.85, float(ref_row.permanent_log_shift) + math.log1p(simulated_return))), 6
    )))
    ref_row.last_simulation_bucket = bucket
    if not defer_metrics and not skip_internal_metrics:
        await recompute_stock_market_metrics(
            session, game=game, stock=stock, ref_row=ref_row, now=now
        )
    return True


async def sync_price_history(
    session: AsyncSession,
    *,
    game: Game,
    stock: Stock,
    ref_row: MarketReferencePrice,
    now: datetime,
    price: Decimal | None = None,
    quantity: int = 0,
) -> None:
    """Maintain the legacy 5 s / 60 s OHLCV series for one instrument.

    Called once per 5-second bucket by the authoritative loop instead of on every
    tick, so the series keeps advancing while the tick stays cheap.
    """
    for interval_sec in (5, 60):
        ts = now
        b_start = _floor_bucket(ts, interval_sec)
        candle_px = price if price is not None else ref_row.last_traded_price
        candle = (
            await session.execute(
                select(MarketPriceHistory)
                .where(
                    MarketPriceHistory.game_id == game.id,
                    MarketPriceHistory.stock_id == stock.id,
                    MarketPriceHistory.interval_sec == interval_sec,
                    MarketPriceHistory.bucket_start == b_start,
                )
                .with_for_update()
            )
        ).scalar_one_or_none()
        if candle is None:
            session.add(
                MarketPriceHistory(
                    game_id=game.id,
                    stock_id=stock.id,
                    interval_sec=interval_sec,
                    bucket_start=b_start,
                    open_price=candle_px,
                    high_price=candle_px,
                    low_price=candle_px,
                    close_price=candle_px,
                    ref_price_close=ref_row.fundamental_ref_price,
                    mtm_price_close=ref_row.official_mtm_price,
                    volume=quantity,
                    trade_count=1 if quantity else 0,
                )
            )
        else:
            if quantity:
                if candle.trade_count == 0:
                    candle.open_price = candle_px
                    candle.high_price = candle_px
                    candle.low_price = candle_px
                else:
                    if candle_px > candle.high_price:
                        candle.high_price = candle_px
                    if candle_px < candle.low_price:
                        candle.low_price = candle_px
                candle.close_price = candle_px
                candle.volume += quantity
                candle.trade_count += 1
            candle.ref_price_close = ref_row.fundamental_ref_price
            candle.mtm_price_close = ref_row.official_mtm_price
    await session.flush()


async def apply_released_news_to_market(
    session: AsyncSession,
    *,
    game: Game,
    event: NewsEvent,
    now: datetime,
) -> tuple[dict[str, str], dict[str, str]]:
    """
    Apply a newly released NewsEvent to all 5 stocks' MarketReferencePrice rows:
      - Accounts for multi-stage event chains (incremental surprise only)
      - Accounts for event reversals / denials
      - Applies overlapping-event saturation dampening
      - Updates Official MTM & candle records
    Returns (pre_release_ref_prices, post_release_ref_prices).
    """
    stocks = (
        await session.execute(select(Stock).where(Stock.game_id == game.id).order_by(Stock.symbol))
    ).scalars().all()
    mappings = {
        m.stock_id: m
        for m in (
            await session.execute(
                select(EventImpactMapping).where(EventImpactMapping.news_event_id == event.id)
            )
        ).scalars().all()
    }

    pre_prices: dict[str, str] = {}
    post_prices: dict[str, str] = {}
    eta = float(game.overlap_dampening_eta)
    perm_frac = float(event.permanent_fraction)

    for st in stocks:
        ref_row = (
            await session.execute(
                select(MarketReferencePrice)
                .where(MarketReferencePrice.game_id == game.id, MarketReferencePrice.stock_id == st.id)
                .with_for_update()
            )
        ).scalar_one()

        cur_ref, active_trans, recent_abs = compute_current_ref_price(
            opening_price=st.opening_price,
            tick_size=st.tick_size,
            permanent_log_shift=ref_row.permanent_log_shift,
            transient_impulses=list(ref_row.transient_impulses or []),
            now=now,
        )
        pre_prices[st.symbol] = str(cur_ref)

        mapping = mappings.get(st.id)
        raw_r = float(mapping.raw_log_impulse) if mapping else 0.0

        chain_priced = dict(ref_row.chain_priced_impulses or {})
        event_applied = dict(ref_row.event_applied_impulses or {})

        # 1. Event Reversal / Denial handling
        if event.reverses_event_id is not None:
            target_key = str(event.reverses_event_id)
            prev_applied = float(event_applied.get(target_key, 0.0))
            rev_ratio = float(event.reversal_ratio) if float(event.reversal_ratio) > 0 else 1.0
            delta_r = -rev_ratio * prev_applied
        # 2. Multi-stage chain incremental pricing
        elif event.chain_id is not None:
            chain_key = str(event.chain_id)
            already_priced = float(chain_priced.get(chain_key, 0.0))
            # If same sign and larger conviction, apply only unpriced delta; if conflicting/opposite, apply shift
            if already_priced * raw_r > 0 and abs(raw_r) >= abs(already_priced):
                delta_r = raw_r - already_priced
                chain_priced[chain_key] = round(raw_r, 6)
            else:
                delta_r = raw_r
                chain_priced[chain_key] = round(already_priced + raw_r, 6)
        else:
            delta_r = raw_r

        # 3. Overlapping-event saturation dampener (skipped for explicit reversals so reversals restore cleanly)
        if event.reverses_event_id is not None:
            damped_x = delta_r
        else:
            damped_x = delta_r / (1.0 + eta * float(recent_abs))

        perm_delta = damped_x * perm_frac
        trans_delta = damped_x * (1.0 - perm_frac)

        new_perm = float(ref_row.permanent_log_shift) + perm_delta
        max_bound = float(MAX_CUMULATIVE_LOG_SHIFT)
        new_perm = max(-max_bound, min(max_bound, new_perm))

        if abs(damped_x) > 1e-6:
            active_trans.append(
                {
                    "event_id": str(event.id),
                    "released_at": now.isoformat(),
                    "duration_sec": int(event.expected_duration_sec),
                    "transient_log": round(trans_delta, 6),
                    "applied_log": round(damped_x, 6),
                }
            )
            event_applied[str(event.id)] = round(damped_x, 6)

        ref_row.permanent_log_shift = Decimal(str(round(new_perm, 6)))
        ref_row.transient_impulses = active_trans
        ref_row.chain_priced_impulses = chain_priced
        ref_row.event_applied_impulses = event_applied

        if mapping is not None:
            mapping.applied_log_impulse = Decimal(str(round(damped_x, 6)))
            mapping.estimated_pct_delta = Decimal(str(round((math.exp(damped_x) - 1.0) * 100.0, 4)))

        await recompute_stock_market_metrics(session, game=game, stock=st, ref_row=ref_row, now=now)
        if mapping is not None and abs(damped_x) > 1e-6:
            for interval_sec in (5, 60):
                candle = (await session.execute(
                    select(MarketPriceHistory).where(
                        MarketPriceHistory.game_id == game.id,
                        MarketPriceHistory.stock_id == st.id,
                        MarketPriceHistory.interval_sec == interval_sec,
                        MarketPriceHistory.bucket_start == _floor_bucket(now, interval_sec),
                    ).with_for_update()
                )).scalar_one_or_none()
                if candle is not None:
                    markers = list(candle.event_markers or [])
                    if not any(marker.get("event_id") == str(event.id) for marker in markers):
                        markers.append({
                            "event_id": str(event.id), "time": int(candle.bucket_start.timestamp()),
                            "headline": event.headline, "news_type": event.news_type,
                            "symbol": st.symbol,
                        })
                    candle.event_markers = markers
        post_prices[st.symbol] = str(ref_row.fundamental_ref_price)

    await session.flush()
    return pre_prices, post_prices


async def load_trade_aggregates(
    session: AsyncSession, *, game: Game, window_sec: int
) -> dict[uuid.UUID, tuple]:
    """One pass over the recent trade tape, keyed by instrument.

    Returns ``{stock_id: (window_notional, window_quantity, [recent prices])}``.
    Two statements for every instrument instead of three per instrument; called
    once per tick by the authoritative loop.
    """
    win_start = datetime.now(timezone.utc) - timedelta(seconds=int(window_sec))
    window_rows = (
        await session.execute(
            select(
                Trade.stock_id,
                func.coalesce(func.sum(Trade.notional_value), ZERO),
                func.coalesce(func.sum(Trade.quantity), 0),
            )
            .where(Trade.game_id == game.id, Trade.executed_at >= win_start)
            .group_by(Trade.stock_id)
        )
    ).all()
    recent_rows = (
        await session.execute(
            select(Trade.stock_id, Trade.price)
            .where(Trade.game_id == game.id)
            .order_by(Trade.stock_id, desc(Trade.trade_seq))
        )
    ).all()
    aggregates: dict[uuid.UUID, list] = {}
    for stock_id, notional, qty in window_rows:
        aggregates[stock_id] = [notional, qty, []]
    for stock_id, price in recent_rows:
        bucket = aggregates.setdefault(stock_id, [ZERO, 0, []])
        if len(bucket[2]) < 25:  # rolling volatility window
            bucket[2].append(price)
    return {key: (value[0], value[1], value[2]) for key, value in aggregates.items()}


_SCENARIO_CACHE: dict[str, Any] = {}


async def _scenario_row(session: AsyncSession, scenario_id) -> MarketScenario | None:
    """Scenario definitions are immutable, so their rows are cached per id.

    The pricing engine read the same definition row twice per instrument per
    second; it is a handful of kilobytes of JSON that never changes.
    """
    if scenario_id is None:
        return None
    key = str(scenario_id)
    cached = _SCENARIO_CACHE.get(key)
    if cached is not None:
        return cached
    row = (
        await session.execute(select(MarketScenario).where(MarketScenario.id == scenario_id))
    ).scalar_one_or_none()
    if row is not None:
        session.expunge(row)  # keep the cache detached from any session
        _SCENARIO_CACHE[key] = row
    return row


def invalidate_scenario_cache() -> None:
    _SCENARIO_CACHE.clear()


async def recompute_stock_market_metrics(
    session: AsyncSession,
    *,
    game: Game,
    stock: Stock,
    ref_row: MarketReferencePrice,
    now: datetime | None = None,
    latest_trade_price: Decimal | None = None,
    latest_trade_qty: int = 0,
    quote_anchor: Decimal | None = None,
    sync_history: bool = True,
    trade_aggregates: dict[uuid.UUID, tuple] | None = None,
) -> MarketReferencePrice:
    """
    Update Fundamental Reference Price, Best Bid/Ask, Trailing Window VWAP,
    Realized Volatility, Official MTM Price, and 5s/60s Candles for a stock.
    """
    ts = now or datetime.now(timezone.utc)

    if game.scenario_id is not None and game.trajectory_generated_at is not None:
        elapsed = scenario_elapsed_seconds(game, ts)
        scenario_px = await replay_reference_at(session, game=game, stock=stock, elapsed_sec=elapsed)
        cur_ref = scenario_px if scenario_px is not None else to_dec(ref_row.fundamental_ref_price)
        ref_row.transient_impulses = []
    else:
        cur_ref, active_trans, _ = compute_current_ref_price(
            opening_price=stock.opening_price,
            tick_size=stock.tick_size,
            permanent_log_shift=ref_row.permanent_log_shift,
            transient_impulses=list(ref_row.transient_impulses or []),
            now=ts,
        )
        ref_row.transient_impulses = active_trans
    ref_row.fundamental_ref_price = cur_ref

    if latest_trade_price is not None and latest_trade_qty > 0:
        px = to_dec(latest_trade_price)
        ref_row.last_traded_price = px
        ref_row.has_trades = True
        ref_row.total_volume += latest_trade_qty
        ref_row.total_notional = to_dec(ref_row.total_notional + (px * Decimal(latest_trade_qty)))
        if px > ref_row.day_high:
            ref_row.day_high = px
        if px < ref_row.day_low:
            ref_row.day_low = px

    # Scenario games publish infinite simulated quote depth at a deterministic
    # spread. Player order flow never changes reference or quotes. ``quote_anchor``
    # lets the caller quote around the price currently printed on the chart, so a
    # fill price can never disagree with the candle the player is watching.
    if (
        quote_anchor is not None
        or (game.scenario_id is not None and game.trajectory_generated_at is not None)
    ):
        scenario = await _scenario_row(session, game.scenario_id)
        market_cfg = (scenario.definition or {}).get("initial_market_conditions", {}) if scenario else {}
        spread_bps = Decimal(str(market_cfg.get("baseline_spread_bps", 12)))
        anchor = to_dec(quote_anchor) if quote_anchor is not None else cur_ref
        half_spread = anchor * spread_bps / Decimal("20000")
        bid = round_to_tick(max(to_dec(stock.tick_size), anchor - half_spread), stock.tick_size)
        ask = round_to_tick(anchor + half_spread, stock.tick_size)
        if ask <= bid:
            ask = bid + to_dec(stock.tick_size)
        ref_row.best_bid = bid
        ref_row.best_ask = ask
    else:
        best_bid = (
            await session.execute(
                select(func.max(Order.limit_price)).where(
                    Order.game_id == game.id,
                    Order.stock_id == stock.id,
                    Order.side == OrderSide.BUY.value,
                    Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value]),
                )
            )
        ).scalar_one_or_none()
        best_ask = (
            await session.execute(
                select(func.min(Order.limit_price)).where(
                    Order.game_id == game.id,
                    Order.stock_id == stock.id,
                    Order.side == OrderSide.SELL.value,
                    Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value]),
                )
            )
        ).scalar_one_or_none()
        ref_row.best_bid = to_dec(best_bid) if best_bid is not None else None
        ref_row.best_ask = to_dec(best_ask) if best_ask is not None else None

    # Trade-derived fields (trailing VWAP, realised volatility) come from one
    # pre-aggregated row instead of three separate queries per instrument per
    # second. ``load_trade_aggregates`` fills this once for the whole tick.
    agg = (trade_aggregates or {}).get(stock.id)

    # Trailing window VWAP & Official MTM Price (Section 6.3)
    win_start = ts - timedelta(seconds=int(game.settlement_vwap_window_sec))
    if agg is not None:
        win_notional = to_dec(agg[0])
        win_vol = int(agg[1])
    else:
        vwap_row = (
            await session.execute(
                select(
                    func.coalesce(func.sum(Trade.notional_value), ZERO),
                    func.coalesce(func.sum(Trade.quantity), 0),
                ).where(
                    Trade.game_id == game.id,
                    Trade.stock_id == stock.id,
                    Trade.executed_at >= win_start,
                )
            )
        ).one()
        win_notional = to_dec(vwap_row[0])
        win_vol = int(vwap_row[1])

    if win_vol > 0:
        ref_row.rolling_vwap = to_dec(win_notional / Decimal(win_vol))
    else:
        ref_row.rolling_vwap = None
    # Official marks on new scenario games are exactly the scenario trajectory.
    # Trade prices and volume are reported separately and cannot affect valuation.
    if quote_anchor is not None:
        # An explicit tape anchor always wins: the mark is the candle price.
        ref_row.official_mtm_price = to_dec(quote_anchor)
    elif game.scenario_id is not None and game.trajectory_generated_at is not None:
        # The official mark is the price on the tape (the candle price), so the
        # portfolio valuation, the chart and the quotes all agree.
        ref_row.official_mtm_price = to_dec(quote_anchor) if quote_anchor is not None else cur_ref
    elif win_vol > 0:
        vwap_px = to_dec(win_notional / Decimal(win_vol))
        collar = to_dec(game.settlement_collar_pct)
        lower_bound = to_dec(cur_ref * (ONE - collar))
        upper_bound = to_dec(cur_ref * (ONE + collar))
        clamped_mkt = max(lower_bound, min(upper_bound, vwap_px))
        pivot = max(1, int(game.settlement_liquidity_pivot_shares))
        lam = Decimal(win_vol) / Decimal(win_vol + pivot)
        raw_mtm = (lam * clamped_mkt) + ((ONE - lam) * cur_ref)
        ref_row.official_mtm_price = round_to_tick(raw_mtm, stock.tick_size)
    else:
        ref_row.official_mtm_price = cur_ref

    # Rolling Realized Volatility across last 25 trades
    if agg is not None:
        recent_prices = list(agg[2])
    else:
        recent_prices = (
            await session.execute(
                select(Trade.price)
                .where(Trade.game_id == game.id, Trade.stock_id == stock.id)
                .order_by(desc(Trade.trade_seq))
                .limit(25)
            )
        ).scalars().all()
    if len(recent_prices) >= 3:
        ordered = [float(p) for p in reversed(recent_prices)]
        log_rets = [math.log(ordered[i] / ordered[i - 1]) for i in range(1, len(ordered)) if ordered[i - 1] > 0]
        if len(log_rets) >= 2:
            mean_r = sum(log_rets) / len(log_rets)
            var_r = sum((r - mean_r) ** 2 for r in log_rets) / (len(log_rets) - 1)
            vol_pct = math.sqrt(var_r) * 100.0
            ref_row.realized_volatility_pct = Decimal(str(round(vol_pct, 4)))

    ref_row.updated_at = ts

    # Upsert 5s and 60s OHLCV + Reference + MTM candles.
    #
    # The authoritative one-second tick skips this (``sync_history=False``) and
    # flushes the same series once per 5 s bucket through ``sync_price_history``:
    # the chart is drawn from the 10 s candle tape, and these two rows per
    # instrument were 10 of the ~130 statements a tick issued.
    if not sync_history:
        ref_row.updated_at = ts
        return ref_row
    candle_px = to_dec(latest_trade_price) if latest_trade_price is not None else ref_row.last_traded_price
    for interval_sec in (5, 60):
        b_start = _floor_bucket(ts, interval_sec)
        candle = (
            await session.execute(
                select(MarketPriceHistory)
                .where(
                    MarketPriceHistory.game_id == game.id,
                    MarketPriceHistory.stock_id == stock.id,
                    MarketPriceHistory.interval_sec == interval_sec,
                    MarketPriceHistory.bucket_start == b_start,
                )
                .with_for_update()
            )
        ).scalar_one_or_none()
        if candle is None:
            session.add(
                MarketPriceHistory(
                    game_id=game.id,
                    stock_id=stock.id,
                    interval_sec=interval_sec,
                    bucket_start=b_start,
                    open_price=candle_px,
                    high_price=candle_px,
                    low_price=candle_px,
                    close_price=candle_px,
                    ref_price_close=ref_row.fundamental_ref_price,
                    mtm_price_close=ref_row.official_mtm_price,
                    volume=latest_trade_qty,
                    trade_count=1 if latest_trade_qty > 0 else 0,
                )
            )
        else:
            if latest_trade_qty > 0:
                if candle.trade_count == 0:
                    candle.open_price = candle_px
                    candle.high_price = candle_px
                    candle.low_price = candle_px
                else:
                    if candle_px > candle.high_price:
                        candle.high_price = candle_px
                    if candle_px < candle.low_price:
                        candle.low_price = candle_px
                candle.close_price = candle_px
                candle.volume += latest_trade_qty
                candle.trade_count += 1
            candle.ref_price_close = ref_row.fundamental_ref_price
            candle.mtm_price_close = ref_row.official_mtm_price

    await session.flush()
    return ref_row
