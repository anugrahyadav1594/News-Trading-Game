"""Priority 2 acceptance: 100-candle replay is exact, ordered and gap-free.

This suite runs the *real* engine against the *real* shipped datasets
(``data/market/historical/MTT_Set_*.csv``), not a fixture workbook:

* 100 consecutive replay instants produce exactly 100 consecutive source records,
  in order, with byte-for-byte the CSV's OHLC;
* there are no duplicates and no skips, and the ledger says so;
* the price does not move without an execution;
* re-reading the same instant (what a reconnect does) does not advance anything;
* two participants reading the same instant get identical reference data.

If the shipped CSVs are missing the suite skips rather than weakening its claims.
"""
from __future__ import annotations

import csv
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

import pytest
from sqlalchemy import select

from app.models.game import Game
from app.models.market import MarketDataRecord, MarketReferencePrice
from app.models.stock import Stock
from app.modules.market_data.configure import assign_dataset
from app.modules.market_data.ingestion import import_ohlc_file
from app.modules.market_data.playback import CANDLE_INTERVAL_SEC, playback_stock

from tests.test_square_off import _make_game

DATA_DIR = Path(__file__).resolve().parents[2] / "data" / "market" / "historical"
DATASET = DATA_DIR / "MTT_Set_01_Bullish_Recovery.csv"
REPLAY_LEN = 100
HISTORICAL_RECORDS = 20


def _csv_rows(path: Path) -> list[tuple[int, Decimal, Decimal, Decimal, Decimal]]:
    rows: list[tuple[int, Decimal, Decimal, Decimal, Decimal]] = []
    with path.open(newline="") as handle:
        for index, row in enumerate(csv.DictReader(handle), start=1):
            rows.append(
                (
                    index,
                    Decimal(str(row["Open"])),
                    Decimal(str(row["High"])),
                    Decimal(str(row["Low"])),
                    Decimal(str(row["Close"])),
                )
            )
    return rows


@pytest.mark.skipif(not DATASET.exists(), reason="shipped datasets not present")
@pytest.mark.asyncio
async def test_the_shipped_dataset_has_no_source_gaps():
    """The dataset the brief ships is continuous: every step is the data's own."""
    from app.modules.market_data.diagnostics import (
        ANOMALY_NONE,
        classify_series,
    )

    for path in sorted(DATA_DIR.glob("MTT_Set_*.csv")):
        rows = _csv_rows(path)
        assert len(rows) == 540, path.name
        verdicts = classify_series(rows)
        # Nothing is skipped, nothing repeats, nothing is invented.
        assert all(v.anomaly == ANOMALY_NONE for v in verdicts), (
            path.name,
            [(v.anomaly, v.detail) for v in verdicts if v.anomaly != ANOMALY_NONE][:3],
        )
        # And the actual source continuity: open[i] == close[i-1], exactly.
        for previous, current in zip(rows, rows[1:]):
            assert current[1] == previous[4], f"{path.name} row {current[0]}"


async def _draft_and_map(session, *, game_id, stock_symbol, dataset, historical_records):
    """Put the game back in DRAFT and map the dataset, without expiring objects.

    Committing expires every ORM object; attribute access on an expired object in
    async SQLAlchemy raises instead of lazily loading. So this helper re-selects
    the game after the last commit and flushes (not commits) before mapping.
    """
    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one()
    game.status = "DRAFT"
    game.trajectory_generated_at = None
    await session.flush()
    await assign_dataset(
        session,
        game=game,
        symbol=stock_symbol,
        dataset_id=dataset.id,
        historical_record_count=historical_records,
    )
    await session.commit()
    return (
        await session.execute(select(Game).where(Game.id == game_id))
    ).scalar_one()


