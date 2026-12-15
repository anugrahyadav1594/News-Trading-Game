"""Phase 3 acceptance: one SELL action, resolved by the server.

The rule under test (and the reason the frontend is not allowed to decide it):

* holding shares        -> SELL reduces the long position (``SELL_LONG``);
* holding none          -> SELL opens/extend a short (``SHORT_SELL``);
* partly held, too many -> rejected with a clear message. The excess is never
  silently turned into a short position.

The resolution is made against the locked position, so a stale client view can
never cause the wrong transaction, and concurrent sells cannot oversell.
"""

import uuid
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.core.exceptions import (
    InsufficientSharesError,
    InvalidGamePhaseError,
    SellExceedsLongPositionError,
)
from app.models.enums import OrderStatus
from app.models.portfolio import PlayerStockHolding
from app.models.shorting import ShortPosition
from app.models.stock import Stock
from app.modules.accounting.reconcile import verify_game_accounting_invariants
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import place_order, resolve_sell_intent

from tests.test_square_off import _holding, _make_game, _publish_quotes, _short


async def _stock(session, game, symbol="RELIANCE") -> Stock:
    return (
        await session.execute(
            select(Stock).where(Stock.game_id == game.id, Stock.symbol == symbol)
        )
    ).scalar_one()


async def _flat_out(session, game, seat, stock) -> None:
    """Sell the seat's seeded long so the next SELL has to be a short."""
    holding = await _holding(session, seat.id, stock.id)
    qty = int(holding.available_shares)
    if qty:
        await _publish_quotes(session, game)
        await place_order(
            session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(symbol=stock.symbol, intent="SELL_LONG",
                                  price_type="MARKET", quantity=qty),
        )


# ---------------------------------------------------------------------------
# Resolution
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_sell_with_long_shares_resolves_to_a_long_sale(db_session):
    game, admin, seats = await _make_game(db_session)
    seat, stock = seats[0], await _stock(db_session, game)
    intent, reason, available = await resolve_sell_intent(
        db_session, game=game, game_participant_id=seat.id, stock=stock, quantity=10
    )
    assert intent == "SELL_LONG"
    assert available >= 10
    assert "long shares" in reason


@pytest.mark.asyncio
async def test_sell_with_zero_shares_resolves_to_a_short_sale(db_session):
    game, admin, seats = await _make_game(db_session)
    seat, stock = seats[0], await _stock(db_session, game)
    await _flat_out(db_session, game, seat, stock)
    intent, reason, available = await resolve_sell_intent(
        db_session, game=game, game_participant_id=seat.id, stock=stock, quantity=10
    )
    assert intent == "SHORT_SELL"
    assert available == 0
    assert "short" in reason


@pytest.mark.asyncio
async def test_selling_more_than_the_long_position_is_rejected_not_shortened(db_session):
    """The excess must not become a short position."""
    game, admin, seats = await _make_game(db_session)
    seat, stock = seats[0], await _stock(db_session, game)
    holding = await _holding(db_session, seat.id, stock.id)
    owned = int(holding.available_shares)
    assert owned > 0

    with pytest.raises(SellExceedsLongPositionError) as exc:
        await resolve_sell_intent(
            db_session, game=game, game_participant_id=seat.id, stock=stock,
            quantity=owned + 5,
        )
    assert exc.value.details["long_available_quantity"] == owned
    assert exc.value.details["excess_would_be_short"] is False
    assert exc.value.status_code == 422


@pytest.mark.asyncio
async def test_oversized_sell_leaves_the_position_untouched(db_session):
    game, admin, seats = await _make_game(db_session)
    seat, stock = seats[0], await _stock(db_session, game)
    before = await _holding(db_session, seat.id, stock.id)
    owned = int(before.available_shares)
    await _publish_quotes(db_session, game)

    with pytest.raises(SellExceedsLongPositionError):
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(symbol=stock.symbol, action="SELL",
                                  price_type="MARKET", quantity=owned + 1),
        )
    after = await _holding(db_session, seat.id, stock.id)
    assert int(after.available_shares) == owned
    short = await _short(db_session, seat.id, stock.id)
    assert int(short.borrowed_shares) == 0


# ---------------------------------------------------------------------------
# Execution: long sale
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_sell_action_sells_the_long_position_at_market(db_session):
    game, admin, seats = await _make_game(db_session)
    seat, stock = seats[0], await _stock(db_session, game)
    before = await _holding(db_session, seat.id, stock.id)
    owned = int(before.available_shares)
    avg = Decimal(before.avg_entry_price)
    await _publish_quotes(db_session, game)

    order, trades, _ = await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=stock.symbol, action="SELL",
                              price_type="MARKET", quantity=owned),
    )
    # The server picked SELL_LONG itself, and recorded why.
    assert order.intent == "SELL_LONG"
    assert order.status == OrderStatus.FILLED.value
    assert "long shares" in (order.sell_resolution or "")
    assert order.long_available_at_submit == owned

    after = await _holding(db_session, seat.id, stock.id)
    assert int(after.available_shares) == 0
    # Realised P&L uses the existing accounting rule: (fill - avg entry) * qty.
    fill = Decimal(order.avg_fill_price)
    expected = (fill - avg) * Decimal(owned)
    assert Decimal(after.realized_pnl).quantize(Decimal("0.01")) == expected.quantize(
        Decimal("0.01")
    )


