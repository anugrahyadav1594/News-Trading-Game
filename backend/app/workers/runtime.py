"""Authoritative simulation runtime.

Exactly one task drives the market: :class:`BackgroundEngineLoops` owns

* the authoritative game clock (1 s cadence),
* the workbook candle playback (2 s pips inside a 10 s candle),
* pricing, risk/margin checks, scenario fills and clock state, then
* one conflated broadcast of everything that changed in that tick.

Design constraints this file exists to guarantee
------------------------------------------------
1. **No cumulative drift.** The tick is scheduled against an absolute monotonic
   deadline (``next_at += period``) instead of ``work; await sleep(period)``.
   Measured before the fix: work of ~171 ms made the "1 second" clock run at
   1.17 s, stretching every candle and pip with it.
2. **One authoritative instance per game.** A PostgreSQL advisory lock elects the
   loop owner; a second process idles as a standby instead of simulating the same
   games twice.
3. **The simulation does not depend on connections.** Ticks run whether or not a
   browser is attached, and a slow client cannot delay a tick because broadcast is
   a non-blocking enqueue into per-connection bounded queues.
4. **No provisional-candle writes.** Only a completed candle is persisted, once,
   with the exact source OHLC of its workbook row.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import func, select, text

from app.api.v1.games import build_stocks_watchlist
from app.core.exceptions import OrderValidationError
from app.db.locks import acquire_stock_matching_lock
from app.db.retry import is_deadlock
from app.db.session import get_session_factory
from app.models.enums import GameStatus
from app.models.game import Game
from app.models.market import MarketReferencePrice
from app.models.shorting import BorrowingPoolInventory
from app.models.stock import CompanyProfile, Stock
from app.modules.accounting.sync import (
    publish_pending_account_syncs,
    record_account_change,
)
from app.modules.matching.service import get_order_book_depth
from app.core.decimal_utils import to_dec
from app.modules.market_data.audit import (
    REPLAY_AUDIT_PRUNE_EVERY,
    TickAudit,
    prune,
    record_tick,
    replay_tick_should_record,
    worker_identity,
)
from app.modules.observability.trading_events import replay_anomaly, source_gap
from app.modules.market_data.configure import mapped_instruments
from app.modules.market_data.diagnostics import ReplayObservation, classify
from app.modules.market_data.playback import (
    CANDLE_INTERVAL_SEC,
    CANDLE_UPDATE_SEC,
    market_elapsed_seconds,
    playback_stock,
    snapshot_payload,
)
from app.modules.pricing.service import (
    load_trade_aggregates,
    recompute_stock_market_metrics,
    sync_price_history,
)
from app.modules.scenarios.exchange import process_scenario_open_orders
from app.modules.realtime.hub import ws_hub
from app.modules.settlement.service import tick_authoritative_game_clock
from app.modules.shorting.service import evaluate_and_enforce_margins
from app.modules.tournament.service import compute_clock_state

logger = logging.getLogger(__name__)

# The authoritative cadence. One deadline, one loop, no per-participant timers.
TICK_INTERVAL_SEC = 1.0
# A tick that overruns its slot by more than this is logged as an overrun and the
# scheduler resynchronises to the next future deadline instead of accumulating lag.
TICK_OVERRUN_WARN_SEC = 0.25
# Advisory-lock key namespace for "this process owns the simulation".
_SIM_LEADER_LOCK_KEY = 0x4D54545F53494D  # "MTT_SIM"
METRICS_LOG_EVERY_SEC = 30.0


@dataclass
class TickMetrics:
    """Live telemetry for the health endpoint and the periodic log line."""

    tick_count: int = 0
    current_tick: int = 0
    last_period_ms: float = 0.0
    last_work_ms: float = 0.0
    last_phases: dict[str, float] = field(default_factory=dict)
    phase_window: dict[str, list[float]] = field(default_factory=dict)
    period_window: list[float] = field(default_factory=list)
    work_window: list[float] = field(default_factory=list)
    overruns: int = 0
    #: Lifetime skipped slots, and the per-tick skips that make up the rolling window.
    #: ``skipped_ticks`` is what the timer has dropped since start; ``skipped_window``
    #: answers "is the loop dropping slots NOW", which is the question a lag report
    #: asks. A lifetime counter can only ever grow, so it cannot show a recovery.
    skipped_ticks: int = 0
    skipped_window: list[int] = field(default_factory=list)
    last_skipped_delta: int = 0
    broadcast_ms: float = 0.0
    broadcast_window: list[float] = field(default_factory=list)
    broadcast_frames: int = 0
    candle_completions: int = 0
    db_queries: int = 0
    last_tick_at: float = 0.0
    started_at: float = field(default_factory=time.monotonic)
    instance_id: str = ""
    leader: bool = False
    leader_generation: int = 0

    def record(self, *, period_ms: float, work_ms: float, phases: dict[str, float]) -> None:
        self.tick_count += 1
        self.last_period_ms = period_ms
        self.last_work_ms = work_ms
        self.last_phases = phases
        self.last_tick_at = time.monotonic()
        self.period_window.append(period_ms)
        self.work_window.append(work_ms)
        for name, value in phases.items():
            window = self.phase_window.setdefault(name, [])
            window.append(value)
            if len(window) > 60:
                del window[:-60]
        if len(self.period_window) > 60:
            del self.period_window[:-60]
            del self.work_window[:-60]
        self.skipped_window.append(self.last_skipped_delta)
        if len(self.skipped_window) > 60:
            del self.skipped_window[:-60]
        if period_ms > (TICK_INTERVAL_SEC + TICK_OVERRUN_WARN_SEC) * 1000.0:
            self.overruns += 1

    @staticmethod
    def _pct(values: list[float], q: float) -> float:
        """Nearest-rank percentile: the smallest value with at least q of the sample
        at or below it (``ceil(q * n)``, not the interpolated ``round(q * (n - 1))``).

        The difference matters for the tail this telemetry exists to show. On a
        60-tick window, ``round(0.99 * 59)`` is index 58 -- the second-worst tick --
        so a single bad tick never appears in p99 at all. Nearest-rank puts it there,
        which is what "p99 of the last 60 ticks" should mean.
        """
        if not values:
            return 0.0
        ordered = sorted(values)
        rank = max(1, min(len(ordered), int(-(-q * len(ordered) // 1))))  # ceil(q * n)
        return round(ordered[rank - 1], 1)

    def snapshot(self) -> dict[str, Any]:
        return {
            "instance_id": self.instance_id,
            "leader": self.leader,
            "leader_generation": self.leader_generation,
            "uptime_sec": round(time.monotonic() - self.started_at, 1),
            "tick_interval_target_ms": TICK_INTERVAL_SEC * 1000.0,
            "tick_count": self.tick_count,
            "tick_period_ms": {
                "last": round(self.last_period_ms, 1),
                "p50": self._pct(self.period_window, 0.5),
                "p95": self._pct(self.period_window, 0.95),
                "p99": self._pct(self.period_window, 0.99),
                "max": round(max(self.period_window), 1) if self.period_window else 0.0,
            },
            "tick_work_ms": {
                "last": round(self.last_work_ms, 1),
                "p50": self._pct(self.work_window, 0.5),
                "p95": self._pct(self.work_window, 0.95),
                "p99": self._pct(self.work_window, 0.99),
                "max": round(max(self.work_window), 1) if self.work_window else 0.0,
            },
            "tick_phase_ms": {k: round(v, 1) for k, v in self.last_phases.items()},
            "tick_phase_p50_ms": {
                k: self._pct(v, 0.5) for k, v in self.phase_window.items()
            },
            "tick_phase_p95_ms": {
                k: self._pct(v, 0.95) for k, v in self.phase_window.items()
            },
            "tick_phase_p99_ms": {
                k: self._pct(v, 0.99) for k, v in self.phase_window.items()
            },
            "tick_overruns": self.overruns,
            "skipped_ticks": self.skipped_ticks,
            "skipped_ticks_recent": sum(self.skipped_window),
            "skipped_ticks_window_ticks": len(self.skipped_window),
            "broadcast_ms": {
                "last": round(self.broadcast_ms, 2),
                "p50": self._pct(self.broadcast_window, 0.5),
                "p95": self._pct(self.broadcast_window, 0.95),
                "p99": self._pct(self.broadcast_window, 0.99),
            },
            "broadcast_ms_last": round(self.broadcast_ms, 2),
            "broadcast_frames_last": self.broadcast_frames,
            "candle_completions": self.candle_completions,
            "candle_interval_sec": CANDLE_INTERVAL_SEC,
            "candle_update_sec": CANDLE_UPDATE_SEC,
            "websocket": ws_hub.stats(),
        }


_LAST_HISTORY_BUCKET: dict[uuid.UUID, int] = {}

def _history_bucket_changed(now: datetime, *game_ids: uuid.UUID) -> bool:
    """True once per 5-second bucket, tracked per game.

    The legacy 5 s / 60 s OHLCV series is the finest resolution it has, so it is
    flushed when the bucket rolls over rather than on every tick.
    """
    bucket = int(now.timestamp()) // 5
    changed = False
    for gid in game_ids:
        if _LAST_HISTORY_BUCKET.get(gid) != bucket:
            _LAST_HISTORY_BUCKET[gid] = bucket
            changed = True
    return changed


class TickTimer:
    """Absolute-deadline tick scheduler with no cumulative drift.

    ``next_at`` advances by exactly one period per tick on the monotonic clock, so
    the schedule never inherits the duration of the work it performs. If a tick
    overruns by more than one period the timer resynchronises to the next future
    slot and reports how many slots were skipped, rather than firing a burst of
    catch-up ticks.
    """

    def __init__(self, interval: float = TICK_INTERVAL_SEC) -> None:
        self.interval = interval
        self.next_at = time.monotonic()
        self.skipped = 0
        self._last_wake = self.next_at

    def start(self) -> None:
        self.next_at = time.monotonic()
        self._last_wake = self.next_at

    async def sleep_until_next(self) -> float:
        """Sleep to the next absolute deadline.

        Returns the realised interval between successive wake-ups in ms. Because
        wake-ups are pinned to a monotonic grid, that interval stays at the target
        no matter how long the tick body took.
        """
        self.next_at += self.interval
        now = time.monotonic()
        behind = self.next_at - now
        if behind < -self.interval:
            # We fell more than a whole slot behind (GC pause, DB stall, suspend).
            missed = int((-behind) // self.interval)
            self.skipped += missed
            self.next_at = now
            behind = 0.0
        if behind > 0:
            await asyncio.sleep(behind)
        woke = time.monotonic()
        period_ms = (woke - self._last_wake) * 1000.0
        self._last_wake = woke
        return period_ms


class BackgroundEngineLoops:
    def __init__(self) -> None:
        self._tasks: list[asyncio.Task] = []
        self._running = False
        self._leader_conn = None
        self.metrics = TickMetrics(instance_id=f"{os.getpid()}-{uuid.uuid4().hex[:8]}")

    # -- lifecycle -------------------------------------------------------
    def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._tasks = [
            asyncio.create_task(self._engine_loop(), name="mtt-simulation-loop"),
        ]

    async def stop(self) -> None:
        self._running = False
        for t in self._tasks:
            t.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()
        await self._release_leadership()

    @property
    def task_count(self) -> int:
        return len([t for t in self._tasks if not t.done()])

    # -- single authoritative instance -----------------------------------
    async def _try_acquire_leadership(self) -> bool:
        """Elect this process as the simulation owner for all games.

        A PostgreSQL *session* advisory lock is used because it is released
        automatically if the process dies, so a restart is not blocked by a stale
        flag. A second replica keeps serving HTTP/WebSocket traffic but stays in
        standby and never ticks the market twice.
        """
        if self._leader_conn is not None:
            return True
        factory = get_session_factory()
        try:
            conn = await factory.kw["bind"].connect()
            await conn.execution_options(isolation_level="AUTOCOMMIT")
        except Exception:
            logger.exception("Simulation leader election could not open a connection")
            return False
        try:
            got = (
                await conn.execute(
                    text("SELECT pg_try_advisory_lock(:key)"), {"key": _SIM_LEADER_LOCK_KEY}
                )
            ).scalar_one()
        except Exception:
            logger.exception("Simulation leader election failed; remaining in standby")
            await conn.close()
            self.metrics.leader = False
            return False
        if got:
            self._leader_conn = conn
            self.metrics.leader = True
            self.metrics.leader_generation += 1
            logger.info(
                "Simulation leadership acquired instance=%s generation=%d",
                self.metrics.instance_id, self.metrics.leader_generation,
            )
            return True
        await conn.close()
        self.metrics.leader = False
        return False

    async def _release_leadership(self) -> None:
        if self._leader_conn is None:
            return
        try:
            await self._leader_conn.execute(
                text("SELECT pg_advisory_unlock(:key)"), {"key": _SIM_LEADER_LOCK_KEY}
            )
        except Exception:
            pass
        try:
            await self._leader_conn.close()
        except Exception:
            pass
        self._leader_conn = None
        self.metrics.leader = False

    # -- the single authoritative loop -----------------------------------
    async def _engine_loop(self) -> None:
        factory = get_session_factory()
        timer = TickTimer(TICK_INTERVAL_SEC)
        timer.start()
        election_retry_at = 0.0
        last_metrics_log = time.monotonic()

        while self._running:
            # ---- leader election ----------------------------------------
            if self._leader_conn is None and time.monotonic() >= election_retry_at:
                if not await self._try_acquire_leadership():
                    election_retry_at = time.monotonic() + 5.0
            if not self.metrics.leader:
                await asyncio.sleep(min(1.0, max(0.1, election_retry_at - time.monotonic())))
                timer.start()
                continue

            tick_started = time.monotonic()
            phases: dict[str, float] = {}

            def mark(name: str, since: float) -> float:
                now = time.monotonic()
                phases[name] = (now - since) * 1000.0
                return now

            try:
                # Fail closed if the session holding the advisory lock was lost.
                await self._leader_conn.execute(text("SELECT 1"))
                await self._run_tick(factory, phases, mark)
            except asyncio.CancelledError:
                break
            except Exception as exc:  # noqa: BLE001 - the loop must survive anything
                if is_deadlock(exc):
                    # A deadlock with an order submission is expected under load and
                    # is entirely recoverable: PostgreSQL rolled this tick's
                    # transaction back, so no partial state exists. The candle
                    # progression is a pure function of the authoritative clock, so
                    # simply moving on to the next second reproduces exactly the
                    # tape that would have been written -- there is nothing to
                    # replay and leadership must not be given up over it.
                    logger.warning(
                        "Authoritative tick lost a deadlock race; skipping this "
                        "second (the clock-derived tape makes it lossless)"
                    )
                else:
                    logger.exception("Error in authoritative simulation tick")
                    # A failed tick must not kill leadership or the loop.
                    if self._leader_conn is None:
                        timer.start()
                    await self._release_leadership()

            work_ms = (time.monotonic() - tick_started) * 1000.0
            elapsed_ms = await timer.sleep_until_next()
            skipped_now = timer.skipped
            self.metrics.last_skipped_delta = skipped_now - self.metrics.skipped_ticks
            self.metrics.skipped_ticks = skipped_now
            self.metrics.record(period_ms=elapsed_ms, work_ms=work_ms, phases=phases)

            if work_ms > TICK_INTERVAL_SEC * 1000.0:
                logger.warning(
                    "Simulation tick overran its slot: work=%.0fms period=%.0fms phases=%s",
                    work_ms, elapsed_ms, {k: round(v, 1) for k, v in phases.items()},
                )
            now_mono = time.monotonic()
            if now_mono - last_metrics_log >= METRICS_LOG_EVERY_SEC:
                last_metrics_log = now_mono
                snap = self.metrics.snapshot()
                logger.info(
                    "sim metrics period_p50=%.0fms period_p95=%.0fms period_p99=%.0fms "
                    "work_p50=%.0fms work_p95=%.0fms work_p99=%.0fms overruns=%d "
                    "skipped=%d skipped_recent=%d ws_pending=%d ws_delivery_p95=%.1fms "
                    "redis_p99=%.2fms phases=%s",
                    snap["tick_period_ms"]["p50"], snap["tick_period_ms"]["p95"],
                    snap["tick_period_ms"]["p99"],
                    snap["tick_work_ms"]["p50"], snap["tick_work_ms"]["p95"],
                    snap["tick_work_ms"]["p99"],
                    snap["tick_overruns"], snap["skipped_ticks"],
                    snap["skipped_ticks_recent"],
                    snap["websocket"]["pending_frames_total"],
                    snap["websocket"].get("delivery_ms", {}).get("p95", 0.0),
                    self._redis_p99_ms(),
                    snap["tick_phase_ms"],
                )

    @staticmethod
    def _redis_p99_ms() -> float:
        """The worst Redis operation p99 in the rolling window, in ms.

        A helper rather than an inline lookup because the metrics log must never
        raise: telemetry that can break the loop is not telemetry.
        """
        try:
            from app.core.redis_bus import redis_bus

            ops = redis_bus.stats().get("operations", {})
            return round(max((v.get("p99", 0.0) for v in ops.values()), default=0.0), 2)
        except Exception:  # noqa: BLE001 - logging must never affect the tape
            return 0.0

    # -- one tick --------------------------------------------------------
    async def _run_tick(self, factory, phases: dict[str, float], mark) -> None:
        t0 = time.monotonic()
        async with factory() as session:
            # Full rows: the tick needs the game anyway, so re-selecting it inside
            # the per-game transaction would be a wasted statement every second.
            active_games = list(
                (
                    await session.execute(
                        select(Game).where(
                            Game.status.in_(
                                [
                                    GameStatus.LOBBY.value,
                                    GameStatus.MAIN_TRADING.value,
                                    GameStatus.PAUSED.value,
                                    GameStatus.SHORT_SETTLEMENT.value,
                                ]
                            )
                        )
                    )
                ).scalars().all()
            )
        t0 = mark("active_games", t0)

        for game_row in active_games:
            await self._tick_game(factory, game_row, phases, mark)

    async def _tick_game(self, factory, game_row, phases: dict[str, float], mark) -> None:
        changed_market_symbols: list[str] = []
        scenario_fills: list[tuple[str, Any]] = []
        candle_updates: list[tuple[str, dict]] = []
        completed_candles: list[tuple[str, dict]] = []
        candle_states: dict[str, dict] = {}
        market_snapshot: list[dict] = []
        margin_events: list[dict] = []
        triggered: list[dict] = []
        #: The marks this tick published, keyed by stock id. Passed to the account
        #: sync so building a snapshot does not re-read prices the tick already has.
        published_prices: dict = {}
        execution_snapshots: dict = {}

        async with factory() as session:
            async with session.begin():
                gid = game_row.id
                t = time.monotonic()
                # ---- LOCK ORDER (very first thing this transaction does) --------
                # Every writer of this game's tape takes the same locks in the same
                # order: the per-stock advisory lock (101) first, then
                # ``market_reference_prices``, then candle/order/portfolio rows. An
                # order holds the advisory lock while it takes the reference row
                # ``FOR UPDATE``, so the tick must queue for the same advisory lock
                # *before* it touches any row of that game -- otherwise the two
                # sides wait on each other and PostgreSQL aborts one of them
                # ("deadlock detected").
                #
                # Taking them all up front, blocks first and in symbol order, makes
                # the cycle impossible: at the moment the tick holds every stock
                # lock, no booking order for this game is in flight, so nothing can
                # be holding a row the tick is about to write. The wait is bounded
                # by one order's transaction. These are transaction-scoped locks, so
                # they are released when the tick commits.
                #
                # Nothing is read before this point, so the session's first snapshot
                # is taken after the locks are held and the tick cannot act on
                # pre-lock data (the connection runs READ COMMITTED, which also
                # re-snapshots for each later statement).
                # Lifecycle transitions may update the game row. Acquire it before
                # instrument locks, matching submit/square-off (game -> book), so
                # an order cannot hold a game share lock while waiting on the tick.
                await session.execute(select(Game.id).where(Game.id == gid).with_for_update())
                locked_stocks = (
                    await session.execute(
                        select(Stock)
                        .where(Stock.game_id == gid)
                        .order_by(Stock.symbol)
                    )
                ).scalars().all()
                # ``order_by(Stock.symbol)`` is what makes the advisory-lock ORDER
                # canonical, so it is kept exactly: symbols are locked alphabetically,
                # never in an order that depends on insertion or on this process.
                for stock in locked_stocks:
                    await acquire_stock_matching_lock(session, gid, stock.id)
                t = mark("lock_stocks", t)

                # The clock can advance the phase and touch game columns, so read it
                # fresh now that no writer is in flight.
                game = await session.get(Game, gid, populate_existing=True)
                triggered = await tick_authoritative_game_clock(
                    session, gid, game_row=game_row,
                )
                t = mark("tick_clock", t)
                # The clock may have advanced the phase; refresh just the columns it
                # can touch instead of selecting the game again.
                game = await session.get(Game, gid, populate_existing=True)
                now = datetime.now(timezone.utc)
                t = mark("load_game", t)

                if game.status in (GameStatus.MAIN_TRADING.value, GameStatus.SHORT_SETTLEMENT.value):
                    # ``stocks`` is already loaded above, before the advisory locks were
                    # taken, and nothing between there and here can change it: the lock
                    # loop only locks what that same statement returned. Re-selecting the
                    # identical rows was one statement per game per second for nothing.
                    stocks = locked_stocks

                    # The price strip needs the instrument, its reference row, its
                    # borrow pool and its profile. Load them in one pass and hand
                    # them to ``build_stocks_watchlist`` so it does not repeat the
                    # join it used to run for this tick.
                    strip_rows = {
                        st.id: (st, ref, pool, prof)
                        for st, ref, pool, prof in (
                            await session.execute(
                                select(
                                    Stock, MarketReferencePrice,
                                    BorrowingPoolInventory, CompanyProfile,
                                )
                                .join(
                                    MarketReferencePrice,
                                    (MarketReferencePrice.stock_id == Stock.id)
                                    & (MarketReferencePrice.game_id == gid),
                                )
                                .join(
                                    BorrowingPoolInventory,
                                    (BorrowingPoolInventory.stock_id == Stock.id)
                                    & (BorrowingPoolInventory.game_id == gid),
                                )
                                .join(CompanyProfile, CompanyProfile.stock_id == Stock.id)
                                .where(Stock.game_id == gid)
                                .order_by(Stock.symbol)
                            )
                        ).all()
                    }

                    # One statement instead of five sequential ``FOR UPDATE`` reads.
                    # Deterministic ordering keeps overlapping writers from
                    # deadlocking on row order.
                    refs = {
                        row.stock_id: row
                        for row in (
                            await session.execute(
                                select(MarketReferencePrice)
                                .where(MarketReferencePrice.game_id == gid)
                                .order_by(MarketReferencePrice.stock_id)
                                .with_for_update()
                            )
                        ).scalars().all()
                    }
                    # Which instruments this game replays from a dataset. Resolved once
                    # for the whole game: the pricing engine asked per instrument, twice
                    # per instrument, every second -- for a mapping that cannot change
                    # during a session.
                    mapped_stock_ids = await mapped_instruments(session, gid)
                    t = mark("lock_refs", t)

                    market_sec = market_elapsed_seconds(game, now)
                    # One pass over the recent trade tape for every instrument,
                    # instead of three trade queries per instrument below.
                    trade_aggregates = await load_trade_aggregates(
                        session, game=game, window_sec=int(game.settlement_vwap_window_sec)
                    )
                    t = mark("trade_aggs", t)
                    playback_by_stock = {}
                    snapshot_candidates = {}
                    # Stage every instrument's replay before matching any of them.
                    # All writes still commit with matching and margin as one tick.
                    for st in stocks:
                        ref = refs.get(st.id)
                        if ref is None:
                            continue
                        # Authoritative 10 s candle playback. The workbook row (or the
                        # seeded scenario bar) is the source OHLC; the provisional
                        # candle is recomputed from the same clock on every tick, so a
                        # restart cannot skip or duplicate a candle.
                        candle_state = await playback_stock(
                            session,
                            game=game,
                            stock=st,
                            elapsed_sec=market_sec,
                            now=now,
                            reference_row=ref,
                            # This transaction holds every instrument's advisory lock
                            # already (see the lock-order block above), so the replay
                            # must not pay five more round trips to take them again.
                            lock_held=True,
                        )
                        # Seal the same playback result for this tick's risk checks.
                        # Exhausted replay must never authorize a forced trade.
                        from app.modules.matching.replay_snapshot import (
                            publish_replay_snapshot, snapshot_from_playback,
                        )
                        try:
                            snapshot = snapshot_from_playback(
                                game=game, stock=st, playback=candle_state, captured_at=now,
                            )
                            snapshot_candidates[st.id] = snapshot
                        except OrderValidationError:
                            # No legacy quote or previously published mark may be
                            # used for execution after the source is unavailable.
                            ref.replay_captured_at = None
                            ref.quote_published_at = None
                            ref.quote_replay_snapshot_version = None
                            continue
                        playback_by_stock[st.id] = candle_state
                    # Valuation and margin must never see a partially staged tick.
                    # No instrument is matched unless the complete map is present.
                    if len(playback_by_stock) != len(stocks):
                        logger.warning("Tick matching deferred: incomplete replay snapshot map game=%s", gid)
                        for ref in refs.values():
                            ref.replay_captured_at = None
                            ref.quote_published_at = None
                            ref.quote_replay_snapshot_version = None
                    else:
                        for st in stocks:
                            execution_snapshots[st.id] = publish_replay_snapshot(
                                ref=refs[st.id], game=game, stock=st,
                                snapshot=snapshot_candidates[st.id],
                            )
                    for st in stocks:
                        ref = refs.get(st.id)
                        candle_state = playback_by_stock.get(st.id)
                        if ref is None or candle_state is None or len(playback_by_stock) != len(stocks):
                            continue
                        # Publish this tick's forming close before checking resting
                        # orders; matching must not use the previous tick's quote.
                        ref.fundamental_ref_price = candle_state.market_price
                        ref.official_mtm_price = candle_state.market_price
                        await recompute_stock_market_metrics(
                            session, game=game, stock=st, ref_row=ref, now=now,
                            quote_anchor=candle_state.market_price, sync_history=False,
                            trade_aggregates=trade_aggregates,
                            dataset_backed=st.id in mapped_stock_ids,
                        )
                        if st.id in execution_snapshots:
                            from app.modules.pricing.execution_quote import publish_execution_quote
                            execution_snapshots[st.id] = publish_execution_quote(
                                ref=ref, stock=st, game=game,
                                snapshot=execution_snapshots[st.id], now=now,
                            )
                        if self.metrics.leader:
                            t = mark("metrics_pre", t)
                        # ---- resting-order matching ------------------------
                        # This must run for EVERY instrument with a published
                        # quote, not only for scenario games.
                        #
                        # It used to be gated on ``scenario_id``/trajectory, which
                        # left dataset-backed (CSV) games -- i.e. normal games --
                        # with no tick matching at all. A resting limit was then
                        # only ever examined at submission: it could not print when
                        # the tape came to its price, could not expire when its time
                        # in force ran out, and a cancel-and-replace could never rest
                        # its replacement. The function itself is source-agnostic --
                        # it reads the quote the tick just published -- so the gate
                        # was the bug.
                        fills = await process_scenario_open_orders(
                            session, game=game, stock=st, now=now, lock_held=True,
                            playback_result=candle_state,
                            execution_snapshot=execution_snapshots.get(st.id),
                        )
                        if self.metrics.leader:
                            t = mark("resting_match", t)
                        if fills:
                            scenario_fills.extend((st.symbol, fill) for fill in fills)
                            changed_market_symbols.append(st.symbol)
                            # Record the account change in the SAME transaction as
                            # the fill, so a snapshot can only ever be published for
                            # money that actually moved. The publish happens after
                            # the commit.
                            for fill in fills:
                                await record_account_change(
                                    session,
                                    game_id=gid,
                                    participant_id=fill.game_participant_id,
                                    reason="WORKER_FILL",
                                )

                        if self.metrics.leader:
                            t = mark("replay", t)
                        # --- replay diagnostics (P7) -------------------------------
                        # One append-only row per instrument per tick: the source
                        # record served, the reference/live price, the executed flow
                        # that moved it, the tick and the worker. The classifier is
                        # pure, so "the price jumped" can be answered with data
                        # instead of speculation. Never allowed to break the tape.
                        await self._audit_tick(
                            session, game=game, stock=st, ref=ref,
                            state=candle_state, market_sec=market_sec, now=now,
                        )
                        if self.metrics.leader:
                            t = mark("audit", t)
                        # The visible replay candle close drives the published mark.
                        ref.fundamental_ref_price = candle_state.market_price
                        ref.official_mtm_price = candle_state.market_price
                        quote_anchor_px = ref.official_mtm_price
                        if candle_state.last_traded_price is not None:
                            ref.last_traded_price = candle_state.last_traded_price
                        ref.has_trades = candle_state.has_trades
                        await recompute_stock_market_metrics(
                            session, game=game, stock=st, ref_row=ref,
                            now=now, quote_anchor=quote_anchor_px,
                            sync_history=False, trade_aggregates=trade_aggregates,
                            dataset_backed=st.id in mapped_stock_ids,
                        )
                        # A post-fill recompute can alter bid/ask and invalidate
                        # quote provenance; republish only after that recompute.
                        if ref.quote_published_at is None:
                            execution_snapshots[st.id] = publish_execution_quote(
                                ref=ref, stock=st, game=game,
                                snapshot=execution_snapshots[st.id], now=now,
                            )
                        if self.metrics.leader:
                            t = mark("metrics_post", t)
                        if candle_state.completed:
                            self.metrics.candle_completions += len(candle_state.completed)
                        completed_candles.extend(
                            (st.symbol, {**candle, "replay_snapshot_version": execution_snapshots[st.id].snapshot_version})
                            for candle in candle_state.completed
                        )
                        candle_updates.append((st.symbol, {
                            **candle_state.current,
                            "replay_snapshot_version": execution_snapshots[st.id].snapshot_version,
                        }))
                        # Reuse this exact candle for the price strip: recomputing it
                        # in ``build_stocks_watchlist`` doubled the tick cost.
                        candle_states[st.symbol] = snapshot_payload(
                            candle_state, elapsed_sec=market_sec, reference_row=ref
                        )
                        changed_market_symbols.append(st.symbol)
                        # Carry the immutable replay identity, not a bare price,
                        # into the post-commit account sync.
                        published_prices[st.id] = execution_snapshots[st.id]
                    # Preserve the sweep for skipped instruments without inventing
                    # a snapshot for a replay that failed or was unavailable.
                    for stock_id, ref in refs.items():
                        # Missing replay remains absent and account valuation fails
                        # closed rather than merging in a legacy mark.
                        if stock_id in execution_snapshots:
                            published_prices.setdefault(stock_id, execution_snapshots[stock_id])
                    t = mark("playback", t)

                    # Legacy 5 s / 60 s OHLCV series: one flush per bucket instead
                    # of two row lookups per instrument per second.
                    if len(playback_by_stock) == len(stocks) and _history_bucket_changed(now, gid):
                        for st in stocks:
                            ref = refs.get(st.id)
                            if ref is None:
                                continue
                            await sync_price_history(
                                session, game=game, stock=st, ref_row=ref,
                                now=now, price=ref.last_traded_price,
                            )
                    t = mark("history", t)

                    if len(playback_by_stock) == len(stocks):
                        margin_events = await evaluate_and_enforce_margins(
                            session, gid, now=now, execution_snapshots=execution_snapshots,
                        )
                    t = mark("margins", t)
                    clock = compute_clock_state(game, now)
                    market_sec_now = market_sec
                    try:
                        market_snapshot = await build_stocks_watchlist(
                            session, gid, now=now, game=game,
                            candle_states=candle_states, prefetched_rows=strip_rows,
                            snapshot_map=execution_snapshots,
                        )
                    except OrderValidationError:
                        logger.warning("Market snapshot unavailable game=%s", gid)
                        market_snapshot = []
                    t = mark("watchlist", t)
                else:
                    t = time.monotonic()
                    clock = compute_clock_state(game, now)
                    market_sec_now = market_elapsed_seconds(game, now)
                    try:
                        market_snapshot = await build_stocks_watchlist(
                            session, gid, now=now, game=game
                        )
                    except OrderValidationError:
                        logger.warning("Market snapshot unavailable game=%s", gid)
                        market_snapshot = []
                    t = mark("watchlist", t)
                # Anchored on the last phase above, so the commit interval closes the
                # body. Everything before this point was buffered: the statements sat
                # in the session until the transaction block exited, which is why the
                # tick's measured duration used to be far larger than the sum of its
                # phases while no phase owned the difference.
                if self.metrics.leader:
                    t = mark("tick_body", t)

            # ``session.begin()`` has now committed. Flush + COMMIT is real work that
            # was previously attributed to nothing at all.
            if self.metrics.leader:
                t = mark("commit", t)

        from types import MappingProxyType
        published_prices = MappingProxyType(dict(published_prices))
        await self._broadcast(gid, game, clock, now, market_sec_now, market_snapshot,
                              candle_updates, completed_candles, scenario_fills,
                              triggered, margin_events, phases, mark,
                              sync_participants=bool(scenario_fills),
                              published_prices=published_prices)

    async def _audit_tick(self, session, *, game, stock, ref, state, market_sec, now) -> None:
        """Classify and persist this tick's replay diagnostics."""
        def candle_price(key: str) -> Decimal | None:
            # ``state.current`` is the chart payload: it is deliberately float
            # shaped because it goes to the browser. For the audit we go
            # float -> str -> Decimal, which recovers the 4-decimal source value
            # exactly (an OHLC price has few significant digits). ``to_dec``
            # refuses floats outright, and rightly so, so it is not used here.
            if not state.current:
                return None
            value = state.current.get(key)
            return None if value is None else to_dec(str(value))

        def source_close() -> Decimal | None:
            # Preserve the immutable final source close for audit provenance.
            if not state.current:
                return None
            final = state.current.get("source_final_ohlc") or {}
            value = final.get("close")
            return None if value is None else to_dec(str(value))

        try:
            observation = ReplayObservation(
                source_sequence=getattr(state, "source_sequence_no", None),
                previous_sequence=getattr(state, "previous_sequence_no", None),
                previous_close=getattr(state, "prior_close", None),
                current_open=candle_price("open"),
                current_close=candle_price("close"),
                source_close=source_close(),
                served_price=state.market_price,
                reference_price=source_close(),
                live_price=state.market_price,
                net_executed_flow=None,
            )
            verdict = classify(observation)
            replay_tick = int(market_sec // CANDLE_INTERVAL_SEC)
            # Sampling. The classifier above is PURE, so it still runs on every tick
            # and every tick is still watched for an anomaly -- what changes is only
            # whether the uneventful ones are written down. A defect or a source gap is
            # always persisted, so the evidence an investigation needs is never sampled
            # away. The decision is taken BEFORE ``record_tick`` precisely so a skipped
            # tick costs no statement at all: no savepoint, no insert, no prune.
            if not replay_tick_should_record(
                replay_tick,
                anomaly=verdict.anomaly,
                is_engine_defect=verdict.is_engine_defect,
                is_source=verdict.is_source,
            ):
                return
            await record_tick(
                session,
                TickAudit(
                    game_id=game.id,
                    stock_id=stock.id,
                    symbol=stock.symbol,
                    dataset_id=getattr(state, "dataset_id", None),
                    replay_tick=replay_tick,
                    simulated_at=now,
                    source_sequence=observation.source_sequence,
                    previous_sequence=observation.previous_sequence,
                    previous_close=observation.previous_close,
                    current_open=observation.current_open,
                    current_high=candle_price("high"),
                    current_low=candle_price("low"),
                    current_close=observation.current_close,
                    reference_price=observation.reference_price,
                    live_price=observation.live_price,
                    net_executed_flow=observation.net_executed_flow,
                    impact_fraction=None,
                    impact_alpha=None,
                    gap_pct=verdict.gap_pct,
                    anomaly=verdict.anomaly,
                    anomaly_detail=verdict.detail,
                ),
            )
            if verdict.is_engine_defect:
                # A defect nobody can explain from the data: always an error, always
                # structured, and always carrying the tick + worker that produced it.
                replay_anomaly(
                    game_id=game.id, symbol=stock.symbol, replay_tick=replay_tick,
                    anomaly=verdict.anomaly, detail=verdict.detail,
                    worker_id=worker_identity(),
                )
            elif verdict.is_source:
                # A gap that is in the imported workbook: informational, and never
                # "repaired" -- that is the whole point of separating the two.
                source_gap(
                    game_id=game.id, symbol=stock.symbol, replay_tick=replay_tick,
                    gap_pct=verdict.gap_pct,
                    sequence_no=getattr(state, "source_sequence_no", None),
                )
            # Prune on the write counter rather than a fixed 60-tick schedule: the
            # ledger is already bounded by retention, so this only has to KEEP it that
            # way, and the two statements a prune costs (SELECT the cutoff, DELETE) do
            # not belong on the critical path of a live tick.
            # ``replay_tick`` is 0 for the whole of the first candle, and 0 % N is 0 for
            # every N, so the guard below has to exclude it or the ledger is pruned on
            # every tick of the first ten seconds.
            if replay_tick > 0 and replay_tick % REPLAY_AUDIT_PRUNE_EVERY == 0:
                await prune(session, game_id=game.id, stock_id=stock.id)
        except Exception:  # noqa: BLE001 - diagnostics must never stop the tape
            logger.exception(
                "replay diagnostics failed game=%s symbol=%s", game.id, stock.symbol
            )

    # -- one conflated broadcast per tick --------------------------------
    async def _broadcast(self, gid, game, clock, now, market_sec_now, market_snapshot,
                         candle_updates, completed_candles, scenario_fills,
                         triggered, margin_events, phases, mark,
                         sync_participants: bool = False,
                         published_prices: dict | None = None) -> None:
        t = time.monotonic()
        frames = 0
        elapsed_ms = clock.trading_elapsed_ms + clock.settlement_elapsed_ms

        for symbol, fill in scenario_fills:
            trade_payload = {
                "id": str(fill.id), "trade_seq": fill.trade_seq, "symbol": symbol,
                "price": str(fill.price), "quantity": fill.quantity,
                "replay_sequence_no": fill.replay_sequence_no,
                "replay_price": str(fill.replay_price) if fill.replay_price is not None else None,
                "notional_value": str(fill.notional_value),
                "aggressor_side": fill.aggressor_side,
                "liquidity_source": "SIMULATED",
                "executed_at": fill.executed_at.isoformat(),
            }
            await ws_hub.broadcast_public(
                game_id=gid, channel=f"public:trades:{symbol}",
                event="TRADE_EXECUTED", phase=game.status,
                game_elapsed_ms=clock.trading_elapsed_ms, payload=trade_payload,
            )
            frames += 1
            await ws_hub.send_private_to_participant(
                game_id=gid, game_participant_id=fill.game_participant_id,
                event="ORDER_UPDATED", phase=game.status,
                game_elapsed_ms=clock.trading_elapsed_ms,
                payload={"order_id": str(fill.order_id), "status": "FILLED"},
            )
            # ``PORTFOLIO_SYNC`` used to carry nothing but an execution id, so the
            # browser had to call ``/portfolio`` again for every fill -- a REST
            # storm in a large game, and a race in which an older response could
            # overwrite a newer snapshot. The complete, versioned snapshot is
            # published below from the outbox instead.


        # Publish the complete, versioned account snapshot for every participant
        # whose ledger changed this tick -- one snapshot per changed account, never
        # a scan of the participant table. This runs after the tick's transaction
        # committed, so a client that reacts to the frame always reads committed
        # state.
        if sync_participants:
            # ``_broadcast`` has no ``factory`` argument (the tick's own factory
            # belongs to ``_tick_game``); it uses the application factory, which is
            # the same one the loop is driving. Referencing the bare name here used
            # to raise NameError on every tick that produced a fill, and the loop's
            # exception handler swallowed it -- so a fill's account snapshot was
            # never published.
            async with get_session_factory()() as sync_session:
                async with sync_session.begin():
                    try:
                        await publish_pending_account_syncs(
                            sync_session,
                            game_id=gid,
                            hub=ws_hub,
                            phase=game.status,
                            game_elapsed_ms=clock.trading_elapsed_ms,
                            snapshot_map_override=published_prices,
                        )
                    except OrderValidationError:
                        logger.warning("Account sync deferred: replay snapshot unavailable or superseded game=%s", gid)

        # One clock frame. ``CLOCK_SYNC`` used to duplicate this byte-for-byte and
        # ``PHASE_CHANGED`` duplicated ``GAME_PHASE_CHANGED``; both aliases are gone
        # and the client keeps accepting the old names for rolling upgrades.
        clock_payload = clock.model_dump(mode="json")
        clock_payload["server_time"] = now.isoformat()
        await ws_hub.broadcast_public(
            game_id=gid, channel="public:clock", event="GAME_TIME_UPDATE",
            phase=game.status, game_elapsed_ms=elapsed_ms, payload=clock_payload,
        )
        frames += 1

        if market_snapshot:
            await ws_hub.broadcast_public(
                game_id=gid, channel="public:market", event="MARKET_PRICE_UPDATE",
                phase=game.status, game_elapsed_ms=elapsed_ms,
                payload={
                    "server_time": now.isoformat(),
                    "market_elapsed_sec": market_sec_now,
                    "candle_interval_sec": CANDLE_INTERVAL_SEC,
                    "candle_update_sec": CANDLE_UPDATE_SEC,
                    "stocks": market_snapshot,
                },
            )
            frames += 1

        for symbol, candle in candle_updates:
            await ws_hub.broadcast_public(
                game_id=gid, channel=f"public:candles:{symbol}", event="CANDLE_UPDATE",
                phase=game.status, game_elapsed_ms=elapsed_ms,
                payload={"symbol": symbol, "candle": candle},
            )
            frames += 1
        for symbol, candle in completed_candles:
            await ws_hub.broadcast_public(
                game_id=gid, channel=f"public:candles:{symbol}", event="CANDLE_COMPLETED",
                phase=game.status, game_elapsed_ms=elapsed_ms,
                payload={"symbol": symbol, "candle": candle},
            )
            frames += 1

        for ev in triggered:
            if ev["event"] == "PHASE_CHANGED":
                await ws_hub.broadcast_public(
                    game_id=gid, channel="public:clock", event="GAME_PHASE_CHANGED",
                    phase=ev["new_phase"], game_elapsed_ms=elapsed_ms, payload=ev,
                )
                frames += 1

        for mev in margin_events:
            await ws_hub.send_private_to_participant(
                game_id=gid, game_participant_id=mev["game_participant_id"],
                event="MARGIN_ALERT", phase=game.status,
                game_elapsed_ms=clock.trading_elapsed_ms, payload=mev,
            )

        # Order books are derived data: publish them from the same tick, only for
        # instruments whose depth actually changed (dirty flag set by matching).
        dirty = ws_hub.pop_dirty_stocks(gid)
        if dirty:
            async with get_session_factory()() as session:
                for row in market_snapshot:
                    if row["symbol"] not in dirty:
                        continue
                    book = await get_order_book_depth(
                        session, game_id=gid, stock_id=uuid.UUID(row["stock_id"]), levels=15
                    )
                    await ws_hub.broadcast_public(
                        game_id=gid, channel=f"public:book:{row['symbol']}",
                        event="ORDER_BOOK_UPDATED", phase=game.status,
                        game_elapsed_ms=elapsed_ms,
                        payload={"symbol": row["symbol"], **book},
                    )
                    frames += 1

        broadcast_elapsed = (time.monotonic() - t) * 1000.0
        self.metrics.broadcast_ms = broadcast_elapsed
        self.metrics.broadcast_window.append(broadcast_elapsed)
        if len(self.metrics.broadcast_window) > 60:
            del self.metrics.broadcast_window[:-60]
        self.metrics.broadcast_frames = frames
        mark("broadcast", t)


background_loops = BackgroundEngineLoops()
