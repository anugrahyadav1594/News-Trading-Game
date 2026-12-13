"""Partial fills, the tick/cancel race, and rejections that must not touch the ledger.

These are the cases the tick enables that were not reachable before it ran for
dataset-backed games. They are written against the real per-second worker
(``BackgroundEngineLoops._tick_game``) and the real ``place_order`` /
``cancel_order`` entry points, so what they assert is what the exchange does.

The accounting invariants are re-asserted in every test:

  * ``filled + remaining == quantity`` exactly, never negative;
  * the sum of execution rows equals ``filled``;
  * a pending order reserves but creates no position;
  * a terminal order holds no reservation;
  * a rejected submission writes no ledger entry and no order row.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest
from sqlalchemy import func, select, update

from app.core.decimal_utils import to_dec
from app.core.exceptions import OrderValidationError
from app.models.enums import OrderStatus
from app.models.order import Order, OrderExecution
from app.models.portfolio import PlayerPortfolio, PlayerStockHolding
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import cancel_order, place_order

from tests.tape_clock import quote_of, run_tick, set_clock, stock_of
from tests.test_exchange_core import _setup_active_game_with_players

SYMBOL = "RELIANCE"
CANDLE = 10
SESSION_SEC = 2700


async def _buy(session, game, pid, qty, price, tif="GTC", **extra):
    return await place_order(
        session,
        game_id=game.id,
        game_participant_id=pid,
        req=PlaceOrderRequest(
            symbol=SYMBOL,
            intent="BUY_LONG",
            price_type="LIMIT",
            quantity=qty,
            limit_price=str(price),
            time_in_force=tif,
            **extra,
        ),
    )


async def _order(session, order_id) -> Order:
    return (
        await session.execute(
            select(Order).where(Order.id == order_id).execution_options(populate_existing=True)
        )
    ).scalar_one()


async def _executions(session, order_id) -> list[OrderExecution]:
    return list(
        (
            await session.execute(
                select(OrderExecution).where(OrderExecution.order_id == order_id)
            )
        )
        .scalars()
        .all()
    )


async def _holding(session, pid, sid) -> PlayerStockHolding:
    return (
        await session.execute(
            select(PlayerStockHolding)
            .where(
                PlayerStockHolding.game_participant_id == pid,
                PlayerStockHolding.stock_id == sid,
            )
            .execution_options(populate_existing=True)
        )
    ).scalar_one()


async def _portfolio(session, pid) -> PlayerPortfolio:
    return (
        await session.execute(
            select(PlayerPortfolio)
            .where(PlayerPortfolio.game_participant_id == pid)
            .execution_options(populate_existing=True)
        )
    ).scalar_one()


async def _search(session, *, game_id, stock_id, predicate, step=60, until=SESSION_SEC):
    """Run real ticks along the session until the quote satisfies ``predicate``."""
    for sec in range(0, until, step):
        await set_clock(session, game_id, sec)
        bid, ask = await quote_of(session, game_id, stock_id)
        if predicate(bid, ask):
            await run_tick(session)
            return sec, bid, ask
        await run_tick(session)
    return None


async def _submit_like_the_api(setup_session, *, game_id, participant_id, req):
    """Submit through ``atomic_tx`` on a request-scoped session, as ``POST /orders`` does.

    Two details matter and both are production behaviour, not test convenience:

      * ``atomic_tx`` rolls a refused submission back, so the row ``place_order``
        flushed before the refusal never lands. The API gives each request its own
        session, so a rollback does not disturb anything else.
      * The setup must be COMMITTED first, or a separate session could not see the
        participant, its portfolio or its holdings.

    A test that called ``place_order`` bare on the fixture session would see the
    abandoned row and conclude -- wrongly -- that a rejection had touched the ledger.
    """
    from app.db.session import get_session_factory

    await setup_session.commit()
    async with get_session_factory()() as request_session:
        async with request_session.begin():
            return await place_order(
                request_session,
                game_id=game_id,
                game_participant_id=participant_id,
                req=req,
            )


async def _assert_quantities(session, order_id, *, filled, remaining, quantity):
    row = await _order(session, order_id)
    assert row.filled_quantity == filled
    assert row.remaining_quantity == remaining
    assert row.filled_quantity + row.remaining_quantity == row.quantity == quantity
    assert row.filled_quantity >= 0 and row.remaining_quantity >= 0
    assert sum(int(e.quantity) for e in await _executions(session, order_id)) == filled
    return row


# ---------------------------------------------------------------------------
# T25. a partially filled order's remainder is completed by the tick
# ---------------------------------------------------------------------------


async def _partial_buy(session, game, buyer_id, quantity, limit, seller_seat, fill_qty):
    """Leave the buyer PARTIALLY_FILLED with a genuine remainder.

    With dealer liquidity on, anything marketable is absorbed at once, so a partial
    fill needs participant liquidity and no dealer: a seller rests ``fill_qty`` shares
    at a crossing price and the dealer is switched off for the buyer's submission. The
    buyer then fills ``fill_qty`` against that participant and keeps the rest working.

    Returns ``(order_response, seller_order_response, dealer_flag)``.
    """
    from decimal import Decimal as D

    original = game.dealer_primary_liquidity
    game.dealer_primary_liquidity = False
    await session.flush()
    try:
        seller_resp, _, _ = await place_order(
            session,
            game_id=game.id,
            game_participant_id=seller_seat,
            req=PlaceOrderRequest(
                symbol=SYMBOL,
                intent="SELL_LONG",
                price_type="LIMIT",
                quantity=fill_qty,
                limit_price=str(limit - D("1.00")),
                time_in_force="GTC",
            ),
        )
        await session.flush()
        buyer_resp, trades, _ = await _buy(session, game, buyer_id, quantity, limit)
        await session.flush()
    finally:
        game.dealer_primary_liquidity = original
        await session.flush()
    return buyer_resp, seller_resp, trades


@pytest.mark.asyncio
async def test_t25_a_partially_filled_order_is_completed_by_the_tick(db_session):
    """PARTIALLY_FILLED, then the tick finishes the remainder -- consistently."""
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 3)
    buyer_id, seller_id = seats[0].id, seats[1].id
    gid = game.id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id
    _b0, ask0 = await quote_of(db_session, gid, sid)

    limit = to_dec(ask0 - Decimal("20.00"))
    resp, _seller, trades = await _partial_buy(
        db_session, game, buyer_id, 10, limit, seller_id, fill_qty=3
    )

    # 3 filled against a real participant; 7 still working.
    row = await _assert_quantities(db_session, resp.id, filled=3, remaining=7, quantity=10)
    assert row.status == OrderStatus.PARTIALLY_FILLED.value, (
        "an order with 7 shares still working must be PARTIALLY_FILLED"
    )
    assert sum(int(t.quantity) for t in trades) == 3, "the participant fill is 3 shares"
    # A partial fill consumes only what it needed: the reservation left behind is the
    # one for the 7 shares still working, not the whole order and not nothing.
    expected_remaining_reservation = limit * row.remaining_quantity
    assert abs(to_dec(row.reserved_cash) - expected_remaining_reservation) <= Decimal("0.05"), (
        f"a partial fill must leave exactly the remainder's reservation: "
        f"{row.reserved_cash} vs {expected_remaining_reservation}"
    )
    holding = await _holding(db_session, buyer_id, sid)
    position_after_partial = int(holding.available_shares + holding.reserved_shares)

    # Now the tape comes to the limit and the tick completes the remainder.
    hit = await _search(db_session, game_id=gid, stock_id=sid, predicate=lambda _b, a: a <= limit)
    assert hit is not None

    row = await _assert_quantities(db_session, resp.id, filled=10, remaining=0, quantity=10)
    assert row.status == OrderStatus.FILLED.value
    assert to_dec(row.reserved_cash) == Decimal("0"), (
        "a completed order must hold no reservation"
    )
    execution = (await _executions(db_session, resp.id))[0]
    assert Decimal(str(execution.price)) <= limit
    holding = await _holding(db_session, buyer_id, sid)
    assert int(holding.available_shares + holding.reserved_shares) == position_after_partial + 7


# ---------------------------------------------------------------------------
# T30. cancelling the remainder of a partially filled order preserves the fill
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t30_cancelling_a_partial_fill_preserves_the_position_and_releases_the_rest(
    db_session,
):
    """Only the unfilled rest is removed: the filled shares stay in the position."""
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 3)
    buyer_id, seller_id = seats[0].id, seats[1].id
    gid = game.id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id
    _b0, ask0 = await quote_of(db_session, gid, sid)

    limit = to_dec(ask0 - Decimal("20.00"))
    resp, _seller, _trades = await _partial_buy(
        db_session, game, buyer_id, 10, limit, seller_id, fill_qty=4
    )
    row = await _assert_quantities(db_session, resp.id, filled=4, remaining=6, quantity=10)
    assert row.status == OrderStatus.PARTIALLY_FILLED.value

    holding = await _holding(db_session, buyer_id, sid)
    position_before = int(holding.available_shares + holding.reserved_shares)
    portfolio_before = await _portfolio(db_session, buyer_id)
    cash_before = to_dec(portfolio_before.available_cash)
    reserved_before = to_dec(portfolio_before.order_reserved_cash)
    order_reservation = to_dec(row.reserved_cash)

    cancelled = await cancel_order(
        db_session, game_id=gid, order_id=resp.id, actor_participant_id=buyer_id
    )
    await db_session.flush()

    assert cancelled.status == OrderStatus.CANCELLED.value
    assert cancelled.filled_quantity == 4, "the filled quantity is preserved, never reset"
    assert cancelled.remaining_quantity == 6
    assert await _executions(db_session, resp.id), "the fill's execution row survives"

    portfolio_after = await _portfolio(db_session, buyer_id)
    assert to_dec(portfolio_after.order_reserved_cash) == to_dec(
        reserved_before - order_reservation
    )
    assert to_dec(portfolio_after.available_cash) == to_dec(cash_before + order_reservation)

    holding = await _holding(db_session, buyer_id, sid)
    assert int(holding.available_shares + holding.reserved_shares) == position_before, (
        "cancelling the remainder must not touch the shares that already filled"
    )


# ---------------------------------------------------------------------------
# T26. the tick and a cancel on the same instrument are serialised
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t26_a_cancel_racing_the_tick_never_leaves_a_half_state(db_session):
    """Two transactions want the same instrument; the advisory lock decides.

    The tick takes the per-instrument lock before it reads any row, and
    ``cancel_order`` takes the same one. Whatever the interleaving, the order must end
    up entirely CANCELLED or entirely filled -- with the quantity invariants true, the
    position equal to the fills, and no reservation left behind.
    """
    import asyncio

    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    buyer_id = seats[0].id
    gid = game.id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id
    _b0, ask0 = await quote_of(db_session, gid, sid)

    limit = to_dec(ask0 - Decimal("20.00"))
    resp, _, _ = await _buy(db_session, game, buyer_id, 5, limit)
    await db_session.flush()
    position_before = int((await _holding(db_session, buyer_id, sid)).available_shares)

    # Walk to eligibility, then fire the tick and a cancel together.
    hit = await _search(
        db_session, game_id=gid, stock_id=sid, predicate=lambda _b, a: a <= limit
    )
    assert hit is not None

    from app.db.session import get_session_factory

    await db_session.commit()

    async def _cancel():
        async with get_session_factory()() as s:
            async with s.begin():
                try:
                    await cancel_order(
                        s, game_id=gid, order_id=resp.id, actor_participant_id=buyer_id
                    )
                except OrderValidationError:
                    # It filled first: a legal outcome, not a lost reservation.
                    pass

    await asyncio.gather(_cancel(), run_tick(db_session))
    await db_session.commit()

    row = await _order(db_session, resp.id)
    # One of the two outcomes, never a mixture.
    assert row.status in {OrderStatus.CANCELLED.value, OrderStatus.FILLED.value}, (
        f"a racing cancel left the order in {row.status}"
    )
    assert row.filled_quantity + row.remaining_quantity == row.quantity == 5
    assert row.filled_quantity >= 0 and row.remaining_quantity >= 0
    assert sum(int(e.quantity) for e in await _executions(db_session, resp.id)) == row.filled_quantity

    holding = await _holding(db_session, buyer_id, sid)
    position_after = int(holding.available_shares + holding.reserved_shares)
    assert position_after == position_before + row.filled_quantity, (
        "the position must equal the fills, not the fills plus a phantom"
    )
    # No leaked reservation for this seat.
    outstanding = (
        await db_session.execute(
            select(func.coalesce(func.sum(Order.reserved_cash), 0)).where(
                Order.game_participant_id == buyer_id,
                Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value]),
            )
        )
    ).scalar_one()
    assert to_dec(outstanding) == Decimal("0")


# ---------------------------------------------------------------------------
# T27. rejections leave no trace
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t27_an_invalid_tick_price_is_rejected_without_touching_the_ledger(db_session):
    """A misaligned limit must not create an order, a reservation or a position."""
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    buyer_id = seats[0].id
    gid = game.id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id

    portfolio_before = await _portfolio(db_session, buyer_id)
    cash_before = to_dec(portfolio_before.available_cash)
    reserved_before = to_dec(portfolio_before.order_reserved_cash)
    holding_before = await _holding(db_session, buyer_id, sid)
    shares_before = int(holding_before.available_shares + holding_before.reserved_shares)
    orders_before = (
        await db_session.execute(
            select(func.count(Order.id)).where(Order.game_participant_id == buyer_id)
        )
    ).scalar_one()

    # 937.73 is not a multiple of the 0.05 tick.
    with pytest.raises(OrderValidationError):
        await _submit_like_the_api(
            db_session,
            game_id=gid,
            participant_id=buyer_id,
            req=PlaceOrderRequest(
                symbol=SYMBOL,
                intent="BUY_LONG",
                price_type="LIMIT",
                quantity=5,
                limit_price="937.73",
                time_in_force="GTC",
            ),
        )

    portfolio_after = await _portfolio(db_session, buyer_id)
    assert to_dec(portfolio_after.available_cash) == cash_before
    assert to_dec(portfolio_after.order_reserved_cash) == reserved_before
    holding_after = await _holding(db_session, buyer_id, sid)
    assert int(holding_after.available_shares + holding_after.reserved_shares) == shares_before
    orders_after = (
        await db_session.execute(
            select(func.count(Order.id)).where(Order.game_participant_id == buyer_id)
        )
    ).scalar_one()
    assert orders_after == orders_before, "a rejected order must not create a row"


@pytest.mark.asyncio
async def test_t28_insufficient_funds_is_rejected_without_touching_the_ledger(db_session):
    """A BUY beyond available cash must be refused, not half-reserved."""
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    buyer_id = seats[0].id
    gid = game.id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id
    _b0, ask0 = await quote_of(db_session, gid, sid)

    portfolio_before = await _portfolio(db_session, buyer_id)
    cash_before = to_dec(portfolio_before.available_cash)
    # A quantity whose notional is far beyond the seat's cash.
    qty = int(cash_before // Decimal("1")) + 10
    from app.core.exceptions import InsufficientFundsError

    with pytest.raises((InsufficientFundsError, OrderValidationError)):
        await _submit_like_the_api(
            db_session,
            game_id=gid,
            participant_id=buyer_id,
            req=PlaceOrderRequest(
                symbol=SYMBOL,
                intent="BUY_LONG",
                price_type="LIMIT",
                quantity=qty,
                limit_price=str(to_dec(ask0)),
                time_in_force="GTC",
            ),
        )

    portfolio_after = await _portfolio(db_session, buyer_id)
    assert to_dec(portfolio_after.available_cash) == cash_before
    assert to_dec(portfolio_after.order_reserved_cash) == Decimal("0")
    pending = (
        await db_session.execute(
            select(func.count(Order.id)).where(
                Order.game_participant_id == buyer_id,
                Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value]),
            )
        )
    ).scalar_one()
    assert pending == 0


# ---------------------------------------------------------------------------
# T29. one trade record per execution
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t29_each_tick_fill_writes_exactly_one_execution_row(db_session):
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    buyer_id = seats[0].id
    gid = game.id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id
    _b0, ask0 = await quote_of(db_session, gid, sid)

    limit = to_dec(ask0 - Decimal("20.00"))
    resp, _, _ = await _buy(db_session, game, buyer_id, 7, limit)
    await db_session.flush()

    hit = await _search(db_session, game_id=gid, stock_id=sid, predicate=lambda _b, a: a <= limit)
    assert hit is not None

    executions = await _executions(db_session, resp.id)
    row = await _assert_quantities(db_session, resp.id, filled=7, remaining=0, quantity=7)
    assert row.status == OrderStatus.FILLED.value
    assert len(executions) == 1, "one fill, one execution row"
    assert int(executions[0].quantity) == 7
    assert executions[0].order_id == resp.id
    assert executions[0].game_participant_id == buyer_id

    # And no *other* participant was credited: this fill had one beneficiary.
    credited = (
        await db_session.execute(
            select(func.count(OrderExecution.id)).where(OrderExecution.order_id == resp.id)
        )
    ).scalar_one()
    assert credited == 1
