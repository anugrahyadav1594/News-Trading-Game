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
    snapshot_version: int = 0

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
    if snapshot.dataset_id is None or snapshot.source_sequence_no is None or snapshot.source_sequence_no < 0:
        raise OrderValidationError("Replay dataset provenance is unavailable.")
    return snapshot


def publish_replay_snapshot(*, ref: MarketReferencePrice, game: Game, stock: Stock,
                            snapshot: ReplayExecutionSnapshot) -> ReplayExecutionSnapshot:
    """Persist a worker playback result as the instrument's published mark."""
    from dataclasses import replace
    snapshot.validate_for(game, stock)
    if ref.game_id != game.id or ref.stock_id != stock.id:
        raise OrderValidationError("Replay publication identity mismatch.")
    if snapshot.dataset_id is None or snapshot.source_sequence_no is None:
        raise OrderValidationError("Replay dataset provenance is unavailable.")
    version = int(ref.replay_snapshot_version or 0) + 1
    ref.replay_sequence_no = snapshot.sequence_no
    ref.replay_price = snapshot.market_price
    ref.replay_captured_at = snapshot.captured_at
    ref.replay_dataset_id = snapshot.dataset_id
    ref.replay_source_sequence_no = snapshot.source_sequence_no
    ref.replay_market_elapsed_sec = snapshot.market_elapsed_sec
    ref.replay_formation_elapsed_sec = snapshot.formation_elapsed_sec
    ref.replay_snapshot_version = version
    ref.fundamental_ref_price = snapshot.market_price
    ref.official_mtm_price = snapshot.market_price
    return replace(snapshot, snapshot_version=version)


def load_committed_replay_snapshot(*, ref: MarketReferencePrice | None, game: Game,
                                   stock: Stock) -> ReplayExecutionSnapshot:
    """Load the last complete worker publication; never substitute another price."""
    if (ref is None or ref.game_id != game.id or ref.stock_id != stock.id
            or ref.replay_price is None or ref.replay_sequence_no is None
            or ref.replay_captured_at is None or ref.replay_dataset_id is None
            or ref.replay_source_sequence_no is None or ref.replay_source_sequence_no < 0
            or ref.replay_market_elapsed_sec is None or ref.replay_formation_elapsed_sec is None
            or ref.replay_market_elapsed_sec < 0 or not 0 <= ref.replay_formation_elapsed_sec < 10
            or not ref.replay_snapshot_version):
        raise OrderValidationError("A committed replay snapshot is not available.")
    if (ref.replay_captured_at.tzinfo is None or ref.replay_captured_at.utcoffset() is None
            or ref.replay_captured_at > datetime.now(timezone.utc)):
        raise OrderValidationError("Committed replay timestamp is invalid.")
    snapshot = ReplayExecutionSnapshot(
        game_id=game.id, stock_id=stock.id, symbol=stock.symbol,
        market_price=ref.replay_price, sequence_no=ref.replay_sequence_no,
        captured_at=ref.replay_captured_at, market_elapsed_sec=ref.replay_market_elapsed_sec,
        formation_elapsed_sec=ref.replay_formation_elapsed_sec,
        candle_index=ref.replay_market_elapsed_sec // 10,
        dataset_id=ref.replay_dataset_id, source_sequence_no=ref.replay_source_sequence_no,
        snapshot_version=ref.replay_snapshot_version,
        quote_version=(ref.quote_version if ref.quote_replay_snapshot_version == ref.replay_snapshot_version else None),
    )
    snapshot.validate_for(game, stock)
    return snapshot


def require_published_snapshot(*, ref: MarketReferencePrice | None, game: Game, stock: Stock,
                               snapshot: ReplayExecutionSnapshot | None = None) -> ReplayExecutionSnapshot:
    """Reject supplied contexts that do not match the locked publication."""
    current = load_committed_replay_snapshot(ref=ref, game=game, stock=stock)
    if snapshot is None:
        return current
    snapshot.validate_for(game, stock)
    if (snapshot.snapshot_version != current.snapshot_version
            or snapshot.sequence_no != current.sequence_no
            or snapshot.market_price != current.market_price
            or snapshot.captured_at != current.captured_at
            or snapshot.dataset_id != current.dataset_id
            or snapshot.source_sequence_no != current.source_sequence_no):
        raise OrderValidationError("Replay snapshot has been superseded.")
    return current
