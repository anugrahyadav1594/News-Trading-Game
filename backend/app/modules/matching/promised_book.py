"""Quotes that must not be re-published underneath an order that is about to print.

A closing order is submitted with the price the participant confirmed. Between that
confirmation and the dealer's print, ``place_order`` refreshes the instrument's
quote from the tape. That refresh is correct for a fresh market order -- it prices
the order against the current tape -- but it is wrong for an order that already
carries a promise: it can move the very bid/ask the promise was computed from, and
then the fill either prints at a different price or is rejected as stale.

The publisher can be suspended for the duration of one such submission. The
suspension is process-local and scoped to a ``(game, stock)`` pair, so it cannot
affect any other instrument or any other order. It is always released in a
``finally`` block.

This is deliberately *not* a second price model: it changes nothing about which
price is authoritative. It only stops an order from re-writing the quote it is
about to be filled against -- which is exactly the ordering guarantee the close
path needs.
"""

from __future__ import annotations

from contextlib import contextmanager
import uuid

_suspended: set[tuple[uuid.UUID, uuid.UUID]] = set()


def suspend_quote_publication(game_id: uuid.UUID, stock_id: uuid.UUID) -> None:
    _suspended.add((game_id, stock_id))


def resume_quote_publication(game_id: uuid.UUID, stock_id: uuid.UUID) -> None:
    _suspended.discard((game_id, stock_id))


def quote_publication_suspended(game_id: uuid.UUID, stock_id: uuid.UUID) -> bool:
    return (game_id, stock_id) in _suspended


@contextmanager
def hold_quote(*, game_id: uuid.UUID, stock_id: uuid.UUID):
    """Keep the published quote stable while an order carrying a promise prints."""
    suspend_quote_publication(game_id, stock_id)
    try:
        yield
    finally:
        resume_quote_publication(game_id, stock_id)
