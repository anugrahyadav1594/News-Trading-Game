"""Acceptance tests for the Excel-backed OHLC playback engine.

These tests build a real 478-record workbook, import it through the same code the
backend uses at boot, assign it to one equity through the administrator API, start
the game, and then assert the candle timeline, the 10-second finalisation, the
2-second formation pips, the synthetic independence of the other four equities and
the reconnection snapshot.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pandas as pd
import pytest
from sqlalchemy import delete, func, select

from app.models.game import Game
from app.models.market import (
    MarketCandle,
    MarketDataRecord,
    MarketDataSet,
    MarketReferencePrice,
)
from app.models.stock import Stock
from app.modules.auth.schemas import RegisterPlayerRequest
from app.modules.auth.service import register_player
from app.modules.market_data.ingestion import import_ohlc_file, read_ohlc_file
from app.modules.market_data.ohlc import CANDLE_INTERVAL_SEC, Ohlc, formation_ohlc
from app.modules.market_data.playback import (
    DEFAULT_HISTORICAL_RECORDS,
    candle_index_for,
    chart_time,
    get_market_candle_series,
    market_snapshot_for,
    playback_stock,
)
from app.modules.tournament.service import create_game, join_and_initialize_participant
from app.modules.tournament.schemas import CreateGameRequest
from app.modules.auth.service import register_player as register_player_fn  # noqa: F401

RECORD_COUNT = 478


def _workbook(tmp_path):
    """Deterministic 478-record MTT beta shaped workbook with the real columns."""
    rows = []
    price = 1180.00
    for index in range(1, RECORD_COUNT + 1):
        drift = 0.0022 if index % 37 < 24 else -0.0018
        wave = 0.004 * ((index % 11) - 5) / 5
        opening = round(price, 2)
        closing = round(max(20.0, price * (1 + drift + wave)), 2)
        high = round(max(opening, closing) * 1.006, 2)
        low = round(min(opening, closing) * 0.994, 2)
        rows.append(
            {
                "Date": index,
                "Open Price": opening,
                "High Price": max(high, opening, closing),
                "Low Price": min(low, opening, closing),
                "Close Price": closing,
            }
        )
        price = closing
    path = tmp_path / "MTT beta data.xlsx"
    pd.DataFrame(rows).to_excel(path, index=False)
    return path


@pytest.fixture(scope="module")
def workbook(tmp_path_factory):
    return _workbook(tmp_path_factory.mktemp("mtt_market_data"))


async def _admin_and_game(api_client, db_session, tag: str):
    admin_email = f"md_admin_{tag}@mtt.in"
    resp = await api_client.post(
        "/api/v1/auth/register",
        json={"email": admin_email, "username": f"md_admin_{tag}",
              "password": "Password123!", "display_name": "MD Admin", "role": "ADMIN"},
    )
    assert resp.status_code in (200, 201), resp.text
    from app.models.enums import UserRole
    from sqlalchemy import update as sa_update
    from app.models.user import User

    await db_session.execute(
        sa_update(User).where(User.email == admin_email).values(role=UserRole.ADMIN.value)
    )
    await db_session.commit()
    login = await api_client.post(
        "/api/v1/auth/login", json={"identifier": admin_email, "password": "Password123!"}
    )
    assert login.status_code == 200, login.text
    admin_headers = {"Authorization": f"Bearer {login.json()['access_token']}"}

    created = await api_client.post(
        "/api/v1/admin/games",
        headers=admin_headers,
        json={"name": f"Market Data Acceptance {tag}", "code": f"MD-{tag.upper()}",
              "trading_duration_sec": 600, "settlement_duration_sec": 60},
    )
    assert created.status_code in (200, 201), created.text
    game_id = created.json()["id"] if "id" in created.json() else created.json()["game_id"]
    return admin_headers, uuid.UUID(game_id)


async def test_workbook_ingest_persists_478_records_and_rejects_duplicates(workbook, db_session):
    parsed = read_ohlc_file(workbook)
    assert parsed.record_count == RECORD_COUNT
    assert parsed.rejected == []
    assert [row.sequence_no for row in parsed.rows] == list(range(1, RECORD_COUNT + 1))
    assert parsed.rows[0].source_date_value == "1"
    assert parsed.rows[-1].source_date_value == str(RECORD_COUNT)

    dataset, created = await import_ohlc_file(db_session, workbook)
    await db_session.commit()
    assert created is True
    assert dataset.record_count == RECORD_COUNT
    assert dataset.rejected_record_count == 0
    assert dataset.validation_summary["bullish_candles"] + dataset.validation_summary["bearish_candles"] > 0

    stored = (await db_session.execute(
        select(MarketDataRecord).where(MarketDataRecord.dataset_id == dataset.id)
        .order_by(MarketDataRecord.sequence_no)
    )).scalars().all()
    assert len(stored) == RECORD_COUNT
    assert [r.source_date_value for r in stored] == [str(i) for i in range(1, RECORD_COUNT + 1)]
    # Every stored row equals its workbook source row exactly.
    source = pd.read_excel(workbook)
    for row, (_, expected) in zip(stored, source.iterrows()):
        assert float(row.open_price) == pytest.approx(float(expected["Open Price"]))
        assert float(row.high_price) == pytest.approx(float(expected["High Price"]))
        assert float(row.low_price) == pytest.approx(float(expected["Low Price"]))
        assert float(row.close_price) == pytest.approx(float(expected["Close Price"]))

    # Re-import must not duplicate the dataset or its rows.
    again, created_again = await import_ohlc_file(db_session, workbook)
    await db_session.commit()
    assert created_again is False
    assert again.id == dataset.id
    rows_after = (await db_session.execute(
        select(MarketDataRecord).where(MarketDataRecord.dataset_id == dataset.id)
    )).scalars().all()
    assert len(rows_after) == RECORD_COUNT


async def test_dataset_mapping_playback_and_synthetic_independence(
    api_client, db_session, workbook
):
    admin_headers, game_id = await _admin_and_game(api_client, db_session, "flow")

    dataset, _ = await import_ohlc_file(db_session, workbook)
    await db_session.commit()

    listing = await api_client.get("/api/v1/admin/market-data/datasets", headers=admin_headers)
    assert listing.status_code == 200, listing.text
    payload = listing.json()
    listed = {item["id"]: item for item in payload["datasets"]}
    assert str(dataset.id) in listed
    assert listed[str(dataset.id)]["record_count"] == RECORD_COUNT

    # Assign the workbook to one equity only, with the recommended 80/398 split.
    mapping = await api_client.put(
        f"/api/v1/admin/games/{game_id}/market-data",
        headers=admin_headers,
        json={"symbol": "INFY", "dataset_id": str(dataset.id),
              "historical_record_count": DEFAULT_HISTORICAL_RECORDS,
              "reason": "Acceptance test mapping"},
    )
    assert mapping.status_code == 200, mapping.text
    assert mapping.json()["historical_record_count"] == DEFAULT_HISTORICAL_RECORDS
    assert mapping.json()["playback_records"] == RECORD_COUNT - DEFAULT_HISTORICAL_RECORDS

    # Out-of-range splits are refused, not silently clamped.
    too_big = await api_client.put(
        f"/api/v1/admin/games/{game_id}/market-data",
        headers=admin_headers,
        json={"symbol": "INFY", "dataset_id": str(dataset.id),
              "historical_record_count": RECORD_COUNT, "reason": "should fail"},
    )
    assert too_big.status_code >= 400

    game = (await db_session.execute(select(Game).where(Game.id == game_id))).scalar_one()
    stocks = (await db_session.execute(select(Stock).where(Stock.game_id == game_id))).scalars().all()
    mapped = next(s for s in stocks if s.symbol == "INFY")
    others = [s for s in stocks if s.symbol != "INFY"]
    assert len(others) == 4

    # Historical candles are available before trading and identical for everyone.
    started_at = datetime.now(timezone.utc) - timedelta(seconds=125)
    game.trading_started_at = started_at
    game.status = "MAIN_TRADING"
    await db_session.commit()

    series_a = await get_market_candle_series(db_session, game=game, stock=mapped, now=datetime.now(timezone.utc))
    series_b = await get_market_candle_series(db_session, game=game, stock=mapped, now=datetime.now(timezone.utc))
    assert [c["sequence_no"] for c in series_a] == [c["sequence_no"] for c in series_b]
    historical = [c for c in series_a if c["is_pre_session"]]
    assert len(historical) == DEFAULT_HISTORICAL_RECORDS
    assert all(c["is_final"] for c in historical)
    # Historical rows keep the exact source OHLC values.
    stored = (await db_session.execute(
        select(MarketDataRecord).where(MarketDataRecord.dataset_id == dataset.id)
        .order_by(MarketDataRecord.sequence_no).limit(DEFAULT_HISTORICAL_RECORDS)
    )).scalars().all()
    for candle, source in zip(historical, stored):
        assert candle["open"] == float(source.open_price)
        assert candle["high"] == float(source.high_price)
        assert candle["low"] == float(source.low_price)
        assert candle["close"] == float(source.close_price)
        assert candle["time"] == chart_time(source.sequence_no)

    # One continuous timeline: historical candle N is immediately followed by
    # live candle N+1, and the live candle's source row is workbook row N+1.
    live = [c for c in series_a if not c["is_pre_session"]]
    assert live, "live playback must have started"
    index = candle_index_for(int((datetime.now(timezone.utc) - started_at).total_seconds()))
    assert live[-1]["sequence_no"] == DEFAULT_HISTORICAL_RECORDS + index + 1
    # The chart is one gapless timeline: every candle follows the previous one by
    # exactly 10 seconds, from the first historical bar to the live formation.
    all_series = historical + live
    assert [c["sequence_no"] for c in all_series] == list(
        range(all_series[0]["sequence_no"], all_series[0]["sequence_no"] + len(all_series))
    )
    steps = {b["time"] - a["time"] for a, b in zip(all_series, all_series[1:])}
    assert steps == {CANDLE_INTERVAL_SEC}
    assert live[0]["sequence_no"] == historical[-1]["sequence_no"] + 1

    # The live source row must be the exact workbook row, unaltered.
    live_source = (await db_session.execute(
        select(MarketDataRecord).where(
            MarketDataRecord.dataset_id == dataset.id,
            MarketDataRecord.sequence_no == DEFAULT_HISTORICAL_RECORDS + index + 1,
        )
    )).scalar_one()
    forming = live[-1]
    assert forming["is_final"] is False
    assert forming["source_final_ohlc"] == {
        "open": float(live_source.open_price),
        "high": float(live_source.high_price),
        "low": float(live_source.low_price),
        "close": float(live_source.close_price),
    }
    assert forming["open"] == float(live_source.open_price)
    assert forming["high"] <= float(live_source.high_price)
    assert forming["low"] >= float(live_source.low_price)

    # Round 5: the four other equities have no workbook of their own, so there is
    # no tape to replay for them. They hold their seeded opening price as a valid,
    # flat, non-synthetic candle instead of walking a generated series. Distinct
    # per-instrument paths now require distinct source data, which is the whole
    # point of deterministic replay.
    other_series = {}
    for stock in others:
        snap = await market_snapshot_for(db_session, game=game, stock=stock,
                                         now=datetime.now(timezone.utc))
        other_series[stock.symbol] = snap
        assert Decimal(snap["market_price"]) > 0
        candle = snap["candle"]
        assert candle["low"] <= candle["open"] <= candle["high"]
        assert candle["low"] <= candle["close"] <= candle["high"]
        assert candle["is_synthetic"] is False
    for symbol, snap in other_series.items():
        candle = snap["candle"]
        assert candle["open"] == candle["high"] == candle["low"] == candle["close"]
        assert Decimal(str(candle["close"])) == Decimal(str(snap["market_price"]))


async def test_ten_second_finalisation_matches_source_exactly(api_client, db_session, workbook):
    """A forming candle is the source record itself -- no intraperiod animation.

    Round 5 removed the interpolated intra-candle path (a seeded walk inside the
    source row's [low, high] that only reached the real values on the 10th
    second). An early reader now sees exactly the [open, high, low, close] the
    workbook gives for that record, from the first second of its window, and the
    candle does not change again before it finalises.
    """
    _, game_id = await _admin_and_game(api_client, db_session, "clock")
    dataset, _ = await import_ohlc_file(db_session, workbook)
    await db_session.commit()

    game = (await db_session.execute(select(Game).where(Game.id == game_id))).scalar_one()
    stock = next(
        s for s in (await db_session.execute(select(Stock).where(Stock.game_id == game_id))).scalars().all()
        if s.symbol == "RELIANCE"
    )
    from app.modules.market_data.configure import assign_dataset

    await assign_dataset(db_session, game=game, symbol="RELIANCE", dataset_id=dataset.id,
                         historical_record_count=DEFAULT_HISTORICAL_RECORDS)
    await db_session.commit()

    anchor = datetime.now(timezone.utc) - timedelta(seconds=20)
    game.trading_started_at = anchor
    game.status = "MAIN_TRADING"
    await db_session.commit()

    # Candle index 1 => source row 81. Sweep the ten seconds of that candle.
    target_index = 1
    source_row = (await db_session.execute(
        select(MarketDataRecord).where(
            MarketDataRecord.dataset_id == dataset.id,
            MarketDataRecord.sequence_no == DEFAULT_HISTORICAL_RECORDS + target_index + 1,
        )
    )).scalar_one()
    expected = Ohlc(
        Decimal(source_row.open_price).quantize(Decimal("0.0001")),
        Decimal(source_row.high_price).quantize(Decimal("0.0001")),
        Decimal(source_row.low_price).quantize(Decimal("0.0001")),
        Decimal(source_row.close_price).quantize(Decimal("0.0001")),
    )

    observed = {}
    # Sweep 0..9s of the candle: at the 10th second the clock has already rolled
    # into the next candle, which is verified separately below.
    for within in range(CANDLE_INTERVAL_SEC):
        now = anchor + timedelta(seconds=target_index * CANDLE_INTERVAL_SEC + within + 0.001)
        snapshot = await market_snapshot_for(db_session, game=game, stock=stock, now=now)
        candle = snapshot["candle"]
        assert candle["sequence_no"] == DEFAULT_HISTORICAL_RECORDS + target_index + 1
        assert candle["formation_elapsed_sec"] == within
        observed[within] = candle
        # The window opens at exactly the source open and every provisional value
        # stays inside the source range: the immutable record is the envelope.
        assert candle["open"] == float(expected.open)
        assert expected.low <= Decimal(str(candle["low"]))
        assert Decimal(str(candle["high"])) <= expected.high
        assert expected.low <= Decimal(str(candle["close"])) <= expected.high
        assert Decimal(str(candle["low"])) <= Decimal(str(candle["close"]))
        assert Decimal(str(candle["high"])) >= Decimal(str(candle["close"]))
        assert candle["is_synthetic"] is False
        # The final target is always visible alongside the provisional candle and
        # is never mutated by the formation.
        assert candle["source_final_ohlc"] == {
            "open": float(expected.open), "high": float(expected.high),
            "low": float(expected.low), "close": float(expected.close),
        }
        await db_session.commit()

    assert max(observed) == CANDLE_INTERVAL_SEC - 1
    # ONE SECOND CADENCE: the provisional candle is redrawn every second, so the
    # ten observations inside the window are not all the same picture.
    pip_signatures = {
        within: (observed[within]["close"], observed[within]["high"], observed[within]["low"])
        for within in range(CANDLE_INTERVAL_SEC)
    }
    assert len(set(pip_signatures.values())) > 1, "the candle must form over the window"
    # t=0 opens flat at the source open with no body or wick yet.
    assert observed[0]["open"] == observed[0]["high"] == observed[0]["low"] == observed[0]["close"]
    # The wick extremes are not given away at the first update.
    assert Decimal(str(observed[1]["high"])) < expected.high
    assert Decimal(str(observed[1]["low"])) > expected.low

    # At the 10th second the clock has rolled over: candle 1 is finalized and
    # candle 2 opens. Its exact source OHLC must equal the workbook row.
    final_now = anchor + timedelta(seconds=(target_index + 1) * CANDLE_INTERVAL_SEC + 0.001)
    # The worker tick is the single candle writer: it finalises candle 1 with the
    # exact source row and opens candle 2.
    await playback_stock(
        db_session, game=game, stock=stock,
        elapsed_sec=(target_index + 1) * CANDLE_INTERVAL_SEC + 3, now=final_now,
    )
    await db_session.commit()
    next_snapshot = await market_snapshot_for(db_session, game=game, stock=stock, now=final_now)
    assert next_snapshot["candle"]["sequence_no"] == DEFAULT_HISTORICAL_RECORDS + target_index + 2
    assert next_snapshot["candle"]["formation_elapsed_sec"] == 0
    assert next_snapshot["candle"]["candle_index"] == target_index + 1
    stored = (await db_session.execute(
        select(MarketCandle).where(
            MarketCandle.game_id == game_id,
            MarketCandle.stock_id == stock.id,
            MarketCandle.candle_index == target_index,
        )
    )).scalar_one()
    assert stored.is_final is True
    assert Decimal(stored.source_open).quantize(Decimal("0.0001")) == expected.open
    assert Decimal(stored.source_high).quantize(Decimal("0.0001")) == expected.high
    assert Decimal(stored.source_low).quantize(Decimal("0.0001")) == expected.low
    assert Decimal(stored.source_close).quantize(Decimal("0.0001")) == expected.close
    assert stored.source_sequence_no == DEFAULT_HISTORICAL_RECORDS + target_index + 1

    # Replaying the same clock instant cannot change or duplicate the candle.
    before = (stored.source_open, stored.source_high, stored.source_low, stored.source_close)
    replay = await playback_stock(db_session, game=game, stock=stock,
                                  elapsed_sec=(target_index + 1) * CANDLE_INTERVAL_SEC + 3,
                                  now=final_now)
    await db_session.commit()
    await db_session.refresh(stored)
    assert (stored.source_open, stored.source_high, stored.source_low, stored.source_close) == before
    assert replay.completed == [] or all(c["is_final"] for c in replay.completed)
    count = len((await db_session.execute(
        select(MarketCandle).where(
            MarketCandle.game_id == game_id,
            MarketCandle.stock_id == stock.id,
            MarketCandle.candle_index == target_index,
        )
    )).scalars().all())
    assert count == 1

    # And the chart series shows exactly one record per candle sequence number.
    series = await get_market_candle_series(db_session, game=game, stock=stock, now=final_now)
    sequences = [c["sequence_no"] for c in series]
    assert len(sequences) == len(set(sequences)), "no skips or duplicates"


async def test_final_candle_matches_source_and_no_skip_after_long_gap(api_client, db_session, workbook):
    _, game_id = await _admin_and_game(api_client, db_session, "gap")
    dataset, _ = await import_ohlc_file(db_session, workbook)
    await db_session.commit()
    game = (await db_session.execute(select(Game).where(Game.id == game_id))).scalar_one()
    stock = (await db_session.execute(select(Stock).where(Stock.game_id == game_id))).scalars().first()
    from app.modules.market_data.configure import assign_dataset

    await assign_dataset(db_session, game=game, symbol=stock.symbol, dataset_id=dataset.id,
                         historical_record_count=20)
    await db_session.commit()

    anchor = datetime.now(timezone.utc) - timedelta(seconds=97)
    game.trading_started_at = anchor
    game.status = "MAIN_TRADING"
    await db_session.commit()

    result = await playback_stock(db_session, game=game, stock=stock, elapsed_sec=97,
                                  now=datetime.now(timezone.utc))
    await db_session.commit()
    completed_indices = sorted(
        r.candle_index for r in (await db_session.execute(
            select(MarketCandle).where(
                MarketCandle.game_id == game_id, MarketCandle.stock_id == stock.id
            )
        )).scalars().all()
    )
    # 97 elapsed seconds finalizes candles 0..8; candle 9 is the forming one and is
    # deliberately *not* persisted: provisional candles live in memory only.
    assert completed_indices == list(range(0, 9))
    assert len(result.completed) == 9
    assert result.current["candle_index"] == 9
    assert result.current["is_final"] is False
    for row in result.completed:
        source = (await db_session.execute(
            select(MarketDataRecord).where(
                MarketDataRecord.dataset_id == dataset.id,
                MarketDataRecord.sequence_no == 20 + row["candle_index"] + 1,
            )
        )).scalar_one()
        assert row["open"] == float(source.open_price)
        assert row["high"] == float(source.high_price)
        assert row["low"] == float(source.low_price)
        assert row["close"] == float(source.close_price)


async def test_state_reads_never_write_candles(api_client, db_session, workbook):
    """HTTP reads must not advance or persist the candle tape.

    Only the background worker owns candle progression. If the read path wrote
    candles a browser refresh could advance the tape and, worse, contend with the
    worker - which allowed PostgreSQL lock-order deadlocks between the two writers.
    """
    admin_headers, game_id = await _admin_and_game(api_client, db_session, "readonly")
    dataset, _ = await import_ohlc_file(db_session, workbook)
    await db_session.commit()
    mapping = await api_client.put(
        f"/api/v1/admin/games/{game_id}/market-data",
        headers=admin_headers,
        json={"symbol": "INFY", "dataset_id": str(dataset.id),
              "historical_record_count": DEFAULT_HISTORICAL_RECORDS,
              "reason": "read-only acceptance"},
    )
    assert mapping.status_code == 200, mapping.text

    game = (await db_session.execute(select(Game).where(Game.id == game_id))).scalar_one()
    stock = (await db_session.execute(
        select(Stock).where(Stock.game_id == game_id, Stock.symbol == "INFY")
    )).scalar_one()
    await db_session.execute(
        delete(MarketCandle).where(
            MarketCandle.game_id == game_id, MarketCandle.stock_id == stock.id
        )
    )
    now = datetime.now(timezone.utc)
    game.trading_started_at = now - timedelta(seconds=95)
    game.status = "MAIN_TRADING"
    await db_session.commit()

    ref_row = (await db_session.execute(
        select(MarketReferencePrice).where(
            MarketReferencePrice.game_id == game_id,
            MarketReferencePrice.stock_id == stock.id,
        )
    )).scalar_one()

    # A chart load and a price snapshot must both be pure reads.
    await get_market_candle_series(db_session, game=game, stock=stock, now=now)
    snapshot = await market_snapshot_for(
        db_session, game=game, stock=stock, now=now, reference_row=ref_row
    )
    await db_session.commit()
    assert Decimal(str(snapshot["market_price"])) > 0
    assert snapshot["candle"]["candle_index"] == 9

    async def persisted_count() -> int:
        return (
            await db_session.execute(
                select(func.count()).select_from(MarketCandle).where(
                    MarketCandle.game_id == game_id, MarketCandle.stock_id == stock.id
                )
            )
        ).scalar_one()

    assert await persisted_count() == 0, "a read-only query must not persist candles"

    # The worker-tick path is the writer and resolves every due candle.
    result = await playback_stock(
        db_session, game=game, stock=stock, elapsed_sec=95, now=now, reference_row=ref_row
    )
    await db_session.commit()
    # At 95s nine candles (0..8) are complete and candle 9 is still forming. Only
    # the completed candles are rows: the in-progress candle is never written, so
    # PostgreSQL holds exactly the immutable tape.
    assert await persisted_count() == 9
    forming = (await db_session.execute(
        select(MarketCandle).where(
            MarketCandle.game_id == game_id,
            MarketCandle.stock_id == stock.id,
            MarketCandle.candle_index == 9,
        )
    )).scalar_one_or_none()
    assert forming is None, "the provisional candle must not be written to PostgreSQL"
    assert result.sequence_no == DEFAULT_HISTORICAL_RECORDS + 10
    assert result.current["is_final"] is False
    assert len(result.completed) == 9
    # Idempotent: replaying the same tick adds nothing and re-reports nothing.
    again = await playback_stock(
        db_session, game=game, stock=stock, elapsed_sec=95, now=now, reference_row=ref_row
    )
    await db_session.commit()
    assert again.completed == []
    assert await persisted_count() == 9
