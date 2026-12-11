"""The hot path's cost is a contract, not an accident.

Two regressions in this repository were invisible to every functional test and
only showed up under load (see ``docs/LOAD_TEST_RESULTS.md``):

1. ``place_order`` took the ``games`` row ``FOR UPDATE``. Order entry only *reads*
   that row, so the exclusive lock serialised every order in a session behind
   every other one: measured throughput flattened at ~37 orders/s and stayed
   there from 50 to 500 participants.
2. ``recompute_stock_market_metrics`` synchronised the legacy 5 s / 60 s
   ``market_price_history`` rows by default. Called from the fill path, that
   re-read and locked two rows per instrument inside the order's own
   transaction -- a bucket-long lock that every concurrent order queued on.

Neither is a correctness bug, which is why both survived so long. These tests fail
if either comes back.
"""
from __future__ import annotations

import inspect
import uuid
from decimal import Decimal

import pytest
from sqlalchemy import event, select

from app.models.stock import Stock
from app.models.game import GameParticipant
from app.modules.auth.schemas import RegisterPlayerRequest
from app.modules.auth.service import ensure_admin_user, get_user_by_id, register_player
from app.modules.matching import service as matching_service
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import place_order
from app.modules.pricing import service as pricing_service
from app.modules.settlement.service import start_main_trading
from app.modules.tournament.schemas import CreateGameRequest
from app.modules.tournament.service import create_game, join_and_initialize_participant

from tests.conftest import map_flat_dataset_for_game


# ---------------------------------------------------------------------------
# Static guarantees: the shape of the code itself.
# ---------------------------------------------------------------------------


def test_order_entry_takes_the_game_row_shared_not_exclusive():
    """The canonical lock order needs ``games`` acquired FIRST, not exclusively.

    ``FOR SHARE`` satisfies both requirements. ``FOR UPDATE`` satisfies the first
    and destroys throughput, because every order in the game then queues behind
    every other order rather than behind the one book it actually trades.
    """
    source = inspect.getsource(matching_service.place_order)
    assert "with_for_update(read=True)" in source, (
        "place_order must take the game row FOR SHARE: an exclusive lock there "
        "serialises every order in the game (see docs/LOAD_TEST_RESULTS.md)"
    )


def test_the_fill_path_does_not_sync_the_legacy_price_history_by_default():
    """Every metric recompute must not touch ``market_price_history`` unless asked.

    The authoritative tick maintains that series once per bucket. Doing it inside
    an order transaction locks the current 5 s and 60 s rows for as long as the
    bucket lasts, which every other order in the instrument then waits on.
    """
    default = inspect.signature(
        pricing_service.recompute_stock_market_metrics
    ).parameters["sync_history"].default
    assert default is False, (
        "recompute_stock_market_metrics must default sync_history=False: the fill "
        "path must not lock market_price_history rows"
    )


# ---------------------------------------------------------------------------
# End-to-end guarantee: what a real fill actually does.
# ---------------------------------------------------------------------------


def _capture_statements(sync_engine, sink: list[str]):
    """Record every statement the engine executes inside the ``with`` block."""

    class _Recorder:
        def __enter__(self):
            sink.clear()
            event.listen(sync_engine, "before_cursor_execute", self._hook)
            return sink

        def __exit__(self, *exc):
            event.remove(sync_engine, "before_cursor_execute", self._hook)
            return False

        @staticmethod
        def _hook(conn, cursor, statement, params, context, executemany):
            sink.append(statement)

    return _Recorder()


async def _game_with_one_participant(session, *, flat_price: str = "1000.0000"):
    """A dataset-backed, started game with exactly one funded participant."""
    tag = uuid.uuid4().hex[:6]
    admin = await ensure_admin_user(
        session,
        email=f"costadmin_{tag}@mtt.in",
        username=f"costadmin_{tag}",
        password="Password123!",
    )
    game = await create_game(
        session,
        CreateGameRequest(
            name=f"Cost Test {tag}",
            code=f"COST-{tag.upper()}",
            initial_cash=Decimal("1000000"),
            default_shares_per_stock=100,
            trading_duration_sec=3600,
            settlement_duration_sec=60,
        ),
        admin_user=admin,
    )
    reg = await register_player(
        session,
        RegisterPlayerRequest(
            email=f"costplayer_{tag}@mtt.in",
            username=f"costplayer_{tag}",
            password="Password123!",
            display_name=f"Cost Trader {tag}",
        ),
    )
    user = await get_user_by_id(session, reg.user.user_id)
    participant = await join_and_initialize_participant(
        session, game_id=game.id, user=user
    )
    await map_flat_dataset_for_game(session, game, price=flat_price)
    await start_main_trading(session, game.id, admin_user=admin)
    stock = (
        await session.execute(select(Stock).where(Stock.game_id == game.id))
    ).scalars().first()
    return game, participant, stock


@pytest.mark.asyncio
async def test_a_marketable_fill_does_not_lock_the_legacy_price_history(
    db_session,
):
    """A real fill must neither read-lock nor write ``market_price_history``.

    The static signature check would still pass if some caller passed
    ``sync_history=True`` explicitly, so this asserts on the statements a real
    order actually issues.
    """
    from app.db import session as db_session_module

    game, participant, stock = await _game_with_one_participant(db_session)
    await db_session.flush()

    with _capture_statements(db_session_module._engine.sync_engine, sink=[]) as seen:
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=participant.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol,
                intent="BUY_LONG",
                price_type="MARKET",
                quantity=1,
            ),
        )

    history = [s for s in seen if "market_price_history" in s]
    assert not history, (
        "the fill path touched market_price_history; that is the bucket-wide lock "
        "that capped measured order throughput:\n" + "\n".join(history[:3])
    )


@pytest.mark.asyncio
async def test_a_single_order_stays_within_its_statement_budget(db_session):
    """A single market order must stay near the measured ~45 statements.

    This is a budget taken from the measured run in ``docs/LOAD_TEST_RESULTS.md``,
    not an arbitrary number: when it grows, the query amplification has come back,
    and the load-test throughput is what pays for it.
    """
    from app.db import session as db_session_module

    game, participant, stock = await _game_with_one_participant(db_session)
    await db_session.flush()

    with _capture_statements(db_session_module._engine.sync_engine, sink=[]) as seen:
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=participant.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol,
                intent="BUY_LONG",
                price_type="MARKET",
                quantity=1,
            ),
        )

    assert len(seen) <= 60, (
        f"a single order issued {len(seen)} statements; the measured budget is ~45. "
        "See docs/LOAD_TEST_RESULTS.md for why this matters."
    )
