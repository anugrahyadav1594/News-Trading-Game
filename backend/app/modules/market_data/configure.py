"""Administrator configuration of the dataset-to-instrument assignment.

The workbook is not assumed to belong to a particular company: the administrator
picks the equity, the historical/live split, and can revoke the mapping while the
game is still in drafting. Every change is audited by the API layer.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.decimal_utils import to_dec
from app.models.game import Game
from app.models.market import GameStockMarketData, MarketCandle, MarketDataRecord, MarketDataSet
from app.models.scenario import MarketTrajectoryPoint
from app.models.stock import Stock
from app.modules.market_data.continuity import (
    ContinuityReport,
    ContinuityThresholds,
    build_continuity_report,
    record_from_market_row,
)
from app.modules.market_data.playback import DEFAULT_HISTORICAL_RECORDS, invalidate_playback_context

MIN_HISTORICAL_RECORDS = 1


class MarketDataConfigurationError(ValueError):
    """Raised when a mapping request cannot be honoured without breaking replay."""


async def _dataset_row_count(session: AsyncSession, dataset_id: uuid.UUID) -> int:
    rows = (
        await session.execute(
            select(MarketDataRecord.sequence_no)
            .where(MarketDataRecord.dataset_id == dataset_id)
            .order_by(MarketDataRecord.sequence_no)
        )
    ).scalars().all()
    return len(rows)


def split_limits(record_count: int) -> tuple[int, int]:
    """Inclusive bounds for the historical split of a dataset."""
    if record_count < 2:
        raise MarketDataConfigurationError(
            "A dataset needs at least two source rows to split into history and playback."
        )
    return MIN_HISTORICAL_RECORDS, record_count - 1


async def dataset_continuity_report(
    session: AsyncSession,
    dataset_id: uuid.UUID,
    *,
    thresholds: ContinuityThresholds | None = None,
) -> ContinuityReport:
    """Continuity report for one imported dataset (never modifies the rows)."""
    rows = (
        await session.execute(
            select(MarketDataRecord)
            .where(MarketDataRecord.dataset_id == dataset_id)
            .order_by(MarketDataRecord.sequence_no)
        )
    ).scalars().all()
    return build_continuity_report(
        [record_from_market_row(row) for row in rows], thresholds=thresholds
    )


async def unreviewed_continuity_blocks(
    session: AsyncSession, game: Game
) -> list[dict[str, Any]]:
    """Datasets mapped into ``game`` whose continuity blocks a session start.

    Every mapped instrument is checked, because a session is only as continuous as
    its worst file: one spliced dataset would give every participant a jump the
    source never contained. The check is on the *file*, not on the replay, so it can
    run before trading starts.
    """
    mappings = (
        await session.execute(
            select(GameStockMarketData, Stock.symbol)
            .join(Stock, Stock.id == GameStockMarketData.stock_id)
            .where(GameStockMarketData.game_id == game.id)
            .order_by(Stock.symbol)
        )
    ).all()
    blocking: list[dict[str, Any]] = []
    for mapping, symbol in mappings:
        report = await dataset_continuity_report(session, mapping.dataset_id)
        if report.blocks_session_start:
            blocking.append(
                {
                    "symbol": symbol,
                    "dataset_id": str(mapping.dataset_id),
                    "worst_severity": report.worst_severity,
                    "gap_count": len(report.gaps),
                    "sequence_hole_count": len(report.sequence_holes),
                    "max_abs_gap_pct": str(report.max_abs_gap_pct),
                    "thresholds": report.thresholds.as_payload(),
                }
            )
    return blocking


async def assign_dataset(
    session: AsyncSession,
    *,
    game: Game,
    symbol: str,
    dataset_id: uuid.UUID,
    historical_record_count: int,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Assign a dataset to exactly one equity of the game and record provenance."""
    if game.status not in ("DRAFT", "LOBBY") or game.trajectory_generated_at is not None:
        raise MarketDataConfigurationError(
            "Market-data mapping is locked once authoritative playback has started."
        )
    stock = (
        await session.execute(
            select(Stock).where(Stock.game_id == game.id, Stock.symbol == symbol.strip().upper())
        )
    ).scalar_one_or_none()
    if stock is None:
        raise MarketDataConfigurationError("Selected equity does not exist in this game.")
    dataset = (
        await session.execute(select(MarketDataSet).where(MarketDataSet.id == dataset_id))
    ).scalar_one_or_none()
    if dataset is None:
        raise MarketDataConfigurationError("Imported market dataset not found.")

    record_count = await _dataset_row_count(session, dataset.id)
    low, high = split_limits(record_count)
    if not low <= historical_record_count <= high:
        raise MarketDataConfigurationError(
            f"Historical split must be between {low} and {high} source records "
            f"so at least one row remains for live playback."
        )

    # One workbook can drive only one equity of a game, otherwise two instruments
    # would share an identical trajectory.
    other = (
        await session.execute(
            select(GameStockMarketData).where(
                GameStockMarketData.game_id == game.id,
                GameStockMarketData.dataset_id == dataset.id,
                GameStockMarketData.stock_id != stock.id,
            )
        )
    ).scalars().all()
    for row in other:
        await session.delete(row)

    mapping = (
        await session.execute(
            select(GameStockMarketData).where(
                GameStockMarketData.game_id == game.id,
                GameStockMarketData.stock_id == stock.id,
            )
        )
    ).scalar_one_or_none()
    if mapping is None:
        mapping = GameStockMarketData(
            game_id=game.id, stock_id=stock.id, dataset_id=dataset.id,
            historical_record_count=historical_record_count,
        )
        session.add(mapping)
    else:
        mapping.dataset_id = dataset.id
        mapping.historical_record_count = historical_record_count
    mapping.assigned_at = now or datetime.now(timezone.utc)

    # The instrument's opening price is the first source record's open, so the
    # historical chart and the pre-game reference agree exactly.
    first_row = (
        await session.execute(
            select(MarketDataRecord)
            .where(MarketDataRecord.dataset_id == dataset.id)
            .order_by(MarketDataRecord.sequence_no)
            .limit(1)
        )
    ).scalar_one_or_none()
    if first_row is not None:
        stock.opening_price = to_dec(first_row.open_price)

    # Any previously generated trajectory for this instrument becomes irrelevant:
    # its plays from the workbook. Candles are rebuilt from source rows.
    await session.execute(
        delete(MarketTrajectoryPoint).where(
            MarketTrajectoryPoint.game_id == game.id,
            MarketTrajectoryPoint.stock_id == stock.id,
        )
    )
    await session.execute(
        delete(MarketCandle).where(
            MarketCandle.game_id == game.id, MarketCandle.stock_id == stock.id
        )
    )
    await session.flush()
    # The playback context of this instrument (dataset split, historical block)
    # just changed, so any memoised copy must go.
    invalidate_playback_context(game.id, stock.id)

    return {
        "game_id": str(game.id),
        "symbol": stock.symbol,
        "dataset_id": str(dataset.id),
        "dataset_filename": dataset.source_filename,
        "record_count": record_count,
        "historical_record_count": historical_record_count,
        "playback_records": record_count - historical_record_count,
        "playback_duration_sec": (record_count - historical_record_count) * 10,
        "bounds": {"min": low, "max": high},
        # The file's own continuity, recorded at assignment time so the mapping
        # response already tells the administrator whether the session will start.
        "continuity": (
            await dataset_continuity_report(session, dataset.id)
        ).as_payload(limit=20),
    }


