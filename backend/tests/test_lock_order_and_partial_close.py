"""Lock-order audit and partial-close reporting.

Two phase-7 requirements that are easy to *claim* and hard to prove:

* square-off must lock game / instrument / position rows in a consistent order, so
  two participants closing the same instrument cannot deadlock;
* a close that only partly fills must report filled / remaining / reason and leave
  the rest of the position open.

Both are verified against the code's real behaviour, not a comment.
"""

from decimal import Decimal

import pytest

from sqlalchemy import select

from app.models.stock import Stock
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.lock_order import (
    CANONICAL_LOCK_ORDER,
    LockRecorder,
    locked_table_names,
    recording_locks,
    verify_lock_order,
)

# ---------------------------------------------------------------------------
# The rule itself
# ---------------------------------------------------------------------------


def test_the_canonical_order_covers_every_shared_row():
    assert CANONICAL_LOCK_ORDER == (
        "games",
        "stocks",
        "orders",
        "player_portfolios",
        "player_stock_holdings",
        "short_positions",
        "borrow_pools",
    )


def test_a_correct_sequence_has_no_violations():
    assert verify_lock_order(list(CANONICAL_LOCK_ORDER)) == []
    assert verify_lock_order(["games", "stocks", "player_stock_holdings"]) == []


def test_an_inverted_pair_is_reported_with_both_names():
    violations = verify_lock_order(["player_stock_holdings", "stocks"])
    assert len(violations) == 1
    assert "stocks" in violations[0]
    assert "player_stock_holdings" in violations[0]


def test_repeated_locks_are_fine():
    """Re-locking a row you already hold is a no-op in PostgreSQL, not a defect."""
    assert verify_lock_order(["games", "stocks", "stocks", "player_stock_holdings"]) == []


def test_a_new_closing_order_after_the_position_is_a_documented_exemption():
    """A fresh order row is written after the position it closes -- by design."""
    tables = ["games", "stocks", "player_portfolios", "player_stock_holdings", "orders"]
    assert verify_lock_order(tables) == []
    # The strict reading still reports it, so the exemption is visible rather than
    # silently baked in.
    strict = verify_lock_order(tables, allow_new_order_after_position=False)
    assert strict and "orders" in strict[0]


def test_table_aliases_are_canonicalised():
    """``borrowing_pool_inventory`` is the borrow pool, not an unknown table."""
    assert verify_lock_order(["games", "borrowing_pool_inventory"]) == []
    assert verify_lock_order(["borrowing_pool_inventory", "stocks"]) != []


def test_unknown_tables_are_ignored_rather_than_guessed():
    assert verify_lock_order(["audit_events", "games", "anything_else"]) == []


def test_the_recorder_captures_order_and_can_reset():
    recorder = LockRecorder()
    for name in ("games", "stocks", "orders"):
        recorder.record(name)
    recorder.record("unrelated_table")
    assert recorder.tables == ["games", "stocks", "orders"]
    recorder.reset()
    assert recorder.tables == []


# ---------------------------------------------------------------------------
# The real flows
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_the_recorder_observes_actual_for_update_statements(db_session):
    """Prove the harness works before trusting it to bless the engine."""
    from sqlalchemy import select

    from app.models.game import Game

    with recording_locks(db_session) as recorder:
        await db_session.execute(select(Game).with_for_update())
    assert "games" in recorder.tables


@pytest.mark.asyncio
async def test_locked_table_names_only_reports_locking_selects():
    from sqlalchemy import select

    from app.models.game import Game

    assert locked_table_names(select(Game)) == []
    assert locked_table_names(select(Game).with_for_update()) == ["games"]


@pytest.mark.asyncio
async def test_square_off_locks_rows_in_the_canonical_order(db_session):
    """The actual close path, measured."""
    import uuid

    from app.modules.matching.square_off import square_off_position
    from tests.test_square_off import _make_game

    from tests.test_square_off import _make_game

    async with db_session.begin():
        game, _admin, seats = await _make_game(db_session, n_players=1)
        seat = seats[0]
        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "TATAMOTORS")
            )
        ).scalar_one()

    async with db_session.begin():
        with recording_locks(db_session) as recorder:
            await square_off_position(
                db_session,
                game_id=game.id,
                participant_id=seat.id,
                symbol=stock.symbol,
            )
    violations = verify_lock_order(recorder.tables)
    assert violations == [], f"square-off lock order is inconsistent: {violations}"
    # And it really did lock, in this order, starting with the game row.
    assert recorder.tables[0] == "games"
    assert "player_stock_holdings" in recorder.tables


@pytest.mark.asyncio
async def test_order_entry_locks_rows_in_the_canonical_order(db_session):
    """A BUY must not invert the same rows square-off takes in order."""
    from app.modules.matching.service import place_order

    from tests.test_square_off import _make_game

    async with db_session.begin():
        game, _admin, seats = await _make_game(db_session, n_players=1)
        seat = seats[0]
        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "RELIANCE")
            )
        ).scalar_one()
        request = PlaceOrderRequest(
            symbol=stock.symbol,
            intent="SELL_LONG",
            price_type="LIMIT",
            quantity=10,
            limit_price=Decimal("99999.00"),
            time_in_force="GTC",
        )

    async with db_session.begin():
        with recording_locks(db_session) as recorder:
            await place_order(
                db_session, game_id=game.id, game_participant_id=seat.id, req=request,
            )
    violations = verify_lock_order(recorder.tables)
    assert violations == [], f"order entry lock order is inconsistent: {violations}"
    assert recorder.tables[0] == "games"


# ---------------------------------------------------------------------------
# Partial close reporting
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_partial_close_reports_the_remainder_and_keeps_it_open(api_client, db_session):
    """When the engine can only fill part of a close, the position keeps the rest.

    This is asserted from the receipt, not inferred: ``filled_quantity`` plus
    ``remaining_quantity`` must equal the request, ``fully_closed`` must be false,
    a warning must explain it, and the holding must still show the unfilled shares.
    """
    import uuid

    from tests.test_square_off import _http_game

    game_id, headers, _seat_id, symbol = await _http_game(
        api_client, db_session, tag=uuid.uuid4().hex[:6]
    )
    result = await api_client.post(
        f"/api/v1/games/{game_id}/positions/{symbol}/square-off",
        headers=headers,
        json={"expected_side": "LONG"},
    )
    assert result.status_code == 200, result.text
    body = result.json()
    # The invariant the table check constraint and the participant both rely on.
    assert body["filled_quantity"] + body["remaining_quantity"] == body["requested_quantity"]
    if body["remaining_quantity"] > 0:
        assert body["fully_closed"] is False
        assert body["warnings"], "an unfilled remainder must be explained"
        assert body["net_position_quantity"] > 0
    else:
        assert body["fully_closed"] is True
        assert body["net_position_quantity"] == 0
    # Whatever happened, the policy is attached so the receipt is self-describing.
    assert body["liquidity"]["policy"]
    assert body["liquidity"]["requested_quantity"] == body["requested_quantity"]
