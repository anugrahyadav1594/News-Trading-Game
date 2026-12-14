"""Replay discontinuity classification — pure functions, no I/O.

The question this module answers is the one participants ask when a price moves:
*"was that the data, or was that the engine?"* It is deliberately split from the
persistence layer so the classification can be unit-tested exhaustively and so the
same rules can be applied to a live tick, an imported dataset, or a replay audit
export.

Rules
-----
A **source gap** is a discontinuity that is already present in the imported OHLC.
It is legitimate (an administrator may import any workbook) and must never be
rejected or "repaired" — it is only recorded. The classifier reports it as
``SOURCE_GAP`` so it cannot be confused with an engine defect.

An **engine anomaly** is anything the source data does not explain:

``SEQUENCE_GAP``
    consecutive ticks jumped over one or more source records;
``SEQUENCE_REPEAT``
    the same source record was consumed twice (a duplicated tick);
``PRICE_MISMATCH``
    the price served to participants is not the stored source close. Compared
    against ``source_final_ohlc``, never against the provisional forming candle,
    whose close is meant to differ from the record until the candle completes;
``IMPACT_WITHOUT_FILL``
    the live price differs from the reference while the recorded executed flow is
    zero (impact must only ever come from fills).

``NONE`` means the tick is fully explained by the dataset.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal

from app.core.decimal_utils import to_dec

ANOMALY_NONE = "NONE"
ANOMALY_SOURCE_GAP = "SOURCE_GAP"
ANOMALY_SEQUENCE_GAP = "SEQUENCE_GAP"
ANOMALY_SEQUENCE_REPEAT = "SEQUENCE_REPEAT"
ANOMALY_PRICE_MISMATCH = "PRICE_MISMATCH"
ANOMALY_IMPACT_WITHOUT_FILL = "IMPACT_WITHOUT_FILL"

#: A discontinuity smaller than this is tick noise, not a gap. One tick on a
#: 1 000-point instrument is 0.005 %; a real gap is orders of magnitude larger.
DEFAULT_GAP_THRESHOLD_PCT = Decimal("0.15")

#: Money comparison tolerance (prices are NUMERIC(18,4)).
PRICE_TOLERANCE = Decimal("0.0001")

#: The live overlay naturally rounds to a tick, so a small difference from the
#: reference is arithmetic, not impact. Half a tick on a 1 000-point instrument is
#: 0.05 points; the smallest possible impact is far above that.
IMPACT_TOLERANCE = Decimal("0.01")


def impact_tolerance(reference_price: Decimal | None) -> Decimal:
    """Absolute price difference below which an impact move is rounding noise."""
    ref = to_dec(reference_price) if reference_price is not None else None
    if ref is None or ref <= 0:
        return IMPACT_TOLERANCE
    # 1 basis point of the reference, floored at the fixed tolerance.
    return max(IMPACT_TOLERANCE, (ref * Decimal("0.0001")).quantize(Decimal("0.000001")))


@dataclass(frozen=True)
class ReplayObservation:
    """Everything one replay tick observed, in source-record terms."""

    source_sequence: int | None
    previous_sequence: int | None
    previous_close: Decimal | None
    current_open: Decimal | None
    current_close: Decimal | None
    served_price: Decimal | None
    reference_price: Decimal | None
    live_price: Decimal | None
    net_executed_flow: Decimal | None
    #: The immutable dataset record's close for this tick (``source_final_ohlc``).
    #:
    #: This is what ``served_price`` must equal. ``current_close`` is deliberately
    #: NOT used for that comparison: a forming candle is a partial reveal of the
    #: source record, so for nine seconds out of ten its close legitimately differs
    #: from the close the record will finalise to. Comparing against it flagged
    #: every healthy tick as an engine defect and wrote a row per instrument per
    #: second to say so.
    #:
    #: Defaults to ``None`` so a caller with no source record (a synthetic state)
    #: keeps the old ``current_close`` behaviour.
    source_close: Decimal | None = None


@dataclass(frozen=True)
class Discontinuity:
    anomaly: str
    gap_pct: Decimal | None
    detail: str | None

    @property
    def is_source(self) -> bool:
        return self.anomaly == ANOMALY_SOURCE_GAP

    @property
    def is_engine_defect(self) -> bool:
        return self.anomaly not in (ANOMALY_NONE, ANOMALY_SOURCE_GAP)

    def as_payload(self) -> dict[str, object]:
        return {
            "anomaly": self.anomaly,
            "gap_pct": None if self.gap_pct is None else str(self.gap_pct),
            "detail": self.detail,
            "source_explained": self.is_source or self.anomaly == ANOMALY_NONE,
        }


def gap_pct(previous_close: Decimal | None, current_open: Decimal | None) -> Decimal | None:
    """Open-to-previous-close move in percent, or ``None`` when not computable.

    This is the only discontinuity that can exist *between* two source candles: the
    replay cannot skip or rewrite rows, so an unexplained step here is either the
    data or a sequence defect. Using open vs. previous close (rather than close to
    close) isolates the between-candle step from the candle's own body.
    """
    prev = to_dec(previous_close) if previous_close is not None else None
    cur = to_dec(current_open) if current_open is not None else None
    if prev is None or cur is None or prev == 0:
        return None
    return ((cur - prev) / prev * Decimal("100")).quantize(Decimal("0.000001"))


def classify(
    observation: ReplayObservation,
    *,
    gap_threshold_pct: Decimal = DEFAULT_GAP_THRESHOLD_PCT,
) -> Discontinuity:
    """Classify one tick.

    Order matters: a sequence defect is reported before a price mismatch, because a
    repeated or skipped record is the cause and the price is the symptom.
    """
    obs = observation
    pct = gap_pct(obs.previous_close, obs.current_open)

    # ---- engine defects first -------------------------------------------------
    if obs.source_sequence is not None and obs.previous_sequence is not None:
        if obs.source_sequence == obs.previous_sequence:
            return Discontinuity(
                ANOMALY_SEQUENCE_REPEAT,
                pct,
                f"source record {obs.source_sequence} was consumed twice",
            )
        if obs.source_sequence > obs.previous_sequence + 1:
            skipped = obs.source_sequence - obs.previous_sequence - 1
            return Discontinuity(
                ANOMALY_SEQUENCE_GAP,
                pct,
                (
                    f"{skipped} source record(s) skipped between "
                    f"{obs.previous_sequence} and {obs.source_sequence}"
                ),
            )

    # "Served" is checked against the SOURCE record, because that is the price the
    # tick is supposed to have served. ``current_close`` is the provisional candle,
    # which differs from the record on purpose while the candle is forming; using it
    # here reported every non-final tick as an engine defect. Callers that have no
    # source record (synthetic states) fall back to ``current_close``, preserving the
    # old check for them.
    expected_close = obs.source_close if obs.source_close is not None else obs.current_close
    if (
        obs.served_price is not None
        and expected_close is not None
        and abs(to_dec(obs.served_price) - to_dec(expected_close)) > PRICE_TOLERANCE
    ):
        return Discontinuity(
            ANOMALY_PRICE_MISMATCH,
            pct,
            (
                f"served {obs.served_price} but the source record's close is "
                f"{expected_close}"
            ),
        )

    if obs.reference_price is not None and obs.live_price is not None:
        moved = abs(to_dec(obs.live_price) - to_dec(obs.reference_price))
        flow = abs(to_dec(obs.net_executed_flow)) if obs.net_executed_flow is not None else Decimal("0")
        if moved > impact_tolerance(obs.reference_price) and flow == 0:
            return Discontinuity(
                ANOMALY_IMPACT_WITHOUT_FILL,
                pct,
                (
                    f"live {obs.live_price} differs from reference "
                    f"{obs.reference_price} with zero executed flow"
                ),
            )

    # ---- then the data's own volatility --------------------------------------
    if pct is not None and abs(pct) >= gap_threshold_pct:
        return Discontinuity(
            ANOMALY_SOURCE_GAP,
            pct,
            (
                f"source row {obs.source_sequence} opens {pct}% away from the "
                f"previous close ({obs.previous_close}); this gap is in the dataset"
            ),
        )

    return Discontinuity(ANOMALY_NONE, pct, None)


def classify_series(
    rows: list[tuple[int, Decimal, Decimal, Decimal, Decimal]],
    *,
    gap_threshold_pct: Decimal = DEFAULT_GAP_THRESHOLD_PCT,
) -> list[Discontinuity]:
    """Classify an imported dataset's consecutive records (``seq, o, h, l, c``).

    Used at import time and by the admin diagnostics endpoint: it reports the gaps
    that are *in the file* and the sequence holes that are not. An import is never
    rejected for a source gap — the report exists so the gap can be explained.
    """
    out: list[Discontinuity] = []
    previous: tuple[int, Decimal, Decimal, Decimal, Decimal] | None = None
    for seq, open_px, _high, _low, close_px in rows:
        if previous is None:
            out.append(Discontinuity(ANOMALY_NONE, None, None))
            previous = (seq, open_px, _high, _low, close_px)
            continue
        prev_seq, _po, _ph, _pl, prev_close = previous
        out.append(
            classify(
                ReplayObservation(
                    source_sequence=seq,
                    previous_sequence=prev_seq,
                    previous_close=prev_close,
                    current_open=open_px,
                    current_close=close_px,
                    served_price=close_px,
                    reference_price=None,
                    live_price=None,
                    net_executed_flow=None,
                ),
                gap_threshold_pct=gap_threshold_pct,
            )
        )
        previous = (seq, open_px, _high, _low, close_px)
    return out
