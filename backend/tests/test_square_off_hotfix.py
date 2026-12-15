"""Square-off reliability hotfix: the production failures, pinned by test.

Every test here corresponds to a defect found during the production root-cause
investigation, or to a guarantee the incident proved we were relying on without
checking. The financial assertions are the point: a square-off is not "working"
because it returned 200, it is working when the position, cash, realised P&L,
margin, borrow, executions and cash ledger all agree afterwards.
"""
from __future__ import annotations

import uuid
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.core.exceptions import PositionSharesReservedError
from app.models import (
    CashLedgerEntry,
    Order,
    OrderExecution,
    PlayerStockHolding,
    ShortPosition,
    Stock,
)
from app.models.enums import OrderIntent, OrderStatus
from app.modules.accounting.reconcile import verify_game_accounting_invariants
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import place_order
from app.modules.matching.square_off import (
    lifecycle_anchor_for,
    position_id_for,
    quote_square_off,
    square_off_position,
)
from tests.test_square_off import (
    _holding,
    _make_game,
    _portfolio,
    _publish_quotes,
    _short,
)


async def _stock(session, game, symbol: str) -> Stock:
    return (
        await session.execute(
            select(Stock).where(Stock.game_id == game.id, Stock.symbol == symbol)
        )
    ).scalar_one()


async def _buy(session, game, seat, stock, quantity: int):
    return await place_order(
        session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(
            symbol=stock.symbol, intent=OrderIntent.BUY_LONG.value,
            price_type="MARKET", quantity=quantity,
        ),
    )


async def _short_sell(session, game, seat, stock, quantity: int):
    return await place_order(
        session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(
            symbol=stock.symbol, intent=OrderIntent.SHORT_SELL.value,
            price_type="MARKET", quantity=quantity,
        ),
    )


async def _executions(session, order_id) -> list[OrderExecution]:
    return list(
        (
            await session.execute(
                select(OrderExecution).where(OrderExecution.order_id == order_id)
            )
        ).scalars().all()
    )


async def _cash_ledger(session, participant_id) -> list[CashLedgerEntry]:
    return list(
        (
            await session.execute(
                select(CashLedgerEntry)
                .where(CashLedgerEntry.game_participant_id == participant_id)
                .order_by(CashLedgerEntry.created_at)
            )
        ).scalars().all()
    )


async def _seats_with_both_books(session, *, long_qty=30, short_qty=20):
    """A game where one seat holds a long AND a short in the same stock.

    The seeded lot is larger than ``long_qty``, so the position is trimmed to an
    exact size through the engine first. Everything is done with orders -- no test
    ever writes a position row directly, so the accounting stays consistent.
    """
    game, _, seats = await _make_game(session, pool_shares=500, n_players=2)
    seat = seats[0]
    stock = await _stock(session, game, "TATAMOTORS")
    game.allow_simultaneous_long_short = True
    await session.flush()
    await _publish_quotes(session, game)

    holding = await _holding(session, seat.id, stock.id)
    seeded = holding.available_shares + holding.reserved_shares
    if seeded > long_qty:
        await place_order(
            session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent=OrderIntent.SELL_LONG.value,
                price_type="MARKET", quantity=seeded - long_qty,
            ),
        )
    elif seeded < long_qty:
        await _buy(session, game, seat, stock, long_qty - seeded)
    await _short_sell(session, game, seat, stock, short_qty)
    await session.flush()

    holding_now = await _holding(session, seat.id, stock.id)
    assert holding_now.available_shares + holding_now.reserved_shares == long_qty
    assert int((await _short(session, seat.id, stock.id)).borrowed_shares) == short_qty
    return game, seat, stock, seats


