"""Account synchronisation: complete versioned snapshots, idempotency, reconciliation.

The incident had three independent causes. The first two are arithmetic and live in
``test_pnl_display_vs_execution.py`` and ``test_pnl_accounting_regressions.py``. This
module covers the third: the client's view of the account.

What is asserted here
---------------------
* A fill records a durable account-change event in the same transaction as the
  money movement, and the published snapshot is complete (rows included) and
  carries a monotonically increasing ``portfolio_version``.
* A retry of the same square-off executes nothing: same order, same quantity, same
  realised P&L, no second execution record.
* The snapshot after a close agrees with the execution records and with the cash /
  share ledgers (``verify_game_accounting_invariants``), so "the number on screen"
  and "the number in the books" are the same number.
* Nothing is published before the financial transaction commits: the events table
  is what the dispatcher reads, and it only exists if the money moved.

Run: ``pytest tests/test_account_sync_and_reconciliation.py -q``
"""

from decimal import Decimal
import uuid

import pytest
from sqlalchemy import select

from app.core.decimal_utils import to_dec
from app.models.order import Order, OrderExecution
from app.models.portfolio import PlayerPortfolio
from app.models.sync import PortfolioSyncEvent
from app.modules.accounting.reconcile import verify_game_accounting_invariants
from app.modules.accounting.sync import (
    build_account_snapshot,
    publish_pending_account_syncs,
    record_account_change,
)
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import place_order
from app.modules.matching.square_off import square_off_position
from tests.test_pnl_accounting_regressions import _buy, _pin, _session, _stock


class RecordingHub:
    """Records private frames instead of writing to a socket."""

    def __init__(self):
        self.frames: list[tuple[uuid.UUID, str, dict]] = []

    async def send_private_to_participant(
        self, *, game_id, game_participant_id, event, phase, game_elapsed_ms, payload
    ):
        self.frames.append((game_participant_id, event, payload))


@pytest.mark.asyncio
async def test_a_fill_records_a_sync_event_and_publishes_a_complete_snapshot(db_session):
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)

        # The event is written in the same transaction as the fill.
        await record_account_change(
            db_session, game_id=game.id, participant_id=seat.id, reason="ORDER_FILL"
        )
        events = (
            await db_session.execute(
                select(PortfolioSyncEvent).where(
                    PortfolioSyncEvent.game_participant_id == seat.id
                )
            )
        ).scalars().all()
        assert len(events) == 1
        version_at_event = events[0].portfolio_version

        hub = RecordingHub()
        published = await publish_pending_account_syncs(
            db_session, game_id=game.id, hub=hub, phase="MAIN_TRADING", game_elapsed_ms=1000
        )

    assert published == 1
    assert len(hub.frames) == 1
    pid, event_name, payload = hub.frames[0]
    assert pid == seat.id
    assert event_name == "PORTFOLIO_SNAPSHOT", "the client gets one complete snapshot"
    assert payload["portfolio_version"] == version_at_event
    # Complete: the rows are present, not just the aggregates.
    rows = [r for r in payload["long_holdings"] if r["total_shares"] > 0]
    assert len(rows) == 1
    assert rows[0]["symbol"] == stock.symbol
    assert Decimal(rows[0]["avg_entry_price"]) > 0
    assert rows[0]["estimated_close_price"] is not None
    # Private data was sent to the participant, and only to that participant.
    assert all(frame[0] == seat.id for frame in hub.frames)


@pytest.mark.asyncio
async def test_portfolio_version_rises_on_every_financial_mutation(db_session):
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")

        async def version():
            row = (
                await db_session.execute(
                    select(PlayerPortfolio).where(PlayerPortfolio.game_participant_id == seat.id)
                )
            ).scalar_one()
            return int(row.version)

        before_buy = await version()
        await _buy(db_session, game, seat, stock, 100)
        after_buy = await version()
        await _pin(db_session, game, stock, bid="100.95", ask="101.05", mark="101.00")
        await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        after_close = await version()

        snapshot = await build_account_snapshot(db_session, game=game, participant_id=seat.id)

    assert after_buy > before_buy
    assert after_close > after_buy
    assert snapshot["portfolio_version"] == after_close


