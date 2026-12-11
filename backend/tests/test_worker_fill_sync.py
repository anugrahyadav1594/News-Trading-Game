"""A worker (simulated) fill must reach the client as a complete snapshot.

The exchange has two fill paths and they must not diverge:

* an HTTP order goes through ``place_order`` and the API records the account change;
* a resting order filled by the **tape worker** goes through
  ``process_scenario_open_orders``.

The second path used to emit ``PORTFOLIO_SYNC`` carrying only an execution id. The
browser then re-read ``/portfolio`` per fill: one request per participant per fill,
and a race where the older response could land on top of a newer snapshot. The
participant's positions table could therefore keep showing a filled order as open,
or a closed position as held.

This module asserts the worker path now behaves like the HTTP path: the ledger change
records a durable sync event inside the fill's transaction, and publishing produces
one complete, versioned snapshot -- rows included -- for exactly the participant
whose money moved.
"""

from datetime import datetime, timezone
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.core.decimal_utils import to_dec
from app.models.market import MarketReferencePrice
from app.models.enums import OrderStatus
from app.models.order import Order
from app.models.sync import PortfolioSyncEvent
from app.modules.accounting.reconcile import verify_game_accounting_invariants
from app.modules.accounting.sync import (
    build_account_snapshot,
    publish_pending_account_syncs,
    record_account_change,
)
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import place_order
from app.modules.scenarios.exchange import process_scenario_open_orders
from tests.test_pnl_accounting_regressions import _pin, _session, _stock


class RecordingHub:
    def __init__(self):
        self.frames: list[tuple[object, str, dict]] = []

    async def send_private_to_participant(
        self, *, game_id, game_participant_id, event, phase, game_elapsed_ms, payload
    ):
        self.frames.append((game_participant_id, event, payload))


@pytest.mark.asyncio
async def test_a_worker_fill_publishes_a_complete_versioned_snapshot(db_session):
    """The resting-order path: fill, record, publish -- one complete snapshot."""
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")

        # A limit BUY below the ask rests instead of crossing.
        resting, _, _ = await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol,
                intent="BUY_LONG",
                price_type="LIMIT",
                quantity=10,
                limit_price=Decimal("95.00"),
            ),
        )
        assert resting.status == OrderStatus.OPEN.value

        # The tape walks down through the resting limit: the worker fills it.
        await _pin(db_session, game, stock, bid="94.45", ask="94.55", mark="94.50")
        fills = await process_scenario_open_orders(
            db_session, game=game, stock=stock, now=datetime.now(timezone.utc)
        )
        assert fills, "the resting order should have been filled by the tape"

        # The worker records the account change in the fill's transaction.
        for fill in fills:
            await record_account_change(
                db_session,
                game_id=game.id,
                participant_id=fill.game_participant_id,
                reason="WORKER_FILL",
            )
        events = (
            await db_session.execute(
                select(PortfolioSyncEvent).where(
                    PortfolioSyncEvent.game_participant_id == seat.id
                )
            )
        ).scalars().all()
        assert len(events) == 1

        hub = RecordingHub()
        published = await publish_pending_account_syncs(
            db_session,
            game_id=game.id,
            hub=hub,
            phase="MAIN_TRADING",
            game_elapsed_ms=1000,
        )

    assert published == 1
    pid, event, payload = hub.frames[0]
    assert pid == seat.id
    assert event == "PORTFOLIO_SNAPSHOT"
    rows = [r for r in payload["long_holdings"] if r["total_shares"] > 0]
    assert len(rows) == 1, "the snapshot carries the position the fill created"
    assert rows[0]["symbol"] == stock.symbol
    assert rows[0]["total_shares"] == 10
    assert rows[0]["estimated_close_price"] is not None


@pytest.mark.asyncio
async def test_worker_fill_snapshot_agrees_with_the_books(db_session):
    """After a worker fill the snapshot reconciles with both ledgers."""
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent="BUY_LONG", price_type="LIMIT",
                quantity=10, limit_price=Decimal("95.00"),
            ),
        )
        await _pin(db_session, game, stock, bid="94.45", ask="94.55", mark="94.50")
        await process_scenario_open_orders(
            db_session, game=game, stock=stock, now=datetime.now(timezone.utc)
        )
        snapshot = await build_account_snapshot(
            db_session, game=game, participant_id=seat.id
        )
        orders = (
            await db_session.execute(
                select(Order).where(Order.game_participant_id == seat.id)
            )
        ).scalars().all()
        report = await verify_game_accounting_invariants(db_session, game.id)

    assert report.passed, report.violations
    assert [o for o in orders if o.status == OrderStatus.OPEN.value] == []
    filled = [o for o in orders if o.status == OrderStatus.FILLED.value]
    assert len(filled) == 1
    row = next(r for r in snapshot["long_holdings"] if r["total_shares"] > 0)
    assert row["total_shares"] == filled[0].filled_quantity
    assert to_dec(row["avg_entry_price"]) == to_dec(filled[0].avg_fill_price)
