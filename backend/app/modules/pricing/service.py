import hashlib
import math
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
from app.modules.market_data.configure import instrument_uses_market_data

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


async def apply_stochastic_market_tick(*args, **kwargs) -> bool:  # pragma: no cover
    """REMOVED: the synthetic random-walk market tick.

    Kept only as a tombstone so any stale caller fails loudly instead of silently
    reintroducing random prices. The historical replay is now the single source of
    the reference price, and only executed participant flow moves the live price.
    """
    raise RuntimeError(
        "apply_stochastic_market_tick has been removed: the historical replay is the "
        "authoritative price source and participant fills drive the live price overlay "
        "(see app/modules/market_data/impact.py)."
    )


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
    """REMOVED: news no longer moves prices.

    A headline is context for the participant, never a price shock, a decay or a
    reversal. The historical replay owns the reference price and participant fills
    own the live overlay, so this returns the *current* prices unchanged and keeps
    the release record (headline, timestamp, mappings) purely for the audit trail.
    """
    stocks = (
        await session.execute(
            select(Stock).where(Stock.game_id == game.id).order_by(Stock.symbol)
        )
    ).scalars().all()
    # Read the CURRENT reference price through the same row objects the rest of the
    # request uses. Selecting only the column bypassed the identity map, so a
    # reference the worker had just rewritten from the tape could be reported at its
    # pre-rewrite value -- which made it look, in the audit trail, as though the
    # headline had moved the price.
    prices: dict[str, str] = {}
    for st in stocks:
        ref = (
            await session.execute(
                select(MarketReferencePrice).where(
                    MarketReferencePrice.game_id == game.id,
                    MarketReferencePrice.stock_id == st.id,
                )
            )
        ).scalar_one()
        prices[st.symbol] = str(to_dec(ref.fundamental_ref_price))
    return dict(prices), dict(prices)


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
    sync_history: bool = False,
    trade_aggregates: dict[uuid.UUID, tuple] | None = None,
) -> MarketReferencePrice:
    """
    Update Best Bid/Ask, Trailing Window VWAP, Realized Volatility and the Official
    MTM Price of one stock.

    ``sync_history`` is OFF by default. It used to be on, which meant every order
    fill re-read and locked two ``market_price_history`` rows per instrument inside
    the order's own transaction -- 15 seconds' worth of contention on two rows, and
    the largest single source of lock waits in a session. The legacy 5 s / 60 s
    series is a chart artefact of the pre-replay design; the 10 s candle tape is the
    chart now, and the authoritative tick already maintains this series once per
    bucket (``workers/runtime.py``). Nothing needs it on the fill path.

    Callers that genuinely want it can still pass ``sync_history=True``.
    """
    ts = now or datetime.now(timezone.utc)

    # ------------------------------------------------------------------
    # The reference price only ever comes from replaying the historical data.
    #
    # The legacy branches that used to run here -- the permanent log-shift plus
    # decaying news impulses, and the scenario trajectory replay -- are gone from
    # the price path. News is context, not a shock; the dataset is the tape.
    #
    # ``fundamental_ref_price`` is therefore *not* written here. The replay
    # engine owns it (see the market-data worker), and this function only derives
    # book/valuation metrics from it.
    # ------------------------------------------------------------------
    ref_row.transient_impulses = []
    cur_ref = to_dec(ref_row.fundamental_ref_price)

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

    # Quote publication.
    #
    # Three ways an instrument can be quoted, in priority order:
    #
    #   1. an explicit ``quote_anchor`` -- the tape price is already known, so the
    #      quote surrounds exactly the number on the chart;
    #   2. a CSV dataset is mapped to the instrument -- the dealer quotes around the
    #      reference price the replay engine published from the file;
    #   3. neither -- a legacy scenario game, quoted from its approved scenario.
    #
    # A CSV-backed session with no scenario used to fall through to branch 3 and
    # then to the bare player-order book, which in a one-seat game is empty: no
    # bid, no ask, and every market order cancelled. Branch 2 is what makes a
    # dataset-mapped tournament tradable without a synthetic scenario.
    dataset_backed = await instrument_uses_market_data(session, game.id, stock.id)
    scenario_backed = game.scenario_id is not None and game.trajectory_generated_at is not None
    if quote_anchor is not None or dataset_backed or scenario_backed:
        scenario = await _scenario_row(session, game.scenario_id)
        market_cfg = (scenario.definition or {}).get("initial_market_conditions", {}) if scenario else {}
        spread_bps = Decimal(
            str(
                market_cfg.get(
                    "baseline_spread_bps",
                    getattr(stock, "dealer_spread_bps", None) or 12,
                )
            )
        )
        anchor = to_dec(quote_anchor) if quote_anchor is not None else cur_ref
        half_spread = anchor * spread_bps / Decimal("20000")
        bid = round_to_tick(max(to_dec(stock.tick_size), anchor - half_spread), stock.tick_size)
        ask = round_to_tick(anchor + half_spread, stock.tick_size)
        if ask <= bid:
            ask = bid + to_dec(stock.tick_size)
        ref_row.best_bid = bid
        ref_row.best_ask = ask
    elif not scenario_backed and ref_row.fundamental_ref_price:
        # A non-market-data game with no scenario (an archived game, or a unit-test
        # fixture) is still an instrument somebody may want to trade. Quote it from
        # its own reference price at the default spread instead of leaving it with
        # no bid and no ask at all: a quote-less instrument makes every order look
        # like a liquidity failure, which is not the defect, and it hid the real one.
        anchor = cur_ref
        half_spread = anchor * Decimal("12") / Decimal("20000")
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