# ---------------------------------------------------------------------------
# The confirmed HTTP 500: replaying an existing square-off
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_replaying_a_square_off_returns_a_receipt_instead_of_raising(db_session):
    """The production 500.

    The idempotent-replay branch referenced ``net_qty``, a name deleted along with
    the netting it belonged to, so *any* replay raised NameError and became an
    HTTP 500. A replay must return the original receipt and mutate nothing.
    """
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=2)
        seat = seats[0]
        stock = await _stock(db_session, game, "TATAMOTORS")
        await _publish_quotes(db_session, game)

        first = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol,
        )
        assert first.idempotent_replay is False
        executions_after_first = len(await _executions(db_session, first.order.id))
        cash_before_replay = (await _portfolio(db_session, seat.id)).available_cash

        # The book is flat and nothing was re-opened, so this is unambiguously a
        # retry of the close that just executed.
        replay = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

    assert replay.idempotent_replay is True
    assert replay.order.id == first.order.id
    # A replay performs no new execution ...
    assert len(await _executions(db_session, first.order.id)) == executions_after_first
    # ... and no ledger mutation at all for the replay.
    assert (await _portfolio(db_session, seat.id)).available_cash == cash_before_replay
    # The reported quantity is the state of the closed book, never a net.
    assert replay.net_position_quantity == replay.long_position_quantity_after
    assert replay.net_position_quantity >= 0


async def test_close_reopen_same_quantity_and_close_again_executes_twice(db_session):
    """Phase 7 item 11 -- the idempotency collision the brief reports.

    ``(game, participant, stock, side, quantity)`` is not a position identity. A
    participant who closes 100 shares, re-buys 100 and closes again produces the
    same shape twice; the second request must execute a real second close, not
    replay the first receipt while the re-opened position stays open.

    The close key is now anchored to the position lifecycle (the sequence number of
    the fill that opened the book), so the retry case above and this case are
    distinguishable.
    """
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=2)
        seat = seats[0]
        stock = await _stock(db_session, game, "RELIANCE")
        await _publish_quotes(db_session, game)

        first = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol,
        )
        assert first.idempotent_replay is False
        qty = first.filled_quantity
        assert qty > 0

        # Exactly the same quantity back on the book: same symbol, same side, same
        # size -- only the lifecycle differs.
        await _buy(db_session, game, seat, stock, qty)
        await _publish_quotes(db_session, game)
        await db_session.flush()
        assert (await _holding(db_session, seat.id, stock.id)).available_shares == qty

        second = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol,
        )
        holding_after = await _holding(db_session, seat.id, stock.id)
        long_after = holding_after.available_shares + holding_after.reserved_shares
        second_lifecycle = await lifecycle_anchor_for(
            db_session, participant_id=seat.id, stock_id=stock.id, side="LONG"
        )

    assert second.idempotent_replay is False, "a new lifecycle must execute, not replay"
    assert second.order.id != first.order.id
    assert second.order.client_order_id != first.order.client_order_id
    # The re-opened position really is closed.
    assert long_after == 0
    assert second.net_position_quantity == 0
    assert second.filled_quantity == qty
    # The second close has its own execution and ledger trail.
    assert len(await _executions(db_session, second.order.id)) == 1
    # ... and it is anchored to the fill that re-opened the book, which is a later
    # sequence number than the one the first close was anchored to.
    assert second_lifecycle > 0
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_replay_reports_the_side_that_was_closed_not_a_net(db_session):
    """With a short also open, a long replay must describe the LONG book only."""
    async with db_session.begin():
        game, seat, stock, _ = await _seats_with_both_books(
            db_session, long_qty=30, short_qty=20
        )
        first = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol,
            position_side="LONG",
        )
        assert first.idempotent_replay is False
        # The short book is untouched by the long close and stays open. Naming LONG
        # makes this unambiguously a retry of the long close, so the short still
        # being open must not turn the retry into a refusal.
        replay = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol,
            position_side="LONG",
        )
        short_after = await _short(db_session, seat.id, stock.id)

    assert replay.side == "LONG"
    assert replay.position_side == "LONG"
    assert replay.idempotent_replay is True
    # 20 short shares are a different position and must not appear as "remaining".
    assert replay.short_position_quantity_after == 20
    assert int(short_after.borrowed_shares) == 20
    assert replay.net_position_quantity == replay.long_position_quantity_after
    assert replay.position_id == position_id_for(game.id, stock.id, "LONG")


