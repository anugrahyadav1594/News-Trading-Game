"""The pure half of the position model: which book a square-off closes.

These are the rules the acceptance suite exercises end-to-end
(`test_independent_positions.py`); here they are pinned individually, because this
is where the old implementation went wrong: it computed `net = long - short` and
then guessed.
"""
from __future__ import annotations

import uuid

import pytest

from app.core.exceptions import OrderValidationError
from app.modules.matching.square_off import position_id_for, resolve_position_side

GAME = uuid.UUID("11111111-1111-1111-1111-111111111111")
STOCK = uuid.UUID("22222222-2222-2222-2222-222222222222")


def test_position_id_distinguishes_the_two_sides_of_one_stock():
    long_id = position_id_for(GAME, STOCK, "LONG")
    short_id = position_id_for(GAME, STOCK, "SHORT")
    assert long_id != short_id
    assert long_id.endswith(":LONG") and short_id.endswith(":SHORT")
    # Stable across calls and processes: it is derived, never stored state.
    assert position_id_for(GAME, STOCK, "long") == long_id


def test_one_open_side_needs_no_hint():
    assert resolve_position_side(symbol="X", long_qty=100, short_qty=0) == "LONG"
    assert resolve_position_side(symbol="X", long_qty=0, short_qty=40) == "SHORT"


def test_both_sides_open_requires_an_explicit_choice():
    with pytest.raises(OrderValidationError) as exc:
        resolve_position_side(symbol="X", long_qty=100, short_qty=40)
    message = str(exc.value)
    assert "both" in message.lower()
    # It must *ask*, and it must not silently pick one.
    assert "LONG" in message and "SHORT" in message


def test_both_sides_open_with_a_side_is_unambiguous():
    assert resolve_position_side(symbol="X", long_qty=100, short_qty=40, position_side="LONG") == "LONG"
    assert resolve_position_side(symbol="X", long_qty=100, short_qty=40, position_side="SHORT") == "SHORT"
    # Case and whitespace are tolerated; the legacy field name still works.
    assert resolve_position_side(symbol="X", long_qty=1, short_qty=1, expected_side=" short ") == "SHORT"


def test_a_position_id_says_which_book_and_is_never_ignored():
    assert (
        resolve_position_side(
            symbol="X", long_qty=100, short_qty=40, position_id=position_id_for(GAME, STOCK, "SHORT")
        )
        == "SHORT"
    )
    # A position id that contradicts an explicit side is a client bug, not a tie
    # to break silently.
    with pytest.raises(OrderValidationError) as exc:
        resolve_position_side(
            symbol="X",
            long_qty=100,
            short_qty=40,
            position_id=position_id_for(GAME, STOCK, "SHORT"),
            position_side="LONG",
        )
    assert "position_id" in str(exc.value)


def test_asking_for_the_side_that_is_not_open_is_rejected_with_the_real_one():
    with pytest.raises(OrderValidationError) as exc:
        resolve_position_side(symbol="X", long_qty=100, short_qty=0, position_side="SHORT")
    message = str(exc.value)
    assert "no open SHORT" in message
    assert "LONG" in message  # tells the caller what actually exists


def test_nothing_open_is_rejected():
    with pytest.raises(OrderValidationError) as exc:
        resolve_position_side(symbol="X", long_qty=0, short_qty=0)
    assert "no open" in str(exc.value).lower()


def test_an_unknown_side_string_is_rejected():
    with pytest.raises(OrderValidationError):
        resolve_position_side(symbol="X", long_qty=10, short_qty=0, position_side="FLAT")


def test_net_offset_no_longer_blocks_a_close():
    """The reported symptom: long 100 / short 100 used to be refused as 'no net'."""
    # Netting would give 0 and raise "positions offset"; the explicit side closes
    # the requested book instead.
    assert resolve_position_side(symbol="X", long_qty=100, short_qty=100, position_side="LONG") == "LONG"
    assert resolve_position_side(symbol="X", long_qty=100, short_qty=100, position_side="SHORT") == "SHORT"