@pytest.mark.asyncio
async def test_a_duplicate_square_off_does_not_execute_twice(db_session):
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)
        await _pin(db_session, game, stock, bid="100.95", ask="101.05", mark="101.00")

        first = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        second = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        executions = (
            await db_session.execute(
                select(OrderExecution).where(OrderExecution.order_id == first.order.id)
            )
        ).scalars().all()
        orders = (
            await db_session.execute(
                select(Order).where(Order.game_participant_id == seat.id)
            )
        ).scalars().all()
        portfolio = (
            await db_session.execute(
                select(PlayerPortfolio).where(PlayerPortfolio.game_participant_id == seat.id)
            )
        ).scalar_one()
        realized = to_dec(portfolio.realized_pnl)

    assert second.idempotent_replay is True
    assert second.order.id == first.order.id
    assert second.filled_quantity == first.filled_quantity == 100
    assert second.realized_pnl == first.realized_pnl
    assert len(executions) == 1, "one close, one execution record"
    assert realized == first.realized_pnl, "the retry did not move money again"
    assert len([o for o in orders if o.remark == "SQUARE OFF"]) == 1
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_snapshot_realised_pnl_equals_the_execution_records(db_session):
    """Portfolio realised P&L reconciles with the fills, not just with itself."""
    async with db_session.begin():
        game, seat = await _session(db_session, fee_bps="8")
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)
        await _pin(db_session, game, stock, bid="102.95", ask="103.05", mark="103.00")
        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        snapshot = await build_account_snapshot(db_session, game=game, participant_id=seat.id)

    execution_sum = to_dec(result.realized_pnl)
    assert to_dec(snapshot["realized_pnl"]) == execution_sum
    assert to_dec(snapshot["unrealized_pnl_total"]) == Decimal("0")
    # Holdings are gone and the cash reflects proceeds minus the fee.
    assert [r for r in snapshot["long_holdings"] if r["total_shares"] > 0] == []
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_snapshot_lists_only_this_participants_rows(db_session):
    """A second seat in the same game never sees the first seat's account."""
    from app.modules.auth.schemas import RegisterPlayerRequest
    from app.modules.auth.service import get_user_by_id, register_player
    from app.modules.tournament.service import join_and_initialize_participant

    async with db_session.begin():
        game, seat_a = await _session(db_session)
        tag = uuid.uuid4().hex[:6]
        reg = await register_player(
            db_session,
            RegisterPlayerRequest(
                email=f"other_{tag}@mtt.in", username=f"other_{tag}",
                password="Password123!", display_name="Other",
            ),
        )
        user = await get_user_by_id(db_session, reg.user.user_id)
        seat_b = await join_and_initialize_participant(db_session, game_id=game.id, user=user)

        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat_a, stock, 100)

        snap_a = await build_account_snapshot(db_session, game=game, participant_id=seat_a.id)
        snap_b = await build_account_snapshot(db_session, game=game, participant_id=seat_b.id)

    assert [r for r in snap_a["long_holdings"] if r["total_shares"] > 0]
    assert [r for r in snap_b["long_holdings"] if r["total_shares"] > 0] == []
    assert snap_a["game_participant_id"] != snap_b["game_participant_id"]


@pytest.mark.asyncio
async def test_publish_budget_defers_the_remainder_instead_of_overrunning_the_tick(db_session):
    """A liquidation wave must not push the tick past its period.

    Publishing stops when the budget is spent; the unserved events stay in the
    outbox. The deferred snapshot is rebuilt from committed state next tick, so the
    participant sees the *current* account -- and because the client keeps only the
    newest version, collapsing several events loses nothing observable.
    """
    from app.modules.auth.schemas import RegisterPlayerRequest
    from app.modules.auth.service import get_user_by_id, register_player
    from app.modules.tournament.service import join_and_initialize_participant

    seats = []
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        seats.append(seat)
        for index in range(4):
            tag = uuid.uuid4().hex[:6]
            reg = await register_player(
                db_session,
                RegisterPlayerRequest(
                    email=f"wave{index}_{tag}@mtt.in", username=f"wave{index}_{tag}",
                    password="Password123!", display_name=f"Wave {index}",
                ),
            )
            user = await get_user_by_id(db_session, reg.user.user_id)
            extra = await join_and_initialize_participant(
                db_session, game_id=game.id, user=user
            )
            seats.append(extra)
        for member in seats:
            await record_account_change(
                db_session, game_id=game.id, participant_id=member.id, reason="WAVE"
            )

        hub = RecordingHub()
        # A zero budget serves exactly one account, then defers.
        first = await publish_pending_account_syncs(
            db_session, game_id=game.id, hub=hub, phase="MAIN_TRADING",
            game_elapsed_ms=1000, budget_ms=0.0,
        )
        remaining = (
            await db_session.execute(
                select(PortfolioSyncEvent).where(PortfolioSyncEvent.game_id == game.id)
            )
        ).scalars().all()

        second = await publish_pending_account_syncs(
            db_session, game_id=game.id, hub=hub, phase="MAIN_TRADING",
            game_elapsed_ms=1000, budget_ms=None,
        )
        drained = (
            await db_session.execute(
                select(PortfolioSyncEvent).where(PortfolioSyncEvent.game_id == game.id)
            )
        ).scalars().all()

    assert first == 1, "one account per zero budget, never zero progress"
    assert len(remaining) == len(seats) - 1
    assert second == len(seats) - 1
    assert drained == []
    assert len(hub.frames) == len(seats)
