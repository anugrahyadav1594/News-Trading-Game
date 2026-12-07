"""Transaction-boundary deadlock retry.

Two writers can legitimately need each other's rows for a moment: a participant's
order takes the per-stock advisory lock, then ``market_reference_prices``, then
order/candle rows; the authoritative tick takes every instrument's advisory lock,
then the reference rows, then candle rows. Lock order is aligned on purpose (see
``playback.playback_stock`` and the tick loop), and the two sides also release
their locks in a well-defined order, but a burst of concurrent submissions can
still produce a momentary cycle -- PostgreSQL resolves it by aborting one
transaction with ``deadlock detected`` (SQLSTATE 40P01).

Retrying is the correct answer for that class of error: the aborted transaction
made no changes (PostgreSQL rolls it back before reporting), so replaying it is
as safe as running it for the first time. Anything else -- a validation error, a
domain rule, a serialization failure on a write -- is *not* retried here; it is
raised exactly as before.

Only a deadlock is retried, only a bounded number of times, and only with a short
randomised backoff so two victims do not collide again immediately.
"""

from __future__ import annotations

import asyncio
import logging
import random
from typing import Awaitable, Callable, TypeVar

from sqlalchemy.exc import DBAPIError

logger = logging.getLogger(__name__)

T = TypeVar("T")

#: SQLSTATE for "deadlock detected".
DEADLOCK_SQLSTATE = "40P01"

DEFAULT_DEADLOCK_ATTEMPTS = 4
DEFAULT_DEADLOCK_BACKOFF_SEC = 0.05


def is_deadlock(exc: BaseException) -> bool:
    """True if the exception chain contains a PostgreSQL deadlock."""
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        code = getattr(current, "sqlstate", None) or getattr(current, "code", None)
        if isinstance(code, str) and code == DEADLOCK_SQLSTATE:
            return True
        text = str(current).lower()
        if "deadlock detected" in text:
            return True
        current = current.__cause__ or current.__context__
    if isinstance(exc, DBAPIError) and getattr(exc, "orig", None) is not None:
        return is_deadlock(exc.orig)
    return False


async def run_with_deadlock_retry(
    operation: Callable[[], Awaitable[T]],
    *,
    attempts: int = DEFAULT_DEADLOCK_ATTEMPTS,
    backoff_sec: float = DEFAULT_DEADLOCK_BACKOFF_SEC,
    on_retry: Callable[[int, BaseException], None] | None = None,
    label: str = "transaction",
) -> T:
    """Run ``operation`` and retry it if PostgreSQL reports a deadlock.

    ``operation`` must create its own transaction (for example ``async with
    atomic_tx(session): ...``): a retry has to start from a clean transaction,
    which is the whole reason this lives at the boundary rather than inside the
    matching service.
    """
    if attempts < 1:
        raise ValueError("attempts must be >= 1")
    last: BaseException | None = None
    for attempt in range(1, attempts + 1):
        try:
            return await operation()
        except BaseException as exc:  # noqa: BLE001 - re-raised unless it is a deadlock
            if not is_deadlock(exc):
                raise
            last = exc
            logger.warning(
                "Deadlock on %s (attempt %s/%s); retrying",
                label,
                attempt,
                attempts,
                exc_info=exc,
            )
            if on_retry is not None:
                on_retry(attempt, exc)
            if attempt == attempts:
                break
            # Jitter keeps two victims from re-colliding in lockstep.
            await asyncio.sleep(backoff_sec * attempt * (0.5 + random.random()))
    assert last is not None
    raise last