@pytest.mark.skipif(not DATASET.exists(), reason="shipped datasets not present")
@pytest.mark.asyncio
async def test_one_hundred_replay_ticks_are_exact_ordered_and_gapless(db_session):
    """The brief's P2 acceptance script, driven through the real playback engine."""
    game, _admin, _seats = await _make_game(db_session, n_players=2)
    dataset, _created = await import_ohlc_file(db_session, DATASET)
    await db_session.commit()

    stock = (
        await db_session.execute(
            select(Stock).where(Stock.game_id == game.id).order_by(Stock.symbol)
        )
    ).scalars().first()
    stock_symbol, stock_id, game_id = stock.symbol, stock.id, game.id
    # Mapping is only editable before playback starts, so put the game back in a
    # draft state first (this is a fixture, not a workaround: no production row is
    # touched and the mapping lock itself is left exactly as strict as it was).
    game = await _draft_and_map(
        db_session, game_id=game_id, stock_symbol=stock_symbol,
        dataset=dataset, historical_records=HISTORICAL_RECORDS,
    )
    stock = (
        await db_session.execute(select(Stock).where(Stock.id == stock_id))
    ).scalar_one()

    ref = (
        await db_session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game_id,
                MarketReferencePrice.stock_id == stock_id,
            )
        )
    ).scalar_one()

    source = _csv_rows(DATASET)
    now = datetime.now(timezone.utc)
    observed: list[tuple[int, Decimal, Decimal, Decimal, Decimal]] = []

    for step in range(REPLAY_LEN):
        state = await playback_stock(
            db_session,
            game=game,
            stock=stock,
            elapsed_sec=step * CANDLE_INTERVAL_SEC,
            now=now,
            reference_row=ref,
            persist=False,
        )
        candle = state.current
        assert candle["is_synthetic"] is False
        # The IMMUTABLE source target is carried verbatim on every tick, including
        # while the candle is still forming. That is the exactness guarantee: the
        # record is never rewritten, only revealed.
        target = candle["source_final_ohlc"]
        observed.append(
            (
                state.sequence_no,
                Decimal(str(target["open"])).quantize(Decimal("0.0001")),
                Decimal(str(target["high"])).quantize(Decimal("0.0001")),
                Decimal(str(target["low"])).quantize(Decimal("0.0001")),
                Decimal(str(target["close"])).quantize(Decimal("0.0001")),
            )
        )
        # The provisional candle is a bounded projection of that same record: it
        # opens at the source open and never leaves the source range.
        assert Decimal(str(candle["open"])) == Decimal(str(target["open"]))
        assert Decimal(str(target["low"])) <= Decimal(str(candle["low"]))
        assert Decimal(str(candle["high"])) <= Decimal(str(target["high"]))
        # The completed candles this tick finalised are the raw source rows.
        for done in state.completed:
            if done["is_final"]:
                assert Decimal(str(done["open"])) == Decimal(str(done["source_final_ohlc"]["open"]))
                assert Decimal(str(done["close"])) == Decimal(str(done["source_final_ohlc"]["close"]))

    # No duplicates, no skips: 100 consecutive source rows starting at the first
    # playable row (rows 1..20 are the pre-session history).
    first_playable = HISTORICAL_RECORDS + 1
    sequences = [seq for seq, *_ in observed]
    assert sequences == list(range(first_playable, first_playable + REPLAY_LEN)), sequences[:5]
    assert len(set(sequences)) == REPLAY_LEN

    # And the source target of every bar is byte-for-byte the CSV row.
    expected_rows = source[HISTORICAL_RECORDS : HISTORICAL_RECORDS + REPLAY_LEN]
    for (seq, open_px, high, low, close), expected in zip(observed, expected_rows):
        assert seq == expected[0]
        assert (open_px, high, low, close) == expected[1:], f"row {seq} rewritten"

    # Re-reading an instant -- exactly what a reconnect or a second viewer does --
    # does not advance the replay or change the bar.
    again = await playback_stock(
        db_session, game=game, stock=stock,
        elapsed_sec=(REPLAY_LEN - 1) * CANDLE_INTERVAL_SEC,
        now=now, reference_row=ref, persist=False,
    )
    assert again.sequence_no == observed[-1][0]
    # Same instant => same source record AND the same provisional formation.
    assert (
        Decimal(str(again.current["source_final_ohlc"]["close"])).quantize(Decimal("0.0001"))
        == observed[-1][4]
    )
    assert again.current["close"] == state.current["close"]
    assert again.current["formation_elapsed_sec"] == state.current["formation_elapsed_sec"]

    # Two participants reading the same instant see identical reference data.
    seat_views = [
        await playback_stock(
            db_session, game=game, stock=stock,
            elapsed_sec=(REPLAY_LEN - 1) * CANDLE_INTERVAL_SEC,
            now=now, reference_row=ref, persist=False,
        )
        for _ in range(2)
    ]
    assert {v.sequence_no for v in seat_views} == {observed[-1][0]}
    assert {str(v.market_price) for v in seat_views} == {str(seat_views[0].market_price)}
    assert {str(v.impact.reference_price) for v in seat_views} == {
        str(seat_views[0].impact.reference_price)
    }

    # Nothing moved the reference price: no trades happened in this test.
    assert {Decimal(str(v.impact.net_executed_quantity)) for v in seat_views} == {Decimal("0")}
    # With zero flow the live price *is* the reference price: no impact, no drift.
    assert (
        Decimal(str(seat_views[0].impact.reference_price))
        == Decimal(str(seat_views[0].impact.live_price))
    )


@pytest.mark.skipif(not DATASET.exists(), reason="shipped datasets not present")
@pytest.mark.asyncio
async def test_replay_past_the_end_freezes_on_the_last_record(db_session):
    """Exhaustion is explicit: no synthetic continuation, no invented wick."""
    game, _admin, _seats = await _make_game(db_session, n_players=1)
    dataset, _ = await import_ohlc_file(db_session, DATASET)
    await db_session.commit()
    stock = (
        await db_session.execute(
            select(Stock).where(Stock.game_id == game.id).order_by(Stock.symbol)
        )
    ).scalars().first()
    stock_symbol, stock_id, game_id = stock.symbol, stock.id, game.id
    game = await _draft_and_map(
        db_session, game_id=game_id, stock_symbol=stock_symbol,
        dataset=dataset, historical_records=HISTORICAL_RECORDS,
    )
    stock = (
        await db_session.execute(select(Stock).where(Stock.id == stock_id))
    ).scalar_one()
    ref = (
        await db_session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game_id,
                MarketReferencePrice.stock_id == stock_id,
            )
        )
    ).scalar_one()

    playable = len(_csv_rows(DATASET)) - HISTORICAL_RECORDS
    now = datetime.now(timezone.utc)
    beyond = [
        await playback_stock(
            db_session, game=game, stock=stock,
            elapsed_sec=(playable + extra) * CANDLE_INTERVAL_SEC,
            now=now, reference_row=ref, persist=False,
        )
        for extra in (1, 5, 500)
    ]
    assert {v.sequence_no for v in beyond} == {len(_csv_rows(DATASET))}
    assert len({str(v.market_price) for v in beyond}) == 1
    assert all(v.current["is_synthetic"] is False for v in beyond)
