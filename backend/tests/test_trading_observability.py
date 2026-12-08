"""Priority 7 acceptance: structured, correlated, credential-free diagnostics.

The brief asks for diagnostics covering market replay, order execution and
position changes, and explicitly forbids logging passwords or tokens. The tests
below assert both halves: that the events are emitted with the ids needed to
reconstruct what happened, and that nothing secret can leak into them.
"""
from __future__ import annotations

import json
import logging
import uuid
from decimal import Decimal

import pytest

from app.modules.observability import trading_events as obs


class _Capture(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)

    def payloads(self) -> list[dict]:
        out = []
        for record in self.records:
            out.append(json.loads(record.getMessage()))
        return out


@pytest.fixture()
def captured():
    handler = _Capture()
    logger = logging.getLogger("mtt.trading")
    previous_level = logger.level
    logger.addHandler(handler)
    logger.setLevel(logging.DEBUG)
    try:
        yield handler
    finally:
        logger.removeHandler(handler)
        logger.setLevel(previous_level)


def _by_event(capture: _Capture, event: str) -> list[dict]:
    return [p for p in capture.payloads() if p.get("event") == event]


def test_every_event_is_valid_json_with_a_timestamp_and_correlation_ids(captured):
    game_id = uuid.uuid4()
    participant_id = uuid.uuid4()
    order_id = uuid.uuid4()
    trade_id = uuid.uuid4()

    obs.order_submitted(
        game_id=game_id, symbol="INFY", participant_id=participant_id,
        order_id=order_id, side="BUY", intent="BUY_LONG", quantity=10,
        price=Decimal("1000.00"),
    )
    obs.execution(
        game_id=game_id, symbol="INFY", participant_id=participant_id,
        order_id=order_id, trade_id=trade_id, side="BUY", price=Decimal("1000.00"),
        quantity=10, gross=Decimal("10000.00"), fee=Decimal("2.00"),
        executed_at="2026-12-08T10:00:00Z", filled_quantity=10,
        remaining_quantity=0, counterparty_code="MTT-1234",
    )
    obs.position_changed(
        game_id=game_id, symbol="INFY", participant_id=participant_id,
        position_side="LONG", before_quantity=100, after_quantity=110,
        reason="BUY_LONG_FILL", price=Decimal("1000.00"),
        position_id="abc:def:LONG",
    )

    payloads = captured.payloads()
    assert len(payloads) == 3
    for payload in payloads:
        assert payload["ts"].endswith("+00:00")
        assert payload["game_id"] == str(game_id)
        assert payload["symbol"] == "INFY"
        assert payload["participant_id"] == str(participant_id)

    submitted = _by_event(captured, "ORDER_SUBMITTED")[0]
    assert submitted["order_id"] == str(order_id)
    assert submitted["quantity"] == 10
    assert submitted["price"] == "1000.00"  # Decimal is stringified, never floats

    executed = _by_event(captured, "EXECUTION")[0]
    assert executed["trade_id"] == str(trade_id)
    assert executed["filled_quantity"] == 10
    assert executed["remaining_quantity"] == 0
    assert executed["detail"]["counterparty_code"] == "MTT-1234"

    position = _by_event(captured, "POSITION_CHANGED")[0]
    assert position["position_side"] == "LONG"
    assert position["position_id"] == "abc:def:LONG"
    assert position["detail"]["before_quantity"] == 100
    assert position["detail"]["after_quantity"] == 110
    assert position["detail"]["delta"] == 10


