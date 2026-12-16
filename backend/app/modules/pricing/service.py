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


def calculate_event_stock_impacts(*_args, **_kwargs):
    """REMOVED: there is no news engine, so there is no event to model.

    Kept as a tombstone so a stale caller fails loudly instead of quietly
    reintroducing headline-driven exposure, factor shocks or price impulses.
    """
    raise RuntimeError(
        "calculate_event_stock_impacts has been removed: this product is driven by "
        "administrator-uploaded CSV market data, not by simulated news events."
    )


async def apply_released_news_to_market(*_args, **_kwargs):
    """REMOVED: news no longer moves prices, and no longer exists to move them.

    A headline used to be a price shock with a permanent component and a decaying
    impulse. This product has no news engine: the forming replay candle owns the
    market mark. The function is
    kept only as a tombstone so a stale caller fails loudly.
    """
    raise RuntimeError(
        "apply_released_news_to_market has been removed: prices come from the "
        "replayed CSV tape, never from participant flow or a headline."
    )



#: Newest prints per instrument that the rolling-volatility window uses.
VOLATILITY_LOOKBACK = 25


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
    # The rolling-volatility window: the newest ``VOLATILITY_LOOKBACK`` prints per
    # instrument. It used to be fetched as the ENTIRE trade tape of the game and then
    # truncated in Python to 25 rows per instrument, so this statement's cost grew
    # with every trade of the session and the tick got slower the longer a game ran.
    # A row-numbered window asks the database for the 25 rows it actually uses.
    windowed = (
        select(
            Trade.stock_id.label("stock_id"),
            Trade.price.label("price"),
            func.row_number()
            .over(partition_by=Trade.stock_id, order_by=desc(Trade.trade_seq))
            .label("rn"),
        )
        .where(Trade.game_id == game.id)
        .subquery()
    )
    recent_rows = (
        await session.execute(
            select(windowed.c.stock_id, windowed.c.price)
            .where(windowed.c.rn <= VOLATILITY_LOOKBACK)
            .order_by(windowed.c.stock_id, desc(windowed.c.rn))
        )
    ).all()
    aggregates: dict[uuid.UUID, list] = {}
    for stock_id, notional, qty in window_rows:
        aggregates[stock_id] = [notional, qty, []]
    for stock_id, price in recent_rows:
        bucket = aggregates.setdefault(stock_id, [ZERO, 0, []])
        if len(bucket[2]) < VOLATILITY_LOOKBACK:  # rolling volatility window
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
    dataset_backed: bool | None = None,
    preserve_dealer_quote: bool = False,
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
    previous_dealer_quote = (ref_row.best_bid, ref_row.best_ask)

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
    cur_ref = (to_dec(ref_row.replay_price)
               if ref_row.replay_snapshot_version and ref_row.replay_price is not None
               else to_dec(ref_row.fundamental_ref_price))
    if (ref_row.replay_snapshot_version and quote_anchor is not None
            and to_dec(quote_anchor) != cur_ref):
        raise ValueError("Quote anchor differs from the published replay snapshot.")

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
    # ``dataset_backed`` may be supplied by the caller. The authoritative tick already
    # knows which instruments are dataset-driven -- it resolves the whole game once --
    # and this point read used to run twice per instrument per second regardless.
    # Passing it in removes two statements per instrument from the tick's budget
    # without changing a single decision here: ``None`` means "not known, go and ask".
    if dataset_backed is None:
        dataset_backed = await instrument_uses_market_data(session, game.id, stock.id)
    scenario_backed = game.scenario_id is not None and game.trajectory_generated_at is not None
    if preserve_dealer_quote and ref_row.replay_snapshot_version:
        # A trade does not advance replay. Keep the worker-published quote and
        # its original timestamp/provenance instead of invalidating it mid-tick.
        pass
    elif quote_anchor is not None or dataset_backed or scenario_backed:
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
    # Trades affect LTP and statistics, never the replay-based valuation mark.
    if ref_row.replay_snapshot_version:
        ref_row.official_mtm_price = cur_ref
    if (previous_dealer_quote != (ref_row.best_bid, ref_row.best_ask)
            or (ref_row.quote_replay_price is not None
                and ref_row.quote_replay_price != ref_row.official_mtm_price)):
        # A generic metrics refresh cannot assert replay-sequence provenance.
        ref_row.quote_published_at = None
        ref_row.quote_replay_sequence_no = None
        ref_row.quote_replay_snapshot_version = None
        ref_row.quote_replay_price = None
        ref_row.quote_fingerprint = None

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
        # ``updated_at`` was assigned again here. It is already set above, and the
        # duplicate assignment made SQLAlchemy emit a SECOND UPDATE for the row on the
        # next flush (one carrying every column, one carrying only this one). One
        # extra round trip per instrument per tick, for a value that had not changed.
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