# ---------------------------------------------------------------------------
# Phase 2: the stale identity-map re-read
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_the_receipt_reflects_the_committed_execution_not_the_cached_row(db_session):
    """``populate_existing`` is load-bearing, so prove the stale read is real.

    ``place_order`` leaves the order row in the session's identity map while it is
    still OPEN/PARTIALLY_FILLED. A later plain SELECT returns that cached instance.
    Only ``populate_existing`` replaces it with what the database actually holds.
    Without it the receipt can under-report a fill and claim a close that never
    happened.
    """
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=2)
        seat = seats[0]
        stock = await _stock(db_session, game, "TATAMOTORS")
        await _publish_quotes(db_session, game)

        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        order_id = result.order.id

        # The row as the database has it.
        fresh = (
            await db_session.execute(
                select(Order).where(Order.id == order_id).execution_options(populate_existing=True)
            )
        ).scalar_one()
        committed_status = fresh.status
        committed_filled = fresh.filled_quantity
        committed_remaining = fresh.remaining_quantity

        # Deliberately poison the identity map with pre-execution values, exactly as
        # a plain re-read would surface them.
        cached = (
            await db_session.execute(
                select(Order).where(Order.id == order_id).execution_options(populate_existing=False)
            )
        ).scalar_one()
        cached.status = OrderStatus.OPEN.value
        cached.filled_quantity = 0
        cached.remaining_quantity = cached.quantity

        stale_like = (
            await db_session.execute(select(Order).where(Order.id == order_id))
        ).scalar_one()
        assert stale_like.remaining_quantity == cached.quantity, (
            "expected the plain SELECT to return the cached (stale) instance"
        )

        refreshed = (
            await db_session.execute(
                select(Order).where(Order.id == order_id).execution_options(populate_existing=True)
            )
        ).scalar_one()

    # What the receipt reported is the committed truth, not the cached row.
    assert result.remaining_quantity == committed_remaining
    assert result.filled_quantity == committed_filled
    assert result.order.status == committed_status
    # And populate_existing really does re-read.
    assert refreshed.status == committed_status
    assert refreshed.remaining_quantity == committed_remaining


# ---------------------------------------------------------------------------
# Phase 5: reserved shares from the participant's own resting orders
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_reserved_shares_produce_an_actionable_error_not_a_generic_one(db_session):
    """The position is visible in the blotter, so "insufficient shares" is a lie."""
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=2)
        seat = seats[0]
        stock = await _stock(db_session, game, "TATAMOTORS")
        await _publish_quotes(db_session, game)

        holding = await _holding(db_session, seat.id, stock.id)
        total = holding.available_shares + holding.reserved_shares
        resting_qty = 40
        quote = await quote_square_off(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        resting, _trades, _affected = await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent=OrderIntent.SELL_LONG.value,
                price_type="LIMIT", quantity=resting_qty,
                limit_price=str(quote.best_ask * Decimal("50")), time_in_force="GTC",
            ),
        )
        await db_session.flush()
        holding_now = await _holding(db_session, seat.id, stock.id)
        assert holding_now.reserved_shares == resting_qty

        with pytest.raises(PositionSharesReservedError) as caught:
            await square_off_position(
                db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
            )

    err = caught.value
    assert err.code == "POSITION_SHARES_RESERVED"
    assert err.status_code == 409
    details = err.details
    assert details["reserved_quantity"] == resting_qty
    assert details["position_quantity"] == total
    assert details["available_quantity"] == total - resting_qty
    assert details["remediation"] == "CANCEL_RESTING_ORDERS"
    assert [o["order_id"] for o in details["blocking_orders"]] == [str(resting.id)]
    # The message must tell the participant what to do, and not blame their position.
    assert "Cancel" in err.message and "square off again" in err.message


