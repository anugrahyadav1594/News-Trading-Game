"""Persist and read the replay audit ledger.

The engine calls :func:`record_tick` once per instrument per authoritative tick.
Everything it needs is already computed by ``playback_stock`` — this module only
decides what to store, prunes old rows, and exposes read helpers for the admin
diagnostics endpoint and for the tests.

Design notes
------------
* **Append-only, idempotent.** The unique key is
  ``(game, stock, replay_tick)``; a retried tick (deadlock retry, worker restart)
  updates its own row instead of adding a second one, so the ledger can never
  report a duplicate that did not happen.
* **Bounded.** Only the newest ``REPLAY_AUDIT_RETENTION`` ticks per instrument are
  kept. The ledger is a diagnostic window, not a second tape; the tape itself is
  ``market_candles``, which is already durable and immutable.
* **Never on the read path.** HTTP state/chart requests do not write audit rows.
"""

from __future__ import annotations

import logging
import os
import uuid
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal

from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.decimal_utils import to_dec
from app.models.market import ReplayAuditTick

logger = logging.getLogger(__name__)

#: How many ticks per instrument are kept. 900 ticks is 2.5 hours of 10 s candles:
#: far more than a tournament session, and bounded at ~900 x 5 rows per game.
REPLAY_AUDIT_RETENTION = int(os.getenv("REPLAY_AUDIT_RETENTION", "900"))

#: Set ``REPLAY_AUDIT_ENABLED=false`` to turn the ledger off (e.g. on a small plan).
REPLAY_AUDIT_ENABLED = os.getenv("REPLAY_AUDIT_ENABLED", "true").strip().lower() not in {
    "0",
    "false",
    "no",
}

#: Write every Nth tick per instrument. 1 = every tick (the old behaviour).
#:
#: WHY SAMPLING EXISTS. The ledger used to be written for every instrument on every
#: tick: five instruments x one second is five INSERTs, five SAVEPOINT pairs and a
#: retention query per instrument per minute, all inside the authoritative
#: transaction that every order also has to wait behind. Measured on the load
#: harness, that was 10-15 of the ~114 statements a tick issued and a large share
#: of its 74 ms of SQL.
#:
#: Sampling is safe for the purpose the ledger exists for -- investigating a price
#: gap or a replay defect after the fact -- because the evidence that matters is
#: kept: see ``replay_tick_should_record``.
REPLAY_AUDIT_SAMPLE_EVERY = max(1, int(os.getenv("REPLAY_AUDIT_SAMPLE_EVERY", "10")))

#: An anomaly is never sampled away.
#:
#: A tick whose classifier returned anything other than "clean" is exactly what the
#: ledger is for, so it is always written. That keeps a defect fully reconstructable
#: even at a 10:1 sample rate, and it means turning the rate down cannot hide a
#: problem -- it only thins the uneventful tape around it.
def replay_tick_should_record(replay_tick: int, *, anomaly: str | None, is_engine_defect: bool, is_source: bool) -> bool:
    # Never drop a defect or a source gap: those are the rows an investigation needs.
    if is_engine_defect or is_source or anomaly:
        return True
    if REPLAY_AUDIT_SAMPLE_EVERY <= 1:
        return True
    return replay_tick % REPLAY_AUDIT_SAMPLE_EVERY == 0


#: Prune once every N audit writes per instrument rather than every 60 ticks.
#:
#: ``prune`` is a SELECT (find the cutoff) followed by a DELETE; running it on a
#: schedule adds two statements per instrument per minute for a table that is
#: already bounded. Amortising it changes the steady-state size of the ledger by a
#: few ticks and removes it from the per-tick budget almost entirely.
REPLAY_AUDIT_PRUNE_EVERY = max(1, int(os.getenv("REPLAY_AUDIT_PRUNE_EVERY", "600")))

_WORKER_ID = f"{os.getpid()}@{os.uname().nodename}" if hasattr(os, "uname") else str(os.getpid())


def worker_identity() -> str:
    """Stable identity of this process for the audit trail."""
    return _WORKER_ID