async def clear_dataset_assignment(
    session: AsyncSession, *, game: Game, symbol: str | None = None
) -> dict[str, Any]:
    """Revoke one (or all) dataset mappings for a game in drafting."""
    if game.status not in ("DRAFT", "LOBBY") or game.trajectory_generated_at is not None:
        raise MarketDataConfigurationError(
            "Market-data mapping is locked once authoritative playback has started."
        )
    stmt = select(GameStockMarketData).where(GameStockMarketData.game_id == game.id)
    if symbol:
        stock = (
            await session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == symbol.strip().upper())
            )
        ).scalar_one_or_none()
        if stock is None:
            raise MarketDataConfigurationError("Selected equity does not exist in this game.")
        stmt = stmt.where(GameStockMarketData.stock_id == stock.id)
    rows = (await session.execute(stmt)).scalars().all()
    cleared: list[str] = []
    stock_ids = [row.stock_id for row in rows]
    sym_map = {}
    if stock_ids:
        sym_map = {
            s.id: s.symbol
            for s in (
                await session.execute(select(Stock).where(Stock.id.in_(stock_ids)))
            ).scalars().all()
        }
    for row in rows:
        cleared.append(sym_map.get(row.stock_id, str(row.stock_id)))
        await session.delete(row)
    if stock_ids:
        await session.execute(
            delete(MarketCandle).where(
                MarketCandle.game_id == game.id, MarketCandle.stock_id.in_(stock_ids)
            )
        )
    await session.flush()
    invalidate_playback_context(game.id)
    return {"game_id": str(game.id), "cleared_symbols": cleared}


