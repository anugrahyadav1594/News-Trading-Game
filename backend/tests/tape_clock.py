"""Drive the simulated market clock and the real worker tick, deterministically.

A limit order only becomes eligible because the *quote* moved, and in this exchange
the quote comes from the replayed dataset as a function of the simulated clock
(``market_elapsed_seconds``). So the way to test "the market came to the limit" is
to advance the clock -- never to write a price by hand.

Two rules keep these helpers honest:

  * they call the real ``BackgroundEngineLoops._tick_game``, the same per-second
    worker that runs in production, so matching, quote publication, expiry, locks
    and commit boundaries are all the real ones;
  * they never inspect or predict a price the worker has not published. A test
    reads the quote *after* the tick that published it, so what it asserts on is
    exactly what the exchange matched against.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.session import get_session_factory
from app.models.market import MarketReferencePrice
from app.models.stock import Stock
from app.modules.market_data.playback import invalidate_playback_context


def _now() -> datetime:
    return datetime.now(timezone.utc)


def reset_playback_cache() -> None:
    """Drop the module-level playback cache between sessions.

    The cache holds ORM rows read by whichever session loaded them first. A test
    that re-reads the same instrument from the worker's session would otherwise get
    a detached instance back and fail for a reason that has nothing to do with
    matching.
    """
    invalidate_playback_context()


async def quote_of(session: AsyncSession, game_id, stock_id) -> tuple[Decimal, Decimal]:
    """(bid, ask) as the exchange has published them.

    Read with ``populate_existing`` so the row is re-fetched after the worker's
    commit -- without ``expire_all()``, which would also expire the fixture's Game
    and Stock rows and force a lazy load from a sync attribute access.
    """
    ref = (
        await session.execute(
            select(MarketReferencePrice)
            .where(
                MarketReferencePrice.game_id == game_id,
                MarketReferencePrice.stock_id == stock_id,
            )
            .execution_options(populate_existing=True)
        )
    ).scalar_one()
    return Decimal(str(ref.best_bid)), Decimal(str(ref.best_ask))


async def set_clock(session: AsyncSession, game_id, elapsed_sec: int):
    """Place the simulated clock at ``elapsed_sec``, on a freshly loaded row.

    The row is re-read after the worker's commits, so this never touches an
    instance the worker's transaction expired. Returns the reloaded row, because
    every caller needs the current instance rather than the one it passed in.
    """
    from app.models.game import Game

    row = await session.get(Game, game_id, populate_existing=True)
    row.trading_started_at = _now() - timedelta(seconds=elapsed_sec)
    await session.flush()
    return row


async def run_tick(session: AsyncSession) -> None:
    """One complete second of the real engine loop, against committed state.

    The worker runs on its own connection in its own transaction, exactly as in
    production. The test's setup is committed first so the worker can see it --
    otherwise a failure would only prove that two connections cannot see each
    other's uncommitted rows, which is not the defect under test.
    """
    from app.workers.runtime import BackgroundEngineLoops

    await session.commit()
    reset_playback_cache()

    def mark(_name: str, t0: float) -> float:
        return t0

    worker = BackgroundEngineLoops()
    try:
        await worker._run_tick(get_session_factory(), phases={}, mark=mark)
    finally:
        await worker.stop()
    session.expire_all()


async def stock_of(session: AsyncSession, game, symbol: str) -> Stock:
    return (
        await session.execute(
            select(Stock).where(Stock.game_id == game.id, Stock.symbol == symbol)
        )
    ).scalar_one()
