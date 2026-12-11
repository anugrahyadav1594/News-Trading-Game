"""Dataset continuity reporting (Part 4 of the brief).

The importer flags invalid OHLC and duplicates; what it never did was tell an
administrator whether a *valid* file is usable as a continuous ten-second replay.
A file whose open jumps away from the previous close is syntactically valid and
would silently hand every participant a price gap the engine cannot explain.

These tests pin the report's arithmetic, its severity banding, its refusal to
repair anything, and the session-start gate that consumes it.
"""

from decimal import Decimal

import pytest

from app.modules.market_data.continuity import (
    SEVERITY_BLOCK,
    SEVERITY_NONE,
    SEVERITY_NOTICE,
    SEVERITY_WARN,
    ContinuityThresholds,
    SourceRecord,
    build_continuity_report,
)


def rec(seq: int, open_: str, close: str, *, high: str | None = None, low: str | None = None):
    o, c = Decimal(open_), Decimal(close)
    return SourceRecord(
        sequence_no=seq,
        open=o,
        high=Decimal(high) if high else max(o, c),
        low=Decimal(low) if low else min(o, c),
        close=c,
        label=f"REC {seq}",
    )


def test_a_continuous_series_has_no_gaps_and_does_not_block():
    # Exactly what the shipped CSV sets look like: every open equals the previous
    # close. This is the case that must never be flagged.
    records = [rec(i, "1000.00", "1000.00") for i in range(1, 50)]
    report = build_continuity_report(records)
    assert report.gaps == []
    assert report.counts_by_severity[SEVERITY_NONE] == 48
    assert report.worst_severity == SEVERITY_NONE
    assert report.blocks_session_start is False
    assert report.max_abs_gap_pct == Decimal("0.0000")


def test_gap_is_current_open_minus_previous_close():
    """The brief's exact formula, including its sign."""
    records = [
        rec(1, "1000.00", "1000.00"),
        rec(2, "1010.00", "1010.00"),   # +10 on 1000 = +1.0 %
        rec(3, "999.00", "999.00"),     # -11 on 1010 = -1.0891 %
    ]
    report = build_continuity_report(records)
    gaps = {g.current_sequence: g for g in report.gaps}
    assert gaps[2].absolute_gap == Decimal("10.0000")
    assert gaps[2].gap_pct == Decimal("1.0000")
    assert gaps[2].previous_close == Decimal("1000.00")
    assert gaps[2].current_open == Decimal("1010.00")
    assert gaps[3].absolute_gap == Decimal("-11.0000")
    assert gaps[3].gap_pct == Decimal("-1.0891")


def test_severity_bands_follow_the_configured_thresholds():
    thresholds = ContinuityThresholds(
        notice_pct=Decimal("0.10"), warn_pct=Decimal("0.50"), block_pct=Decimal("2.00")
    )
    assert thresholds.severity_for(Decimal("0.05")) == SEVERITY_NONE
    assert thresholds.severity_for(Decimal("0.20")) == SEVERITY_NOTICE
    assert thresholds.severity_for(Decimal("1.00")) == SEVERITY_WARN
    assert thresholds.severity_for(Decimal("2.00")) == SEVERITY_WARN   # at the band edge
    assert thresholds.severity_for(Decimal("2.01")) == SEVERITY_BLOCK
    # Direction is irrelevant: a crash is as suspicious as a spike.
    assert thresholds.severity_for(Decimal("-5.00")) == SEVERITY_BLOCK


def test_thresholds_are_configurable_not_hardcoded():
    records = [rec(1, "100.00", "100.00"), rec(2, "101.00", "101.00")]  # +1 %
    default = build_continuity_report(records)
    assert default.worst_severity == SEVERITY_WARN
    lenient = build_continuity_report(
        records,
        thresholds=ContinuityThresholds(
            notice_pct=Decimal("5"), warn_pct=Decimal("10"), block_pct=Decimal("20")
        ),
    )
    assert lenient.worst_severity == SEVERITY_NONE
    assert lenient.blocks_session_start is False
    # The thresholds used are reported, so a decision can be audited later.
    assert lenient.as_payload()["thresholds"]["block_pct"] == "20"


def test_the_report_never_modifies_the_source_records():
    """No 'force the open to the previous close' repair, ever."""
    records = [rec(1, "100.00", "100.00"), rec(2, "150.00", "150.00")]
    before = [(r.sequence_no, r.open, r.close) for r in records]
    build_continuity_report(records)
    after = [(r.sequence_no, r.open, r.close) for r in records]
    assert before == after


def test_sequence_holes_are_detected_and_block():
    records = [rec(1, "100", "100"), rec(2, "100", "100"), rec(5, "100", "100")]
    report = build_continuity_report(records)
    assert len(report.sequence_holes) == 1
    hole = report.sequence_holes[0]
    assert hole["previous_sequence_no"] == 2
    assert hole["current_sequence_no"] == 5
    assert hole["missing_count"] == 2
    # A hole means the replay would skip records the file contains.
    assert report.blocks_session_start is True


def test_gaps_are_sorted_worst_first_so_the_panel_shows_what_matters():
    records = [
        rec(1, "1000", "1000"),
        rec(2, "1001", "1001"),      # +0.1 % (not reported)
        rec(3, "1005", "1005"),      # +0.3996 %
        rec(4, "1100", "1100"),      # +9.45 %
    ]
    report = build_continuity_report(records)
    magnitudes = [abs(g.gap_pct) for g in report.gaps]
    assert magnitudes == sorted(magnitudes, reverse=True)
    assert report.gaps[0].current_sequence == 4


def test_payload_is_json_safe_for_the_admin_panel():
    report = build_continuity_report([rec(1, "100", "100"), rec(2, "120", "120")])
    payload = report.as_payload(limit=10)
    assert payload["record_count"] == 2
    assert payload["gap_count"] == 1
    assert payload["worst_severity"] == SEVERITY_BLOCK
    assert payload["blocks_session_start"] is True
    assert isinstance(payload["gaps"][0]["gap_pct"], str)
    # Strings, not floats: money is never rounded through binary floating point.
    assert payload["gaps"][0]["previous_close"] == "100"


def test_truncation_is_reported_rather_than_silent():
    records = [rec(1, "100", "100")] + [
        rec(i, str(110 + 10 * i), str(110 + 10 * i)) for i in range(2, 12)
    ]
    report = build_continuity_report(records)
    payload = report.as_payload(limit=3)
    assert len(payload["gaps"]) == 3
    assert payload["gaps_truncated"] is True
    assert payload["gap_count"] > 3