async def describe_assignment(session: AsyncSession, game: Game) -> dict[str, Any]:
    """Current mapping plus dataset health, for the administrator console."""
    rows = (
        await session.execute(
            select(GameStockMarketData, Stock.symbol, Stock.company_name, MarketDataSet)
            .join(Stock, Stock.id == GameStockMarketData.stock_id)
            .join(MarketDataSet, MarketDataSet.id == GameStockMarketData.dataset_id)
            .where(GameStockMarketData.game_id == game.id)
        )
    ).all()
    return {
        "game_id": str(game.id),
        "game_status": game.status,
        "locked": game.status not in ("DRAFT", "LOBBY") or game.trajectory_generated_at is not None,
        "mappings": [
            {
                "symbol": symbol,
                "company_name": company_name,
                "dataset_id": str(dataset.id),
                "dataset_filename": dataset.source_filename,
                "record_count": dataset.record_count,
                "rejected_record_count": dataset.rejected_record_count,
                "historical_record_count": mapping.historical_record_count,
                "playback_records": dataset.record_count - mapping.historical_record_count,
                "assigned_at": mapping.assigned_at.isoformat() if mapping.assigned_at else None,
            }
            for mapping, symbol, company_name, dataset in rows
        ],
    }


async def mapping_for_instrument(
    session: AsyncSession, game_id: uuid.UUID, stock_id: uuid.UUID
) -> tuple[GameStockMarketData, MarketDataSet] | None:
    """The dataset assignment for one instrument of one game, or None.

    The single place that answers "what CSV is this stock replaying?", so the
    administrator console, the session gate and the tests cannot drift apart.
    """
    return (
        await session.execute(
            select(GameStockMarketData, MarketDataSet)
            .join(MarketDataSet, MarketDataSet.id == GameStockMarketData.dataset_id)
            .where(
                GameStockMarketData.game_id == game_id,
                GameStockMarketData.stock_id == stock_id,
            )
        )
    ).first()


__all__ = [
    "DEFAULT_HISTORICAL_RECORDS",
    "MarketDataConfigurationError",
    "assign_dataset",
    "clear_dataset_assignment",
    "dataset_continuity_report",
    "describe_assignment",
    "mapping_for_instrument",
    "instrument_uses_market_data",
    "mapped_instruments",
    "split_limits",
    "unreviewed_continuity_blocks",
]


async def instrument_uses_market_data(
    session: AsyncSession, game_id: uuid.UUID, stock_id: uuid.UUID
) -> bool:
    """True when this instrument is driven by an imported OHLC dataset.

    Used by the pricing engine to switch off the hidden scenario trajectory: in a
    market-data game the workbook candles are the only tape, so the mark, the
    quotes and the fills must all come from them.
    """
    return (
        await session.execute(
            select(GameStockMarketData.id)
            .where(
                GameStockMarketData.game_id == game_id,
                GameStockMarketData.stock_id == stock_id,
            )
            .limit(1)
        )
    ).scalar_one_or_none() is not None


async def mapped_instruments(
    session: AsyncSession, game_id: uuid.UUID
) -> set[uuid.UUID]:
    """The dataset-backed instruments of a game, in ONE statement.

    ``instrument_uses_market_data`` is a single-instrument point read, and the
    authoritative tick called it once per instrument per second -- and twice, once
    from each ``recompute_stock_market_metrics`` call -- for a fact that does not
    change during a session. Batch it before the tick's per-instrument loop and the
    whole game costs one query.
    """
    return set(
        (
            await session.execute(
                select(GameStockMarketData.stock_id)
                .where(GameStockMarketData.game_id == game_id)
                .distinct()
            )
        )
        .scalars()
        .all()
    )
