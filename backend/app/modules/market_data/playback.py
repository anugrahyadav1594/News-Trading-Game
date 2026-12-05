from __future__ import annotations

import hashlib
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.decimal_utils import round_to_tick, to_dec
from app.models.game import Game
from app.models.market import GameStockMarketData, MarketCandle, MarketDataRecord, MarketDataSet, MarketPriceHistory
from app.models.scenario import MarketTrajectoryPoint
from app.models.stock import Stock
from app.modules.scenarios.engine import scenario_elapsed_seconds

CHART_EPOCH = 946684800  # Private chart coordinate origin (2000-01-01); UI formats these as record numbers.
CANDLE_INTERVAL_SEC = 10
CANDLE_UPDATE_SEC = 2


def market_elapsed_seconds(game: Game, now: datetime) -> int:
    if game.trading_started_at is None:
        return 0
    return scenario_elapsed_seconds(game, now)


def _provisional(open_px: Decimal, high: Decimal, low: Decimal, close_px: Decimal,
                 elapsed_in_candle: int, key: str) -> dict[str, Decimal]:
    """Deterministic synthetic two-second path contained strictly within source OHLC."""
    if elapsed_in_candle >= CANDLE_INTERVAL_SEC:
        return {"open": open_px, "high": high, "low": low, "close": close_px}
    digest = hashlib.sha256(key.encode()).digest()
    first_extreme = high if digest[0] % 2 == 0 else low
    second_extreme = low if first_extreme == high else high
    points = [open_px, first_extreme, second_extreme, close_px]
    segment = min(2, max(0, elapsed_in_candle // CANDLE_UPDATE_SEC - 1))
    progress = Decimal(elapsed_in_candle % CANDLE_UPDATE_SEC) / Decimal(CANDLE_UPDATE_SEC)
    if elapsed_in_candle in (2, 4, 6):
        segment = elapsed_in_candle // CANDLE_UPDATE_SEC - 1
        progress = Decimal(1)
    elif elapsed_in_candle == 8:
        segment, progress = 2, Decimal("0.85")
    left, right = points[segment], points[segment + 1]
    provisional_close = left + (right - left) * progress
    seen = points[:segment + 1] + [provisional_close]
    return {"open": open_px, "high": max(seen), "low": min(seen), "close": provisional_close}


async def _mapping(session: AsyncSession, game_id, stock_id):
    return (await session.execute(select(GameStockMarketData).where(
        GameStockMarketData.game_id == game_id, GameStockMarketData.stock_id == stock_id
    ))).scalar_one_or_none()


async def _source_record(session: AsyncSession, dataset_id, sequence_no: int):
    return (await session.execute(select(MarketDataRecord).where(
        MarketDataRecord.dataset_id == dataset_id, MarketDataRecord.sequence_no == sequence_no
    ))).scalar_one_or_none()


async def _scenario_ref(session: AsyncSession, game: Game, stock: Stock, elapsed: int) -> Decimal:
    value = (await session.execute(select(MarketTrajectoryPoint.reference_price).where(
        MarketTrajectoryPoint.game_id == game.id, MarketTrajectoryPoint.stock_id == stock.id,
        MarketTrajectoryPoint.elapsed_sec <= max(0, elapsed),
    ).order_by(MarketTrajectoryPoint.elapsed_sec.desc()).limit(1))).scalar_one_or_none()
    return to_dec(value if value is not None else stock.opening_price)


async def _synthetic_ohlc(session: AsyncSession, game: Game, stock: Stock, candle_index: int):
    start = candle_index * CANDLE_INTERVAL_SEC
    opening = await _scenario_ref(session, game, stock, start)
    closing = await _scenario_ref(session, game, stock, start + CANDLE_INTERVAL_SEC)
    delta = abs(closing - opening)
    tick = to_dec(stock.tick_size)
    seed = hashlib.sha256(f"{game.scenario_seed}:{stock.symbol}:{candle_index}".encode()).digest()
    wick = max(tick, delta * Decimal("0.30"))
    high = max(opening, closing) + (wick if seed[0] & 1 else tick)
    low = max(tick, min(opening, closing) - (wick if seed[1] & 1 else tick))
    return opening, high, low, closing


def _serialize_candle(row: MarketCandle, history_count: int = 0) -> dict[str, Any]:
    chart_seq = history_count + row.candle_index
    return {"time": CHART_EPOCH + chart_seq * CANDLE_INTERVAL_SEC,
        "bucket_start": None, "sequence_no": chart_seq + 1,
        "open": float(row.open_price), "high": float(row.high_price),
        "low": float(row.low_price), "close": float(row.close_price),
        "volume": row.volume, "ref_price": float(row.close_price),
        "mtm_price": float(row.close_price), "is_pre_session": False,
        "is_final": row.is_final, "is_synthetic": row.is_synthetic,
        "source_sequence_no": row.source_sequence_no, "event_markers": []}


async def playback_market_second(session: AsyncSession, *, game: Game, stock: Stock,
                                 elapsed_sec: int, now: datetime) -> dict[str, Any]:
    """Catch up and persist every due candle, then persist deterministic current provisional state."""
    mapping = await _mapping(session, game.id, stock.id)
    if mapping:
        history_count = mapping.historical_record_count
    else:
        history_count = int((await session.execute(select(func.count(MarketPriceHistory.id)).where(
            MarketPriceHistory.game_id == game.id, MarketPriceHistory.stock_id == stock.id,
            MarketPriceHistory.is_pre_session.is_(True), MarketPriceHistory.interval_sec == 60,
        ))).scalar_one())
    candle_index = max(0, elapsed_sec // CANDLE_INTERVAL_SEC)
    within = elapsed_sec % CANDLE_INTERVAL_SEC
    prior_rows = (await session.execute(select(MarketCandle).where(
        MarketCandle.game_id == game.id, MarketCandle.stock_id == stock.id,
        MarketCandle.candle_index < candle_index,
    ).order_by(MarketCandle.candle_index).with_for_update())).scalars().all()
    prior_by_index = {item.candle_index: item for item in prior_rows}

    completed = []
    for idx in range(candle_index):
        row = prior_by_index.get(idx)
        if row is not None and row.is_final:
            continue
        source_seq = history_count + idx + 1
        source = await _source_record(session, mapping.dataset_id, source_seq) if mapping else None
        if source is not None:
            o, h, l, c = map(to_dec, (source.open_price, source.high_price, source.low_price, source.close_price))
            synthetic, source_no = False, source.sequence_no
        else:
            o, h, l, c = await _synthetic_ohlc(session, game, stock, idx)
            synthetic, source_no = True, None
        if row is None:
            row = MarketCandle(game_id=game.id, stock_id=stock.id, candle_index=idx,
                elapsed_start_sec=idx*CANDLE_INTERVAL_SEC, volume=0)
            session.add(row)
        row.open_price, row.high_price, row.low_price, row.close_price = o, h, l, c
        row.is_final, row.is_synthetic, row.source_sequence_no, row.updated_at = True, synthetic, source_no, now
        await session.flush()
        completed.append(_serialize_candle(row, history_count))

    source_seq = history_count + candle_index + 1
    source = await _source_record(session, mapping.dataset_id, source_seq) if mapping else None
    if source is not None:
        o, h, l, c = map(to_dec, (source.open_price, source.high_price, source.low_price, source.close_price))
        synthetic, source_no = False, source.sequence_no
    else:
        o, h, l, c = await _synthetic_ohlc(session, game, stock, candle_index)
        synthetic, source_no = True, None
    live = (await session.execute(select(MarketCandle).where(
        MarketCandle.game_id == game.id, MarketCandle.stock_id == stock.id,
        MarketCandle.candle_index == candle_index,
    ).with_for_update())).scalar_one_or_none()
    partial = _provisional(o, h, l, c, within, f"{game.scenario_seed}:{stock.symbol}:{candle_index}")
    if live is None:
        live = MarketCandle(game_id=game.id, stock_id=stock.id, candle_index=candle_index,
            elapsed_start_sec=candle_index*CANDLE_INTERVAL_SEC, volume=0)
        session.add(live)
    live.open_price, live.high_price, live.low_price, live.close_price = (
        partial["open"], partial["high"], partial["low"], partial["close"])
    live.is_final = within == 0 and elapsed_sec > 0
    live.is_synthetic = synthetic
    live.source_sequence_no = source_no
    live.updated_at = now
    await session.flush()
    current = _serialize_candle(live, history_count)
    current["is_final"] = False
    current["formation_elapsed_sec"] = within
    current["source_final_ohlc"] = ({"open": str(o), "high": str(h), "low": str(l), "close": str(c)}
                                     if source is not None else None)
    current["server_time"] = now.isoformat()
    return {"current": current, "completed": completed, "history_count": history_count,
            "market_elapsed_sec": elapsed_sec}


async def get_market_candle_series(session: AsyncSession, *, game: Game, stock: Stock,
                                   now: datetime, limit: int = 2000) -> list[dict[str, Any]]:
    mapping = await _mapping(session, game.id, stock.id)
    rows: list[dict[str, Any]] = []
    history_count = 0
    if not mapping:
        legacy_history = (await session.execute(select(MarketPriceHistory).where(
            MarketPriceHistory.game_id == game.id, MarketPriceHistory.stock_id == stock.id,
            MarketPriceHistory.is_pre_session.is_(True), MarketPriceHistory.interval_sec == 60,
        ).order_by(MarketPriceHistory.bucket_start).limit(1000))).scalars().all()
        history_count = len(legacy_history)
        for index, item in enumerate(legacy_history):
            rows.append({"time": CHART_EPOCH + index*CANDLE_INTERVAL_SEC,
                "bucket_start": None, "sequence_no": index+1,
                "open": float(item.open_price), "high": float(item.high_price),
                "low": float(item.low_price), "close": float(item.close_price),
                "volume": 0, "ref_price": float(item.ref_price_close), "mtm_price": float(item.mtm_price_close),
                "is_pre_session": True, "is_final": True, "is_synthetic": True,
                "source_sequence_no": None, "event_markers": []})
    if mapping:
        history_count = mapping.historical_record_count
        source_rows = (await session.execute(select(MarketDataRecord).where(
            MarketDataRecord.dataset_id == mapping.dataset_id,
            MarketDataRecord.sequence_no <= history_count,
        ).order_by(MarketDataRecord.sequence_no).limit(limit))).scalars().all()
        for source in source_rows:
            rows.append({"time": CHART_EPOCH + (source.sequence_no - 1)*CANDLE_INTERVAL_SEC,
                "bucket_start": None, "sequence_no": source.sequence_no,
                "open": float(source.open_price), "high": float(source.high_price),
                "low": float(source.low_price), "close": float(source.close_price),
                "volume": 0, "ref_price": float(source.close_price), "mtm_price": float(source.close_price),
                "is_pre_session": True, "is_final": True, "is_synthetic": False,
                "source_sequence_no": source.sequence_no, "source_date_value": source.source_date_value,
                "event_markers": []})
    existing = (await session.execute(select(MarketCandle).where(
        MarketCandle.game_id == game.id, MarketCandle.stock_id == stock.id
    ).order_by(MarketCandle.candle_index).limit(limit))).scalars().all()
    rows.extend(_serialize_candle(row, history_count) for row in existing)
    if game.trading_started_at is not None and game.status not in ("LOBBY", "DRAFT", "COMPLETED", "ARCHIVED"):
        elapsed = market_elapsed_seconds(game, now)
        state = await playback_market_second(session, game=game, stock=stock, elapsed_sec=elapsed, now=now)
        rows = [r for r in rows if r.get("sequence_no") != state["current"].get("sequence_no")]
        rows.extend(state["completed"])
        rows.append(state["current"])
    return rows[-limit:]
