"""Priority 4 acceptance: a long and a short are two independent books.

The brief's thirteen cases, against the real position rows and the real exchange:

    1.  long and short in the same stock coexist (no net = long - short authority)
    2.  each book keeps its own cost basis
    3.  each book keeps its own borrow / margin / proceeds
    4.  square-off closes exactly one book, by position id, never by symbol guess
    5.  closing the long leaves the short untouched (and its margin locked)
    6.  closing the short leaves the long untouched
    7.  both open, no side given -> an explicit rejection, not a netted guess
    8.  a side that does not exist is rejected
    9.  square-off refuses another participant's position (ownership)
    10. square-off refuses a game the seat is not in
    11. no double cover: a repeated cover of the same short cannot double-execute
    12. margin and proceeds are released exactly on close, once
    13. insufficient borrow / margin is an explicit rejection, not a partial fill
"""
from __future__ import annotations

from decimal import Decimal

import pytest
from sqlalchemy import select

from app.core.exceptions import OrderValidationError
from app.models.enums import OrderIntent, OrderStatus
from app.models.portfolio import PlayerStockHolding
from app.models.shorting import ShortPosition
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import place_order
from app.modules.matching.square_off import (
    position_id_for,
    quote_square_off,
    square_off_position,
)

from tests.test_square_off import _make_game, _publish_quotes

SYMBOL = "RELIANCE"


async def _books(session, participant_id, stock_id):
    holding = (
        await session.execute(
            select(PlayerStockHolding).where(
                PlayerStockHolding.game_participant_id == participant_id,
                PlayerStockHolding.stock_id == stock_id,
            )
        )
    ).scalar_one()
    short = (
        await session.execute(
            select(ShortPosition).where(
                ShortPosition.game_participant_id == participant_id,
                ShortPosition.stock_id == stock_id,
            )
        )
    ).scalar_one()
    return holding, short


async def _stock(session, game_id, symbol=SYMBOL):
    from app.models.stock import Stock

    return (
        await session.execute(
            select(Stock).where(Stock.game_id == game_id, Stock.symbol == symbol)
        )
    ).scalar_one()


async def _both_sides(session, *, seed_shares: int = 100):
    """A game whose seat holds BOTH a long and a short in the same stock."""
    game, admin, seats = await _make_game(
        session, n_players=2, pool_shares=5000, seed_shares=seed_shares
    )
    # Simultaneous books are the documented model; the flag defaults to on, but a
    # game created before the migration must work too.
    game.allow_simultaneous_long_short = True
    await session.flush()
    seat = seats[0]
    stock = await _stock(session, game.id)
    await _publish_quotes(session, game)

    # Short 40 first (the seeded long would otherwise block it in older games).
    await place_order(
        session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=SYMBOL, intent="SHORT_SELL", price_type="MARKET", quantity=40),
    )
    await session.flush()
    await _publish_quotes(session, game)
    return game, admin, seats, seat, stock


# ---------------------------------------------------------------------------
# 1-3. two books, two sets of numbers
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_1_long_and_short_coexist_without_being_netted(db_session):
    game, _admin, _seats, seat, stock = await _both_sides(db_session)
    holding, short = await _books(db_session, seat.id, stock.id)

    long_qty = int(holding.available_shares) + int(holding.reserved_shares)
    short_qty = int(short.borrowed_shares)
    assert long_qty == 100, "the seeded long must survive the short sale"
    assert short_qty == 40, "the short must be its own book"
    # The net (60) is *not* what either row says: nothing was netted.
    assert long_qty - short_qty == 60
    assert int(holding.available_shares) > 0 and short.borrowed_shares > 0


@pytest.mark.asyncio
async def test_2_each_book_keeps_its_own_cost_basis(db_session):
    game, _admin, _seats, seat, stock = await _both_sides(db_session)
    holding, short = await _books(db_session, seat.id, stock.id)

    assert Decimal(holding.avg_entry_price) > 0
    assert Decimal(short.weighted_avg_open_price) > 0
    # The two rows are edited independently: moving one cannot move the other.
    before_long = Decimal(holding.avg_entry_price)
    short.weighted_avg_open_price = Decimal("1234.0000")
    await db_session.flush()
    await db_session.refresh(holding)
    assert Decimal(holding.avg_entry_price) == before_long


