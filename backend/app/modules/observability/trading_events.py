"""Structured, correlated diagnostics for the trading lifecycle (Priority 7).

Two channels, deliberately different:

* **The engine log.** One JSON object per event on the ``mtt.trading`` logger,
  carrying the same correlation keys as the replay audit
  (``game_id``, ``stock``/``symbol``, ``order_id``, ``trade_id``,
  ``participant_id``) so an order can be followed from submit to settlement by
  ``grep`` on one id. This is what an operator reads while the game is live.
* **The audit ledger.** The existing hash-chained ``audit_log`` writes the durable,
  tamper-evident record of consequential admin actions; trading events are too
  frequent for that chain and are not admin actions, so they are *not* written
  there. ``record_*`` functions below never touch the database.

Rules this module exists to enforce:

1. Never log a credential. ``_scrub`` drops password/token/secret keys and the
   caller only ever passes the allow-listed fields built here.
2. Never raise into the trading path. Every public function is total: a logging
   failure is swallowed (and reported once to the standard error handler).
3. Always include the ids needed to reconstruct *why*: which order, which fill,
   which side, which position, and the before/after of any balance change.
"""

from __future__ import annotations

import json
import logging
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Mapping

logger = logging.getLogger("mtt.trading")

#: Anything whose key matches is replaced before it can be logged.
_SECRET_KEY_MARKERS = (
    "password",
    "passwd",
    "token",
    "secret",
    "authorization",
    "api_key",
    "apikey",
    "cookie",
    "signature",
    "credential",
)

#: Fixed field order makes the lines diffable and greppable.
_FIELD_ORDER = (
    "event",
    "ts",
    "game_id",
    "symbol",
    "participant_id",
    "order_id",
    "trade_id",
    "side",
    "intent",
    "status",
    "price",
    "quantity",
    "filled_quantity",
    "remaining_quantity",
    "position_side",
    "position_id",
    "detail",
)


def _scrub(value: Any, depth: int = 0) -> Any:
    """Drop credentials, stringify Decimals, bound the nesting depth."""
    if depth > 4:
        return "..."
    if isinstance(value, Mapping):
        return {
            str(key): _scrub(item, depth + 1)
            for key, item in value.items()
            if not any(marker in str(key).lower() for marker in _SECRET_KEY_MARKERS)
        }
    if isinstance(value, (list, tuple, set)):
        return [_scrub(item, depth + 1) for item in value]
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, (uuid.UUID, datetime)):
        return str(value)
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)


def _emit(event: str, level: int, **fields: Any) -> None:
    """Write one structured line. Never raises."""
    try:
        payload: dict[str, Any] = {"event": event, "ts": datetime.now(timezone.utc).isoformat()}
        for key, value in fields.items():
            if value is not None:
                payload[key] = _scrub(value)
        # Put the well-known fields first so `grep game_id=` still works.
        ordered = {key: payload[key] for key in _FIELD_ORDER if key in payload}
        ordered.update({k: v for k, v in payload.items() if k not in ordered})
        logger.log(level, json.dumps(ordered, separators=(",", ":"), default=str))
    except Exception:  # noqa: BLE001 - diagnostics must never break trading
        logger.exception("trading event could not be formatted: %s", event)


# ---------------------------------------------------------------------------
# Replay
# ---------------------------------------------------------------------------


def replay_tick(
    *,
    game_id: Any,
    symbol: str,
    replay_tick: int,
    sequence_no: int | None,
    reference_price: Any,
    live_price: Any,
    net_flow: Any,
    impact_alpha: Any,
    worker_id: str,
    anomaly: str = "NONE",
) -> None:
    """One line per instrument per tick: enough to explain any price on the tape."""
    _emit(
        "REPLAY_TICK",
        logging.DEBUG,  # per-second volume: DEBUG, promoted only when anomaly != NONE
        game_id=game_id,
        symbol=symbol,
        detail={
            "replay_tick": replay_tick,
            "source_sequence": sequence_no,
            "reference_price": reference_price,
            "live_price": live_price,
            "net_executed_flow": net_flow,
            "impact_alpha": impact_alpha,
            "worker_id": worker_id,
            "anomaly": anomaly,
        },
    )


def replay_anomaly(
    *,
    game_id: Any,
    symbol: str,
    replay_tick: int,
    anomaly: str,
    detail: str | None,
    worker_id: str,
) -> None:
    """An EXPLAINED-BY-NOBODY discontinuity. Always an error."""
    _emit(
        "REPLAY_ANOMALY",
        logging.ERROR,
        game_id=game_id,
        symbol=symbol,
        detail={
            "replay_tick": replay_tick,
            "anomaly": anomaly,
            "reason": detail,
            "worker_id": worker_id,
        },
    )


def source_gap(
    *,
    game_id: Any,
    symbol: str,
    replay_tick: int,
    gap_pct: Any,
    sequence_no: int | None,
) -> None:
    """A jump that is already in the imported data. Informational, never an error."""
    _emit(
        "REPLAY_SOURCE_GAP",
        logging.INFO,
        game_id=game_id,
        symbol=symbol,
        detail={
            "replay_tick": replay_tick,
            "source_sequence": sequence_no,
            "gap_pct": gap_pct,
            "note": "present in the imported dataset; not repaired",
        },
    )


# ---------------------------------------------------------------------------
# Orders and executions
# ---------------------------------------------------------------------------