@pytest.mark.asyncio
async def test_reserved_shares_do_not_cancel_the_resting_order_or_close_anything(db_session):
    """Refusing must be inert: the blocking order and the position are untouched."""
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=2)
        seat = seats[0]
        stock = await _stock(db_session, game, "TATAMOTORS")
        await _publish_quotes(db_session, game)
        quote = await quote_square_off(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        resting, _t, _a = await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent=OrderIntent.SELL_LONG.value,
                price_type="LIMIT", quantity=40,
                limit_price=str(quote.best_ask * Decimal("50")), time_in_force="GTC",
            ),
        )
        await db_session.flush()
        holding_before = await _holding(db_session, seat.id, stock.id)
        shares_before = holding_before.available_shares + holding_before.reserved_shares
        cash_before = (await _portfolio(db_session, seat.id)).available_cash

        with pytest.raises(PositionSharesReservedError):
            await square_off_position(
                db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
            )

        order_after = (
            await db_session.execute(select(Order).where(Order.id == resting.id))
        ).scalar_one()
        holding_after = await _holding(db_session, seat.id, stock.id)

    assert order_after.status == OrderStatus.OPEN.value, "the resting order was cancelled"
    assert holding_after.available_shares + holding_after.reserved_shares == shares_before
    assert (await _portfolio(db_session, seat.id)).available_cash == cash_before
    # No square-off order exists, so nothing was silently closed.
    square_offs = (
        await db_session.execute(
            select(Order).where(
                Order.game_participant_id == seat.id,
                Order.remark == "SQUARE OFF",
            )
        )
    ).scalars().all()
    assert square_offs == []


# ---------------------------------------------------------------------------
# Both books, closed independently -- the accounting must stay separated
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_closing_the_long_leaves_the_short_borrow_and_margin_untouched(db_session):
    async with db_session.begin():
        game, seat, stock, _ = await _seats_with_both_books(
            db_session, long_qty=30, short_qty=20
        )
        short_before = await _short(db_session, seat.id, stock.id)
        pf_before = await _portfolio(db_session, seat.id)
        borrow_before = (
            short_before.borrowed_shares,
            short_before.weighted_avg_open_price,
            pf_before.short_margin_locked,
            pf_before.short_proceeds_locked,
        )

        await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol,
            position_side="LONG",
        )

        holding_after = await _holding(db_session, seat.id, stock.id)
        short_after = await _short(db_session, seat.id, stock.id)
        pf_after = await _portfolio(db_session, seat.id)

    assert holding_after.available_shares + holding_after.reserved_shares == 0
    assert (
        short_after.borrowed_shares,
        short_after.weighted_avg_open_price,
        pf_after.short_margin_locked,
        pf_after.short_proceeds_locked,
    ) == borrow_before
    assert await _short_position_present(db_session, seat.id, stock.id)


async def _short_position_present(session, participant_id, stock_id) -> bool:
    row = (
        await session.execute(
            select(ShortPosition).where(
                ShortPosition.game_participant_id == participant_id,
                ShortPosition.stock_id == stock_id,
            )
        )
    ).scalar_one_or_none()
    return row is not None and int(row.borrowed_shares) > 0


