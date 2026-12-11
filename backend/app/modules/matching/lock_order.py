"""Canonical row-lock order, and a harness that proves the code obeys it.

Why this exists
---------------
Square-off and ordinary order entry touch the same rows: the game, the instrument,
the participant's portfolio, the long holding, the short position and the borrow
pool. PostgreSQL does not deadlock-*detect* its way out of a bad lock order -- it
aborts one transaction, and the participant sees a 500 seconds later. The brief
asks for "consistent lock order" as an explicit property, so it is written down
here once and verified by a test rather than asserted in a comment.

The rule
--------
A transaction that needs several of these rows must take them in this order:

    game → stock → portfolio → long holding → short position → borrow pool → order

Two locks at the same level are always taken in ascending primary key, so two
participants trading the same instrument cannot interleave differently.

How it is verified
------------------
``LockRecorder`` observes the statements a flow actually issues (``with_for_update``)
and returns the tables in the order they were locked. ``verify_lock_order`` then
compares that sequence with the canonical order. A flow that takes the pool before
the holding fails, with the exact offending pair in the message.
"""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass, field

#: The one permitted order. A table missing from this list may be locked freely.
CANONICAL_LOCK_ORDER: tuple[str, ...] = (
    "games",
    "stocks",
    "player_portfolios",
    "player_stock_holdings",
    "short_positions",
    "stock_borrow_pools",
    "orders",
)

_RANK = {name: index for index, name in enumerate(CANONICAL_LOCK_ORDER)}


@dataclass
class LockRecorder:
    """Records the tables a session locked, in acquisition order."""

    tables: list[str] = field(default_factory=list)

    def record(self, table_name: str | None) -> None:
        if table_name and table_name in _RANK:
            self.tables.append(table_name)

    def reset(self) -> None:
        self.tables.clear()


def verify_lock_order(tables: list[str]) -> list[str]:
    """Return the lock-order violations in ``tables`` (empty == correct).

    Re-acquiring a row the transaction already holds is free: PostgreSQL does not
    queue on a lock you own, so it cannot deadlock and is not reported. A violation
    is therefore a *new* table taken while a higher-ranked table is already held --
    for example taking ``player_portfolios`` after ``short_positions``.
    """
    violations: list[str] = []
    held: dict[str, int] = {}
    for name in tables:
        if name not in _RANK:
            continue
        if name in held:  # already held by this transaction: a no-op, not a risk
            continue
        rank = _RANK[name]
        for held_name, held_rank in held.items():
            if held_rank > rank:
                violations.append(
                    f"{name} (rank {rank}) locked after {held_name} (rank {held_rank})"
                )
        held[name] = rank
    return violations


def locked_table_names(statement) -> list[str]:
    """Best-effort extraction of the tables a ``SELECT ... FOR UPDATE`` locks."""
    if statement is None:
        return []
    if getattr(statement, "_for_update_arg", None) is None:
        return []
    names: list[str] = []
    try:
        froms = statement.get_final_froms()
    except Exception:  # pragma: no cover - defensive: not all statements expose this
        return []
    for element in froms:
        name = getattr(element, "name", None) or getattr(element, "__tablename__", None)
        if name:
            names.append(str(name))
    return names


@contextmanager
def recording_locks(session):
    """Instrument ONE session's ``execute`` for the duration of the block.

    Scoping to the instance matters: a process-wide hook would also capture the
    locks of fixtures, teardowns and any other session alive at the same moment,
    and the audit would then report a lock order the flow under test never used.
    """
    recorder = LockRecorder()
    original = session.execute

    async def wrapper(statement, *args, **kwargs):
        for name in locked_table_names(statement):
            recorder.record(name)
        return await original(statement, *args, **kwargs)

    session.execute = wrapper
    try:
        yield recorder
    finally:
        session.execute = original