@dataclass(frozen=True)
class TickAudit:
    """What one replay tick recorded about one instrument."""

    game_id: uuid.UUID
    stock_id: uuid.UUID
    symbol: str
    dataset_id: uuid.UUID | None
    replay_tick: int
    simulated_at: datetime
    source_sequence: int | None
    previous_sequence: int | None
    previous_close: Decimal | None
    current_open: Decimal | None
    current_high: Decimal | None
    current_low: Decimal | None
    current_close: Decimal | None
    reference_price: Decimal | None
    live_price: Decimal | None
    net_executed_flow: Decimal | None
    impact_fraction: Decimal | None
    impact_alpha: Decimal | None
    gap_pct: Decimal | None
    anomaly: str
    anomaly_detail: str | None

    def as_payload(self) -> dict[str, object]:
        def s(value: Decimal | None) -> str | None:
            return None if value is None else str(value)

        return {
            "symbol": self.symbol,
            "dataset_id": str(self.dataset_id) if self.dataset_id else None,
            "replay_tick": self.replay_tick,
            "simulation_worker_id": worker_identity(),
            "simulated_at": self.simulated_at.isoformat(),
            "source_sequence": self.source_sequence,
            "previous_sequence": self.previous_sequence,
            "previous_close": s(self.previous_close),
            "current_open": s(self.current_open),
            "current_high": s(self.current_high),
            "current_low": s(self.current_low),
            "current_close": s(self.current_close),
            "reference_price": s(self.reference_price),
            "live_price": s(self.live_price),
            "net_executed_flow": s(self.net_executed_flow),
            "impact_fraction": s(self.impact_fraction),
            "impact_alpha": s(self.impact_alpha),
            "gap_pct": s(self.gap_pct),
            "anomaly": self.anomaly,
            "anomaly_detail": self.anomaly_detail,
        }


async def record_tick(session: AsyncSession, audit: TickAudit) -> None:
    """Upsert one tick row. Never raises into the tick path.

    ``INSERT ... ON CONFLICT DO UPDATE`` on the natural key, so:
    * a **retried** tick (deadlock retry, worker restart) rewrites its own row;
    * a tick written earlier in the *same, still uncommitted* transaction is
      updated rather than duplicated -- an ORM read-then-write would miss it;
    * two workers racing on the same tick converge on one row instead of one of
      them failing the tape's transaction.
    """
    if not REPLAY_AUDIT_ENABLED:
        return
    # The row is written inside a SAVEPOINT. A swallowed exception is not enough:
    # in PostgreSQL the *transaction* is already aborted from the moment the
    # statement fails, so the next statement on the caller's session (the
    # playback's own UPDATEs) would raise "current transaction is aborted" and the
    # whole tape would die. Rolling back to the savepoint discards only the audit
    # row and leaves the transaction healthy.
    savepoint = await session.begin_nested()
    try:
        statement = (
            pg_insert(ReplayAuditTick)
            .values(
                game_id=audit.game_id,
                stock_id=audit.stock_id,
                symbol=audit.symbol,
                dataset_id=audit.dataset_id,
                replay_tick=audit.replay_tick,
                simulation_worker_id=worker_identity(),
                simulated_at=audit.simulated_at,
                source_sequence=audit.source_sequence,
                previous_sequence=audit.previous_sequence,
                previous_close=audit.previous_close,
                current_open=audit.current_open,
                current_high=audit.current_high,
                current_low=audit.current_low,
                current_close=audit.current_close,
                reference_price=audit.reference_price,
                live_price=audit.live_price,
                net_executed_flow=audit.net_executed_flow,
                impact_fraction=audit.impact_fraction,
                impact_alpha=audit.impact_alpha,
                gap_pct=audit.gap_pct,
                anomaly=audit.anomaly,
                anomaly_detail=audit.anomaly_detail,
                created_at=audit.simulated_at,
            )
            .on_conflict_do_update(
                constraint="uq_replay_audit_game_stock_tick",
                set_={
                    "symbol": audit.symbol,
                    "dataset_id": audit.dataset_id,
                    "simulation_worker_id": worker_identity(),
                    "simulated_at": audit.simulated_at,
                    "source_sequence": audit.source_sequence,
                    "previous_sequence": audit.previous_sequence,
                    "previous_close": audit.previous_close,
                    "current_open": audit.current_open,
                    "current_high": audit.current_high,
                    "current_low": audit.current_low,
                    "current_close": audit.current_close,
                    "reference_price": audit.reference_price,
                    "live_price": audit.live_price,
                    "net_executed_flow": audit.net_executed_flow,
                    "impact_fraction": audit.impact_fraction,
                    "impact_alpha": audit.impact_alpha,
                    "gap_pct": audit.gap_pct,
                    "anomaly": audit.anomaly,
                    "anomaly_detail": audit.anomaly_detail,
                },
            )
        )
        await session.execute(statement)
        await savepoint.commit()
    except Exception:  # noqa: BLE001 - diagnostics must never break the tape
        # The caller's transaction is already in flight; a failure here would roll
        # the tape back. Discard only this row and report instead.
        await savepoint.rollback()
        logger.exception(
            "replay audit write failed game=%s symbol=%s tick=%s",
            audit.game_id,
            audit.symbol,
            audit.replay_tick,
        )