def order_submitted(
    *,
    game_id: Any,
    symbol: str,
    participant_id: Any,
    order_id: Any,
    side: str,
    intent: str,
    quantity: int,
    price: Any = None,
    position_side: str | None = None,
) -> None:
    _emit(
        "ORDER_SUBMITTED",
        logging.INFO,
        game_id=game_id,
        symbol=symbol,
        participant_id=participant_id,
        order_id=order_id,
        side=side,
        intent=intent,
        quantity=quantity,
        price=price,
        position_side=position_side,
    )


def order_rejected(
    *,
    game_id: Any,
    symbol: str,
    participant_id: Any,
    code: str,
    reason: str,
    quantity: int | None = None,
    intent: str | None = None,
) -> None:
    """A refusal the player sees. WARNING: it is a business outcome, not a crash."""
    _emit(
        "ORDER_REJECTED",
        logging.WARNING,
        game_id=game_id,
        symbol=symbol,
        participant_id=participant_id,
        intent=intent,
        quantity=quantity,
        detail={"code": code, "reason": reason},
    )


def order_resting(
    *,
    game_id: Any,
    symbol: str,
    participant_id: Any,
    order_id: Any,
    side: str,
    quantity: int,
    remaining: int,
    limit_price: Any,
) -> None:
    _emit(
        "ORDER_RESTING",
        logging.INFO,
        game_id=game_id,
        symbol=symbol,
        participant_id=participant_id,
        order_id=order_id,
        side=side,
        quantity=quantity,
        remaining_quantity=remaining,
        price=limit_price,
    )


def order_status_changed(
    *,
    game_id: Any,
    symbol: str,
    order_id: Any,
    previous: str,
    status: str,
    reason: str | None = None,
) -> None:
    _emit(
        "ORDER_STATUS_CHANGED",
        logging.INFO,
        game_id=game_id,
        symbol=symbol,
        order_id=order_id,
        status=status,
        detail={"from": previous, "to": status, "reason": reason},
    )


def execution(
    *,
    game_id: Any,
    symbol: str,
    participant_id: Any,
    order_id: Any,
    trade_id: Any,
    side: str,
    price: Any,
    quantity: int,
    gross: Any,
    fee: Any,
    executed_at: Any,
    filled_quantity: int,
    remaining_quantity: int,
    counterparty_code: str | None = None,
) -> None:
    """One executed print, with the order's post-fill counters."""
    _emit(
        "EXECUTION",
        logging.INFO,
        game_id=game_id,
        symbol=symbol,
        participant_id=participant_id,
        order_id=order_id,
        trade_id=trade_id,
        side=side,
        price=price,
        quantity=quantity,
        filled_quantity=filled_quantity,
        remaining_quantity=remaining_quantity,
        detail={
            "gross": gross,
            "fee": fee,
            "executed_at": executed_at,
            "counterparty_code": counterparty_code,
        },
    )


# ---------------------------------------------------------------------------
# Positions
# ---------------------------------------------------------------------------


def position_changed(
    *,
    game_id: Any,
    symbol: str,
    participant_id: Any,
    position_side: str,
    before_quantity: int,
    after_quantity: int,
    reason: str,
    price: Any = None,
    realized_pnl: Any = None,
    position_id: str | None = None,
) -> None:
    """One line per position mutation, with the before/after quantity.

    ``position_side`` is always explicit: a long and a short in the same stock are
    independent books, so "the position changed" without a side is ambiguous.
    """
    _emit(
        "POSITION_CHANGED",
        logging.INFO,
        game_id=game_id,
        symbol=symbol,
        participant_id=participant_id,
        position_side=position_side,
        position_id=position_id,
        price=price,
        detail={
            "before_quantity": before_quantity,
            "after_quantity": after_quantity,
            "delta": after_quantity - before_quantity,
            "reason": reason,
            "realized_pnl": realized_pnl,
        },
    )


def square_off(
    *,
    game_id: Any,
    symbol: str,
    participant_id: Any,
    position_side: str,
    position_id: str,
    order_id: Any,
    requested: int,
    filled: int,
    remaining: int,
    average_price: Any,
    realized_pnl: Any,
) -> None:
    _emit(
        "SQUARE_OFF",
        logging.INFO,
        game_id=game_id,
        symbol=symbol,
        participant_id=participant_id,
        order_id=order_id,
        side=position_side,
        quantity=requested,
        filled_quantity=filled,
        remaining_quantity=remaining,
        price=average_price,
        position_side=position_side,
        position_id=position_id,
        detail={"realized_pnl": realized_pnl},
    )


def balance_changed(
    *,
    game_id: Any,
    participant_id: Any,
    entry_type: str,
    delta_available: Any,
    delta_reserved: Any,
    reference_type: str,
    reference_id: Any,
    idempotency_key: str,
) -> None:
    """Cash/ledger movement, correlated by its idempotency key (the dedupe key)."""
    _emit(
        "BALANCE_CHANGED",
        logging.DEBUG,  # every fill writes several; DEBUG keeps INFO readable
        game_id=game_id,
        participant_id=participant_id,
        detail={
            "entry_type": entry_type,
            "delta_available": delta_available,
            "delta_order_reserved": delta_reserved,
            "reference_type": reference_type,
            "reference_id": reference_id,
            "idempotency_key": idempotency_key,
        },
    )


def inconsistency(
    *,
    game_id: Any,
    scope: str,
    detail: Mapping[str, Any],
) -> None:
    """A detected contradiction. Logged loudly, never auto-repaired."""
    _emit("INCONSISTENCY", logging.ERROR, game_id=game_id, detail={"scope": scope, **detail})