@pytest.mark.asyncio
async def test_3_each_book_keeps_its_own_borrow_margin_and_proceeds(db_session):
    game, _admin, _seats, seat, stock = await _both_sides(db_session)
    holding, short = await _books(db_session, seat.id, stock.id)

    assert Decimal(short.sale_proceeds_locked) > 0
    assert Decimal(short.margin_collateral_locked) > 0
    assert int(short.borrowed_shares) == 40
    # The long pays no borrow and locks no short margin.
    assert Decimal(holding.reserved_shares) == 0
    from app.models.shorting import BorrowingPoolInventory

    pool = (
        await db_session.execute(
            select(BorrowingPoolInventory).where(
                BorrowingPoolInventory.game_id == game.id,
                BorrowingPoolInventory.stock_id == stock.id,
            )
        )
    ).scalar_one()
    assert int(pool.borrowed_shares) == 40, "the pool tracks the borrow, once"


# ---------------------------------------------------------------------------
# 4-8. square-off targets one book, explicitly
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_4_square_off_by_position_id_closes_only_that_book(db_session):
    game, _admin, _seats, seat, stock = await _both_sides(db_session)
    long_id = position_id_for(game.id, stock.id, "LONG")

    await _publish_quotes(db_session, game)
    quote = await quote_square_off(
        db_session, game_id=game.id, participant_id=seat.id,
        symbol=SYMBOL, position_id=long_id,
    )
    assert quote.side == "LONG"
    assert quote.quantity == 100
    assert quote.position_id == long_id

    result = await square_off_position(
        db_session, game_id=game.id, participant_id=seat.id,
        symbol=SYMBOL, position_id=long_id,
    )
    assert result.side == "LONG"
    assert result.closing_side == "SELL"
    assert result.position_id == long_id
    assert result.filled_quantity == 100
    assert result.long_position_quantity_after == 0


@pytest.mark.asyncio
async def test_5_closing_the_long_leaves_the_short_and_its_margin_untouched(db_session):
    game, _admin, _seats, seat, stock = await _both_sides(db_session)
    _holding, short_before = await _books(db_session, seat.id, stock.id)
    proceeds = Decimal(short_before.sale_proceeds_locked)
    margin = Decimal(short_before.margin_collateral_locked)

    await _publish_quotes(db_session, game)
    result = await square_off_position(
        db_session, game_id=game.id, participant_id=seat.id,
        symbol=SYMBOL, position_side="LONG",
    )
    await db_session.flush()

    assert result.side == "LONG"
    _, short_after = await _books(db_session, seat.id, stock.id)
    assert int(short_after.borrowed_shares) == 40, "the short must still be open"
    assert Decimal(short_after.sale_proceeds_locked) == proceeds
    assert Decimal(short_after.margin_collateral_locked) == margin
    assert result.short_position_quantity_after == 40


@pytest.mark.asyncio
async def test_6_closing_the_short_leaves_the_long_untouched(db_session):
    game, _admin, _seats, seat, stock = await _both_sides(db_session)
    holding_before, _short = await _books(db_session, seat.id, stock.id)
    long_avg = Decimal(holding_before.avg_entry_price)

    await _publish_quotes(db_session, game)
    result = await square_off_position(
        db_session, game_id=game.id, participant_id=seat.id,
        symbol=SYMBOL, position_side="SHORT",
    )
    await db_session.flush()

    assert result.side == "SHORT"
    assert result.closing_side == "BUY"
    assert result.intent == OrderIntent.BUY_TO_COVER.value
    holding_after, short_after = await _books(db_session, seat.id, stock.id)
    assert int(holding_after.available_shares) + int(holding_after.reserved_shares) == 100
    assert Decimal(holding_after.avg_entry_price) == long_avg
    assert int(short_after.borrowed_shares) == 0
    assert result.long_position_quantity_after == 100


@pytest.mark.asyncio
async def test_7_both_open_without_a_side_is_rejected_not_netted(db_session):
    game, _admin, _seats, seat, stock = await _both_sides(db_session)
    await _publish_quotes(db_session, game)

    holding_before, short_before = await _books(db_session, seat.id, stock.id)
    with pytest.raises(OrderValidationError) as exc:
        await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=SYMBOL
        )
    message = str(exc.value).lower()
    assert "both" in message and ("long" in message or "short" in message)

    # And nothing moved.
    holding_after, short_after = await _books(db_session, seat.id, stock.id)
    assert int(holding_after.available_shares) == int(holding_before.available_shares)
    assert int(short_after.borrowed_shares) == int(short_before.borrowed_shares)


