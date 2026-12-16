import uuid
import logging
import time
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

logger = logging.getLogger(__name__)


async def acquire_stock_matching_lock(
    session: AsyncSession,
    game_id: uuid.UUID,
    stock_id: uuid.UUID,
) -> None:
    """
    Serialize all order-book mutations (submit, match, cancel, replace, expire)
    for a single (game_id, stock_id) inside the current PostgreSQL transaction,
    while permitting concurrent trading across different stocks.
    """
    lock_key = f"mtt:book:{game_id}:{stock_id}"
    started = time.perf_counter()
    await session.execute(
        text("SELECT pg_advisory_xact_lock(101, hashtext(:lock_key))"),
        {"lock_key": lock_key},
    )
    elapsed_ms = (time.perf_counter() - started) * 1000
    if elapsed_ms >= 50:
        logger.info("STOCK_LOCK_WAIT game_id=%s stock_id=%s elapsed_ms=%.1f", game_id, stock_id, elapsed_ms)


async def try_acquire_stock_matching_lock(
    session: AsyncSession,
    game_id: uuid.UUID,
    stock_id: uuid.UUID,
) -> bool:
    """Non-blocking variant of :func:`acquire_stock_matching_lock`.

    The authoritative tick uses this so it can never *wait* for a participant's
    order transaction. Waiting is what turns "one holds the advisory lock, the
    other holds a row lock" into a deadlock: the tick queues behind a booking
    order while that order needs a row the tick already streamed over. A tick has
    nothing that is expensive to repeat, so it simply yields this instrument for
    one second and lets the order finish. Returns ``True`` when the lock was taken
    (and is therefore held until the transaction ends), ``False`` when somebody
    else owns it.
    """
    lock_key = f"mtt:book:{game_id}:{stock_id}"
    return bool(
        (
            await session.execute(
                text("SELECT pg_try_advisory_xact_lock(101, hashtext(:lock_key))"),
                {"lock_key": lock_key},
            )
        ).scalar()
    )


async def acquire_game_lifecycle_lock(
    session: AsyncSession,
    game_id: uuid.UUID,
) -> None:
    """
    Serialize game-level lifecycle transitions, participant allocation,
    news releases, and end-of-game settlement for a given game_id.
    """
    lock_key = f"mtt:game:{game_id}"
    await session.execute(
        text("SELECT pg_advisory_xact_lock(102, hashtext(:lock_key))"),
        {"lock_key": lock_key},
    )
