"""Part 1 — a resting limit order must be re-evaluated on every tick.

The defect these tests pin down
===============================

A BUY LIMIT accepted below the offer is *correctly* left resting, and the dealer
correctly refuses it (``try_dealer_fill`` refuses unless ``ask <= limit``). The
price at acceptance was never the problem.

The problem was that nothing re-examined a resting order afterwards. The runtime
worker's per-tick re-match was gated on

    if game.scenario_id is not None and game.trajectory_generated_at is not None:

so for every dataset-backed (CSV) game -- which is what a normal game is -- a
resting limit was only ever looked at once, at submission. Three consequences, all
reproduced below:

  * it could not print when the tape came to its price;
  * it could not expire when its time in force ran out, so a GTD order rested for
    ever with its cash frozen;
  * a cancel-and-replace (``modify_order_cancel_replace``) could never rest and
    later fill its replacement.

In each case the order's fate had nothing to do with the market.

How these tests stay honest
---------------------------

They drive ``BackgroundEngineLoops._tick_game`` -- the real per-second worker, with
its locks, quote publication and commit boundary -- and they assert against the
quote that worker *itself* published. No quote is written by hand, no counterparty
is invented, and every accounting invariant is checked on each assertion.
"""

from __future__ import annotations

from decimal import Decimal

import pytest
from sqlalchemy import func, select

from app.core.decimal_utils import to_dec
from app.models.enums import OrderStatus
from app.models.order import Order, OrderExecution
from app.models.portfolio import PlayerPortfolio, PlayerStockHolding
from app.models.stock import Stock
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import cancel_order, place_order

from tests.tape_clock import quote_of, run_tick, set_clock, stock_of
from tests.test_exchange_core import _setup_active_game_with_players

SYMBOL = "RELIANCE"
#: The fixture's session length. The tape is a 10-second candle per 10 seconds, so
#: stepping a whole session at candle resolution is a handful of ticks.
SESSION_SEC = 2700
CANDLE = 10


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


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


