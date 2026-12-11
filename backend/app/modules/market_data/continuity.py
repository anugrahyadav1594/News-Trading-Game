"""Dataset continuity reporting for administrator-supplied OHLC files.

The brief asks for one specific thing here: an administrator must be able to see
whether an imported file's records are *compatible with a continuous ten-second
replay* before a session is started, without the engine silently repairing it.

What this module is -- and is not
---------------------------------
It is a **report**, not a repair. Nothing here touches the imported records: the
dataset rows stay byte-for-byte as the file supplied them, and no "next open =
previous close" adjustment is ever written. The report only classifies the gaps
that are already in the data so a human can approve or reject the file.

The measure is the one specified:

    gap            = current_open - previous_close
    gap_percentage = gap / previous_close * 100

Severity is configurable rather than hardcoded, because "acceptable" depends on
the instrument and on the tournament. Thresholds therefore live in
:class:`ContinuityThresholds` and can be overridden per call, and the same object
decides whether a dataset is allowed to start a session.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any, Iterable, Sequence

from app.core.decimal_utils import to_dec

#: Below ``notice_pct`` the move is tick noise between adjacent records.
SEVERITY_NONE = "NONE"
#: Above ``notice_pct`` but at or below ``warn_pct``: recorded, not blocking.
SEVERITY_NOTICE = "NOTICE"
#: Above ``warn_pct`` but at or below ``block_pct``: recorded, needs review.
SEVERITY_WARN = "WARN"
#: Above ``block_pct``: the dataset cannot start a session.
SEVERITY_BLOCK = "BLOCK"


@dataclass(frozen=True)
class ContinuityThresholds:
    """Percentage thresholds for the severity bands.

    Defaults are loose enough that a normal intraday file passes and tight enough
    that a mis-sorted or spliced file does not. An administrator who imports a
    genuinely gappy instrument can widen them instead of editing code, and the
    values used are recorded on the report.
    """

    notice_pct: Decimal = Decimal("0.10")
    warn_pct: Decimal = Decimal("0.50")
    block_pct: Decimal = Decimal("2.00")

    def severity_for(self, pct: Decimal) -> str:
        magnitude = abs(pct)
        if magnitude > self.block_pct:
            return SEVERITY_BLOCK
        if magnitude > self.warn_pct:
            return SEVERITY_WARN
        if magnitude > self.notice_pct:
            return SEVERITY_NOTICE
        return SEVERITY_NONE

    def as_payload(self) -> dict[str, str]:
        return {
            "notice_pct": str(self.notice_pct),
            "warn_pct": str(self.warn_pct),
            "block_pct": str(self.block_pct),
        }


DEFAULT_THRESHOLDS = ContinuityThresholds()


@dataclass(frozen=True)
class SourceRecord:
    """One imported OHLC row, in the only shape this module needs."""

    sequence_no: int
    open: Decimal
    high: Decimal
    low: Decimal
    close: Decimal
    label: str | None = None


@dataclass
class ContinuityGap:
    """One discontinuity between two consecutive source records."""

    previous_sequence: int
    current_sequence: int
    previous_close: Decimal
    current_open: Decimal
    absolute_gap: Decimal
    gap_pct: Decimal
    severity: str
    previous_label: str | None = None
    current_label: str | None = None

    def as_payload(self) -> dict[str, Any]:
        return {
            "previous_sequence_no": self.previous_sequence,
            "current_sequence_no": self.current_sequence,
            "previous_close": str(self.previous_close),
            "current_open": str(self.current_open),
            "absolute_gap": str(self.absolute_gap),
            "gap_pct": str(self.gap_pct),
            "severity": self.severity,
            "previous_label": self.previous_label,
            "current_label": self.current_label,
        }


@dataclass
class ContinuityReport:
    """The full continuity picture for one dataset."""

    record_count: int
    gaps: list[ContinuityGap] = field(default_factory=list)
    sequence_holes: list[dict[str, Any]] = field(default_factory=list)
    thresholds: ContinuityThresholds = DEFAULT_THRESHOLDS
    max_abs_gap_pct: Decimal = Decimal("0")
    counts_by_severity: dict[str, int] = field(default_factory=dict)

    @property
    def worst_severity(self) -> str:
        for severity in (SEVERITY_BLOCK, SEVERITY_WARN, SEVERITY_NOTICE):
            if self.counts_by_severity.get(severity):
                return severity
        return SEVERITY_NONE

    @property
    def blocks_session_start(self) -> bool:
        """True when the file must not start a session until reviewed."""
        return bool(self.counts_by_severity.get(SEVERITY_BLOCK) or self.sequence_holes)

    def as_payload(self, *, limit: int | None = None) -> dict[str, Any]:
        shown = self.gaps if limit is None else self.gaps[:limit]
        return {
            "record_count": self.record_count,
            "record_pairs": max(0, self.record_count - 1),
            "gap_count": len(self.gaps),
            "sequence_hole_count": len(self.sequence_holes),
            "counts_by_severity": dict(sorted(self.counts_by_severity.items())),
            "worst_severity": self.worst_severity,
            "blocks_session_start": self.blocks_session_start,
            "max_abs_gap_pct": str(self.max_abs_gap_pct),
            "thresholds": self.thresholds.as_payload(),
            "sequence_holes": self.sequence_holes,
            "gaps": [gap.as_payload() for gap in shown],
            "gaps_truncated": limit is not None and len(self.gaps) > len(shown),
        }


def _quantize(value: Decimal) -> Decimal:
    return value.quantize(Decimal("0.0001"))


def build_continuity_report(
    records: Sequence[SourceRecord] | Iterable[SourceRecord],
    *,
    thresholds: ContinuityThresholds | None = None,
) -> ContinuityReport:
    """Classify every discontinuity between consecutive source records.

    Records are used as supplied and never modified. ``gap`` is measured from the
    previous record's **close** to the current record's **open**, which is the only
    place a discontinuity can hide: the ten-second windows are contiguous by
    construction, so a step here is either the file's own behaviour or a sequence
    defect -- never the engine's.
    """
    active = thresholds or DEFAULT_THRESHOLDS
    ordered = sorted(records, key=lambda item: item.sequence_no)
    report = ContinuityReport(
        record_count=len(ordered),
        thresholds=active,
        counts_by_severity={
            SEVERITY_NONE: 0,
            SEVERITY_NOTICE: 0,
            SEVERITY_WARN: 0,
            SEVERITY_BLOCK: 0,
        },
    )
    max_abs = Decimal("0")
    for previous, current in zip(ordered, ordered[1:]):
        if current.sequence_no != previous.sequence_no + 1:
            report.sequence_holes.append(
                {
                    "previous_sequence_no": previous.sequence_no,
                    "current_sequence_no": current.sequence_no,
                    "missing_count": current.sequence_no - previous.sequence_no - 1,
                    "previous_label": previous.label,
                    "current_label": current.label,
                }
            )
        if previous.close <= 0:
            # Not a gap: an unusable previous close is a validation defect and the
            # importer has already rejected that row.
            continue
        absolute = _quantize(current.open - previous.close)
        pct = _quantize(absolute / previous.close * Decimal("100"))
        severity = active.severity_for(pct)
        report.counts_by_severity[severity] = report.counts_by_severity.get(severity, 0) + 1
        max_abs = max(max_abs, abs(pct))
        if severity == SEVERITY_NONE:
            # Left out of the list on purpose: a 0.01 % move is noise and would
            # bury the rows an administrator actually needs to look at. The count
            # above still records that the pair was examined.
            continue
        report.gaps.append(
            ContinuityGap(
                previous_sequence=previous.sequence_no,
                current_sequence=current.sequence_no,
                previous_close=previous.close,
                current_open=current.open,
                absolute_gap=absolute,
                gap_pct=pct,
                severity=severity,
                previous_label=previous.label,
                current_label=current.label,
            )
        )
    report.gaps.sort(key=lambda gap: abs(gap.gap_pct), reverse=True)
    report.max_abs_gap_pct = max_abs
    return report


def record_from_market_row(row: Any) -> SourceRecord:
    """Adapt a ``MarketDataRecord`` ORM row without holding it open."""
    return SourceRecord(
        sequence_no=int(row.sequence_no),
        open=to_dec(row.open_price),
        high=to_dec(row.high_price),
        low=to_dec(row.low_price),
        close=to_dec(row.close_price),
        label=getattr(row, "source_date_value", None),
    )


__all__ = [
    "ContinuityGap",
    "ContinuityReport",
    "ContinuityThresholds",
    "DEFAULT_THRESHOLDS",
    "SEVERITY_BLOCK",
    "SEVERITY_NONE",
    "SEVERITY_NOTICE",
    "SEVERITY_WARN",
    "SourceRecord",
    "build_continuity_report",
    "record_from_market_row",
]