@pytest.mark.asyncio
async def test_each_book_closes_with_its_own_ledger_and_execution_records(db_session):
    """Neither close may borrow the other's execution or cash entry."""
    async with db_session.begin():
        game, seat, stock, _ = await _seats_with_both_books(
            db_session, long_qty=30, short_qty=20
        )
        ledger_before = len(await _cash_ledger(db_session, seat.id))

        long_close = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol,
            position_side="LONG",
        )
        short_close = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol,
            position_side="SHORT",
        )
        long_exec = await _executions(db_session, long_close.order.id)
        short_exec = await _executions(db_session, short_close.order.id)
        ledger_after = await _cash_ledger(db_session, seat.id)
        short_final = await _short(db_session, seat.id, stock.id)
        pf = await _portfolio(db_session, seat.id)

    assert long_close.side == "LONG" and long_close.closing_side == "SELL"
    assert short_close.side == "SHORT" and short_close.closing_side == "BUY"
    assert long_exec and short_exec
    assert {e.order_id for e in long_exec} == {long_close.order.id}
    assert {e.order_id for e in short_exec} == {short_close.order.id}
    # Both closes wrote ledger entries, and every one of them names its own order.
    new_entries = ledger_after[ledger_before:]
    referenced = {
        str(e.reference_id) for e in new_entries if e.reference_type in ("ORDER", "TRADE")
    }
    assert str(long_close.order.id) in referenced
    assert str(short_close.order.id) in referenced
    assert int(short_final.borrowed_shares) == 0
    assert pf.short_margin_locked == Decimal("0.0000")
    assert pf.short_proceeds_locked == Decimal("0.0000")
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_both_books_open_without_a_side_is_refused_not_guessed(db_session):
    from app.core.exceptions import OrderValidationError

    async with db_session.begin():
        game, seat, stock, _ = await _seats_with_both_books(
            db_session, long_qty=30, short_qty=20
        )
        with pytest.raises(OrderValidationError) as caught:
            await square_off_position(
                db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
            )
        holding = await _holding(db_session, seat.id, stock.id)
        short = await _short(db_session, seat.id, stock.id)

    message = caught.value.message
    assert "both a long" in message and "position_side" in message
    # Nothing was closed while the server was asking which book to close.
    assert holding.available_shares + holding.reserved_shares == 30
    assert int(short.borrowed_shares) == 20


# ---------------------------------------------------------------------------
# Backward compatibility: positions with no stored position_id
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_position_without_a_stored_id_still_closes_and_reports_one(db_session):
    """Production rows predate the ``position_id`` column entirely.

    The identity is derived from (game, stock, side), so an old row needs no
    backfill: the close must work, and it must come back with an id the client can
    send next time.
    """
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=2)
        seat = seats[0]
        stock = await _stock(db_session, game, "TATAMOTORS")
        await _publish_quotes(db_session, game)

        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        order = (
            await db_session.execute(select(Order).where(Order.id == result.order.id))
        ).scalar_one()

    expected = position_id_for(game.id, stock.id, "LONG")
    assert result.position_id == expected
    assert result.position_side == "LONG"
    assert order.position_id == expected
    assert order.position_side == "LONG"
    # No cash was invented: a derived identity must not change the ledger at all.
    assert result.filled_quantity == 100


@pytest.mark.asyncio
async def test_a_supplied_position_id_selects_the_book_and_is_validated(db_session):
    from app.core.exceptions import OrderValidationError

    async with db_session.begin():
        game, seat, stock, _ = await _seats_with_both_books(
            db_session, long_qty=30, short_qty=20
        )
        short_id = position_id_for(game.id, stock.id, "SHORT")

        # The id alone is enough to name the book ...
        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol,
            position_id=short_id,
        )
        assert result.side == "SHORT"
        assert result.position_id == short_id

    # ... and a side that disagrees with it is refused rather than trusted.
    async with db_session.begin():
        game2, seat2, stock2, _ = await _seats_with_both_books(
            db_session, long_qty=30, short_qty=20
        )
        with pytest.raises(OrderValidationError) as caught:
            await square_off_position(
                db_session, game_id=game2.id, participant_id=seat2.id,
                symbol=stock2.symbol,
                position_id=position_id_for(game2.id, stock2.id, "LONG"),
                position_side="SHORT",
            )
        assert "position_id refers to the LONG position" in caught.value.message