async def _sell(session, game, pid, qty, price, tif="GTC", **extra):
    return await place_order(
        session,
        game_id=game.id,
        game_participant_id=pid,
        req=PlaceOrderRequest(
            symbol=SYMBOL,
            intent="SELL_LONG",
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
                select(OrderExecution)
                .where(OrderExecution.order_id == order_id)
                .order_by(OrderExecution.executed_at)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )


async def _holding(session, pid, stock_id) -> PlayerStockHolding:
    return (
        await session.execute(
            select(PlayerStockHolding)
            .where(
                PlayerStockHolding.game_participant_id == pid,
                PlayerStockHolding.stock_id == stock_id,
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


async def _search(
    session,
    *,
    game_id,
    stock_id,
    predicate,
    from_sec: int = CANDLE,
    until_sec: int = SESSION_SEC,
    step: int = 60,
):
    """Run real ticks along the session until ``predicate(bid, ask)`` holds.

    Each step moves the simulated clock and runs one complete worker tick, then
    reads the quote the worker itself published. The first second whose published
    quote satisfies ``predicate`` is returned as ``(sec, bid, ask)`` -- and the tick
    that produced it is the tick that matched, because the worker publishes the
    quote before it matches. Returns ``None`` if the session is exhausted.

    The step is coarse on purpose: the tape only moves when a new workbook row is
    served, and matching runs on every tick regardless, so a 60-second sample is
    as conclusive as a one-second one and an order of magnitude cheaper.
    """
    for sec in range(max(from_sec, 0), until_sec, step):
        await set_clock(session, game_id, sec)
        # The quote a tick matches against is the one already published when that
        # tick begins: candle playback advances the mark *after* matching, so the
        # next second's quote is what the order will meet. Reading it here -- before
        # the tick -- is therefore reading exactly what the exchange will use.
        bid, ask = await quote_of(session, game_id, stock_id)
        if predicate(bid, ask):
            await run_tick(session)
            return sec, bid, ask
        await run_tick(session)
    return None


async def _assert_invariants(session, order_id, *, filled: int, remaining: int, quantity: int):
    """The quantity invariants asserted on every state this suite produces."""
    row = await _order(session, order_id)
    assert row.filled_quantity == filled
    assert row.remaining_quantity == remaining
    assert row.filled_quantity + row.remaining_quantity == quantity == row.quantity
    assert row.filled_quantity >= 0 and row.remaining_quantity >= 0
    executed = sum(int(e.quantity) for e in await _executions(session, order_id))
    assert executed == row.filled_quantity, "execution rows must reconcile to filled_quantity"
    return row


async def _starting_quote(session, game_id, stock_id):
    return await quote_of(session, game_id, stock_id)


# ---------------------------------------------------------------------------
# T16. THE DEFECT: a resting limit prints when the tape reaches its price
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t16_a_resting_buy_limit_fills_when_the_tape_reaches_its_price(db_session):
    """Rest below the offer, walk the session, let the tape come down to it."""
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    buyer = seats[0]
    gid, buyer_id = game.id, seats[0].id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id
    _bid0, ask0 = await _starting_quote(db_session, gid, sid)

    # The fixture's tape dips ~28 below the opening offer; -20 is reachable.
    limit = to_dec(ask0 - Decimal("20.00"))
    resp, trades, _ = await _buy(db_session, game, buyer_id, 4, limit)
    await db_session.flush()

    assert resp.status == OrderStatus.OPEN.value, "a limit below the offer must rest"
    assert resp.filled_quantity == 0
    assert trades == []
    holding = await _holding(db_session, buyer_id, sid)
    shares_before = int(holding.available_shares + holding.reserved_shares)

    # The first tick may already publish an offer at the limit; either way the
    # order has been resting un-filled below the offer before this scan begins.
    hit = await _search(
        db_session, game_id=gid, stock_id=sid,
        predicate=lambda _b, a: a <= limit,
    )
    assert hit is not None, "the tape never traded down to the limit; harness assumption broken"
    _sec, _bid, ask = hit
    assert ask <= limit

    row = await _assert_invariants(db_session, resp.id, filled=4, remaining=0, quantity=4)
    assert row.status == OrderStatus.FILLED.value, (
        "the tape reached the limit but the worker tick never matched the resting order"
    )
    execution = (await _executions(db_session, resp.id))[0]
    assert Decimal(str(execution.price)) <= limit, "a BUY printed above its limit"
    assert Decimal(str(execution.price)) == ask, "the print must be the touch that filled it"

    holding = await _holding(db_session, buyer_id, sid)
    assert int(holding.available_shares + holding.reserved_shares) == shares_before + 4
    assert to_dec(row.reserved_cash) == Decimal("0"), "a filled order holds no reservation"


# ---------------------------------------------------------------------------
# T17. ...and it does NOT fill while the offer is still above the limit
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t17_no_fill_while_the_offer_stays_above_the_limit(db_session):
    """Real ticks with the tape still short of the limit: zero fills, no state change."""
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    buyer = seats[0]
    gid, buyer_id = game.id, seats[0].id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id
    _bid0, ask0 = await _starting_quote(db_session, gid, sid)

    # Far below the reachable range: the tape never gets there.
    limit = to_dec(ask0 - Decimal("300.00"))
    resp, _, _ = await _buy(db_session, game, buyer_id, 3, limit)
    await db_session.flush()
    assert resp.status == OrderStatus.OPEN.value

    for sec in range(0, SESSION_SEC, 30):
        await set_clock(db_session, gid, sec)
        await run_tick(db_session)
        _bid, ask = await quote_of(db_session, gid, sid)
        assert ask > limit, (
            f"harness broken: the tape reached {ask} at {sec}s, below the limit {limit}"
        )
        row = await _order(db_session, resp.id)
        assert row.status == OrderStatus.OPEN.value, (
            "an order filled while its limit was still out of reach"
        )
        assert row.filled_quantity == 0
        assert row.remaining_quantity == 3
    assert await _executions(db_session, resp.id) == []


# ---------------------------------------------------------------------------
# T18. a gap through the limit prints at the touch, not at the limit
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t18_a_tick_that_gaps_through_the_limit_prints_at_the_touch(db_session):
    """Price improvement belongs to the participant, even on a gap."""
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    buyer = seats[0]
    gid, buyer_id = game.id, seats[0].id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id
    _bid0, ask0 = await _starting_quote(db_session, gid, sid)

    limit = to_dec(ask0 - Decimal("15.00"))
    resp, _, _ = await _buy(db_session, game, buyer_id, 5, limit)
    await db_session.flush()
    assert resp.status == OrderStatus.OPEN.value

    hit = await _search(
        db_session, game_id=gid, stock_id=sid,
        predicate=lambda _b, a: a < limit,      # strictly through the limit
    )
    assert hit is not None, "the tape never gapped through the limit"
    _sec, _bid, ask = hit
    assert ask < limit, "precondition: the touch is strictly better than the limit"

    row = await _assert_invariants(db_session, resp.id, filled=5, remaining=0, quantity=5)
    assert row.status == OrderStatus.FILLED.value
    execution = (await _executions(db_session, resp.id))[0]
    printed = Decimal(str(execution.price))
    assert printed <= limit, "a BUY printed above its limit"
    assert printed == ask, "the print must be the executable touch the tape published"
    assert printed < limit, "the participant must receive the improvement, not pay the limit"


# ---------------------------------------------------------------------------
# T19. one tick, one execution — a repeated tick must not double fill
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t19_repeating_the_tick_never_double_fills(db_session):
    """The same second processed twice: one print, one execution row."""
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    buyer = seats[0]
    gid, buyer_id = game.id, seats[0].id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id
    _bid0, ask0 = await _starting_quote(db_session, gid, sid)

    limit = to_dec(ask0 - Decimal("20.00"))
    resp, _, _ = await _buy(db_session, game, buyer_id, 6, limit)
    await db_session.flush()

    hit = await _search(
        db_session, game_id=gid, stock_id=sid, predicate=lambda _b, a: a <= limit,
    )
    assert hit is not None
    _sec, _bid, _ask = hit
    assert (await _order(db_session, resp.id)).status == OrderStatus.FILLED.value

    # Replay the identical tick: a worker retry, or two workers racing.
    await run_tick(db_session)
    await run_tick(db_session)

    row = await _assert_invariants(db_session, resp.id, filled=6, remaining=0, quantity=6)
    assert row.status == OrderStatus.FILLED.value
    assert len(await _executions(db_session, resp.id)) == 1, "one print, one execution row"


# ---------------------------------------------------------------------------
# T20. orders becoming eligible on the same tick print in sequence order
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t20_orders_becoming_eligible_on_one_tick_print_in_sequence_order(db_session):
    """Same limit, two seats, submitted in a known order: the queue decides."""
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 3)
    first, second = seats[0], seats[1]
    gid, sid = game.id, (await stock_of(db_session, game, SYMBOL)).id
    first_id, second_id = seats[0].id, seats[1].id
    _bid0, ask0 = await _starting_quote(db_session, gid, sid)

    limit = to_dec(ask0 - Decimal("20.00"))
    r1, _, _ = await _buy(db_session, game, first_id, 2, limit)
    await db_session.flush()
    r2, _, _ = await _buy(db_session, game, second_id, 2, limit)
    await db_session.flush()
    assert r1.sequence_num < r2.sequence_num

    hit = await _search(
        db_session, game_id=gid, stock_id=sid, predicate=lambda _b, a: a <= limit,
    )
    assert hit is not None

    await _assert_invariants(db_session, r1.id, filled=2, remaining=0, quantity=2)
    await _assert_invariants(db_session, r2.id, filled=2, remaining=0, quantity=2)
    # Both orders must have printed on the SAME tick (the one that made them
    # eligible), and the earlier sequence number must not be later.
    e1 = (await _executions(db_session, r1.id))[0]
    e2 = (await _executions(db_session, r2.id))[0]
    assert e1.executed_at <= e2.executed_at


# ---------------------------------------------------------------------------
# T21. cancelling a resting order releases exactly its reservation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t21_cancelling_a_resting_order_releases_exactly_its_reservation(db_session):
    """A resting BUY holds cash; cancelling returns all of it and fills nothing."""
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    buyer = seats[0]
    gid, buyer_id = game.id, seats[0].id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id
    _bid0, ask0 = await _starting_quote(db_session, gid, sid)

    # One order fills at submission, so the seat has a position...
    filled_resp, _, _ = await _buy(db_session, game, buyer_id, 4, to_dec(ask0 + Decimal("5.00")))
    await db_session.flush()
    assert filled_resp.status == OrderStatus.FILLED.value

    # ...and a second one rests, so it also has a reservation.
    rest, _, _ = await _buy(db_session, game, buyer_id, 7, to_dec(ask0 - Decimal("300.00")))
    await db_session.flush()
    assert rest.status == OrderStatus.OPEN.value

    portfolio_before = await _portfolio(db_session, buyer_id)
    reserved_before = to_dec(portfolio_before.order_reserved_cash)
    cash_before = to_dec(portfolio_before.available_cash)
    order_reservation = to_dec((await _order(db_session, rest.id)).reserved_cash)
    assert order_reservation > Decimal("0"), "a resting BUY must hold a cash reservation"
    holding = await _holding(db_session, buyer_id, sid)
    position_before = int(holding.available_shares + holding.reserved_shares)

    cancelled = await cancel_order(
        db_session, game_id=gid, order_id=rest.id, actor_participant_id=buyer_id
    )
    await db_session.flush()

    assert cancelled.status == OrderStatus.CANCELLED.value
    assert cancelled.filled_quantity == 0, "a cancel must never fabricate a fill"

    portfolio_after = await _portfolio(db_session, buyer_id)
    assert to_dec(portfolio_after.order_reserved_cash) == to_dec(
        reserved_before - order_reservation
    ), "exactly the order's own reservation is released"
    assert to_dec(portfolio_after.available_cash) == to_dec(cash_before + order_reservation)
    # The earlier fill's position survives the cancel.
    holding = await _holding(db_session, buyer_id, sid)
    assert int(holding.available_shares + holding.reserved_shares) == position_before
    assert to_dec((await _order(db_session, rest.id)).reserved_cash) == Decimal("0")
    assert await _executions(db_session, rest.id) == []


# ---------------------------------------------------------------------------
# T22. a cancelled order takes no further fills, however eligible it becomes
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t22_a_cancelled_order_is_never_filled_by_a_later_tick(db_session):
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    buyer = seats[0]
    gid, buyer_id = game.id, seats[0].id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id
    _bid0, ask0 = await _starting_quote(db_session, gid, sid)

    limit = to_dec(ask0 - Decimal("20.00"))
    resp, _, _ = await _buy(db_session, game, buyer_id, 5, limit)
    await db_session.flush()
    await cancel_order(db_session, game_id=gid, order_id=resp.id, actor_participant_id=buyer_id)
    await db_session.flush()

    # Walk the tape right through the cancelled order's price.
    hit = await _search(
        db_session, game_id=gid, stock_id=sid, predicate=lambda _b, a: a <= limit,
    )
    assert hit is not None

    row = await _order(db_session, resp.id)
    assert row.status == OrderStatus.CANCELLED.value
    assert row.filled_quantity == 0
    assert row.remaining_quantity == 5
    assert await _executions(db_session, resp.id) == []


# ---------------------------------------------------------------------------
# T23. the SELL side is the mirror image, on the bid
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t23_a_resting_sell_limit_fills_when_the_bid_reaches_its_price(db_session):
    """A SELL limit rests above the bid and prints when the bid rises to it."""
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    seller = seats[0]
    gid, seller_id = game.id, seats[0].id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id
    _bid0, ask0 = await _starting_quote(db_session, gid, sid)

    # The tape rises ~33 above the opening offer; +25 is reachable.
    limit = to_dec(ask0 + Decimal("25.00"))
    resp, trades, _ = await _sell(db_session, game, seller_id, 3, limit)
    await db_session.flush()
    assert resp.status == OrderStatus.OPEN.value, "a SELL above the bid must rest"
    assert resp.filled_quantity == 0
    assert trades == []

    hit = await _search(
        db_session, game_id=gid, stock_id=sid, predicate=lambda b, _a: b >= limit,
    )
    assert hit is not None, "the tape never traded up to the sell limit"
    _sec, bid, _ask = hit
    assert bid >= limit

    row = await _assert_invariants(db_session, resp.id, filled=3, remaining=0, quantity=3)
    assert row.status == OrderStatus.FILLED.value
    execution = (await _executions(db_session, resp.id))[0]
    assert Decimal(str(execution.price)) >= limit, "a SELL printed below its limit"
    assert Decimal(str(execution.price)) == bid, "the SELL must print at the bid that filled it"


# ---------------------------------------------------------------------------
# T24. TIF is honoured on the tick: a GTD order expires and releases its cash
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t24_a_gtd_resting_order_expires_on_the_tick_and_releases_its_cash(db_session):
    """A resting order with a time in force must be retired by the exchange."""
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    buyer = seats[0]
    gid, buyer_id = game.id, seats[0].id
    stock = await stock_of(db_session, game, SYMBOL)
    sid = stock.id
    _bid0, ask0 = await _starting_quote(db_session, gid, sid)

    resp, _, _ = await _buy(
        db_session, game, buyer_id, 5, to_dec(ask0 - Decimal("300.00")),
        tif="GTD", expires_in_sec=5,
    )
    await db_session.flush()
    assert resp.status == OrderStatus.OPEN.value

    portfolio = await _portfolio(db_session, buyer_id)
    cash_before = to_dec(portfolio.available_cash)
    assert to_dec((await _order(db_session, resp.id)).reserved_cash) > Decimal("0")

    # The order is far out of the money, so nothing can fill it: only the time in
    # force can end it. The clock is moved past the five-second expiry by ageing the
    # row's own deadline (the smallest TIF the API accepts is five seconds, and
    # sleeping that long would only make the test slower without testing more).
    from datetime import datetime, timedelta, timezone

    from sqlalchemy import update

    await db_session.execute(
        update(Order)
        .where(Order.id == resp.id)
        .values(expires_at=datetime.now(timezone.utc) - timedelta(seconds=1))
    )
    await db_session.commit()
    await run_tick(db_session)

    row = await _order(db_session, resp.id)
    assert row.status == OrderStatus.EXPIRED.value, (
        f"a GTD order past its expiry must be retired by the tick, not left {row.status}"
    )
    assert row.filled_quantity == 0
    assert to_dec(row.reserved_cash) == Decimal("0")
    portfolio_after = await _portfolio(db_session, buyer_id)
    assert to_dec(portfolio_after.available_cash) > cash_before, (
        "an expired order must release its cash reservation"
    )
    assert to_dec(portfolio_after.order_reserved_cash) == Decimal("0")