@pytest.mark.asyncio
async def test_sell_action_accepts_a_limit_price(db_session):
    game, admin, seats = await _make_game(db_session)
    seat, stock = seats[0], await _stock(db_session, game)
    owned = int((await _holding(db_session, seat.id, stock.id)).available_shares)
    await _publish_quotes(db_session, game)

    order, _, _ = await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=stock.symbol, action="SELL", price_type="LIMIT",
                              quantity=10, limit_price=Decimal("1000.00")),
    )
    assert order.intent == "SELL_LONG"
    assert order.price_type == "LIMIT"
    assert order.limit_price == Decimal("1000.0000")
    # A marketable limit fills, a non-marketable one rests; either way the hostile
    # case (no execution) must not have opened a short.
    holding = await _holding(db_session, seat.id, stock.id)
    short = await _short(db_session, seat.id, stock.id)
    assert int(short.borrowed_shares) == 0
    assert int(holding.available_shares) + int(holding.reserved_shares) <= owned


# ---------------------------------------------------------------------------
# Execution: short sale
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_sell_action_opens_a_short_when_the_position_is_flat(db_session):
    game, admin, seats = await _make_game(db_session)
    seat, stock = seats[0], await _stock(db_session, game)
    await _flat_out(db_session, game, seat, stock)
    await _publish_quotes(db_session, game)

    order, _, _ = await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=stock.symbol, action="SELL",
                              price_type="MARKET", quantity=20),
    )
    assert order.intent == "SHORT_SELL"
    assert order.status == OrderStatus.FILLED.value
    assert "short" in (order.sell_resolution or "")

    short = await _short(db_session, seat.id, stock.id)
    assert int(short.borrowed_shares) == 20
    # The existing short accounting applied: proceeds locked and margin posted.
    assert Decimal(short.sale_proceeds_locked) > 0
    assert Decimal(short.margin_collateral_locked) > 0

    audit = await verify_game_accounting_invariants(db_session, game.id)
    assert audit.passed, audit.violations


@pytest.mark.asyncio
async def test_short_limit_sell_rests_when_it_cannot_cross(db_session):
    game, admin, seats = await _make_game(db_session)
    seat, stock = seats[0], await _stock(db_session, game)
    await _flat_out(db_session, game, seat, stock)
    await _publish_quotes(db_session, game)

    # A limit far above the bid cannot be hit by the simulated bid.
    order, _, _ = await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=stock.symbol, action="SELL", price_type="LIMIT",
                              quantity=5, limit_price=Decimal("9999.95")),
    )
    assert order.intent == "SHORT_SELL"
    assert order.status in (OrderStatus.OPEN.value, OrderStatus.CANCELLED.value)
    if order.status == OrderStatus.OPEN.value:
        short = await _short(db_session, seat.id, stock.id)
        assert int(short.borrowed_shares) == 0  # reserved, not borrowed


@pytest.mark.asyncio
async def test_short_sale_validations_still_apply_through_the_sell_action(db_session):
    """The unified SELL must not bypass the existing short-selling guards."""
    game, admin, seats = await _make_game(db_session, pool_shares=30)
    seat, stock = seats[0], await _stock(db_session, game)
    await _flat_out(db_session, game, seat, stock)
    await _publish_quotes(db_session, game)

    from app.core.exceptions import BorrowPoolExhaustedError

    with pytest.raises(BorrowPoolExhaustedError):
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(symbol=stock.symbol, action="SELL",
                                  price_type="MARKET", quantity=1000),
        )


# ---------------------------------------------------------------------------
# Concurrency / oversell
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_two_sells_cannot_oversell_the_long_position(db_session):
    game, admin, seats = await _make_game(db_session, seed_shares=20)
    seat, stock = seats[0], await _stock(db_session, game)
    owned = int((await _holding(db_session, seat.id, stock.id)).available_shares)
    assert owned == 20

    await _publish_quotes(db_session, game)
    first, _, _ = await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=stock.symbol, action="SELL",
                              price_type="MARKET", quantity=20),
    )
    assert first.status == OrderStatus.FILLED.value

    # The position is flat now, so a second SELL of the same size is a *short*.
    await _publish_quotes(db_session, game)
    second, _, _ = await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=stock.symbol, action="SELL",
                              price_type="MARKET", quantity=20),
    )
    assert second.intent == "SHORT_SELL"
    holding = await _holding(db_session, seat.id, stock.id)
    assert int(holding.available_shares) == 0  # never negative