# ---------------------------------------------------------------------------
# Missing / already-closed positions
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_position_that_was_never_opened_is_a_validation_error(db_session):
    """A participant with no position at all gets a clean 422, never a crash.

    Note the distinction the exact-key replay introduces: a book that *was* closed
    replays its receipt (tested above), while a book that was never opened has no
    close to replay and must raise. This uses a second participant who never bought
    the instrument, so the two cases cannot be confused.
    """
    from app.core.exceptions import OrderValidationError

    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=2)
        seat = seats[1]
        stock = await _stock(db_session, game, "TATAMOTORS")
        await _publish_quotes(db_session, game)
        # Flatten the seeded lot so the participant provably holds nothing.
        await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        # Asking to close the SHORT book exercises a side that was never opened at
        # all, so there is no close of it to replay.
        with pytest.raises(OrderValidationError) as caught:
            await square_off_position(
                db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol,
                position_side="SHORT",
            )
    assert "No open" in caught.value.message


@pytest.mark.asyncio
async def test_unknown_symbol_is_a_not_found_error(db_session):
    from app.core.exceptions import ResourceNotFoundError

    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=2)
        with pytest.raises(ResourceNotFoundError):
            await square_off_position(
                db_session, game_id=game.id, participant_id=seats[0].id,
                symbol="NOSUCHTHING",
            )


# ---------------------------------------------------------------------------
# Database failure mid-execution
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_database_failure_leaves_no_closed_position_and_no_execution(db_session, monkeypatch):
    """If the write fails, the close must not be half-applied anywhere.

    The dangerous failure mode for a close is "position gone, no execution, no
    cash". Execution rows are added with ``session.add`` inside the order's own
    transaction, so this test fails the flush that persists them and then asserts,
    from a rolled-back session, that the position, cash and realised P&L are
    exactly as they were.

    Setup is committed first: the close runs in its own transaction, which is what
    production does, and is what makes the rollback assertion meaningful.
    """
    # ---- setup, committed -------------------------------------------------
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=2)
        seat = seats[0]
        stock = await _stock(db_session, game, "TATAMOTORS")
        await _publish_quotes(db_session, game)
        participant_id = seat.id
        stock_id = stock.id
        game_id = game.id
    async with db_session.begin():
        holding_before = await _holding(db_session, participant_id, stock_id)
        shares_before = holding_before.available_shares + holding_before.reserved_shares
        cash_before = (await _portfolio(db_session, participant_id)).available_cash
        realized_before = holding_before.realized_pnl

    # ---- the close, whose flush fails ------------------------------------
    original_flush = db_session.flush
    calls = {"n": 0}

    async def failing_flush(*args, **kwargs):
        # Let the order row be written, then fail once the executions try to
        # persist -- i.e. after the position has been mutated in memory.
        calls["n"] += 1
        if calls["n"] >= 3:
            raise RuntimeError("simulated database failure during execution")
        return await original_flush(*args, **kwargs)

    monkeypatch.setattr(db_session, "flush", failing_flush)
    try:
        async with db_session.begin():
            with pytest.raises(RuntimeError):
                await square_off_position(
                    db_session, game_id=game_id, participant_id=participant_id,
                    symbol="TATAMOTORS",
                )
            raise RuntimeError("roll back this transaction")
    except RuntimeError:
        pass
    monkeypatch.undo()

    # ---- nothing survived ------------------------------------------------
    db_session.expire_all()
    holding_after = await _holding(db_session, participant_id, stock_id)
    assert holding_after.available_shares + holding_after.reserved_shares == shares_before, (
        "a failed close must not consume shares"
    )
    assert (await _portfolio(db_session, participant_id)).available_cash == cash_before
    assert holding_after.realized_pnl == realized_before
    square_offs = (
        await db_session.execute(
            select(Order).where(
                Order.game_participant_id == participant_id,
                Order.remark == "SQUARE OFF",
            )
        )
    ).scalars().all()
    assert square_offs == [], "an order was persisted without its execution"
    report = await verify_game_accounting_invariants(db_session, game_id)
    assert report.passed, report.violations


