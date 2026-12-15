"""Immutable replay execution context, captured under the instrument lock.

The public chart payload is not an accounting source: price comes directly from
PlaybackResult's Decimal forming close, paired with the same playback sequence.
Callers must hold the established game/instrument locks before capturing it.
"""
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import OrderValidationError
from app.models.game import Game
from app.models.market import MarketReferencePrice
from app.models.stock import Stock
from app.modules.market_data.playback import market_elapsed_seconds, playback_stock
from app.modules.market_data.replay import STATE_REPLAYING


@dataclass(frozen=True, slots=True)
class ReplayExecutionSnapshot:
    game_id: UUID
    stock_id: UUID
    symbol: str
    market_price: Decimal
    sequence_no: int
    captured_at: datetime
    market_elapsed_sec: int
    formation_elapsed_sec: int
    candle_index: int
    dataset_id: UUID | None
    source_sequence_no: int | None
    quote_version: int | None = None

    def validate_for(self, game: Game, stock: Stock) -> None:
        if (stock.game_id != game.id or self.game_id != game.id or self.stock_id != stock.id or self.symbol != stock.symbol
                or self.captured_at.tzinfo is None or self.captured_at.utcoffset() is None
                or not self.market_price.is_finite() or self.market_price <= 0
                or not isinstance(self.sequence_no, int) or self.sequence_no < 1):
            raise OrderValidationError("Invalid replay execution snapshot for this instrument.")


async def capture_replay_execution_snapshot(
    session: AsyncSession, *, game: Game, stock: Stock,
    reference_row: MarketReferencePrice | None, now: datetime | None = None,
) -> ReplayExecutionSnapshot:
    """Capture one valid, coherent playback result; never substitute a quote."""
    if stock.game_id != game.id or (reference_row is not None and (
            reference_row.game_id != game.id or reference_row.stock_id != stock.id)):
        raise OrderValidationError("Replay context does not match the game and instrument.")
    captured_at = now or datetime.now(timezone.utc)
    if captured_at.tzinfo is None or captured_at.utcoffset() is None:
        raise OrderValidationError("Replay capture requires a timezone-aware timestamp.")
    captured_at = captured_at.astimezone(timezone.utc)
    elapsed = market_elapsed_seconds(game, captured_at)
    playback = await playback_stock(session, game=game, stock=stock, elapsed_sec=elapsed,
                                    now=captured_at, reference_row=reference_row, persist=False)
    snapshot = snapshot_from_playback(game=game, stock=stock, playback=playback, captured_at=captured_at)
    if (reference_row is not None and reference_row.quote_replay_sequence_no == snapshot.sequence_no
            and reference_row.quote_replay_price == snapshot.market_price
            and reference_row.quote_version):
        from dataclasses import replace
        snapshot = replace(snapshot, quote_version=reference_row.quote_version)
    return snapshot


def snapshot_from_playback(*, game: Game, stock: Stock, playback, captured_at: datetime) -> ReplayExecutionSnapshot:
    """Seal an existing playback result without rereading the replay clock."""
    if captured_at.tzinfo is None or captured_at.utcoffset() is None:
        raise OrderValidationError("Replay capture requires a timezone-aware timestamp.")
    if playback.replay is None or playback.replay.state != STATE_REPLAYING:
        raise OrderValidationError("Replay is unavailable or exhausted; execution refused.")
    snapshot = ReplayExecutionSnapshot(
        game_id=game.id, stock_id=stock.id, symbol=playback.symbol,
        market_price=playback.market_price, sequence_no=playback.sequence_no,
        captured_at=captured_at, market_elapsed_sec=playback.market_elapsed_sec,
        formation_elapsed_sec=playback.formation_elapsed_sec,
        candle_index=int(playback.current["candle_index"]), dataset_id=playback.dataset_id,
        source_sequence_no=playback.source_sequence_no,
    )
    snapshot.validate_for(game, stock)
    return snapshot