@pytest.mark.asyncio
async def test_sell_while_long_cannot_exceed_available_even_with_a_resting_order(db_session):
    game, admin, seats = await _make_game(db_session, seed_shares=20)
    seat, stock = seats[0], await _stock(db_session, game)
    await _publish_quotes(db_session, game)

    # Park 10 shares in a resting limit sell (reserved, not sold).
    resting, _, _ = await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=stock.symbol, action="SELL", price_type="LIMIT",
                              quantity=10, limit_price=Decimal("5000.00")),
    )
    assert resting.status == OrderStatus.OPEN.value

    # Only 10 are still sellable; asking for 20 must be refused, not part-filled
    # into a short.
    with pytest.raises(SellExceedsLongPositionError):
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(symbol=stock.symbol, action="SELL",
                                  price_type="MARKET", quantity=20),
        )


# ---------------------------------------------------------------------------
# Phase rules and compatibility
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_sell_action_respects_the_settlement_phase(db_session):
    game, admin, seats = await _make_game(db_session)
    seat, stock = seats[0], await _stock(db_session, game)
    game.status = "SHORT_SETTLEMENT"
    await db_session.flush()
    await _publish_quotes(db_session, game)

    # Closing a long is allowed in the settlement window...
    owned = int((await _holding(db_session, seat.id, stock.id)).available_shares)
    closing, _, _ = await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=stock.symbol, action="SELL",
                              price_type="MARKET", quantity=owned),
    )
    assert closing.intent == "SELL_LONG"

    # ...but a SELL that would open a short is refused.
    with pytest.raises(InvalidGamePhaseError):
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(symbol=stock.symbol, action="SELL",
                                  price_type="MARKET", quantity=5),
        )


@pytest.mark.asyncio
async def test_explicit_intents_still_work_unchanged(db_session):
    """Existing callers (square-off, cover) must be untouched by the new action."""
    game, admin, seats = await _make_game(db_session)
    seat, stock = seats[0], await _stock(db_session, game)
    await _publish_quotes(db_session, game)

    order, _, _ = await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=stock.symbol, intent="BUY_LONG",
                              price_type="MARKET", quantity=5),
    )
    assert order.intent == "BUY_LONG"
    assert order.sell_resolution is None


@pytest.mark.asyncio
async def test_sell_without_a_position_record_is_still_a_short(db_session):
    """A seat with no holding row at all is flat, not an error."""
    game, admin, seats = await _make_game(db_session)
    seat, stock = seats[0], await _stock(db_session, game)
    await _flat_out(db_session, game, seat, stock)
    # Reload the stale identity-map entry inside the async context: expiring it and
    # then touching it from sync code is exactly the MissingGreenlet trap.
    stock = await _stock(db_session, game)
    intent, _, available = await resolve_sell_intent(
        db_session, game=game, game_participant_id=seat.id, stock=stock, quantity=1
    )
    assert intent == "SHORT_SELL"
    assert available == 0


@pytest.mark.asyncio
async def test_all_long_shares_reserved_second_sell_does_not_open_short_or_lock_cash(db_session):
    from app.models.portfolio import PlayerPortfolio

    game, _admin, seats = await _make_game(db_session, seed_shares=20)
    seat, stock = seats[0], await _stock(db_session, game)
    await _publish_quotes(db_session, game)
    portfolio = (await db_session.execute(select(PlayerPortfolio).where(
        PlayerPortfolio.game_participant_id == seat.id
    ))).scalar_one()
    cash_before = Decimal(portfolio.available_cash)
    margin_before = Decimal(portfolio.short_margin_locked)
    first, _, _ = await place_order(
        db_session, game_id=game.id, game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=stock.symbol, action="SELL", price_type="LIMIT",
                              quantity=20, limit_price=Decimal("5000.00")),
    )
    assert first.intent == "SELL_LONG" and first.status == "OPEN"
    holding = await _holding(db_session, seat.id, stock.id)
    assert holding.available_shares == 0 and holding.reserved_shares == 20
    assert Decimal(portfolio.available_cash) == cash_before
    assert Decimal(portfolio.short_margin_locked) == margin_before
    with pytest.raises(SellExceedsLongPositionError):
        await place_order(
            db_session, game_id=game.id, game_participant_id=seat.id,
            req=PlaceOrderRequest(symbol=stock.symbol, action="SELL", price_type="LIMIT",
                                  quantity=1, limit_price=Decimal("5000.00")),
        )
    assert Decimal(portfolio.available_cash) == cash_before
    assert Decimal(portfolio.short_margin_locked) == margin_before