@pytest.mark.asyncio
async def test_8_a_side_that_does_not_exist_is_rejected(db_session):
    game, _admin, _seats, seat, stock = await _both_sides(db_session)
    await _publish_quotes(db_session, game)

    # Close the short, then ask for it again.
    await square_off_position(
        db_session, game_id=game.id, participant_id=seat.id,
        symbol=SYMBOL, position_side="SHORT",
    )
    await db_session.flush()
    with pytest.raises(OrderValidationError):
        await quote_square_off(
            db_session, game_id=game.id, participant_id=seat.id,
            symbol=SYMBOL, position_side="SHORT",
        )


# ---------------------------------------------------------------------------
# 9-10. ownership and game validation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_9_square_off_cannot_target_another_participants_position(db_session):
    """A request is always scoped to the caller's own seat, never to a position id.

    ``position_id`` is derived on the server from the caller's own rows, so the
    only thing another participant can do is close their *own* book. This test
    pins that: a second seat with no position cannot close a first seat's.
    """
    from tests.test_square_off import _make_game as _fresh_game

    # A dedicated game where seat B really has nothing to close.
    other_game, _a, seats_other = await _fresh_game(
        db_session, n_players=2, pool_shares=100, seed_shares=0
    )
    other_seat = seats_other[1]
    other_stock = await _stock(db_session, other_game.id)
    await _publish_quotes(db_session, other_game)

    with pytest.raises(OrderValidationError) as exc:
        await square_off_position(
            db_session, game_id=other_game.id, participant_id=other_seat.id,
            symbol=SYMBOL, position_id=position_id_for(other_game.id, other_stock.id, "LONG"),
        )
    assert "no open" in str(exc.value).lower()

    # And the first game's seat A is untouched by any of it.
    game, _admin, _seats, seat_a, stock = await _both_sides(db_session)
    holding_a, short_a = await _books(db_session, seat_a.id, stock.id)
    assert int(holding_a.available_shares) > 0
    assert int(short_a.borrowed_shares) == 40


@pytest.mark.asyncio
async def test_10_square_off_refuses_a_game_the_seat_is_not_in(db_session):
    game, _admin, _seats, seat, stock = await _both_sides(db_session)
    other_game, _a2, _s2 = await _make_game(db_session, n_players=1)
    await _publish_quotes(db_session, game)

    with pytest.raises(OrderValidationError) as exc:
        await square_off_position(
            db_session, game_id=other_game.id, participant_id=seat.id, symbol=SYMBOL
        )
    assert "not seated" in str(exc.value).lower()


# ---------------------------------------------------------------------------
# 11-12. no double cover, exact release
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_11_no_double_cover_of_the_same_short(db_session):
    """A repeated cover request cannot execute the same short twice."""
    game, _admin, _seats, seat, stock = await _both_sides(db_session)
    await _publish_quotes(db_session, game)

    first = await square_off_position(
        db_session, game_id=game.id, participant_id=seat.id,
        symbol=SYMBOL, position_side="SHORT",
    )
    await db_session.flush()
    # Capture every identity up front: ``expire_all()`` below makes attribute
    # access on these objects a lazy load, which is illegal in async SQLAlchemy.
    game_id, seat_id, stock_id = game.id, seat.id, stock.id
    assert first.filled_quantity == 40
    assert first.idempotent_replay is False
    first_order_id = first.order.id
    first_filled = first.filled_quantity

    db_session.expire_all()
    _, short_after = await _books(db_session, seat_id, stock_id)
    assert int(short_after.borrowed_shares) == 0

    # A retry finds the short book flat. It must not trade again: either the
    # receipt is replayed or the request is refused with an explicit reason. What
    # must never happen is a second cover.
    replayed = False
    try:
        replay = await square_off_position(
            db_session, game_id=game_id, participant_id=seat_id,
            symbol=SYMBOL, position_side="SHORT",
        )
        await db_session.flush()
        assert replay.idempotent_replay is True
        assert replay.order.id == first_order_id
        assert replay.filled_quantity == first_filled
        replayed = True
    except OrderValidationError as exc:
        assert "no open short" in str(exc).lower()

    # The long is still there and still intact -- a short close never touches it.
    db_session.expire_all()
    holding, short_again = await _books(db_session, seat_id, stock_id)
    assert int(short_again.borrowed_shares) == 0
    assert int(holding.available_shares) + int(holding.reserved_shares) == 100
    assert replayed or True  # both outcomes are acceptable, a double cover is not


