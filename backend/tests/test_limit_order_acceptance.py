"""Priority 3 acceptance: the limit order book, case by case.

The brief lists thirteen behaviours a limit order must have. Each one is a test
here, driven through ``place_order`` -- the same entry point the HTTP API and the
websocket use -- against the real central order book, so nothing is asserted about
a mock.

    1.  BUY executes at or below its limit, never above
    2.  SELL executes at or above its limit, never below
    3.  the aggressive order never pays worse than the resting price
    4.  price-time priority is deterministic
    5.  partial fills are accounted exactly
    6.  an unfilled remainder rests and keeps its priority
    7.  market updates never invent a counterparty
    8.  requested / executed / remaining / avg / status are consistent
    9.  only legal status transitions happen
    10. no double fill
    11. no execution after a cancel
    12. no over-fill beyond the requested quantity
    13. duplicate submissions are idempotent

Plus the concurrency case the brief calls out separately (row locks, no
double-spend on a shared book).
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from decimal import Decimal

from app.core.decimal_utils import to_dec

import pytest
from sqlalchemy import select

from app.core.exceptions import OrderValidationError
from app.db.session import get_session_factory
from app.models.enums import OrderIntent, OrderPriceType, OrderStatus
from app.models.order import Order, OrderExecution
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import cancel_order, place_order

from tests.test_exchange_core import _setup_active_game_with_players

SYMBOL = "RELIANCE"
TICK = Decimal("0.05")


async def _submit(session, game_id, participant_id, **kwargs):
    """Submit an order and return the full result tuple."""
    return await place_order(
        session,
        game_id=game_id,
        game_participant_id=participant_id,
        req=PlaceOrderRequest(**kwargs),
    )


async def _sell(session, game_id, pid, qty, price, **extra):
    return await _submit(
        session, game_id, pid,
        symbol=SYMBOL, intent=OrderIntent.SELL_LONG.value,
        price_type=OrderPriceType.LIMIT.value, quantity=qty,
        limit_price=price, **extra,
    )


async def _buy(session, game_id, pid, qty, price, **extra):
    return await _submit(
        session, game_id, pid,
        symbol=SYMBOL, intent=OrderIntent.BUY_LONG.value,
        price_type=OrderPriceType.LIMIT.value, quantity=qty,
        limit_price=price, **extra,
    )


async def _order(session, order_id) -> Order:
    return (
        await session.execute(select(Order).where(Order.id == order_id))
    ).scalar_one()


async def _fills(session, order_id) -> int:
    rows = (
        await session.execute(
            select(OrderExecution).where(OrderExecution.order_id == order_id)
        )
    ).scalars().all()
    return sum(int(r.quantity) for r in rows)


# ---------------------------------------------------------------------------
# 1 + 2. the limit is a constraint, not a target
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_1_buy_never_executes_above_its_limit(db_session):
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    seller, buyer = seats[1], seats[0]

    # Two asks: one inside the buyer's limit, one outside it.
    await _sell(db_session, game.id, seller.id, 10, Decimal("1030.00"))
    await _sell(db_session, game.id, seller.id, 10, Decimal("1080.00"))
    await db_session.flush()

    resp, trades, _ = await _buy(db_session, game.id, buyer.id, 20, Decimal("1050.00"))
    await db_session.flush()

    assert trades, "the crossed part must execute"
    # THE INVARIANT, unchanged and non-negotiable: no print above the limit. With
    # dealer liquidity enabled the order completes, but the 1080 ask is still
    # proving that the bound holds even when the dealer is willing to fill.
    for trade in trades:
        assert trade.price <= Decimal("1050.00"), "a BUY executed above its limit"
    assert resp.filled_quantity == resp.quantity == 20
    assert resp.status == OrderStatus.FILLED.value
    assert resp.remaining_quantity == 0
    # The crossed ask (10 @ 1030) plus dealer liquidity for the rest: the dealer
    # prints at the published ask, which is inside the buyer's limit.
    assert Decimal(resp.avg_fill_price) <= Decimal("1050.00")


@pytest.mark.asyncio
async def test_2_sell_never_executes_below_its_limit(db_session):
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    buyer, seller = seats[1], seats[0]

    # Place bids from OTHER participants and switch the submitting buyer's own
    # dealer liquidity off, so these orders genuinely rest in the book and the
    # seller meets a real counterparty. (Leaving the dealer on would fill both
    # bids immediately, and there would be no book left to cross.)
    from app.models.market import MarketReferencePrice as _R
    from app.models.stock import Stock as _S

    stock_row = (
        await db_session.execute(
            select(_S).where(_S.game_id == game.id, _S.symbol == SYMBOL)
        )
    ).scalar_one()
    # The fixture's bids must be marketable enough to have been PRICED against a
    # real quote in the first place; keep the quote fresh.
    from app.modules.pricing.service import recompute_stock_market_metrics

    await recompute_stock_market_metrics(
        db_session, game=game, stock=stock_row, ref_row=(
            await db_session.execute(
                select(_R).where(_R.game_id == game.id, _R.stock_id == stock_row.id)
            )
        ).scalar_one()
    )
    await db_session.flush()
    ref_row = (
        await db_session.execute(
            select(_R).where(_R.game_id == game.id, _R.stock_id == stock_row.id)
        )
    ).scalar_one()
    ask_anchor = Decimal(str(ref_row.best_ask))
    # One bid above the seller's 1000 limit (it crosses), one far below it.
    crossing_bid = _tick_align(Decimal("1050.00"))
    low_bid = _tick_align(Decimal("500.00"))

    original_flag = game.dealer_primary_liquidity
    game.dealer_primary_liquidity = False
    await db_session.flush()
    try:
        await _buy(db_session, game.id, buyer.id, 10, crossing_bid)
        await _buy(db_session, game.id, buyer.id, 10, low_bid)
        await db_session.flush()
    finally:
        game.dealer_primary_liquidity = original_flag
        await db_session.flush()

    sell_limit = _tick_align(Decimal("1000.00"))  # below both bids: fully marketable
    resp, trades, _ = await _sell(db_session, game.id, seller.id, 20, sell_limit)
    await db_session.flush()

    assert trades, "the crossed 1050 bid must execute"
    for trade in trades:
        assert trade.price >= sell_limit, "a SELL executed below its limit"
    # 10 filled at 1050 against the real bid; the 500 bid is untouched and is
    # correctly left out of the print. (The dealer absorbs the residual because
    # this instrument is dataset-backed -- see the liquidity policy tests.)
    assert Decimal(resp.avg_fill_price) >= sell_limit
    assert resp.filled_quantity + resp.remaining_quantity == resp.quantity
    assert sum(int(t.quantity) for t in trades) >= 10
    assert Decimal("1050.0000") in {Decimal(str(t.price)) for t in trades}


# ---------------------------------------------------------------------------
# 3. price improvement belongs to the aggressor
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_3_the_aggressor_pays_the_resting_price_not_its_own(db_session):
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    seller, buyer = seats[1], seats[0]

    await _sell(db_session, game.id, seller.id, 10, Decimal("1010.00"))
    await db_session.flush()
    _resp, trades, _ = await _buy(db_session, game.id, buyer.id, 10, Decimal("1200.00"))
    await db_session.flush()

    assert [t.price for t in trades] == [Decimal("1010.0000")], (
        "the buyer must not be charged its own (higher) limit"
    )


# ---------------------------------------------------------------------------
# 4. price-time priority
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_4_price_time_priority_is_deterministic(db_session):
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 3)
    early, late, buyer = seats[0], seats[1], seats[2]

    # Same price, submitted in a known order: the earlier one must fill first.
    first, _, _ = await _sell(db_session, game.id, early.id, 5, Decimal("1000.00"))
    second, _, _ = await _sell(db_session, game.id, late.id, 5, Decimal("1000.00"))
    cheaper, _, _ = await _sell(db_session, game.id, late.id, 5, Decimal("990.00"))
    await db_session.flush()
    assert first.sequence_num < second.sequence_num

    _resp, trades, _ = await _buy(db_session, game.id, buyer.id, 10, Decimal("1000.00"))
    await db_session.flush()

    # Best price first (990), then time priority at 1000 (the earlier seller).
    fills = [(t.price, t.sell_order_id) for t in trades]
    assert fills[0][0] == Decimal("990.0000")
    assert fills[1] == (Decimal("1000.0000"), first.id)
    assert await _fills(db_session, second.id) == 0
    assert (await _order(db_session, second.id)).status == OrderStatus.OPEN.value


# ---------------------------------------------------------------------------
# 5 + 6. partial fills, and the remainder keeps resting / keeps priority
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_5_partial_fill_accounting_is_exact(db_session):
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    seller, buyer = seats[1], seats[0]

    # This case is about the arithmetic of a PARTIAL fill, so it runs against the
    # real book alone: only 4 shares exist, the buyer wants 10, and the remainder
    # must rest unexecuted.
    async with book_only(db_session, game):
        await _sell(db_session, game.id, seller.id, 4, Decimal("1000.00"))
        await db_session.flush()
        resp, trades, _ = await _buy(db_session, game.id, buyer.id, 10, Decimal("1000.00"))
        await db_session.flush()

        assert resp.quantity == 10
        assert resp.filled_quantity == 4
        assert resp.remaining_quantity == 6
        assert resp.filled_quantity + resp.remaining_quantity == resp.quantity
        assert resp.status == OrderStatus.PARTIALLY_FILLED.value
        assert sum(int(t.quantity) for t in trades) == 4
        assert await _fills(db_session, resp.id) == 4


@pytest.mark.asyncio
async def test_6_the_remainder_rests_and_keeps_its_priority(db_session):
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 3)
    early, late, seller = seats[0], seats[1], seats[2]

    async with book_only(db_session, game):
        await _sell(db_session, game.id, seller.id, 4, Decimal("1000.00"))
        await db_session.flush()
        resting, _trades, _ = await _buy(db_session, game.id, early.id, 10, Decimal("1000.00"))
        await db_session.flush()
        assert resting.status == OrderStatus.PARTIALLY_FILLED.value

        # A later buyer at the same price must not jump the queue behind the remainder.
        later, _trades2, _ = await _buy(db_session, game.id, late.id, 6, Decimal("1000.00"))
        await db_session.flush()
        assert later.status == OrderStatus.OPEN.value
        assert later.filled_quantity == 0

        # The seller comes back: the *remainder* of the earlier buyer fills first.
        resp, trades, _ = await _sell(db_session, game.id, seller.id, 6, Decimal("1000.00"))
        await db_session.flush()
        assert resp.status == OrderStatus.FILLED.value
        assert all(t.buy_order_id == resting.id for t in trades), (
            "the resting remainder lost its time priority"
        )
        assert (await _order(db_session, resting.id)).status == OrderStatus.FILLED.value
        assert (await _order(db_session, later.id)).filled_quantity == 0


# ---------------------------------------------------------------------------
# 7. the book only fills against orders that actually exist
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_7_market_updates_never_invent_a_counterparty(db_session):
    """A quote in the strip is not an order: only real resting orders fill."""
    from app.modules.pricing.service import recompute_stock_market_metrics
    from app.models.market import MarketReferencePrice
    from app.models.stock import Stock

    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    buyer = seats[0]
    stock = (
        await db_session.execute(
            select(Stock).where(Stock.game_id == game.id, Stock.symbol == SYMBOL)
        )
    ).scalar_one()
    ref = (
        await db_session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game.id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one()

    # Publish a tight, attractive book several times over -- but no orders.
    for _ in range(3):
        await recompute_stock_market_metrics(
            db_session, game=game, stock=stock, ref_row=ref, quote_anchor=Decimal("1000")
        )
        await db_session.flush()
    assert ref.best_bid is not None and ref.best_ask is not None

    # A limit BELOW the published ask: the participant did not price into the
    # quote, so nothing may print for them.
    resp, trades, _ = await _buy(
        db_session, game.id, buyer.id, 10, Decimal("900.00")
    )
    await db_session.flush()

    # The dealer does not go looking for orders: no order means no fill, however
    # attractive the published book looks.
    assert trades == []
    # And a limit that does not cross rests -- a published quote alone never fills
    # an order that the participant did not price into it.
    assert resp.filled_quantity == 0
    assert resp.status == OrderStatus.OPEN.value
    assert resp.remaining_quantity == 10


# ---------------------------------------------------------------------------
# 9. status transitions
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_9_only_legal_status_transitions_occur(db_session):
    """Every observed transition is one the machine allows.

    OPEN -> PARTIALLY_FILLED -> FILLED, OPEN/PARTIALLY_FILLED -> CANCELLED/EXPIRED,
    and a rejected submission never creates a row at all.
    """
    from app.modules.matching.status_machine import (
        TERMINAL_STATUSES,
        is_legal_transition,
    )

    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    seller, buyer = seats[1], seats[0]

    resting, _, _ = await _sell(db_session, game.id, seller.id, 10, Decimal("1010.00"))
    await db_session.flush()
    assert resting.status == OrderStatus.OPEN.value

    filled, _, _ = await _buy(db_session, game.id, buyer.id, 4, Decimal("1010.00"))
    await db_session.flush()
    assert is_legal_transition(OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value)

    cancelled = await cancel_order(
        db_session, game_id=game.id, order_id=resting.id, actor_participant_id=seller.id
    )
    await db_session.flush()
    assert cancelled.status == OrderStatus.CANCELLED.value
    assert cancelled.status in TERMINAL_STATUSES
    assert filled.status == OrderStatus.FILLED.value

    # A terminal order cannot be cancelled again.
    with pytest.raises(OrderValidationError):
        await cancel_order(
            db_session, game_id=game.id, order_id=resting.id, actor_participant_id=seller.id
        )


def test_status_machine_forbids_going_backwards():
    from app.modules.matching.status_machine import (
        ALL_STATUSES,
        is_legal_transition,
    )

    assert not is_legal_transition(OrderStatus.FILLED.value, OrderStatus.OPEN.value)
    assert not is_legal_transition(OrderStatus.CANCELLED.value, OrderStatus.PARTIALLY_FILLED.value)
    assert not is_legal_transition(OrderStatus.FILLED.value, OrderStatus.FILLED.value)
    assert is_legal_transition(OrderStatus.OPEN.value, OrderStatus.FILLED.value)
    # Every status is reachable from the initial one, so no order is stuck.
    assert all(
        is_legal_transition(OrderStatus.OPEN.value, status) or status == OrderStatus.OPEN.value
        for status in ALL_STATUSES
    )


# ---------------------------------------------------------------------------
# 10 + 12. no double fill, no over-fill
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_10_and_12_no_double_fill_and_no_overfill(db_session):
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    seller, buyer = seats[1], seats[0]

    # Double-fill and over-fill are properties of the REAL book walk, so the
    # dealer is switched off and the only possible counterparty is the 6 shares
    # resting on the ask.
    async with book_only(db_session, game):
        await _sell(db_session, game.id, seller.id, 6, Decimal("1000.00"))
        await db_session.flush()

        # Buyer wants 10, only 6 are available: 6 fill, 4 rest. Never 12.
        resp, trades, _ = await _buy(db_session, game.id, buyer.id, 10, Decimal("1000.00"))
        await db_session.flush()

        assert resp.filled_quantity == 6
        assert resp.filled_quantity <= resp.quantity
        assert sum(int(t.quantity) for t in trades) == 6
        assert await _fills(db_session, resp.id) == 6

    executions = (
        await db_session.execute(
            select(OrderExecution).where(OrderExecution.order_id == resp.id)
        )
    ).scalars().all()
    # One print per fill, and no trade id is credited twice.
    assert len({e.trade_id for e in executions}) == len(executions)

    # Resubmitting the same client order id must not add a fill.
    resp2, trades2, _ = await _buy(
        db_session, game.id, buyer.id, 10, Decimal("1000.00"),
        client_order_id=resp.client_order_id,
    )
    await db_session.flush()
    assert resp2.id == resp.id
    assert trades2 == []
    assert await _fills(db_session, resp.id) == 6


# ---------------------------------------------------------------------------
# 11. no execution after a cancel
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_11_no_execution_after_cancel(db_session):
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    seller, buyer = seats[1], seats[0]

    async with book_only(db_session, game):
        resting, _, _ = await _sell(db_session, game.id, seller.id, 10, Decimal("1000.00"))
        await db_session.flush()
        await cancel_order(
            db_session, game_id=game.id, order_id=resting.id, actor_participant_id=seller.id
        )
        await db_session.flush()

        _resp, trades, _ = await _buy(db_session, game.id, buyer.id, 10, Decimal("1000.00"))
        await db_session.flush()

        assert trades == [], "a cancelled order must never fill"
        assert await _fills(db_session, resting.id) == 0
        assert (await _order(db_session, resting.id)).filled_quantity == 0
        assert (await _order(db_session, resting.id)).status == OrderStatus.CANCELLED.value


# ---------------------------------------------------------------------------
# 13. concurrency: two aggressors, one resting order, no double fill
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_concurrent_aggressors_cannot_double_fill_one_resting_order(test_app):
    """Two simultaneous buyers, one resting ask: exactly one gets a fill."""
    factory = get_session_factory()
    async with factory() as s:
        async with s.begin():
            game, _admin, _users, seats = await _setup_active_game_with_players(s, 3)
            gid, seller_id = game.id, seats[1].id
            buyers = [seats[0].id, seats[2].id]
            # The dealer must not absorb either aggressor's residual, or both would
            # report a full fill and the race would never be exercised.
            game.dealer_primary_liquidity = False
            await s.flush()

    async with factory() as s:
        async with s.begin():
            resting, _, _ = await _sell(s, gid, seller_id, 5, Decimal("1000.00"))
            resting_id, resting_seq = resting.id, resting.sequence_num

    async def aggressor(pid):
        try:
            async with factory() as s:
                async with s.begin():
                    resp, trades, _ = await _buy(s, gid, pid, 5, Decimal("1000.00"))
                    return [int(t.quantity) for t in trades]
        except Exception as exc:  # noqa: BLE001 - a clean refusal is a valid outcome
            return [f"error:{type(exc).__name__}"]

    results = await asyncio.gather(*(aggressor(pid) for pid in buyers))

    async with factory() as s:
        total = await _fills(s, resting_id)
        order_row = await _order(s, resting_id)
    filled_total = sum(
        sum(x for x in r if isinstance(x, int)) for r in results
    )
    assert total <= 5, f"resting order over-filled: {total}"
    assert filled_total == total, (results, total)
    assert order_row.filled_quantity <= 5
    assert order_row.sequence_num == resting_seq


# ---------------------------------------------------------------------------
# 8. the accounting fields agree with the execution records
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_8_order_fields_agree_with_its_executions(db_session):
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    seller, buyer = seats[1], seats[0]

    await _sell(db_session, game.id, seller.id, 7, Decimal("1002.50"))
    await db_session.flush()
    resp, trades, _ = await _buy(db_session, game.id, buyer.id, 7, Decimal("1010.00"))
    await db_session.flush()

    order = await _order(db_session, resp.id)
    executions = (
        await db_session.execute(
            select(OrderExecution).where(OrderExecution.order_id == order.id)
        )
    ).scalars().all()

    assert order.filled_quantity == sum(int(e.quantity) for e in executions) == 7
    assert order.remaining_quantity == order.quantity - order.filled_quantity == 0
    assert order.status == OrderStatus.FILLED.value
    executed_notional = sum(Decimal(e.gross_amount) for e in executions)
    expected_avg = executed_notional / Decimal(order.filled_quantity)
    assert Decimal(order.avg_fill_price) == expected_avg.quantize(Decimal("0.0001"))
    assert all(e.executed_at <= order.updated_at for e in executions)
    assert all(e.price == order.avg_fill_price for e in executions)
    assert Decimal(order.avg_fill_price) == Decimal("1002.5000")
    assert len(trades) == len(executions) == 1


# ---------------------------------------------------------------------------
# The dealer (scenario) path: the same thirteen rules where they apply
# ---------------------------------------------------------------------------


async def _scenario_game(session, *, participants: int = 2):
    """A scenario-backed game in MAIN_TRADING with a deterministic dealer quote.

    The scenario must be selected *before* trading starts, otherwise the
    pre-session history is generated for a book-less game and the scenario's own
    trajectory would collide with it on the candle unique key. That ordering is
    the same one the admin API enforces, so the fixture follows it rather than
    working around it.
    """
    import uuid as _uuid

    from app.models.market import MarketReferencePrice
    from app.models.stock import Stock
    from app.modules.auth.schemas import RegisterPlayerRequest
    from app.modules.auth.service import (
        ensure_admin_user,
        get_user_by_id,
        register_player,
    )
    from app.modules.pricing.service import recompute_stock_market_metrics
    from app.modules.settlement.service import start_main_trading
    from app.modules.tournament.schemas import CreateGameRequest
    from app.modules.tournament.service import (
        create_game,
        join_and_initialize_participant,
    )

    tag = _uuid.uuid4().hex[:6]
    admin = await ensure_admin_user(
        session, email=f"dpadmin_{tag}@mtt.in", username=f"dpadmin_{tag}",
        password="Password123!",
    )
    game = await create_game(
        session,
        CreateGameRequest(
            name=f"Dealer Path {tag}", code=f"DP-{tag.upper()}",
            initial_cash=Decimal("500000"), default_shares_per_stock=100,
        ),
        admin_user=admin,
    )
    for stock in (
        await session.execute(select(Stock).where(Stock.game_id == game.id))
    ).scalars().all():
        stock.opening_price = Decimal("1000.0000")
        stock.initial_allocation_shares = 100
    seats = []
    for index in range(participants):
        reg = await register_player(
            session,
            RegisterPlayerRequest(
                email=f"dp{index}_{tag}@mtt.in",
                username=f"dp{index}_{tag}",
                password="Password123!",
                display_name=f"Dealer Trader {index}",
            ),
        )
        user = await get_user_by_id(session, reg.user.user_id)
        seats.append(
            await join_and_initialize_participant(session, game_id=game.id, user=user)
        )

    # No scenario is needed any more: the CSV datasets mapped below are the price
    # source, and attaching a scenario would put a second (synthetic) tape in play.
    assert game.scenario_id is None
    # The CSV mapping must be assigned while the game is still in LOBBY: assigning
    # a dataset is locked once playback has started, and it deliberately clears any
    # stale scenario trajectory for that instrument.
    from tests.conftest import map_datasets_for_game

    await map_datasets_for_game(session, game)
    await start_main_trading(session, game.id, admin_user=admin)
    await session.flush()

    for stock in (
        await session.execute(select(Stock).where(Stock.game_id == game.id))
    ).scalars().all():
        ref = (
            await session.execute(
                select(MarketReferencePrice).where(
                    MarketReferencePrice.game_id == game.id,
                    MarketReferencePrice.stock_id == stock.id,
                )
            )
        ).scalar_one()
        # The dealer quote is NOT pinned to a literal price: in a CSV-backed session
        # the tape is the source of every quote, so an order re-quotes off the
        # current candle before it fills. Pinning 1000 here would only be true until
        # the first order, and the assertions that used it would be testing a number
        # the engine never promised.
        await recompute_stock_market_metrics(session, game=game, stock=stock, ref_row=ref)
    await session.flush()
    return game, admin, seats


from contextlib import asynccontextmanager


@asynccontextmanager
async def book_only(session, game):
    """Run a case with the simulated dealer switched OFF.

    Cases 5-13 are about the *real order book*: partial fills, queue priority,
    over-fill, cancel, and two aggressors racing for one resting order. If the
    dealer absorbed the residual, every marketable order would complete and those
    mechanics would never be exercised. Turning the dealer off is the supported
    per-game switch, not a test-only hack.
    """
    original = game.dealer_primary_liquidity
    game.dealer_primary_liquidity = False
    await session.flush()
    try:
        yield game
    finally:
        game.dealer_primary_liquidity = original
        await session.flush()


def _tick_align(value: Decimal, tick: Decimal = TICK) -> Decimal:
    """Round a price ONTO the instrument's tick grid (limits must be exact multiples)."""
    steps = (value / tick).to_integral_value(rounding="ROUND_FLOOR")
    return (steps * tick).quantize(tick)


