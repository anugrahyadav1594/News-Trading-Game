"""Authoritative 10-second OHLC candle playback.

Timeline model
--------------
Every instrument has one continuous candle timeline for the whole game:

``candle_index = floor(market_elapsed_seconds / 10)``

* ``candle_index < 0`` does not exist; candle 0 always starts at market open.
* For the dataset-backed stock, ``historical_record_count`` source rows are shown
  as **fully formed** candles *before* live playback starts (``sequence_no`` 1..N).
  Because the historical candles and the live candles share the same chart clock
  (``sequence_no = candle_index + 1`` for the mapped stock), the last historical
  candle sits immediately to the left of live candle 0 with no gap: the close of
  historical record *N* is the price at which live playback begins.
* Live candle ``i`` is source record ``N + i + 1``. The source OHLC is persisted
  once, so no candle is skipped, duplicated or regenerated, and every process and
  every reconnect reads identical values.

The provisional (forming) candle is never stored as the candle's real OHLC:
the source OHLC lives in ``source_*`` columns and the visible evolving values are
recomputed deterministically from the authoritative clock. That makes playback
idempotent even if the worker restarts mid-candle.
"""

from __future__ import annotations

import asyncio
import logging
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.locks import acquire_stock_matching_lock
from app.core.decimal_utils import to_dec
from app.models.game import Game
from app.models.market import (
    GameStockMarketData,
    MarketCandle,
    MarketDataRecord,
    MarketPriceHistory,
    MarketReferencePrice,
)
from app.models.stock import CompanyProfile, Stock
from app.modules.market_data.impact import (
    DEFAULT_IMPACT_ALPHA,
    FlowFill,
    ImpactQuote,
    clamp_alpha,
    compute_live_price,
    reference_flow_quantity,
)
from app.modules.market_data.ohlc import (
    CANDLE_INTERVAL_SEC,
    CANDLE_UPDATE_SEC,
    Ohlc,
    SyntheticProfile,
    formation_ohlc,
    formation_volume,
    stable_unit,
)
from app.modules.market_data.replay import replay_state
from app.modules.scenarios.engine import scenario_elapsed_seconds

logger = logging.getLogger(__name__)

# Private chart coordinate origin (2000-01-01). Chart times are synthetic record
# ordinals, never calendar dates; the UI formats them as "REC <n>".
CHART_EPOCH = 946684800

DEFAULT_HISTORICAL_RECORDS = 80
DEFAULT_VOLUME = 120_000
MAX_CATCHUP_CANDLES = 3_000
# How many finalised live candles the tick window pre-loads; older gaps fall back
# to a point read, so this only bounds the common case.
CANDLE_LOOKBACK = 240
# Source rows of the live playback window pre-loaded with the instrument context.
# 398 live rows is the largest supported session (see the import bounds); the cap
# only stops a pathological dataset from bloating the context cache.
SOURCE_PREFETCH_ROWS = 1200


# ---------------------------------------------------------------------------
# Clock helpers
# ---------------------------------------------------------------------------


def market_elapsed_seconds(game: Game, now: datetime) -> int:
    """Authoritative simulated market clock for candle playback."""
    if game.trading_started_at is None:
        return 0
    return max(0, scenario_elapsed_seconds(game, now))


