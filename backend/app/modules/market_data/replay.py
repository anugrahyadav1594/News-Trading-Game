"""Deterministic historical replay: position, validation and end-of-dataset state.

The replay position is a *function of the authoritative clock*, not a cursor that
is mutated as records are consumed. ``position = floor(market_elapsed_seconds /
interval)`` means every process, every browser and every reconnect derives the
same record from the same timestamp, so a reconnect can never lose the position
and two workers can never disagree about "where we are".

Exhaustion is explicit. When the dataset has no more records the replay stops:
the reference price holds at the dataset's final close, no further observation is
invented, and ``state`` reports ``EXHAUSTED`` with the last consumed sequence so
the UI can say so. The synthetic continuation walk that used to paper over the
gap is gone.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal

from app.core.decimal_utils import to_dec
from app.modules.market_data.ohlc import CANDLE_INTERVAL_SEC, Ohlc, validate_series

#: Replay states surfaced to the API/UI.
STATE_REPLAYING = "REPLAYING"
STATE_EXHAUSTED = "EXHAUSTED"
STATE_NOT_STARTED = "NOT_STARTED"


@dataclass(frozen=True)
class ReplayState:
    """Where the sequential replay has got to, derived purely from the clock."""

    state: str
    record_count: int
    historical_record_count: int
    live_record_count: int
    records_consumed: int
    current_sequence_no: int | None
    next_sequence_no: int | None
    candle_index: int
    interval_sec: int
    exhausted: bool
    exhausted_at_sequence_no: int | None
    terminal_price: Decimal | None

    def as_payload(self) -> dict[str, object]:
        return {
            "state": self.state,
            "record_count": self.record_count,
            "historical_record_count": self.historical_record_count,
            "live_record_count": self.live_record_count,
            "records_consumed": self.records_consumed,
            "current_sequence_no": self.current_sequence_no,
            "next_sequence_no": self.next_sequence_no,
            "candle_index": self.candle_index,
            "interval_sec": self.interval_sec,
            "exhausted": self.exhausted,
            "exhausted_at_sequence_no": self.exhausted_at_sequence_no,
            "terminal_price": None if self.terminal_price is None else str(self.terminal_price),
        }


def replay_state(
    *,
    record_count: int,
    historical_record_count: int,
    elapsed_sec: int,
    terminal_price: Decimal | None = None,
    started: bool = True,
) -> ReplayState:
    """Derive the replay position for a given market clock.

    ``candle_index`` is the live candle that is due. Live candle ``i`` plays source
    record ``historical_record_count + i + 1``. Once that sequence exceeds
    ``record_count`` the dataset is exhausted and the position freezes at the last
    record instead of advancing past the data.
    """
    history = max(0, int(historical_record_count))
    total = max(0, int(record_count))
    live_available = max(0, total - history)
    index = max(0, int(elapsed_sec) // CANDLE_INTERVAL_SEC) if started else 0

    exhausted = started and live_available > 0 and index >= live_available
    effective_index = min(index, live_available - 1) if live_available else 0
    consumed = 0 if not live_available else min(index, live_available)

    if total == 0:
        state = STATE_NOT_STARTED
        current_seq = None
        next_seq = None
    elif exhausted:
        state = STATE_EXHAUSTED
        current_seq = total
        next_seq = None
    else:
        state = STATE_REPLAYING
        current_seq = history + effective_index + 1
        next_seq = current_seq + 1

    return ReplayState(
        state=state,
        record_count=total,
        historical_record_count=history,
        live_record_count=live_available,
        records_consumed=consumed,
        current_sequence_no=current_seq,
        next_sequence_no=next_seq,
        candle_index=effective_index,
        interval_sec=CANDLE_INTERVAL_SEC,
        exhausted=exhausted,
        exhausted_at_sequence_no=(total if exhausted and total else None),
        terminal_price=to_dec(terminal_price) if terminal_price is not None else None,
    )


@dataclass(frozen=True)
class DatasetProblem:
    sequence_no: int | None
    reason: str

    def as_payload(self) -> dict[str, object]:
        return {"sequence_no": self.sequence_no, "reason": self.reason}


def validate_replay_dataset(
    rows: list[tuple[int, str, Ohlc]],
) -> list[DatasetProblem]:
    """Validate an imported dataset for replay without repairing it.

    ``rows`` is ``(sequence_no, source_label, ohlc)`` in the order the importer
    assigned. The importer already rejects broken OHLC; this re-checks the
    *sequence* level invariants that only make sense across records:

    * sequence numbers are dense and strictly increasing from 1;
    * every record's OHLC relationships hold (high >= open/close >= low, all > 0);
    * a record's source label is present (the workbook Date column is a label).
    """
    problems: list[DatasetProblem] = []
    if not rows:
        return [DatasetProblem(None, "dataset is empty")]

    expected = 1
    for sequence_no, label, ohlc in rows:
        if sequence_no != expected:
            problems.append(
                DatasetProblem(
                    sequence_no,
                    f"sequence gap: expected record {expected}, found {sequence_no}",
                )
            )
        expected = sequence_no + 1
        if not str(label or "").strip():
            problems.append(DatasetProblem(sequence_no, "source label is blank"))
        for issue in ohlc.bounds_errors():
            problems.append(DatasetProblem(sequence_no, f"OHLC invariant: {issue}"))
        if not (ohlc.low <= ohlc.open <= ohlc.high) or not (ohlc.low <= ohlc.close <= ohlc.high):
            problems.append(DatasetProblem(sequence_no, "OHLC open/close outside [low, high]"))

    # ``validate_series`` catches decimal-level oddities (non-finite, <= 0) in bulk.
    for issue in validate_series([ohlc for _, _, ohlc in rows]):
        problems.append(DatasetProblem(None, f"series: {issue}"))
    return problems


def terminal_candle(previous: Ohlc, terminal_price: Decimal) -> Ohlc:
    """The explicit end-of-dataset candle.

    This is **not** a new observation: it is the last consumed record, flattened
    onto its own final close so the chart has a terminal marker and the streaming
    price (which is the final close plus participant impact) keeps a definition.
    Callers flag it ``terminal_record=True`` so nothing mistakes it for source data.
    """
    price = to_dec(terminal_price)
    return Ohlc(
        open=previous.close,
        high=max(previous.close, price, previous.high),
        low=min(previous.close, price, previous.low),
        close=price,
    )


def dataset_volume(*, base_volume: int, sequence_no: int) -> int:
    """Volume for a source record.

    A dataset row carries no volume column here, so the replay reports the base
    volume verbatim instead of inventing a per-row number. Volume is metadata for
    display and the impact normaliser -- the *price* is never derived from it.
    """
    return max(0, int(base_volume))
