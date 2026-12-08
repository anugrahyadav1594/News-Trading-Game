"""The legal order-status transitions, in one place.

Before this module the status was written from ~15 places in the matching service
and the exchange, each with its own idea of what was allowed. That is how an order
ends up ``FILLED`` after a cancel, or moves backwards from a terminal state.

The machine is deliberately tiny and dependency-free so both the runtime and the
tests can use it:

    OPEN ──► PARTIALLY_FILLED ──► FILLED
      │             │
      ├──► FILLED   ├──► CANCELLED
      ├──► CANCELLED└──► EXPIRED
      ├──► EXPIRED
      └──► REJECTED

``FILLED``, ``CANCELLED``, ``EXPIRED`` and ``REJECTED`` are terminal: nothing
leaves them. A terminal-to-same transition is not a transition (it is a no-op
write), so it is rejected too -- a status write should only ever be made when the
status actually changes.
"""

from __future__ import annotations

from app.models.enums import OrderStatus

OPEN = OrderStatus.OPEN.value
PARTIALLY_FILLED = OrderStatus.PARTIALLY_FILLED.value
FILLED = OrderStatus.FILLED.value
CANCELLED = OrderStatus.CANCELLED.value
EXPIRED = OrderStatus.EXPIRED.value
REJECTED = OrderStatus.REJECTED.value

ALL_STATUSES: frozenset[str] = frozenset(
    {OPEN, PARTIALLY_FILLED, FILLED, CANCELLED, EXPIRED, REJECTED}
)

TERMINAL_STATUSES: frozenset[str] = frozenset({FILLED, CANCELLED, EXPIRED, REJECTED})

#: Statuses in which an order is still part of the book (and can be matched).
LIVE_STATUSES: frozenset[str] = frozenset({OPEN, PARTIALLY_FILLED})

LEGAL_TRANSITIONS: dict[str, frozenset[str]] = {
    OPEN: frozenset({OPEN, PARTIALLY_FILLED, FILLED, CANCELLED, EXPIRED, REJECTED}),
    PARTIALLY_FILLED: frozenset(
        {PARTIALLY_FILLED, FILLED, CANCELLED, EXPIRED}
    ),
    FILLED: frozenset(),
    CANCELLED: frozenset(),
    EXPIRED: frozenset(),
    REJECTED: frozenset(),
}


def is_legal_transition(current: str, target: str) -> bool:
    """Can an order move from ``current`` to ``target``?

    Self-transitions are legal only while the order is still live, because a
    partially filled order legitimately receives another partial fill and the
    status stays ``PARTIALLY_FILLED``.
    """
    current = (current or "").upper()
    target = (target or "").upper()
    if current not in LEGAL_TRANSITIONS or target not in ALL_STATUSES:
        return False
    if current == target:
        return current in LIVE_STATUSES
    return target in LEGAL_TRANSITIONS[current]


def assert_legal_transition(current: str, target: str, *, order_id: object | None = None) -> None:
    """Raise if a status write would break the machine.

    Used by the matching service before it writes a terminal status, so an
    inconsistency surfaces as a loud error at the place it is introduced instead
    of a corrupted order row later.
    """
    if is_legal_transition(current, target):
        return
    from app.core.exceptions import OrderValidationError

    raise OrderValidationError(
        f"Illegal order status transition {current} -> {target}"
        + (f" for order {order_id}" if order_id else "")
        + "."
    )


def is_live(status: str) -> bool:
    """True while the order is still resting in the book."""
    return (status or "").upper() in LIVE_STATUSES


def is_terminal(status: str) -> bool:
    return (status or "").upper() in TERMINAL_STATUSES