def candle_index_for(elapsed_sec: int) -> int:
    return max(0, elapsed_sec // CANDLE_INTERVAL_SEC)


def formation_elapsed_sec(elapsed_sec: int) -> int:
    return max(0, elapsed_sec % CANDLE_INTERVAL_SEC)


def chart_time(sequence_no: int) -> int:
    """Chart coordinate for a 1-based candle sequence number."""
    return CHART_EPOCH + max(0, sequence_no - 1) * CANDLE_INTERVAL_SEC


# ---------------------------------------------------------------------------
# Participant impact inputs
# ---------------------------------------------------------------------------
#
# The impact overlay reads executed prints only. This is deliberately the single
# place that decides what counts as flow: ``order_executions`` rows, which exist
# only after a real fill. A pending order has no row, a cancelled order has no
# row, and a rejected order has no row -- so none of them can move the price.

#: Fills older than this are irrelevant to the decayed window (5 half-lives = 3%).
IMPACT_WINDOW_SEC = 1800


def impact_alpha_for(game: Game) -> Decimal:
    """Impact coefficient for a game, clamped strictly below 5%."""
    from app.modules.market_data.impact import MAX_IMPACT_ALPHA

    raw = getattr(game, "simulation_impact_alpha", None)
    if raw is None:
        return DEFAULT_IMPACT_ALPHA
    return clamp_alpha(to_dec(raw)) if to_dec(raw) <= MAX_IMPACT_ALPHA else MAX_IMPACT_ALPHA


async def load_impact_fills(
    session: AsyncSession, *, game: Game, stock: Stock, now: datetime
) -> list[FlowFill]:
    """Executed prints inside the decay window, in execution order."""
    from app.models.order import OrderExecution

    since = now - timedelta(seconds=IMPACT_WINDOW_SEC)
    rows = (
        await session.execute(
            select(OrderExecution.side, OrderExecution.quantity, OrderExecution.executed_at)
            .where(
                OrderExecution.game_id == game.id,
                OrderExecution.stock_id == stock.id,
                OrderExecution.executed_at >= since,
                OrderExecution.executed_at <= now,
            )
            .order_by(OrderExecution.executed_at)
        )
    ).all()
    return [
        FlowFill(side=str(side), quantity=int(qty), executed_at=executed_at)
        for side, qty, executed_at in rows
    ]


async def load_impact_fills_for_game(
    session: AsyncSession, *, game: Game, now: datetime
) -> dict[uuid.UUID, list[FlowFill]]:
    """Every instrument's impact window in ONE statement, keyed by stock id.

    ``load_impact_fills`` is a per-instrument read, and the authoritative tick called
    it once per instrument per second: five round trips a tick at five instruments,
    on the path that decides the price. The window is a game-wide fact, so it is
    fetched game-wide and split in memory.

    Ordering is preserved (``executed_at``), because the decayed net flow depends on
    the sequence, and an instrument with no fills in the window is simply absent --
    exactly what the per-instrument read returned as an empty list.
    """
    from app.models.order import OrderExecution

    since = now - timedelta(seconds=IMPACT_WINDOW_SEC)
    rows = (
        await session.execute(
            select(
                OrderExecution.stock_id,
                OrderExecution.side,
                OrderExecution.quantity,
                OrderExecution.executed_at,
            )
            .where(
                OrderExecution.game_id == game.id,
                OrderExecution.executed_at >= since,
                OrderExecution.executed_at <= now,
            )
            .order_by(OrderExecution.executed_at)
        )
    ).all()
    grouped: dict[uuid.UUID, list[FlowFill]] = {}
    for stock_id, side, qty, executed_at in rows:
        grouped.setdefault(stock_id, []).append(
            FlowFill(side=str(side), quantity=int(qty), executed_at=executed_at)
        )
    return grouped


# ---------------------------------------------------------------------------
# Context loading
# ---------------------------------------------------------------------------


@dataclass
class InstrumentContext:
    game: Game
    stock: Stock
    mapping: GameStockMarketData | None
    historical_record_count: int
    historical_candles: list[dict[str, Any]]
    profile: SyntheticProfile
    seed: int
    dataset_record_count: int = 0
    final_source_close: Decimal | None = None
    # Immutable source rows for the live window, keyed by ``sequence_no``. Prefetched
    # once with the rest of the context: resolving a candle's source OHLC used to be
    # one SQL round-trip per instrument per tick.
    live_sources: dict[int, tuple[Ohlc, int, str | None]] = field(default_factory=dict)

    @property
    def history_offset(self) -> int:
        """Number of historical candles that occupy the left of the chart.

        Live candle ``i`` is chart sequence ``history_offset + i + 1`` for every
        instrument, so history and live playback share one continuous timeline.
        """
        return self.historical_record_count

    @property
    def uses_dataset(self) -> bool:
        return self.mapping is not None


def synthetic_profile_for(stock: Stock, profile_row: CompanyProfile | None) -> SyntheticProfile:
    """Per-instrument candle personality derived from persisted stock data.

    Wick length, volume and volatility differ per instrument, so the four
    synthetic stocks cannot look like copies of each other.
    """
    base_vol = float(getattr(profile_row, "base_volatility", 0.012) or 0.012)
    tick = to_dec(stock.tick_size) or Decimal("0.05")
    symbol = stock.symbol
    wick = 0.0006 + min(0.0040, base_vol * 0.34)
    volume = 60_000 + int(stable_unit("volume-base", symbol) * 260_000)
    swing = 0.18 + stable_unit("volume-swing", symbol) * 0.32
    return SyntheticProfile(
        symbol=symbol,
        tick_size=tick,
        wick_ratio=wick,
        base_volume=volume,
        volume_swing=swing,
    )


# ---------------------------------------------------------------------------
# Instrument context cache
# ---------------------------------------------------------------------------
#
# ``load_context`` reads only immutable configuration for the duration of a game:
# the dataset assignment, the instrument profile and the historical block of the
# imported workbook (plus its record count and final close). Re-reading them on
# every one-second tick cost ~8 SQL round-trips per instrument per tick (measured
# 42 queries and 53 ms per tick for five instruments), which is what pushed the
# authoritative clock to ~1.18 s. The same object is therefore cached per
# ``(game, stock)`` and invalidated whenever the configuration behind it changes.

_CONTEXT_CACHE: dict[tuple, InstrumentContext] = {}
_CONTEXT_CACHE_LOCK = asyncio.Lock()
_CONTEXT_CACHE_MAX = 512


def _context_signature(game: Game, stock: Stock) -> tuple:
    return (
        game.id,
        stock.id,
        game.scenario_seed,
        getattr(game, "scenario_version", None),
        getattr(game, "trajectory_generated_at", None),
    )


def invalidate_playback_context(game_id=None, stock_id=None) -> None:
    """Drop cached instrument contexts after a configuration change."""
    if game_id is None:
        _CONTEXT_CACHE.clear()
        return
    game_id = getattr(game_id, "id", game_id)
    for key in [k for k in _CONTEXT_CACHE if k[0] == game_id]:
        if stock_id is None or key[1] == stock_id:
            _CONTEXT_CACHE.pop(key, None)


def playback_context_cache_size() -> int:
    return len(_CONTEXT_CACHE)


async def load_context(
    session: AsyncSession, game: Game, stock: Stock, *, use_cache: bool = True
) -> InstrumentContext:
    """Resolve the immutable per-instrument playback configuration.

    The context is memoised because none of its inputs change while a game runs;
    a configuration change calls :func:`invalidate_playback_context`, and the
    signature check below covers a seed/trajectory change even if it does not.
    """
    signature = _context_signature(game, stock)
    if use_cache:
        cached = _CONTEXT_CACHE.get(signature)
        if cached is not None:
            # Rebind to the caller's (possibly refreshed) instances so that no
            # ORM object is shared across sessions.
            cached.game = game
            cached.stock = stock
            return cached
    ctx = await _load_context_uncached(session, game, stock)
    if use_cache:
        async with _CONTEXT_CACHE_LOCK:
            if len(_CONTEXT_CACHE) >= _CONTEXT_CACHE_MAX:
                _CONTEXT_CACHE.pop(next(iter(_CONTEXT_CACHE)))
            _CONTEXT_CACHE[signature] = ctx
    return ctx


async def _load_context_uncached(
    session: AsyncSession, game: Game, stock: Stock
) -> InstrumentContext:
    mapping = (
        await session.execute(
            select(GameStockMarketData).where(
                GameStockMarketData.game_id == game.id,
                GameStockMarketData.stock_id == stock.id,
            )
        )
    ).scalar_one_or_none()

    profile_row = (
        await session.execute(
            select(CompanyProfile).where(CompanyProfile.stock_id == stock.id)
        )
    ).scalar_one_or_none()

    historical_rows: list[MarketDataRecord] = []
    history_count = 0
    dataset_record_count = 0
    final_source_close: Decimal | None = None
    if mapping is not None:
        history_count = max(0, int(mapping.historical_record_count or 0))
        historical_rows = list(
            (
                await session.execute(
                    select(MarketDataRecord)
                    .where(
                        MarketDataRecord.dataset_id == mapping.dataset_id,
                        MarketDataRecord.sequence_no <= history_count,
                    )
                    .order_by(MarketDataRecord.sequence_no)
                )
            )
            .scalars()
            .all()
        )
        dataset_record_count = int(
            (
                await session.execute(
                    select(func.count(MarketDataRecord.id)).where(
                        MarketDataRecord.dataset_id == mapping.dataset_id
                    )
                )
            ).scalar_one()
        )
        last_row = (
            await session.execute(
                select(MarketDataRecord.close_price)
                .where(MarketDataRecord.dataset_id == mapping.dataset_id)
                .order_by(MarketDataRecord.sequence_no.desc())
                .limit(1)
            )
        ).scalar_one_or_none()
        final_source_close = to_dec(last_row) if last_row is not None else None
        # Load the live playback window in the same pass (one query for the whole
        # session instead of one per candle per tick). Datasets larger than the cap
        # fall back to a point read for the rows outside it.
        live_rows = list(
            (
                await session.execute(
                    select(MarketDataRecord)
                    .where(
                        MarketDataRecord.dataset_id == mapping.dataset_id,
                        MarketDataRecord.sequence_no > history_count,
                        MarketDataRecord.sequence_no <= history_count + SOURCE_PREFETCH_ROWS,
                    )
                    .order_by(MarketDataRecord.sequence_no)
                )
            )
            .scalars()
            .all()
        )
    else:
        # Legacy/synthetic instruments show their persisted pre-session reference
        # history, converted into candles on the same ten-second chart clock.
        pre_session = list(
            (
                await session.execute(
                    select(MarketPriceHistory)
                    .where(
                        MarketPriceHistory.game_id == game.id,
                        MarketPriceHistory.stock_id == stock.id,
                        MarketPriceHistory.is_pre_session.is_(True),
                        MarketPriceHistory.interval_sec == 60,
                    )
                    .order_by(MarketPriceHistory.bucket_start)
                )
            )
            .scalars()
            .all()
        )
        history_count = len(pre_session)

    seed = int(game.scenario_seed or 0)
    ctx = InstrumentContext(
        game=game,
        stock=stock,
        mapping=mapping,
        historical_record_count=history_count,
        historical_candles=[],
        profile=synthetic_profile_for(stock, profile_row),
        seed=seed,
        dataset_record_count=int(dataset_record_count),
        final_source_close=final_source_close,
    )
    if mapping is not None:
        ctx.live_sources = {
            int(row.sequence_no): (
                Ohlc(
                    to_dec(row.open_price), to_dec(row.high_price),
                    to_dec(row.low_price), to_dec(row.close_price),
                ),
                _dataset_volume(ctx, row.sequence_no),
                row.source_date_value,
            )
            for row in live_rows
        }
        payloads: list[dict[str, Any]] = []
        for row in historical_rows:
            ohlc = Ohlc(
                to_dec(row.open_price), to_dec(row.high_price),
                to_dec(row.low_price), to_dec(row.close_price),
            )
            payloads.append(
                _candle_payload(
                    ctx=ctx, candle=ohlc, sequence_no=row.sequence_no,
                    volume=_dataset_volume(ctx, row.sequence_no),
                    formation_elapsed=CANDLE_INTERVAL_SEC, source_ohlc=ohlc,
                    source_sequence_no=row.sequence_no,
                    source_label=row.source_date_value,
                    is_final=True, is_synthetic=False,
                )
            )
        ctx.historical_candles = payloads
    elif history_count:
        # Legacy/synthetic instruments: their pre-session history is a *price*
        # series, not an OHLC series, so it cannot honestly be turned into
        # candles. Fabricating wicks and bodies around those prices was synthetic
        # price generation, and it is gone. The pre-session reference points stay
        # available as a price series (see ``pre_session`` below); no candle is
        # invented for them.
        ctx.historical_candles = []
    return ctx


# ---------------------------------------------------------------------------
# Source candle resolution
# ---------------------------------------------------------------------------


async def source_for_candle(
    session: AsyncSession, ctx: InstrumentContext, candle_index: int
) -> tuple[Ohlc, int, str | None, str | None]:
    """Resolve the immutable source OHLC for one live candle index.

    Returns ``(ohlc, volume, source_sequence_no, source_label)``.
    """
    if ctx.uses_dataset:
        sequence_no = ctx.historical_record_count + candle_index + 1
        prefetched = ctx.live_sources.get(sequence_no)
        if prefetched is not None:
            ohlc, volume, label = prefetched
            return ohlc, volume, sequence_no, label
        row = (
            await session.execute(
                select(MarketDataRecord).where(
                    MarketDataRecord.dataset_id == ctx.mapping.dataset_id,
                    MarketDataRecord.sequence_no == sequence_no,
                )
            )
        ).scalar_one_or_none()
        if row is not None:
            ohlc = Ohlc(
                to_dec(row.open_price),
                to_dec(row.high_price),
                to_dec(row.low_price),
                to_dec(row.close_price),
            )
            volume = _dataset_volume(ctx, row.sequence_no)
            return ohlc, volume, row.sequence_no, row.source_date_value
        # END OF DATASET. The replay is over: hold the last source record's close
        # and invent nothing. Previously a seeded random walk continued the chart
        # past the data, which fabricated prices the dataset never contained.
        if ctx.final_source_close is not None:
            close = to_dec(ctx.final_source_close)
            flat = Ohlc(close, close, close, close)
            return flat, 0, ctx.dataset_record_count or None, None
        logger.error("Dataset exhausted with no final close for %s", ctx.stock.symbol)

    # NO SYNTHETIC FALLBACK. An instrument without a dataset has no historical
    # OHLCV to replay, so the replay holds its seeded opening price flat rather
    # than walking a trajectory or generating seeded wicks. Prices in this engine
    # come from the dataset and from participant fills; nowhere else.
    opening = to_dec(ctx.stock.opening_price) if ctx.stock.opening_price is not None else None
    flat_open = opening if opening is not None else to_dec(ctx.final_source_close or 0)
    return Ohlc(flat_open, flat_open, flat_open, flat_open), 0, None, None


def forming_candle_key(ctx: InstrumentContext, candle_index: int) -> str:
    """Deterministic formation key for one candle of one instrument.

    The key carries the game seed, the symbol and the candle index, so a candle
    always forms the same way for every participant and every process, and two
    candles never share a shape. It deliberately contains no wall clock: the only
    time input to the shape is ``elapsed_in_candle``.
    """
    return f"form:{ctx.seed}:{ctx.stock.symbol}:{candle_index}"


def _forming_candle(
    *,
    ctx: InstrumentContext,
    source: Ohlc,
    candle_index: int,
    elapsed_in_candle: int,
) -> Ohlc:
    """The provisional candle at ``elapsed_in_candle`` seconds into its window.

    Pure wrapper around :func:`formation_ohlc` that supplies the stable key. At
    ``elapsed_in_candle >= CANDLE_INTERVAL_SEC`` it returns the source record
    unchanged, which is the only way a candle is ever finalised: the exact values
    the dataset contains.
    """
    return formation_ohlc(
        source,
        elapsed_in_candle=elapsed_in_candle,
        key=forming_candle_key(ctx, candle_index),
    )


def _dataset_volume(ctx: InstrumentContext, sequence_no: int) -> int:
    """Deterministic simulated volume for a source row (the workbook has no volume)."""
    unit = stable_unit("dataset-volume", ctx.seed, ctx.stock.symbol, sequence_no)
    return int(40_000 + unit * 260_000)


# ---------------------------------------------------------------------------
# Candle persistence
# ---------------------------------------------------------------------------


# Fields of a candle payload that a chart/state read consumes. Redundant mirrors
# (``mtm_price`` / ``ref_price`` repeat the close, ``bucket_start`` is always null,
# ``source_final_ohlc`` is the completed OHLC on every final candle) are dropped
# for series reads only: they are still sent on the per-second live event.
_SERIES_KEYS = (
    "time", "sequence_no", "candle_index", "open", "high", "low", "close",
    "volume", "is_pre_session", "is_final", "is_synthetic", "source_sequence_no",
    "source_label", "formation_elapsed_sec", "source_final_ohlc", "event_markers",
)


def _compact_candle(payload: dict[str, Any]) -> dict[str, Any]:
    return {key: payload[key] for key in _SERIES_KEYS if key in payload}


def _candle_payload(
    *,
    ctx: InstrumentContext,
    candle: Ohlc,
    sequence_no: int,
    volume: int,
    formation_elapsed: int,
    source_ohlc: Ohlc,
    source_sequence_no: int | None,
    source_label: str | None,
    is_final: bool,
    is_synthetic: bool,
) -> dict[str, Any]:
    return {
        "time": chart_time(sequence_no),
        "sequence_no": sequence_no,
        # Raw live candle index (0 = the first candle after the historical block).
        "candle_index": sequence_no - ctx.history_offset - 1,
        "historical_record_count": ctx.history_offset,
        "bucket_start": None,
        "open": float(candle.open),
        "high": float(candle.high),
        "low": float(candle.low),
        "close": float(candle.close),
        "volume": volume,
        "volume_final": None,
        "ref_price": float(candle.close),
        "mtm_price": float(candle.close),
        "is_pre_session": False,
        "is_final": is_final,
        "is_synthetic": is_synthetic,
        "direction": candle.direction(),
        "source_sequence_no": source_sequence_no,
        "source_label": source_label,
        "formation_elapsed_sec": formation_elapsed,
        "formation_pct": round(min(100.0, formation_elapsed / CANDLE_INTERVAL_SEC * 100.0), 1),
        "source_final_ohlc": {
            "open": float(source_ohlc.open),
            "high": float(source_ohlc.high),
            "low": float(source_ohlc.low),
            "close": float(source_ohlc.close),
        },
        "event_markers": [],
    }


class _CandleView:
    """Mapping-like view over the pre-loaded candle window.

    Missing (or not yet written) indices are resolved with a single point read,
    so a catch-up after a restart still sees every finalised row without loading
    the entire tape on every tick.
    """

    def __init__(self, session: AsyncSession, game_id, stock_id, rows: dict) -> None:
        self._session = session
        self._game_id = game_id
        self._stock_id = stock_id
        self._rows = rows

    def get(self, index: int, default=None):
        row = self._rows.get(index)
        return row if row is not None else default

    async def resolve(self, index: int):
        row = self._rows.get(index)
        if row is None and index >= 0:
            row = await _existing_candle(self._session, self._game_id, self._stock_id, index)
            if row is not None:
                self._rows[index] = row
        return row

    def __setitem__(self, index: int, row) -> None:
        self._rows[index] = row

    async def finalised_upto(self, limit: int) -> int:
        """Highest contiguous finalised candle index in ``[0, limit)``.

        Finalisation is sequential, so the loaded window normally answers this
        without a query. Only an empty window (a fresh game, or the very first
        tick after a restart outside the window) falls back to the database.
        """
        boundary = -1
        for index, row in self._rows.items():
            if row.is_final and index > boundary:
                boundary = index
        if boundary >= 0 or self._rows:
            return min(boundary, limit - 1)
        value = (
            await self._session.execute(
                select(func.max(MarketCandle.candle_index)).where(
                    MarketCandle.game_id == self._game_id,
                    MarketCandle.stock_id == self._stock_id,
                    MarketCandle.is_final.is_(True),
                    MarketCandle.candle_index < limit,
                )
            )
        ).scalar_one_or_none()
        return int(value) if value is not None else -1


async def _existing_candle(
    session: AsyncSession, game_id, stock_id, candle_index: int, *, lock: bool = False
) -> MarketCandle | None:
    stmt = select(MarketCandle).where(
        MarketCandle.game_id == game_id,
        MarketCandle.stock_id == stock_id,
        MarketCandle.candle_index == candle_index,
    )
    if lock:
        stmt = stmt.with_for_update()
    return (await session.execute(stmt)).scalar_one_or_none()


async def _resolve_source(
    session: AsyncSession,
    ctx: InstrumentContext,
    candle_index: int,
    row: MarketCandle | None,
) -> tuple[Ohlc, int, int | None, str | None]:
    """Reuse a persisted source OHLC, otherwise resolve it exactly once."""
    if row is not None and row.source_open is not None:
        return (
            Ohlc(
                to_dec(row.source_open),
                to_dec(row.source_high),
                to_dec(row.source_low),
                to_dec(row.source_close),
            ),
            int(row.source_volume or 0),
            row.source_sequence_no,
            None,
        )
    ohlc, volume, source_seq, source_label = await source_for_candle(session, ctx, candle_index)
    return ohlc, volume, source_seq, source_label


async def _persist_source(
    session: AsyncSession,
    *,
    ctx: InstrumentContext,
    candle_index: int,
    ohlc: Ohlc,
    volume: int,
    source_sequence_no: int | None,
    now: datetime,
) -> None:
    """Finalise one candle with a single atomic, monotonic upsert.

    Relying on the database instead of a read-modify-write row lock means a
    browser resync, the worker tick and an order flow can all resolve candles
    concurrently without deadlocking, and the source OHLC of an already resolved
    candle can never be rewritten or regenerated.
    """
    stmt = pg_insert(MarketCandle).values(
        game_id=ctx.game.id,
        stock_id=ctx.stock.id,
        candle_index=candle_index,
        elapsed_start_sec=candle_index * CANDLE_INTERVAL_SEC,
        open_price=ohlc.open,
        high_price=ohlc.high,
        low_price=ohlc.low,
        close_price=ohlc.close,
        volume=volume,
        is_final=True,
        is_synthetic=source_sequence_no is None,
        source_sequence_no=source_sequence_no,
        source_open=ohlc.open,
        source_high=ohlc.high,
        source_low=ohlc.low,
        source_close=ohlc.close,
        source_volume=volume,
        finalized_at=now,
        updated_at=now,
    )
    # COALESCE keeps the originally written source values: a replay never mutates
    # a candle that is already on the tape.
    stmt = stmt.on_conflict_do_update(
        constraint="uq_market_candle_game_stock_index",
        set_={
            "open_price": MarketCandle.__table__.c.source_open,
            "high_price": MarketCandle.__table__.c.source_high,
            "low_price": MarketCandle.__table__.c.source_low,
            "close_price": MarketCandle.__table__.c.source_close,
            "volume": func.coalesce(MarketCandle.__table__.c.source_volume, stmt.excluded.volume),
            "is_final": True,
            "finalized_at": func.coalesce(MarketCandle.__table__.c.finalized_at, stmt.excluded.finalized_at),
            "updated_at": stmt.excluded.updated_at,
        },
        where=MarketCandle.__table__.c.is_final.is_(False),
    )
    result = await session.execute(stmt)
    if getattr(result, "rowcount", 0):
        # Our insert won (the common case), so the durable row is exactly what we
        # just wrote: no re-read needed. A conflict means the candle already existed
        # and first-writer-wins applies, so only then is it re-read.
        row = MarketCandle(
            game_id=ctx.game.id,
            stock_id=ctx.stock.id,
            candle_index=candle_index,
            elapsed_start_sec=candle_index * CANDLE_INTERVAL_SEC,
            open_price=ohlc.open,
            high_price=ohlc.high,
            low_price=ohlc.low,
            close_price=ohlc.close,
            volume=volume,
            is_final=True,
            is_synthetic=source_sequence_no is None,
            source_sequence_no=source_sequence_no,
            source_open=ohlc.open,
            source_high=ohlc.high,
            source_low=ohlc.low,
            source_close=ohlc.close,
            source_volume=volume,
            finalized_at=now,
        )
        # Detached and read-only from here on: callers only inspect these columns.
        session.expunge(row) if row in session else None
        return row
    return await _existing_candle(session, ctx.game.id, ctx.stock.id, candle_index)


# ---------------------------------------------------------------------------
# Main playback entry point
# ---------------------------------------------------------------------------


@dataclass
class PlaybackResult:
    symbol: str
    current: dict[str, Any]
    completed: list[dict[str, Any]]
    historical: list[dict[str, Any]]
    market_price: Decimal
    last_traded_price: Decimal | None
    has_trades: bool
    sequence_no: int
    formation_elapsed_sec: int
    market_elapsed_sec: int
    historical_record_count: int
    prior_close: Decimal | None = None
    #: Reference price plus bounded participant-flow impact (Phase 1.3).
    live_price: Decimal | None = None
    impact: ImpactQuote | None = None
    #: Sequential replay position derived from the authoritative clock.
    replay: object | None = None
    #: The source record this tick served, for the audit ledger / gap classifier.
    source_sequence_no: int | None = None
    previous_sequence_no: int | None = None
    dataset_id: uuid.UUID | None = None


def historical_candles_payload(ctx: InstrumentContext) -> list[dict[str, Any]]:
    """Fully formed historical candles, identical for every participant."""
    return [{**item, "is_pre_session": True} for item in ctx.historical_candles]


async def playback_stock(
    session: AsyncSession,
    *,
    game: Game,
    stock: Stock,
    elapsed_sec: int,
    now: datetime,
    reference_row: MarketReferencePrice | None = None,
    persist: bool = True,
    prefetched_candles: dict[int, Any] | None = None,
    impact_fills: list[FlowFill] | None = None,
    lock_held: bool | None = None,
) -> PlaybackResult:
    """Resolve every due candle, persist it, and return the provisional candle.

    The function is idempotent: calling it twice for the same ``elapsed_sec``
    produces the same database state and the same payload.

    ``persist=False`` is the read-only mode used by HTTP state/chart/resync
    requests. The background worker is the single writer of candle progression,
    so a browser refresh can neither advance the tape nor contend with the worker.

    LOCK ORDER (this is the part that matters for concurrency). A writing call
    takes ``pg_advisory_xact_lock(101, stock)`` first -- the same per-stock lock
    the order path (``acquire_stock_matching_lock``) holds -- and only then touches
    candle rows. The worker takes every instrument's advisory lock before it takes
    any row lock, so it is never holding a candle row while waiting for a stock
    that an order already locked. Without this, an order committing a SELL
    (''market_reference_prices FOR UPDATE'') and a worker tick committing candle
    rows deadlocked against each other. Read-only (``persist=False``) calls take no
    lock at all; they cannot advance the tape.
    """
    # ``lock_held`` lets the authoritative tick tell this function "I already took
    # this instrument's advisory lock for this transaction". It did: the tick locks
    # every instrument, in symbol order, before it touches any row. Re-acquiring a
    # lock the same transaction already holds is free in PostgreSQL but it is NOT free
    # here -- it is a round trip, and it was five of them per tick.
    #
    # This is not a lock being skipped. A writing call with ``lock_held=None`` (every
    # caller outside the tick) still takes it, ``persist=False`` still takes nothing,
    # and the tick's own acquisition is unchanged and still happens before any row.
    if persist and not lock_held:
        await acquire_stock_matching_lock(session, game.id, stock.id)
    ctx = await load_context(session, game, stock)
    index = candle_index_for(elapsed_sec)
    within = formation_elapsed_sec(elapsed_sec)

    historical_payload = historical_candles_payload(ctx)

    # One bounded read instead of the whole tape: finalised candles are contiguous
    # and are only ever written once, so the newest window is all that playback
    # needs. ``_existing_candle`` fills in anything older that is still missing.
    # The worker loads the windows of every instrument in a single statement and
    # hands them over, which removes one query per instrument from each tick.
    if prefetched_candles is not None:
        live_rows = dict(prefetched_candles)
    else:
        live_rows = {
            row.candle_index: row
            for row in (
                await session.execute(
                    select(MarketCandle)
                    .where(
                        MarketCandle.game_id == game.id,
                        MarketCandle.stock_id == stock.id,
                        MarketCandle.candle_index <= index,
                        MarketCandle.candle_index > index - CANDLE_LOOKBACK,
                    )
                    .order_by(MarketCandle.candle_index.desc())
                )
            )
            .scalars()
            .all()
        }
    existing = _CandleView(session, game.id, stock.id, live_rows)

    completed: list[dict[str, Any]] = []
    # Catch up every completed candle that is due. Bounded so a long disconnect
    # cannot stall a worker tick; the next tick continues the catch-up.
    # Finalised candles are contiguous from 0: everything above the newest final
    # row is due. In steady state that is just the candle that closed during this
    # tick, so the catch-up loop does one insert and nothing else.
    boundary = await existing.finalised_upto(index)
    catchup_from = max(0, max(boundary + 1, index - MAX_CATCHUP_CANDLES))

    for candidate in range(catchup_from, index):
        row = await existing.resolve(candidate)
        if row is not None and row.is_final:
            continue
        source_ohlc, source_volume, source_seq, source_label = await _resolve_source(
            session, ctx, candidate, row
        )
        if not persist:
            # Read-only mode: report the candle without writing it. The worker
            # will persist the same values on its next tick.
            completed.append(
                _candle_payload(
                    ctx=ctx,
                    candle=source_ohlc,
                    sequence_no=ctx.history_offset + candidate + 1,
                    volume=source_volume,
                    formation_elapsed=CANDLE_INTERVAL_SEC,
                    source_ohlc=source_ohlc,
                    source_sequence_no=source_seq,
                    source_label=source_label,
                    is_final=True,
                    is_synthetic=source_seq is None,
                )
            )
            continue
        row = await _persist_source(
            session,
            ctx=ctx,
            candle_index=candidate,
            ohlc=source_ohlc,
            volume=source_volume,
            source_sequence_no=source_seq,
            now=now,
        )
        existing[candidate] = row
        completed.append(
            _candle_payload(
                ctx=ctx,
                candle=Ohlc(
                    to_dec(row.source_open),
                    to_dec(row.source_high),
                    to_dec(row.source_low),
                    to_dec(row.source_close),
                ),
                sequence_no=ctx.history_offset + candidate + 1,
                volume=row.volume,
                formation_elapsed=CANDLE_INTERVAL_SEC,
                source_ohlc=Ohlc(
                    to_dec(row.source_open),
                    to_dec(row.source_high),
                    to_dec(row.source_low),
                    to_dec(row.source_close),
                ),
                source_sequence_no=row.source_sequence_no,
                source_label=source_label,
                is_final=True,
                is_synthetic=bool(row.is_synthetic),
            )
        )

    # Public replay position, derived from the clock (never from a mutated cursor).
    # An instrument with no dataset of its own still has a deterministic replay
    # position on its pre-session history, so it reports records just like the
    # dataset-backed one instead of a misleading NOT_STARTED.
    if ctx.uses_dataset:
        position = replay_state(
            record_count=ctx.dataset_record_count,
            historical_record_count=ctx.historical_record_count,
            elapsed_sec=elapsed_sec,
            terminal_price=ctx.final_source_close,
            started=game.trading_started_at is not None,
        )
    else:
        position = replay_state(
            record_count=ctx.historical_record_count + 10_000,
            historical_record_count=ctx.historical_record_count,
            elapsed_sec=elapsed_sec,
            terminal_price=None,
            started=game.trading_started_at is not None,
        )
    # The candle currently due is the one the replay position points at: once the
    # dataset is exhausted the position freezes on its last record instead of
    # advancing into data that does not exist.
    effective_index = position.candle_index if ctx.uses_dataset and ctx.dataset_record_count else index

    live_row = await existing.resolve(effective_index)
    source_ohlc, source_volume, source_seq, source_label = await _resolve_source(
        session, ctx, effective_index, live_row
    )
    source_volume_value = (
        (live_row.source_volume if live_row is not None else None) or source_volume
    )

    sequence_no = ctx.history_offset + effective_index + 1
    exhausted = bool(ctx.uses_dataset and position.exhausted)

    if exhausted:
        # END OF DATASET. The forming candle is a flat terminal marker at the last
        # source close. No wicks, no formation animation and no synthetic walk:
        # publishing an invented intra-candle path past the end of the data would
        # be fabricating an observation the dataset never contained.
        close = to_dec(ctx.final_source_close) if ctx.final_source_close is not None else source_ohlc.close
        current = _candle_payload(
            ctx=ctx,
            candle=Ohlc(close, close, close, close),
            sequence_no=sequence_no,
            volume=0,
            formation_elapsed=CANDLE_INTERVAL_SEC,
            source_ohlc=source_ohlc,
            source_sequence_no=source_seq,
            source_label=source_label,
            is_final=True,
            is_synthetic=False,
        )
        current["terminal_record"] = True
        current["source_volume"] = 0
        market_price = close
        prior_close = close
        # Past the end of the data there is no new source record to audit against.
        previous_sequence_no = None
    else:
        # THE FORMING CANDLE IS A DETERMINISTIC PROJECTION OF THE SOURCE RECORD.
        #
        # The source OHLC is immutable: it is read from the dataset, never written,
        # and it is what the candle finalises to at t=10 s. During the ten-second
        # window the candle is revealed second by second by ``formation_ohlc``,
        # which is a pure function of (source record, seconds into the window). So
        # every participant, every process and every replay compute the same
        # provisional candle for the same position on the clock, and no random
        # number is involved anywhere.
        #
        # Separation of concerns (the spec's five concepts, kept apart):
        #   * ``source_final_ohlc``  -> the immutable dataset record (never mutated);
        #   * ``open/high/low/close``-> the provisional candle for this second;
        #   * a persisted ``MarketCandle`` row is only ever written when the candle
        #     completes, and then it is the exact source record;
        #   * ``reference_price``    -> the source close, used for execution;
        #   * ``live_price``         -> reference + executed-flow impact (overlay).
        forming = _forming_candle(
            ctx=ctx,
            source=source_ohlc,
            candle_index=effective_index,
            elapsed_in_candle=within,
        )
        current = _candle_payload(
            ctx=ctx,
            candle=forming,
            sequence_no=sequence_no,
            # Provisional volume grows monotonically towards the record's volume,
            # reaching exactly that figure when the candle finalises.
            volume=formation_volume(source_volume_value or 0, elapsed_in_candle=within),
            formation_elapsed=within,
            source_ohlc=source_ohlc,
            source_sequence_no=(
                live_row.source_sequence_no if live_row is not None else source_seq
            ),
            source_label=source_label,
            is_final=False,
            # A candle built from a persisted workbook row is never synthetic, even
            # if an older row was written by the removed generator: the OHLC below
            # is re-read from the dataset, not from that row.
            is_synthetic=bool(
                live_row.is_synthetic
                if (live_row is not None and source_seq is None)
                else False
            ),
        )
        current["source_volume"] = source_volume_value

        # The open reference of the current candle: the previous candle's close. It
        # is normally already in the pre-loaded window, so this costs no query.
        prev = await existing.resolve(effective_index - 1) if effective_index > 0 else None
        prior_close = to_dec(prev.close_price) if prev is not None else None
        previous_sequence_no = prev.source_sequence_no if prev is not None else None

        # Market price = the price currently on the tape: the source record's own
        # close, which is identical while forming and once finalised.
        market_price = source_ohlc.close

    current["market_price"] = float(market_price)
    current["replay_state"] = position.state
    current["replay_position"] = position.as_payload()

    # ---- Live simulation overlay -------------------------------------------
    # The reference price is the historical record above. The live price adds a
    # bounded function of *executed* participant flow and never writes back into
    # the reference, so the historical series stays immutable no matter how much
    # a participant trades.
    reference_price = market_price
    # ``impact_fills`` may be supplied by the caller, which already fetched the whole
    # game's decay window in one statement. Falling back to the per-instrument read
    # keeps every existing caller working unchanged.
    if impact_fills is None:
        impact_fills = await load_impact_fills(session, game=game, stock=stock, now=now)
    live_quote = compute_live_price(
        reference_price=reference_price,
        fills=impact_fills,
        now=now,
        reference_flow=reference_flow_quantity(
            dataset_volume=source_volume_value or 0,
            initial_allocation_shares=stock.initial_allocation_shares or 0,
        ),
        alpha=impact_alpha_for(game),
        tick_size=to_dec(stock.tick_size),
    )
    current["reference_price"] = float(live_quote.reference_price)
    current["live_price"] = float(live_quote.live_price)
    current["impact"] = live_quote.as_payload()

    has_trades = bool(reference_row.has_trades) if reference_row is not None else False
    ltp = (
        to_dec(reference_row.last_traded_price)
        if has_trades and reference_row is not None
        else None
    )

    if persist:
        await session.flush()
    return PlaybackResult(
        symbol=stock.symbol,
        current=current,
        completed=completed,
        historical=historical_payload,
        market_price=market_price,
        last_traded_price=ltp,
        has_trades=has_trades,
        sequence_no=sequence_no,
        formation_elapsed_sec=within,
        market_elapsed_sec=elapsed_sec,
        historical_record_count=ctx.historical_record_count,
        prior_close=prior_close,
        live_price=live_quote.live_price,
        impact=live_quote,
        replay=position,
        source_sequence_no=(
            live_row.source_sequence_no if live_row is not None else source_seq
        ),
        previous_sequence_no=previous_sequence_no,
        dataset_id=ctx.mapping.dataset_id if ctx.mapping is not None else None,
    )


# ---------------------------------------------------------------------------
# Series/state readers
# ---------------------------------------------------------------------------


async def get_market_candle_series(
    session: AsyncSession,
    *,
    game: Game,
    stock: Stock,
    now: datetime,
    limit: int = 2000,
    include_provisional: bool = True,
) -> list[dict[str, Any]]:
    """Complete candle series for a chart load or a reconnection.

    Returns historical candles + every completed live candle + the current
    provisional candle. It runs the same catch-up as the worker so a browser
    refresh can never observe a hole; because production is idempotent, repeated
    calls return identical data.
    """
    ctx = await load_context(session, game, stock)
    rows: dict[int, dict[str, Any]] = {}
    for payload in historical_candles_payload(ctx):
        rows[int(payload["sequence_no"])] = _compact_candle(payload)

    started = game.trading_started_at is not None and game.status not in (
        "DRAFT",
        "LOBBY",
        "COMPLETED",
        "ARCHIVED",
    )
    current: dict[str, Any] | None = None
    if include_provisional and started:
        elapsed = market_elapsed_seconds(game, now)
        result = await playback_stock(
            session, game=game, stock=stock, elapsed_sec=elapsed, now=now, persist=False
        )
        current = _compact_candle(result.current)
        for payload in result.completed:
            rows[int(payload["sequence_no"])] = _compact_candle(payload)

    live_rows = (
        await session.execute(
            select(MarketCandle)
            .where(MarketCandle.game_id == game.id, MarketCandle.stock_id == stock.id)
            .order_by(MarketCandle.candle_index)
            .limit(limit)
        )
    ).scalars().all()
    for row in live_rows:
        if row.source_open is None:
            continue
        ohlc = Ohlc(
            to_dec(row.source_open),
            to_dec(row.source_high),
            to_dec(row.source_low),
            to_dec(row.source_close),
        )
        sequence_no = ctx.history_offset + row.candle_index + 1
        rows[sequence_no] = _compact_candle(_candle_payload(
            ctx=ctx,
            candle=ohlc,
            sequence_no=sequence_no,
            volume=row.volume,
            formation_elapsed=CANDLE_INTERVAL_SEC,
            source_ohlc=ohlc,
            source_sequence_no=row.source_sequence_no,
            source_label=None,
            is_final=True,
            is_synthetic=bool(row.is_synthetic),
        ))
    if current is not None:
        rows[int(current["sequence_no"])] = current
    return [rows[key] for key in sorted(rows)][-limit:]


async def market_snapshot_for(
    session: AsyncSession,
    *,
    game: Game,
    stock: Stock,
    now: datetime,
    reference_row: MarketReferencePrice | None = None,
    persist_progress: bool = False,
) -> dict[str, Any]:
    """One-second market row for a single instrument.

    This function is always a pure read. Candle progression has exactly one writer,
    ``playback_stock(persist=True)`` on the authoritative clock loop; a second
    writer (the conflation loop or a browser resync) caused PostgreSQL tuple-level
    deadlocks between overlapping insert batches. ``persist_progress`` is accepted
    for backwards compatibility and no longer writes.
    """
    elapsed = market_elapsed_seconds(game, now)
    # Same computation as the worker, but without writing: a chart load, a price
    # poll or a reconnection must reproduce the tape, never advance it.
    result = await playback_stock(
        session,
        game=game,
        stock=stock,
        elapsed_sec=elapsed,
        now=now,
        reference_row=reference_row,
        persist=False,
    )
    return snapshot_payload(result, elapsed_sec=elapsed, reference_row=reference_row)


def snapshot_payload(
    result: PlaybackResult,
    *,
    elapsed_sec: int,
    reference_row: MarketReferencePrice | None = None,
) -> dict[str, Any]:
    """One-second market row derived from an already-computed playback result.

    ``market_snapshot_for`` is this plus a replay, so the worker can build the
    price strip from the tick it already resolved instead of recomputing every
    instrument — the duplicate pass that made the tick cost 48 ms of SQL.
    """
    current = result.current
    completed = result.completed
    historical_count = result.historical_record_count
    elapsed = elapsed_sec

    open_reference = result.prior_close
    if open_reference is None:
        open_reference = Decimal(str(current["source_final_ohlc"]["open"]))
    change = Decimal(str(current["market_price"])) - Decimal(str(open_reference))
    change_pct = (change / Decimal(str(open_reference)) * 100) if Decimal(str(open_reference)) > 0 else Decimal("0")

    has_trades = bool(reference_row.has_trades) if reference_row is not None else False
    impact = result.impact
    replay = result.replay
    return {
        "candle": current,
        "completed": completed,
        "market_price": str(current["market_price"]),
        # Two independent representations, never merged: the immutable historical
        # reference and the live price with participant impact on top of it.
        "reference_price": str(impact.reference_price) if impact is not None else str(current["market_price"]),
        "live_price": str(impact.live_price) if impact is not None else str(current["market_price"]),
        "impact": impact.as_payload() if impact is not None else None,
        "replay": replay.as_payload() if replay is not None else None,
        "last_price": str(current["market_price"]),
        "candle_open": str(open_reference),
        "change": str(change.quantize(Decimal("0.0001"))),
        "change_pct": str(change_pct.quantize(Decimal("0.0001"))),
        "sequence_no": current["sequence_no"],
        "formation_elapsed_sec": current["formation_elapsed_sec"],
        "last_traded_price": str(reference_row.last_traded_price) if has_trades and reference_row is not None else None,
        "has_trades": has_trades,
        "official_mtm_price": str(current["market_price"]),
        "historical_record_count": historical_count,
        "market_elapsed_sec": elapsed,
        "candle_interval_sec": CANDLE_INTERVAL_SEC,
        "candle_update_sec": CANDLE_UPDATE_SEC,
    }


async def _previous_close(
    session: AsyncSession, game_id, stock_id, *, index: int
) -> Decimal | None:
    if index <= 0:
        return None
    row = await _existing_candle(session, game_id, stock_id, index - 1)
    if row is not None and row.source_close is not None:
        return to_dec(row.source_close)
    return None


async def candle_open_price(
    session: AsyncSession, *, game: Game, stock: Stock, elapsed_sec: int
) -> Decimal:
    """Opening price of the candle currently forming (or the session open)."""
    ctx = await load_context(session, game, stock)
    index = candle_index_for(elapsed_sec)
    ohlc, _, _, _ = await source_for_candle(session, ctx, index)
    return ohlc.open


__all__ = [
    "CANDLE_INTERVAL_SEC",
    "CANDLE_UPDATE_SEC",
    "CHART_EPOCH",
    "DEFAULT_HISTORICAL_RECORDS",
    "HistoricalPlaybackError",
    "InstrumentContext",
    "PlaybackResult",
    "candle_index_for",
    "candle_open_price",
    "chart_time",
    "formation_elapsed_sec",
    "get_market_candle_series",
    "historical_candles_payload",
    "load_context",
    "market_elapsed_seconds",
    "market_snapshot_for",
    "playback_stock",
    "source_for_candle",
]


class HistoricalPlaybackError(RuntimeError):
    """Raised when the historical/live split cannot be honoured."""
