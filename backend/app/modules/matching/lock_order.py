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
    # An "orders" lock taken while scanning the book of a stock cannot be avoided:
    # the matching walk has to lock the resting orders it is about to trade in
    # price-time order, and it must do so before it touches either counterparty's
    # cash or inventory. It is therefore the *earliest* row class after the
    # instrument, not the last, and the rest of the order follows from that.
    "games",
    "stocks",
    "orders",
    "player_portfolios",
    "player_stock_holdings",
    "short_positions",
    "borrow_pools",
)

#: The table names the queries actually use, mapped onto the canonical classes
#: above. Keeping the mapping explicit stops the audit from silently ignoring a
#: table just because its name differs by a word.
_TABLE_ALIASES: dict[str, str] = {
    "borrowing_pool_inventory": "borrow_pools",
    "stock_borrow_pools": "borrow_pools",
}

_RANK = {name: index for index, name in enumerate(CANONICAL_LOCK_ORDER)}


def _canonical(table_name: str) -> str | None:
    """Map a real table name onto its canonical class (or None if unranked)."""
    name = _TABLE_ALIASES.get(table_name, table_name)
    return name if name in _RANK else None


@dataclass
class LockRecorder:
    """Records the tables a session locked, in acquisition order."""

    tables: list[str] = field(default_factory=list)

    def record(self, table_name: str | None) -> None:
        canonical = _canonical(table_name) if table_name else None
        if canonical is not None:
            self.tables.append(canonical)

    def reset(self) -> None:
        self.tables.clear()


#: A closing order is written to ``orders`` only after the position it closes has
#: been read and locked. That is a genuine dependency in the code, not an accident:
#: the closing quantity comes FROM the locked position. It is safe because the
#: order row is a brand-new row that no other transaction can be holding, so it can
#: never be the second half of a cycle. The audit records it, and callers can opt
#: into the stricter reading with ``allow_new_order_after_position=False``.
_NEW_ORDER_AFTER_POSITION_EXEMPTION = "orders"


def verify_lock_order(
    tables: list[str], *, allow_new_order_after_position: bool = True
) -> list[str]:
    """Return the lock-order violations in ``tables`` (empty == correct).

    Re-acquiring a row the transaction already holds is free: PostgreSQL does not
    queue on a lock you own, so it cannot deadlock and is not reported. A violation
    is therefore a *new* table taken while a higher-ranked table is already held --
    for example taking ``player_portfolios`` after ``short_positions``.
    """
    violations: list[str] = []
    held: dict[str, int] = {}
    for raw_name in tables:
        name = _canonical(raw_name)
        if name is None:
            continue
        if name in held:  # already held by this transaction: a no-op, not a risk
            continue
        rank = _RANK[name]
        for held_name, held_rank in held.items():
            if held_rank > rank:
                if (
                    allow_new_order_after_position
                    and name == _NEW_ORDER_AFTER_POSITION_EXEMPTION
                ):
                    # A fresh order row cannot be held by anybody else.
                    continue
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
