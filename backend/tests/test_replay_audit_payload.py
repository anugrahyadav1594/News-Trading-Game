"""The replay audit must survive the payload the engine actually hands it.

``playback_stock`` builds the chart candle as floats (it goes to the browser),
while financial code is forbidden from touching floats. A live run showed the
consequence: ``to_dec`` raised on every tick, the "diagnostics never stop the
tape" guard swallowed it, and the HTTP endpoint reported zero rows -- the
diagnostics looked healthy while recording nothing at all. These tests call the
real ``_audit_tick`` with that same float-shaped state.
"""
from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal

import pytest
from sqlalchemy import delete, select

from app.models.market import ReplayAuditTick
from app.workers.runtime import BackgroundEngineLoops


class _State:
    """The subset of the playback result the audit reads, floats included."""

    def __init__(self, *, close: float, open_: float = None, impact=None,
                 source_sequence_no: int | None = 7,
                 previous_sequence_no: int | None = 6,
                 prior_close: Decimal | None = Decimal("1000.0000"),
                 dataset_id=None) -> None:
        self.current = {
            "open": float(open_ if open_ is not None else close),
            "high": float(close) + 1.0,
            "low": float(close) - 1.0,
            "close": float(close),
        }
        self.market_price = Decimal(str(close))
        self.live_price = Decimal(str(close))
        self.impact = impact
        self.source_sequence_no = source_sequence_no
        self.previous_sequence_no = previous_sequence_no
        self.prior_close = prior_close
        self.dataset_id = dataset_id


class _Impact:
    def __init__(self, *, reference: str, live: str, net: str) -> None:
        self.reference_price = Decimal(reference)
        self.live_price = Decimal(live)
        self.net_executed_quantity = Decimal(net)
        self.impact_fraction = Decimal("0.0001")
        self.impact_alpha = Decimal("0.0200")


async def _tick(session, *, game_id, stock_id, symbol, state, market_sec=10):
    loops = BackgroundEngineLoops()
    await loops._audit_tick(
        session,
        game=_Game(game_id),
        stock=_Stock(stock_id, symbol),
        ref=None,
        state=state,
        market_sec=market_sec,
        now=datetime.now(timezone.utc),
    )
    await session.flush()


class _Game:
    def __init__(self, gid) -> None:
        self.id = gid


class _Stock:
    def __init__(self, sid, symbol) -> None:
        self.id = sid
        self.symbol = symbol


@pytest.fixture()
async def ids(db_session):
    """A real game and stock -- the audit ledger has foreign keys to both."""
    from app.models.stock import Stock

    from tests.test_square_off import _make_game

    game, _admin, _seats = await _make_game(db_session, n_players=1)
    stock = (
        await db_session.execute(
            select(Stock).where(Stock.game_id == game.id).order_by(Stock.symbol)
        )
    ).scalars().first()
    yield game.id, stock.id
    await db_session.execute(
        delete(ReplayAuditTick).where(ReplayAuditTick.game_id == game.id)
    )
    await db_session.commit()


async def test_a_float_shaped_candle_is_recorded_not_swallowed(db_session, ids):
    game_id, stock_id = ids
    await _tick(
        db_session, game_id=game_id, stock_id=stock_id, symbol="INFY",
        state=_State(close=1005.5, open_=1000.0),
    )
    row = (
        await db_session.execute(
            select(ReplayAuditTick).where(ReplayAuditTick.game_id == game_id)
        )
    ).scalar_one()

    # The 4-decimal source value comes back exactly, not 1005.4999...
    assert row.current_close == Decimal("1005.5000")
    assert row.current_open == Decimal("1000.0000")
    assert row.current_high == Decimal("1006.5000")
    assert row.current_low == Decimal("1004.5000")
    assert row.replay_tick == 1
    assert row.anomaly == "NONE"


async def test_a_genuine_engine_defect_is_still_flagged_from_floats(db_session, ids):
    """Conversion must not paper over a real mismatch: the served price is 3%
    away from the source close."""
    game_id, stock_id = ids
    state = _State(close=1000.0)
    state.market_price = Decimal("1030.0000")  # engine served the wrong price
    await _tick(
        db_session, game_id=game_id, stock_id=stock_id, symbol="INFY", state=state
    )
    row = (
        await db_session.execute(
            select(ReplayAuditTick).where(ReplayAuditTick.game_id == game_id)
        )
    ).scalar_one()
    assert row.anomaly == "PRICE_MISMATCH"


async def test_audit_preserves_source_close_and_forming_market_price(db_session, ids):
    game_id, stock_id = ids
    state = _State(close=1000.0)
    state.current["source_final_ohlc"] = {"close": 1002.0}
    await _tick(db_session, game_id=game_id, stock_id=stock_id, symbol="INFY", state=state)
    row = (
        await db_session.execute(
            select(ReplayAuditTick).where(ReplayAuditTick.game_id == game_id)
        )
    ).scalar_one()
    assert row.reference_price == Decimal("1002.0000")
    assert row.live_price == Decimal("1000.0000")
    assert row.anomaly == "NONE"


async def test_a_failed_audit_write_does_not_abort_the_tape(db_session, ids, monkeypatch):
    """The point of the diagnostics is to explain the tape, never to become it.

    In PostgreSQL a failed statement aborts the whole transaction, so merely
    swallowing the exception in Python leaves every later statement in the tick
    failing with "current transaction is aborted". The write is wrapped in a
    savepoint; only the audit row may be lost.
    """
    from app.modules.market_data import audit as audit_module
    from app.modules.market_data.audit import record_tick, TickAudit

    game_id, stock_id = ids

    async def exploding(*_args, **_kwargs):
        raise RuntimeError("simulated audit failure")

    monkeypatch.setattr(audit_module, "pg_insert", exploding)

    await record_tick(
        db_session,
        TickAudit(
            game_id=game_id, stock_id=stock_id, symbol="INFY", dataset_id=None,
            replay_tick=9, simulated_at=datetime.now(timezone.utc),
            source_sequence=1, previous_sequence=0,
            previous_close=Decimal("1000"), current_open=Decimal("1000"),
            current_high=Decimal("1001"), current_low=Decimal("999"),
            current_close=Decimal("1000"), reference_price=Decimal("1000"),
            live_price=Decimal("1000"), net_executed_flow=Decimal("0"),
            impact_fraction=Decimal("0"), impact_alpha=Decimal("0.02"),
            gap_pct=Decimal("0"), anomaly="NONE", anomaly_detail=None,
        ),
    )
    monkeypatch.undo()

    # The caller's transaction still works, and holds nothing half-written.
    await db_session.execute(select(ReplayAuditTick).where(ReplayAuditTick.game_id == game_id))
    await record_tick(
        db_session,
        TickAudit(
            game_id=game_id, stock_id=stock_id, symbol="INFY", dataset_id=None,
            replay_tick=9, simulated_at=datetime.now(timezone.utc),
            source_sequence=1, previous_sequence=0,
            previous_close=Decimal("1000"), current_open=Decimal("1000"),
            current_high=Decimal("1001"), current_low=Decimal("999"),
            current_close=Decimal("1000"), reference_price=Decimal("1000"),
            live_price=Decimal("1000"), net_executed_flow=Decimal("0"),
            impact_fraction=Decimal("0"), impact_alpha=Decimal("0.02"),
            gap_pct=Decimal("0"), anomaly="NONE", anomaly_detail=None,
        ),
    )
    row = (
        await db_session.execute(
            select(ReplayAuditTick).where(ReplayAuditTick.game_id == game_id)
        )
    ).scalar_one()
    assert row.replay_tick == 9