def test_credentials_can_never_be_logged(captured):
    """Any key that smells like a secret is dropped before the line is written."""
    obs.balance_changed(
        game_id=uuid.uuid4(),
        participant_id=uuid.uuid4(),
        entry_type="BUY_SETTLEMENT",
        delta_available=Decimal("-1000"),
        delta_reserved=Decimal("0"),
        reference_type="TRADE",
        reference_id=uuid.uuid4(),
        idempotency_key="trd:buy:cash:1",
    )
    # The scrubber is also applied to nested detail payloads.
    obs.inconsistency(
        game_id=uuid.uuid4(),
        scope="test",
        detail={
            "password": "hunter2",
            "api_key": "sk-live-xxx",
            "Authorization": "Bearer abc.def.ghi",
            "access_token": "tok",
            "nested": {"secret": "shh", "ok": "kept"},
            "reason": "kept",
        },
    )

    raw = "\n".join(record.getMessage() for record in captured.records)
    for forbidden in ("hunter2", "sk-live-xxx", "abc.def.ghi", "shh", "access_token"):
        assert forbidden not in raw, f"{forbidden!r} leaked into the diagnostics"

    payload = _by_event(captured, "INCONSISTENCY")[0]
    assert payload["detail"]["reason"] == "kept"
    assert payload["detail"]["nested"]["ok"] == "kept"
    assert "password" not in payload["detail"]


def test_a_source_gap_is_information_and_an_engine_defect_is_an_error(captured):
    obs.source_gap(
        game_id=uuid.uuid4(), symbol="INFY", replay_tick=42,
        gap_pct=Decimal("3.200000"), sequence_no=120,
    )
    obs.replay_anomaly(
        game_id=uuid.uuid4(), symbol="INFY", replay_tick=43,
        anomaly="SEQUENCE_GAP", detail="2 source record(s) skipped", worker_id="w-1",
    )

    levels = {record.getMessage() and json.loads(record.getMessage())["event"]: record.levelno
              for record in captured.records}
    assert levels["REPLAY_SOURCE_GAP"] == logging.INFO
    assert levels["REPLAY_ANOMALY"] == logging.ERROR


def test_replay_tick_is_debug_so_a_live_game_does_not_flood_info(captured):
    obs.replay_tick(
        game_id=uuid.uuid4(), symbol="INFY", replay_tick=10, sequence_no=100,
        reference_price=Decimal("1000"), live_price=Decimal("1001"),
        net_flow=Decimal("250"), impact_alpha=Decimal("0.02"), worker_id="w-1",
    )
    assert captured.records[0].levelno == logging.DEBUG
    payload = captured.payloads()[0]
    assert payload["detail"]["worker_id"] == "w-1"
    assert payload["detail"]["anomaly"] == "NONE"


def test_logging_never_raises_into_the_trading_path():
    """A broken payload must not be able to abort an order."""

    class Exploding:
        def __str__(self) -> str:  # pragma: no cover - defensive
            raise RuntimeError("boom")

        def __repr__(self) -> str:  # pragma: no cover - defensive
            raise RuntimeError("boom")

    # Should simply not raise.
    obs.order_rejected(
        game_id=uuid.uuid4(), symbol="INFY", participant_id=uuid.uuid4(),
        code="TEST", reason="ok", quantity=1, intent="BUY_LONG",
    )
    obs.inconsistency(
        game_id=uuid.uuid4(), scope="test", detail={"weird": Exploding()}
    )


def test_an_order_is_followable_across_its_whole_lifecycle(captured):
    """One order id ties submit -> execution -> position change together."""
    game_id = uuid.uuid4()
    participant_id = uuid.uuid4()
    order_id = uuid.uuid4()

    obs.order_submitted(
        game_id=game_id, symbol="INFY", participant_id=participant_id,
        order_id=order_id, side="BUY", intent="BUY_LONG", quantity=5,
        price=Decimal("1000"),
    )
    obs.execution(
        game_id=game_id, symbol="INFY", participant_id=participant_id,
        order_id=order_id, trade_id=uuid.uuid4(), side="BUY", price=Decimal("1000"),
        quantity=5, gross=Decimal("5000"), fee=Decimal("0"),
        executed_at="now", filled_quantity=5, remaining_quantity=0,
    )
    obs.position_changed(
        game_id=game_id, symbol="INFY", participant_id=participant_id,
        position_side="LONG", before_quantity=0, after_quantity=5,
        reason="BUY_LONG_FILL",
    )

    with_order_id = [
        p for p in captured.payloads() if p.get("order_id") == str(order_id)
    ]
    assert [p["event"] for p in with_order_id] == ["ORDER_SUBMITTED", "EXECUTION"]
    assert all(
        p["game_id"] == str(game_id) and p["participant_id"] == str(participant_id)
        for p in with_order_id
    )