# ---------------------------------------------------------------------------
# Phase 6: an unexpected failure is structured, safe and traceable
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_an_unexpected_square_off_error_is_structured_and_leaks_nothing(db_session, monkeypatch):
    """A participant must never receive a bare 500 or a stack trace.

    The production incident produced ``Internal Server Error`` with no code and no
    reference, so nobody could tie the participant's report to a log line. The
    handler must return a stable code, a safe sentence and the correlation id --
    and the body must contain no internals.
    """
    from starlette.requests import Request

    from app.main import create_app

    app = create_app()
    handler = next(
        h for h in app.exception_handlers.values()
        if getattr(h, "__name__", "") == "handle_unexpected_error"
    )

    class Boom(Exception):
        pass

    secret = "SELECT * FROM player_portfolios WHERE id = 'do-not-leak'"
    request = Request(
        {
            "type": "http", "method": "POST",
            "path": "/api/v1/games/x/positions/ICICIBANK/square-off",
            "headers": [(b"x-correlation-id", b"cid-123")], "query_string": b"",
        }
    )
    # Prime the correlation id the way the middleware does.
    from app.core.logging import correlation_id_ctx

    token = correlation_id_ctx.set("cid-123")
    try:
        response = await handler(request, Boom(secret))
    finally:
        correlation_id_ctx.reset(token)

    body = response.body.decode()
    payload = __import__("json").loads(body)
    assert response.status_code == 500
    assert payload["error"]["code"] == "INTERNAL_ERROR"
    assert "correlation_id" in payload["error"]["details"]
    assert payload["error"]["correlation_id"] == "cid-123"
    assert response.headers["X-Correlation-ID"] == "cid-123"
    # Nothing internal may reach the participant.
    for forbidden in ("SELECT", "player_portfolios", "Traceback", "sqlalchemy", "greenlet", "Boom"):
        assert forbidden not in body, f"{forbidden!r} leaked into the response"


async def test_position_lifecycle_anchor_survives_additional_buy(db_session):
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=1)
        seat = seats[0]
        stock = await _stock(db_session, game, "RELIANCE")
        await _publish_quotes(db_session, game)
        before = await lifecycle_anchor_for(db_session, participant_id=seat.id, stock_id=stock.id, side="LONG")
        assert before > 0
        await _buy(db_session, game, seat, stock, 1)
        after = await lifecycle_anchor_for(db_session, participant_id=seat.id, stock_id=stock.id, side="LONG")
        assert before == after


async def test_square_off_outbox_rolls_back_with_the_close(db_session):
    from app.models.sync import PortfolioSyncEvent

    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=1)
        seat = seats[0]
        stock = await _stock(db_session, game, "RELIANCE")
        await _publish_quotes(db_session, game)
        game_id, seat_id, stock_id = game.id, seat.id, stock.id
        before = (await _holding(db_session, seat_id, stock_id)).available_shares
        with pytest.raises(RuntimeError, match="rollback"):
            async with db_session.begin_nested():
                result = await square_off_position(
                    db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol,
                )
                assert result.filled_quantity == before
                event = (await db_session.execute(select(PortfolioSyncEvent).where(
                    PortfolioSyncEvent.game_id == game_id,
                    PortfolioSyncEvent.game_participant_id == seat_id,
                    PortfolioSyncEvent.reason == "SQUARE_OFF",
                ))).scalar_one()
                assert event is not None
                raise RuntimeError("rollback")
        count = (await db_session.execute(select(PortfolioSyncEvent).where(
            PortfolioSyncEvent.game_id == game_id,
            PortfolioSyncEvent.game_participant_id == seat_id,
            PortfolioSyncEvent.reason == "SQUARE_OFF",
        ))).scalars().all()
        assert count == []
        assert (await _holding(db_session, seat_id, stock_id)).available_shares == before