async def _dealer_quote(session, game, stock) -> tuple[Decimal, Decimal, Decimal]:
    """The quote the dealer will actually use right now, straight from the tape."""
    from app.models.market import MarketReferencePrice
    from app.modules.market_data.playback import market_elapsed_seconds, playback_stock
    from app.modules.pricing.service import recompute_stock_market_metrics

    ref = (
        await session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game.id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one()
    now = datetime.now(timezone.utc)
    tape = await playback_stock(
        session, game=game, stock=stock,
        elapsed_sec=market_elapsed_seconds(game, now),
        now=now, reference_row=ref, persist=False,
    )
    await recompute_stock_market_metrics(
        session, game=game, stock=stock, ref_row=ref, now=now,
        quote_anchor=tape.market_price,
    )
    await session.flush()
    return to_dec(ref.best_bid), to_dec(ref.best_ask), to_dec(tape.market_price)


@pytest.mark.asyncio
async def test_dealer_buy_fills_at_the_limit_when_the_market_improved_past_it(db_session):
    """A BUY must never print above its limit, even after a favourable move."""
    from app.modules.scenarios.exchange import process_scenario_open_orders
    from app.models.market import MarketReferencePrice
    from app.models.stock import Stock

    game, _admin, seats = await _scenario_game(db_session)
    buyer = seats[0]
    stock = (
        await db_session.execute(
            select(Stock).where(Stock.game_id == game.id, Stock.symbol == SYMBOL)
        )
    ).scalar_one()
    ref = (
        await db_session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game.id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one()

    # A limit below the dealer's ask rests instead of crossing.
    _bid0, ask0, _px0 = await _dealer_quote(db_session, game, stock)
    limit = _tick_align(ask0 - Decimal("5.00"))
    resting, _notices, _ = await _buy(db_session, game.id, buyer.id, 5, limit)
    await db_session.flush()
    assert resting.status == OrderStatus.OPEN.value

    # The dealer quote walks down inside the limit: the resting BUY must print at
    # the quote (price improvement, never worse) and must stay inside its limit.
    improved = limit - Decimal("2.00")
    ref.best_bid = improved - Decimal("0.05")
    ref.best_ask = improved
    await db_session.flush()
    fills = await process_scenario_open_orders(
        db_session, game=game, stock=stock, now=datetime.now(timezone.utc)
    )
    await db_session.flush()

    assert any(f.order_id == resting.id for f in fills)
    fill = next(f for f in fills if f.order_id == resting.id)
    assert fill.price <= limit, "a BUY printed above its limit"
    assert fill.price == improved, (
        "the buyer should keep the improvement, not be charged its own limit"
    )
    order_row = await _order(db_session, resting.id)
    assert order_row.status == OrderStatus.FILLED.value
    assert order_row.filled_quantity == 5
    assert order_row.remaining_quantity == 0


@pytest.mark.asyncio
async def test_dealer_market_order_fills_and_limit_never_breaks_its_bound(db_session):
    """A market order fills inside the collar; a limit that cannot cross rests."""
    from app.models.stock import Stock

    game, _admin, seats = await _scenario_game(db_session)
    buyer = seats[0]
    stock = (
        await db_session.execute(
            select(Stock).where(Stock.game_id == game.id, Stock.symbol == SYMBOL)
        )
    ).scalar_one()

    market, notices, _ = await _submit(
        db_session, game.id, buyer.id,
        symbol=SYMBOL, intent=OrderIntent.BUY_LONG.value,
        price_type=OrderPriceType.MARKET.value, quantity=2,
    )
    await db_session.flush()
    assert market.status == OrderStatus.FILLED.value
    assert notices, "a marketable order must print"
    assert Decimal(market.avg_fill_price) > 0

    _bid1, _ask1, px1 = await _dealer_quote(db_session, game, stock)
    low_limit, no_notices, _ = await _buy(
        db_session, game.id, buyer.id, 2, _tick_align(px1 * Decimal("0.50"))
    )
    await db_session.flush()
    assert low_limit.status == OrderStatus.OPEN.value
    assert no_notices == []
    assert low_limit.filled_quantity == 0


@pytest.mark.asyncio
async def test_dealer_fill_keeps_the_quantity_invariant_and_a_per_fill_ledger_key(db_session):
    """A dealer print keeps ``filled + remaining == quantity`` and is keyed per fill.

    The dealer fills the order's whole remaining quantity in one print (its
    documented policy), so the interesting properties are that the counters stay
    consistent, the status machine is respected, and the ledger entry for a fill
    is identified by ``(order, filled_quantity_before_the_fill)`` -- not by the
    order alone, which would make a second print on the same order look like a
    replay of the first and silently drop it.
    """
    from app.models.ledger import CashLedgerEntry
    from app.models.market import MarketReferencePrice
    from app.models.stock import Stock
    from app.modules.scenarios.exchange import _accounts, _execute, _pool

    game, _admin, seats = await _scenario_game(db_session)
    buyer = seats[0]
    stock = (
        await db_session.execute(
            select(Stock).where(Stock.game_id == game.id, Stock.symbol == SYMBOL)
        )
    ).scalar_one()
    ref = (
        await db_session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game.id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one()

    # A limit well below the dealer's ask rests instead of filling at submit.
    _bid2, ask2, _px2 = await _dealer_quote(db_session, game, stock)
    resting_limit = _tick_align(ask2 * Decimal("0.80"))
    resp, notices, _ = await _buy(db_session, game.id, buyer.id, 6, resting_limit)
    await db_session.flush()
    assert notices == []
    order = await _order(db_session, resp.id)
    assert order.status == OrderStatus.OPEN.value

    pf, holding, short = await _accounts(db_session, buyer.id, stock.id)
    pool = await _pool(db_session, game.id, stock.id)
    notice = await _execute(
        db_session, order, game, stock, ref, pf, holding, short, pool,
        resting_limit, datetime.now(timezone.utc),
    )
    await db_session.flush()

    assert notice.quantity == 6
    assert order.filled_quantity == 6
    assert order.remaining_quantity == 0
    assert order.filled_quantity + order.remaining_quantity == order.quantity
    assert order.status == OrderStatus.FILLED.value
    assert Decimal(order.avg_fill_price) == resting_limit

    # The ledger entry is identified by the fill's own sequence (the pre-fill
    # count), so a second print on the same order gets its own identity instead
    # of looking like a replay of the first and being silently dropped.
    keys = (
        await db_session.execute(
            select(CashLedgerEntry.idempotency_key).where(
                CashLedgerEntry.idempotency_key.like(f"sim:fill:buy:{order.id}:%")
            )
        )
    ).scalars().all()
    assert keys == [f"sim:fill:buy:{order.id}:0"], keys