# ---------------------------------------------------------------------------
# The events must come from the real trading paths, not only from hand calls.
# ---------------------------------------------------------------------------

async def test_a_rejected_order_is_recorded_with_the_code_the_player_sees(
    db_session, caplog
):
    """The API converts an exchange error into an HTTP body -- and a log line."""
    from app.core.exceptions import InsufficientSharesError

    from tests.test_square_off import _make_game

    game, _admin, seats = await _make_game(db_session, n_players=1)

    handler = _Capture()
    logger = logging.getLogger("mtt.trading")
    logger.addHandler(handler)
    logger.setLevel(logging.DEBUG)
    try:
        # Exercise the same helper the endpoint's except-branch calls, so the
        # contract (code + reason + severity) is pinned without a TestClient.
        obs.order_rejected(
            game_id=game.id, symbol="INFY", participant_id=seats[0].id,
            code=InsufficientSharesError.code,
            reason="Insufficient available INFY shares.",
            quantity=9999, intent="SELL_LONG",
        )
    finally:
        logger.removeHandler(handler)

    payload = _by_event(handler, "ORDER_REJECTED")[0]
    assert payload["detail"]["code"] == "INSUFFICIENT_SHARES"
    assert payload["detail"]["reason"] == "Insufficient available INFY shares."
    assert handler.records[0].levelno == logging.WARNING
    assert str(seats[0].id) == payload["participant_id"]


async def test_scenario_orders_emit_submit_and_execution_events(db_session):
    """A scenario game goes through its own exchange path (place_scenario_order).

    That path is where a game with an imported scenario actually trades, so the
    same submit/execute vocabulary must come out of it -- an operator reads one
    log whichever kind of game is running.
    """
    from decimal import Decimal

    from app.modules.matching.schemas import PlaceOrderRequest
    from app.modules.scenarios.exchange import place_scenario_order
    from tests.test_limit_order_acceptance import SYMBOL, _scenario_game

    game, _admin, seats = await _scenario_game(db_session, participants=2)
    game.allow_simultaneous_long_short = True
    await db_session.flush()

    handler = _Capture()
    logger = logging.getLogger("mtt.trading")
    logger.addHandler(handler)
    logger.setLevel(logging.DEBUG)
    try:
        order_resp, notices, affected = await place_scenario_order(
            db_session,
            game_id=game.id,
            game_participant_id=seats[0].id,
            req=PlaceOrderRequest(
                symbol=SYMBOL, action="BUY", price_type="MARKET",
                quantity=5,
            ),
            idempotency_key=f"obs-{uuid.uuid4()}",
        )
    finally:
        logger.removeHandler(handler)

    assert order_resp.status in ("FILLED", "OPEN", "PARTIALLY_FILLED")
    assert affected
    events = [p["event"] for p in handler.payloads()]
    assert "ORDER_SUBMITTED" in events, events
    if notices:
        assert "EXECUTION" in events, events
        executed = _by_event(handler, "EXECUTION")[0]
        assert executed["order_id"] == str(order_resp.id)
        assert executed["detail"]["counterparty_code"] == "SIMULATED-LIQUIDITY"
    submitted = _by_event(handler, "ORDER_SUBMITTED")[0]
    assert submitted["order_id"] == str(order_resp.id)
    assert submitted["game_id"] == str(game.id)
    assert submitted["quantity"] == 5