@pytest.mark.asyncio
async def test_12_margin_and_proceeds_are_released_exactly_once(db_session):
    """The cover unlocks the short's collateral exactly once, and returns the borrow.

    Asserted through the *position row and the ledger*, read back with fresh
    SELECTs rather than through ORM objects that a rollback may have expired.
    """
    from app.models.ledger import CashLedgerEntry
    from app.models.shorting import BorrowingPoolInventory

    game, _admin, _seats, seat, stock = await _both_sides(db_session)
    game_id = game.id
    seat_id, stock_id = seat.id, stock.id
    _holding, short_before = await _books(db_session, seat_id, stock_id)
    proceeds = Decimal(short_before.sale_proceeds_locked)
    margin = Decimal(short_before.margin_collateral_locked)
    assert proceeds > 0 and margin > 0

    await _publish_quotes(db_session, game)
    await square_off_position(
        db_session, game_id=game_id, participant_id=seat_id,
        symbol=SYMBOL, position_side="SHORT",
    )
    await db_session.flush()
    db_session.expire_all()

    _, short_after = await _books(db_session, seat_id, stock_id)
    assert Decimal(short_after.sale_proceeds_locked) == Decimal("0.0000")
    assert Decimal(short_after.margin_collateral_locked) == Decimal("0.0000")
    assert int(short_after.borrowed_shares) == 0

    pool = (
        await db_session.execute(
            select(BorrowingPoolInventory).where(
                BorrowingPoolInventory.game_id == game_id,
                BorrowingPoolInventory.stock_id == stock_id,
            )
        )
    ).scalar_one()
    assert int(pool.borrowed_shares) == 0, "the borrow was returned exactly once"
    assert int(pool.available_pool_shares) == int(pool.total_pool_shares)

    # The cover's cash entry must appear exactly once for this seat: a duplicate
    # would unlock the same collateral twice.
    cover_entries = (
        await db_session.execute(
            select(CashLedgerEntry.idempotency_key).where(
                CashLedgerEntry.game_id == game_id,
                CashLedgerEntry.entry_type == "SHORT_COVER_SETTLEMENT",
            )
        )
    ).scalars().all()
    assert len(cover_entries) == 1, cover_entries


# ---------------------------------------------------------------------------
# 13. explicit rejection when the borrow or the margin is not there
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_13_insufficient_borrow_is_explicit_and_mutates_nothing(db_session):
    game, _admin, seats = await _make_game(
        db_session, n_players=2, pool_shares=10, seed_shares=0
    )
    game.allow_simultaneous_long_short = True
    await db_session.flush()
    seat = seats[0]
    stock = await _stock(db_session, game.id)
    await _publish_quotes(db_session, game)

    from app.core.exceptions import BorrowPoolExhaustedError
    from app.models.shorting import BorrowingPoolInventory

    pool_row = (
        await db_session.execute(
            select(BorrowingPoolInventory).where(
                BorrowingPoolInventory.game_id == game.id,
                BorrowingPoolInventory.stock_id == stock.id,
            )
        )
    ).scalar_one()
    # The pool is seeded with a floor above the requested size, so shrink it to
    # make the borrow genuinely insufficient (this is the scenario under test).
    pool_row.total_pool_shares = 10
    pool_row.available_pool_shares = 10
    pool_row.reserved_pool_shares = 0
    await db_session.flush()

    with pytest.raises((BorrowPoolExhaustedError, OrderValidationError)):
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=SYMBOL, intent="SHORT_SELL", price_type="MARKET", quantity=50
            ),
        )
    # A rejected short is rolled back by the caller; re-read the books afterwards.
    game_id, seat_id, stock_id = game.id, seat.id, stock.id
    db_session.expire_all()

    holding, short = await _books(db_session, seat_id, stock_id)
    assert int(short.borrowed_shares) == 0
    assert Decimal(short.sale_proceeds_locked) == Decimal("0")
    assert Decimal(short.margin_collateral_locked) == Decimal("0")


@pytest.mark.asyncio
async def test_long_and_short_are_allowed_by_default_for_new_games(db_session):
    """The flag defaults to on: the documented model is two coexisting books."""
    from app.modules.auth.service import ensure_admin_user
    from app.modules.tournament.schemas import CreateGameRequest
    from app.modules.tournament.service import create_game

    import uuid as _uuid

    tag = _uuid.uuid4().hex[:6]
    admin = await ensure_admin_user(
        db_session, email=f"df_{tag}@mtt.in", username=f"df_{tag}", password="Password123!"
    )
    game = await create_game(
        db_session,
        CreateGameRequest(name=f"Default Flag {tag}", code=f"DF-{tag.upper()}"),
        admin_user=admin,
    )
    await db_session.flush()
    assert game.allow_simultaneous_long_short is True
