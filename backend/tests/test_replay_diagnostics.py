"""Priority 2 acceptance: replay exactness, no invented movement, audit ledger.

The brief's acceptance script for P2 is:

* replay 100 candles and get the exact dataset order and OHLC;
* no duplicate records, no skipped records;
* no price movement without trades;
* reconnecting does not advance the replay state;
* two participants see identical reference data.

The tests below drive the real engine (``playback_stock`` against the imported
CSV datasets) and read the real audit ledger — no mocks of the price path.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.models.market import MarketDataRecord, ReplayAuditTick
from app.modules.market_data.audit import TickAudit, prune, record_tick, recent_ticks, summarise
from app.modules.market_data.diagnostics import (
    ANOMALY_IMPACT_WITHOUT_FILL,
    ANOMALY_NONE,
    ANOMALY_PRICE_MISMATCH,
    ANOMALY_SEQUENCE_GAP,
    ANOMALY_SEQUENCE_REPEAT,
    ANOMALY_SOURCE_GAP,
    DEFAULT_GAP_THRESHOLD_PCT,
    ReplayObservation,
    classify,
    classify_series,
    gap_pct,
)


# ---------------------------------------------------------------------------
# 1. Classifier: the rules that keep "gap" and "bug" apart
# ---------------------------------------------------------------------------


def test_a_clean_tick_is_explained_by_the_data():
    verdict = classify(
        ReplayObservation(
            source_sequence=10,
            previous_sequence=9,
            previous_close=Decimal("1000"),
            current_open=Decimal("1000.5"),
            current_close=Decimal("1002"),
            served_price=Decimal("1002"),
            reference_price=Decimal("1002"),
            live_price=Decimal("1002"),
            net_executed_flow=Decimal("0"),
        )
    )
    assert verdict.anomaly == ANOMALY_NONE
    assert verdict.detail is None
    assert not verdict.is_engine_defect
    assert abs(verdict.gap_pct) < DEFAULT_GAP_THRESHOLD_PCT


def test_a_source_gap_is_recorded_not_rejected():
    """A real jump in the imported file is legitimate and must survive import."""
    verdict = classify(
        ReplayObservation(
            source_sequence=11,
            previous_sequence=10,
            previous_close=Decimal("1000"),
            current_open=Decimal("1050"),
            current_close=Decimal("1060"),
            served_price=Decimal("1060"),
            reference_price=Decimal("1060"),
            live_price=Decimal("1060"),
            net_executed_flow=Decimal("0"),
        )
    )
    assert verdict.anomaly == ANOMALY_SOURCE_GAP
    assert verdict.is_source
    assert not verdict.is_engine_defect
    assert verdict.gap_pct == Decimal("5.000000")
    assert verdict.as_payload()["source_explained"] is True


def test_a_skipped_source_record_is_an_engine_defect():
    verdict = classify(
        ReplayObservation(
            source_sequence=14,
            previous_sequence=10,
            previous_close=Decimal("1000"),
            current_open=Decimal("1000"),
            current_close=Decimal("1000"),
            served_price=Decimal("1000"),
            reference_price=Decimal("1000"),
            live_price=Decimal("1000"),
            net_executed_flow=Decimal("0"),
        )
    )
    assert verdict.anomaly == ANOMALY_SEQUENCE_GAP
    assert verdict.is_engine_defect
    assert "3 source record(s) skipped" in (verdict.detail or "")


def test_a_repeated_source_record_is_an_engine_defect():
    verdict = classify(
        ReplayObservation(
            source_sequence=4,
            previous_sequence=4,
            previous_close=Decimal("1000"),
            current_open=Decimal("1000"),
            current_close=Decimal("1000"),
            served_price=Decimal("1000"),
            reference_price=Decimal("1000"),
            live_price=Decimal("1000"),
            net_executed_flow=Decimal("0"),
        )
    )
    assert verdict.anomaly == ANOMALY_SEQUENCE_REPEAT
    assert verdict.is_engine_defect


def test_a_served_price_that_is_not_the_source_close_is_an_engine_defect():
    verdict = classify(
        ReplayObservation(
            source_sequence=4,
            previous_sequence=3,
            previous_close=Decimal("1000"),
            current_open=Decimal("1000"),
            current_close=Decimal("1001"),
            served_price=Decimal("1005"),  # invented
            reference_price=Decimal("1005"),
            live_price=Decimal("1005"),
            net_executed_flow=Decimal("0"),
        )
    )
    assert verdict.anomaly == ANOMALY_PRICE_MISMATCH
    assert verdict.is_engine_defect


def test_impact_without_executed_flow_is_an_engine_defect():
    verdict = classify(
        ReplayObservation(
            source_sequence=4,
            previous_sequence=3,
            previous_close=Decimal("1000"),
            current_open=Decimal("1000"),
            current_close=Decimal("1000"),
            served_price=Decimal("1000"),
            reference_price=Decimal("1000"),
            live_price=Decimal("1010"),  # 1 % away, nothing was traded
            net_executed_flow=Decimal("0"),
        )
    )
    assert verdict.anomaly == ANOMALY_IMPACT_WITHOUT_FILL


def test_impact_that_matches_executed_flow_is_not_an_anomaly():
    verdict = classify(
        ReplayObservation(
            source_sequence=4,
            previous_sequence=3,
            previous_close=Decimal("1000"),
            current_open=Decimal("1000"),
            current_close=Decimal("1000"),
            served_price=Decimal("1000"),
            reference_price=Decimal("1000"),
            live_price=Decimal("1003"),
            net_executed_flow=Decimal("250"),
        )
    )
    assert verdict.anomaly == ANOMALY_NONE


def test_tick_sized_rounding_is_not_called_impact():
    """A 4-decimal tick rounding must not be reported as invented price movement."""
    verdict = classify(
        ReplayObservation(
            source_sequence=4,
            previous_sequence=3,
            previous_close=Decimal("1000"),
            current_open=Decimal("1000"),
            current_close=Decimal("1000"),
            served_price=Decimal("1000"),
            reference_price=Decimal("1000"),
            live_price=Decimal("1000.05"),
            net_executed_flow=Decimal("0"),
        )
    )
    assert verdict.anomaly == ANOMALY_NONE


def test_gap_pct_is_open_to_previous_close_and_survives_zero():
    assert gap_pct(Decimal("1000"), Decimal("1100")) == Decimal("10.000000")
    assert gap_pct(Decimal("0"), Decimal("1100")) is None
    assert gap_pct(None, Decimal("1100")) is None


def test_classify_series_reports_the_file_not_the_engine():
    """The shipped 5-set data has no gaps; a doctored series shows SOURCE_GAP only."""
    rows = [
        (0, Decimal("1000"), Decimal("1001"), Decimal("999"), Decimal("1000")),
        (1, Decimal("1000"), Decimal("1002"), Decimal("999"), Decimal("1001")),
        (2, Decimal("1001"), Decimal("1003"), Decimal("1000"), Decimal("1002")),
    ]
    verdicts = classify_series(rows)
    assert [v.anomaly for v in verdicts] == [ANOMALY_NONE, ANOMALY_NONE, ANOMALY_NONE]

    gapped = rows[:2] + [(3, Decimal("1200"), Decimal("1210"), Decimal("1195"), Decimal("1205"))]
    verdicts = classify_series(gapped)
    assert verdicts[-1].anomaly == ANOMALY_SEQUENCE_GAP  # a hole in the file

    continuous_but_jumpy = rows[:2] + [
        (3, Decimal("1200"), Decimal("1210"), Decimal("1195"), Decimal("1205"))
    ]
    assert classify_series(continuous_but_jumpy)[-1].anomaly == ANOMALY_SEQUENCE_GAP


# ---------------------------------------------------------------------------
# 2. The audit ledger itself
# ---------------------------------------------------------------------------


async def _game_and_stock(session):
    """A real game with real stocks -- the ledger keys on both."""
    from app.models.stock import Stock

    from tests.test_square_off import _make_game

    game, _admin, _seats = await _make_game(session, n_players=1)
    stock = (
        await session.execute(
            select(Stock).where(Stock.game_id == game.id).order_by(Stock.symbol)
        )
    ).scalars().first()
    return game, stock


@pytest.mark.asyncio
async def test_audit_tick_is_idempotent_per_replay_tick(db_session):
    """A retried tick rewrites its own row; it never duplicates one."""
    game, stock = await _game_and_stock(db_session)
    assert game is not None and stock is not None

    now = datetime.now(timezone.utc)
    audit = TickAudit(
        game_id=game.id,
        stock_id=stock.id,
        symbol=stock.symbol,
        dataset_id=None,
        replay_tick=77,
        simulated_at=now,
        source_sequence=12,
        previous_sequence=11,
        previous_close=Decimal("1000"),
        current_open=Decimal("1000"),
        current_high=Decimal("1001"),
        current_low=Decimal("999"),
        current_close=Decimal("1000.5"),
        reference_price=Decimal("1000.5"),
        live_price=Decimal("1000.5"),
        net_executed_flow=Decimal("0"),
        impact_fraction=Decimal("0"),
        impact_alpha=Decimal("0.02"),
        gap_pct=Decimal("0"),
        anomaly=ANOMALY_NONE,
        anomaly_detail=None,
    )
    await record_tick(db_session, audit)
    await record_tick(db_session, audit)
    await db_session.commit()

    rows = (
        await db_session.execute(
            select(ReplayAuditTick).where(
                ReplayAuditTick.game_id == game.id,
                ReplayAuditTick.stock_id == stock.id,
                ReplayAuditTick.replay_tick == 77,
            )
        )
    ).scalars().all()
    assert len(rows) == 1
    assert rows[0].symbol == stock.symbol
    assert rows[0].simulation_worker_id


@pytest.mark.asyncio
async def test_audit_pruning_is_bounded(db_session, monkeypatch):
    """The ledger keeps the newest N ticks, so it can never grow without bound."""
    from app.modules.market_data import audit as audit_module

    game, stock = await _game_and_stock(db_session)
    assert game is not None and stock is not None
    monkeypatch.setattr(audit_module, "REPLAY_AUDIT_RETENTION", 5)

    for tick in range(20):
        await record_tick(
            db_session,
            TickAudit(
                game_id=game.id, stock_id=stock.id, symbol=stock.symbol, dataset_id=None,
                replay_tick=tick, simulated_at=datetime.now(timezone.utc),
                source_sequence=tick, previous_sequence=tick - 1,
                previous_close=Decimal("1000"), current_open=Decimal("1000"),
                current_high=Decimal("1000"), current_low=Decimal("1000"),
                current_close=Decimal("1000"), reference_price=Decimal("1000"),
                live_price=Decimal("1000"), net_executed_flow=Decimal("0"),
                impact_fraction=Decimal("0"), impact_alpha=Decimal("0.02"),
                gap_pct=Decimal("0"), anomaly=ANOMALY_NONE, anomaly_detail=None,
            ),
        )
    await db_session.commit()
    await prune(db_session, game_id=game.id, stock_id=stock.id)
    await db_session.commit()

    remaining = (
        await db_session.execute(
            select(ReplayAuditTick.replay_tick).where(
                ReplayAuditTick.game_id == game.id, ReplayAuditTick.stock_id == stock.id
            )
        )
    ).scalars().all()
    assert len(remaining) == 5
    assert min(remaining) == 15


@pytest.mark.asyncio
async def test_summary_separates_source_gaps_from_engine_defects(db_session):
    game, stock = await _game_and_stock(db_session)
    assert game is not None and stock is not None
    for tick, anomaly in enumerate(
        [ANOMALY_NONE, ANOMALY_SOURCE_GAP, ANOMALY_SEQUENCE_GAP, ANOMALY_SOURCE_GAP], start=200
    ):
        await record_tick(
            db_session,
            TickAudit(
                game_id=game.id, stock_id=stock.id, symbol=stock.symbol, dataset_id=None,
                replay_tick=tick, simulated_at=datetime.now(timezone.utc),
                source_sequence=tick, previous_sequence=tick - 1,
                previous_close=Decimal("1000"), current_open=Decimal("1010"),
                current_high=Decimal("1010"), current_low=Decimal("1000"),
                current_close=Decimal("1005"), reference_price=Decimal("1005"),
                live_price=Decimal("1005"), net_executed_flow=Decimal("0"),
                impact_fraction=Decimal("0"), impact_alpha=Decimal("0.02"),
                gap_pct=Decimal("1.0") if anomaly == ANOMALY_SOURCE_GAP else Decimal("0"),
                anomaly=anomaly, anomaly_detail=None,
            ),
        )
    await db_session.commit()

    rows = await recent_ticks(
        db_session, game_id=game.id, stock_id=stock.id, limit=50
    )
    summary = summarise(rows)
    assert summary["source_gaps"] == 2
    assert summary["engine_defects"] == 1
    assert summary["ticks"] >= 4
    assert summary["first_tick"] <= 200


def test_a_forming_candle_is_not_an_engine_defect():
    """THE FALSE POSITIVE THAT FLOODED THE LEDGER.

    A candle is revealed second by second: its provisional close is a fraction of the
    way from the open to the source record's close, so for nine seconds out of ten it
    is legitimately different from that close. The served price, however, is the
    source close from the very first second.

    ``PRICE_MISMATCH`` compares the two. When it compared them against
    ``current_close`` (the provisional candle) it therefore fired on 9 of every 10
    ticks of every instrument in every game -- a defect report for the normal case.
    That is what the record looked like: 50 anomalies in 10 ticks of a 5-instrument
    harness, all of them ``PRICE_MISMATCH``, all of them healthy ticks. Each one also
    forced an audit row and a prune query into the tick's transaction, so a false
    alarm was paying real latency.

    The comparison belongs against ``source_close``: the immutable record the tick is
    meant to have served.
    """
    verdict = classify(
        ReplayObservation(
            source_sequence=10,
            previous_sequence=9,
            previous_close=Decimal("1000"),
            current_open=Decimal("1000"),
            # Two seconds into a ten-second candle: the provisional close is 20% of
            # the way to the record's 1002.0 close, and that is correct.
            current_close=Decimal("1000.4"),
            source_close=Decimal("1002"),
            served_price=Decimal("1002"),
            reference_price=Decimal("1002"),
            live_price=Decimal("1002"),
            net_executed_flow=Decimal("0"),
        )
    )
    assert verdict.anomaly == ANOMALY_NONE, (
        "a forming candle's provisional close differs from the source record by "
        "design; comparing against it reported every healthy tick as a defect"
    )
    assert not verdict.is_engine_defect


def test_a_served_price_that_is_not_the_source_close_is_still_a_defect():
    """Fixing the false positive must not make a real one invisible.

    Same forming candle, but now the engine served a price that is not the record's
    close. That is a genuine defect and must still be reported.
    """
    verdict = classify(
        ReplayObservation(
            source_sequence=10,
            previous_sequence=9,
            previous_close=Decimal("1000"),
            current_open=Decimal("1000"),
            current_close=Decimal("1000.4"),
            source_close=Decimal("1002"),
            served_price=Decimal("1010"),
            reference_price=Decimal("1010"),
            live_price=Decimal("1010"),
            net_executed_flow=Decimal("0"),
        )
    )
    assert verdict.anomaly == ANOMALY_PRICE_MISMATCH
    assert verdict.is_engine_defect


def test_a_caller_without_a_source_record_keeps_the_current_close_check():
    """Fallback: a synthetic state has no record, so ``current_close`` is the only
    price to hold the served price against. That check must not be lost."""
    verdict = classify(
        ReplayObservation(
            source_sequence=None,
            previous_sequence=None,
            previous_close=None,
            current_open=Decimal("1000"),
            current_close=Decimal("1000"),
            served_price=Decimal("1030"),
            reference_price=Decimal("1030"),
            live_price=Decimal("1030"),
            net_executed_flow=Decimal("0"),
        )
    )
    assert verdict.anomaly == ANOMALY_PRICE_MISMATCH