async def prune(session: AsyncSession, *, game_id: uuid.UUID, stock_id: uuid.UUID) -> None:
    """Keep only the newest ``REPLAY_AUDIT_RETENTION`` ticks for one instrument."""
    if not REPLAY_AUDIT_ENABLED:
        return
    cutoff = (
        await session.execute(
            select(ReplayAuditTick.replay_tick)
            .where(
                ReplayAuditTick.game_id == game_id,
                ReplayAuditTick.stock_id == stock_id,
            )
            .order_by(ReplayAuditTick.replay_tick.desc())
            .offset(REPLAY_AUDIT_RETENTION)
            .limit(1)
        )
    ).scalar_one_or_none()
    if cutoff is None:
        return
    await session.execute(
        delete(ReplayAuditTick).where(
            ReplayAuditTick.game_id == game_id,
            ReplayAuditTick.stock_id == stock_id,
            ReplayAuditTick.replay_tick <= cutoff,
        )
    )


async def recent_ticks(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    stock_id: uuid.UUID | None = None,
    limit: int = 200,
    only_anomalies: bool = False,
) -> list[ReplayAuditTick]:
    """Newest-first audit rows for a game (optionally one instrument)."""
    stmt = select(ReplayAuditTick).where(ReplayAuditTick.game_id == game_id)
    if stock_id is not None:
        stmt = stmt.where(ReplayAuditTick.stock_id == stock_id)
    if only_anomalies:
        stmt = stmt.where(ReplayAuditTick.anomaly != "NONE")
    stmt = stmt.order_by(ReplayAuditTick.replay_tick.desc()).limit(max(1, min(limit, 2000)))
    return list((await session.execute(stmt)).scalars().all())


def summarise(rows: list[ReplayAuditTick]) -> dict[str, object]:
    """Aggregate a window of ticks into the numbers the diagnostics UI shows."""
    counts: dict[str, int] = {}
    workers: set[str] = set()
    for row in rows:
        counts[row.anomaly] = counts.get(row.anomaly, 0) + 1
        workers.add(row.simulation_worker_id)
    ordered = sorted(rows, key=lambda r: r.replay_tick)
    gaps = [to_dec(r.gap_pct) for r in ordered if r.gap_pct is not None]
    return {
        "ticks": len(rows),
        "anomaly_counts": counts,
        "engine_defects": sum(
            v for k, v in counts.items() if k not in ("NONE", "SOURCE_GAP")
        ),
        "source_gaps": counts.get("SOURCE_GAP", 0),
        "workers": sorted(workers),
        "max_abs_gap_pct": str(max((abs(g) for g in gaps), default=Decimal("0"))),
        "first_tick": ordered[0].replay_tick if ordered else None,
        "last_tick": ordered[-1].replay_tick if ordered else None,
    }
