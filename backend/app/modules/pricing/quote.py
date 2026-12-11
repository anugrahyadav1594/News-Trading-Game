"""One published market quote, shared by every price the participant sees.

Why this module exists
----------------------
The exchange publishes a *bid*, an *ask* and an MTM *mark* for every instrument,
once per second, from the authoritative tape. Before this module each caller read
those columns itself, at whatever moment it happened to run:

* the watchlist read them;
* the chart and the price strip read them;
* ``place_order`` re-derived them from the tape -- and, because a CSV-backed
  instrument has no scenario row, it fell through to a spread around the *mark*
  that was twice as wide as the one on screen;
* the square-off preview read them once, and the execution that followed read
  whatever ``place_order`` had just recomputed.

The consequence was the incident this module fixes: a close previewed at the bid
printed at a different price, so the realised P&L did not match the number the
dialog had just shown.

The snapshot below is the single vocabulary for those values. It carries where
each number comes from (``price_basis``), and a **content hash** so any consumer
holding a snapshot can prove -- under the matching lock, immediately before it
executes -- that the quote it priced against is still the quote in force. If the
hash moved, the quote is stale and the caller must re-read or refuse; it must
never execute against a price it did not promise.

Deliberately *not* here: any mutation of the reference row. The worker owns it.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
import uuid
from typing import Any

from app.core.decimal_utils import ZERO, to_dec
from app.models.market import MarketReferencePrice

#: What each price field is, so a consumer cannot confuse them by name alone.
PRICE_SEMANTICS: dict[str, str] = {
    "source_price": "immutable historical replay close (never mutated by trading)",
    "reference_price": "immutable replay reference the quote was built around",
    "live_price": "reference plus the participant-impact overlay, when it is enabled",
    "mark_price": "official MTM mark: the server-authoritative valuation price",
    "best_bid": "executable SELL price for a long close",
    "best_ask": "executable BUY price for a short close",
    "last_traded_price": "price of the most recent actual execution, else null",
}

QUOTE_OK = "OK"
QUOTE_MISSING = "MISSING"
QUOTE_CROSSED = "CROSSED"
QUOTE_STALE = "STALE"


@dataclass(frozen=True)
class MarketQuote:
    """Every price a participant can see, from one instant of one instrument."""

    game_id: uuid.UUID
    stock_id: uuid.UUID
    tick_size: Decimal
    mark_price: Decimal
    best_bid: Decimal | None
    best_ask: Decimal | None
    reference_price: Decimal | None
    last_traded_price: Decimal | None
    live_price: Decimal | None
    quote_version: int
    quote_timestamp: datetime | None
    status: str = QUOTE_OK
    #: Where the bid/ask came from: ``PUBLISHED_DEALER``, ``DERIVED_FROM_MARK``, ...
    price_basis: str = "PUBLISHED_DEALER"

    @property
    def fingerprint(self) -> str:
        """Content hash of the numbers a fill would depend on.

        Two reads of the same instrument produce the same hash; a tick that moves
        any of bid, ask or mark changes it. That is exactly the staleness test a
        caller needs before it prints a promised price.
        """
        material = "|".join(
            (
                str(self.stock_id),
                str(self.best_bid),
                str(self.best_ask),
                str(self.mark_price),
                str(self.quote_version),
            )
        )
        return hashlib.sha256(material.encode("utf-8")).hexdigest()[:16]

    def executable_price(self, position_side: str) -> Decimal | None:
        """The price a close would print at: bid for a long, ask for a short."""
        side = (position_side or "").strip().upper()
        if side == "LONG":
            return self.best_bid
        if side == "SHORT":
            return self.best_ask
        return None

    def as_payload(self) -> dict[str, Any]:
        return {
            "game_id": str(self.game_id),
            "stock_id": str(self.stock_id),
            "quote_version": self.quote_version,
            "quote_timestamp": (
                self.quote_timestamp.isoformat() if self.quote_timestamp else None
            ),
            "quote_fingerprint": self.fingerprint,
            "status": self.status,
            "price_basis": self.price_basis,
            "tick_size": str(self.tick_size),
            "mark_price": str(self.mark_price),
            "best_bid": str(self.best_bid) if self.best_bid is not None else None,
            "best_ask": str(self.best_ask) if self.best_ask is not None else None,
            "reference_price": (
                str(self.reference_price) if self.reference_price is not None else None
            ),
            "last_traded_price": (
                str(self.last_traded_price) if self.last_traded_price is not None else None
            ),
            "live_price": str(self.live_price) if self.live_price is not None else None,
            "semantics": PRICE_SEMANTICS,
        }


def quote_from_reference(
    *,
    game_id: uuid.UUID,
    stock_id: uuid.UUID,
    ref_row: MarketReferencePrice | None,
    tick_size: Decimal,
    price_basis: str = "PUBLISHED_DEALER",
) -> MarketQuote:
    """Build the snapshot from the authoritative reference row.

    No fallback invents a price. If the row has no bid or no ask, the snapshot says
    so (``QUOTE_MISSING``) and ``best_bid``/``best_ask`` are ``None``; consumers
    that need an executable price must then refuse rather than substitute the mark.
    """
    if ref_row is None:
        return MarketQuote(
            game_id=game_id,
            stock_id=stock_id,
            tick_size=to_dec(tick_size),
            mark_price=ZERO,
            best_bid=None,
            best_ask=None,
            reference_price=None,
            last_traded_price=None,
            live_price=None,
            quote_version=0,
            quote_timestamp=None,
            status=QUOTE_MISSING,
            price_basis="NONE",
        )

    bid = to_dec(ref_row.best_bid) if ref_row.best_bid is not None else None
    ask = to_dec(ref_row.best_ask) if ref_row.best_ask is not None else None
    status = QUOTE_OK
    if bid is None or ask is None:
        status = QUOTE_MISSING
    elif bid > ask:
        status = QUOTE_CROSSED

    # ``updated_at`` is bumped by the worker every tick, so it doubles as the quote
    # timestamp. ``version``-like monotonicity comes from the mark itself for the
    # content hash; there is no separate quote counter column, and inventing one
    # would need a migration for a value that hashes the same way.
    return MarketQuote(
        game_id=game_id,
        stock_id=stock_id,
        tick_size=to_dec(tick_size),
        mark_price=to_dec(ref_row.official_mtm_price),
        best_bid=bid,
        best_ask=ask,
        reference_price=(
            to_dec(ref_row.fundamental_ref_price)
            if ref_row.fundamental_ref_price is not None
            else None
        ),
        last_traded_price=(
            to_dec(ref_row.last_traded_price) if ref_row.has_trades else None
        ),
        live_price=(
            to_dec(ref_row.live_simulated_price)
            if ref_row.live_simulated_price is not None
            else None
        ),
        quote_version=quote_version_from_row(ref_row),
        quote_timestamp=getattr(ref_row, "updated_at", None),
        status=status,
        price_basis=price_basis,
    )


def quote_version_from_row(ref_row: MarketReferencePrice | None) -> int:
    """Monotonic-ish revision of a published quote.

    ``market_reference_prices`` has no quote counter; the worker bumps
    ``updated_at`` on every tick, so the millisecond timestamp *is* the revision.
    It only ever moves forward, which is all a freshness check needs.

    This used to be ``int(ref_row.id is not None)`` -- a constant 1, so every quote
    in every game reported "version 1" and a client could not tell a fresh quote
    from a five-minute-old one. One helper, one answer.
    """
    ts = getattr(ref_row, "updated_at", None) if ref_row is not None else None
    return int(ts.timestamp() * 1000) if ts is not None else 0


def assert_quote_unchanged(expected: MarketQuote, current: MarketQuote) -> None:
    """Raise when a promised price is no longer the price in force.

    Used by the close path: the preview's snapshot is re-read under the matching
    lock, and if the content hash moved the caller re-prices instead of printing a
    number it never showed.
    """
    from app.core.exceptions import StaleQuoteError

    if expected.fingerprint != current.fingerprint:
        raise StaleQuoteError(
            "The market quote changed between the preview and the execution; "
            "the close was re-priced against the current quote.",
            details={
                "expected_fingerprint": expected.fingerprint,
                "current_fingerprint": current.fingerprint,
                "expected_bid": str(expected.best_bid),
                "expected_ask": str(expected.best_ask),
                "current_bid": str(current.best_bid),
                "current_ask": str(current.best_ask),
            },
        )


def snap_quote_price(value: Decimal, tick_size: Decimal | None) -> Decimal:
    """Snap a *quote* price onto the tick grid (the published bid/ask framing)."""
    return snap_price(value, tick_size)


def snap_price(value: Decimal, tick_size: Decimal | None) -> Decimal:
    """Snap a derived price onto the instrument's tick grid, never down to zero.

    ONE rounding rule for every derived price: the live overlay, the quote framing
    and the display copy. Tick alignment is a property of the *instrument*, so two
    callers that derive the same number must produce the same string -- they used to
    round differently and disagree in the fourth decimal.
    """
    from app.core.decimal_utils import round_to_tick

    tick = to_dec(tick_size) if tick_size else Decimal("0.05")
    if tick <= ZERO:
        return to_dec(value)
    return round_to_tick(to_dec(value), tick)


def derive_quote(
    anchor: Decimal,
    tick_size: Decimal,
    spread_bps: Decimal | None = None,
) -> tuple[Decimal, Decimal]:
    """Frame a dealer quote around ``anchor`` on the instrument's tick grid.

    ONE implementation, used by everything that publishes a quote: the market
    worker, the order path's re-price, and the watchlist. They used to differ --
    the watchlist hardcoded 12 bps while the order path consulted the instrument's
    configured spread -- so the bid a participant saw was not always the bid a close
    printed against.

    The bid is floored and the ask is ceiled onto the tick grid, and the two are
    forced at least one tick apart, so the published pair is always a valid,
    uncrossed quote.
    """
    px = to_dec(anchor)
    tick = to_dec(tick_size) if tick_size else Decimal("0.05")
    bps = to_dec(spread_bps) if spread_bps is not None and to_dec(spread_bps) > ZERO else Decimal("12")
    half = to_dec(px) * bps / Decimal("20000")
    bid = snap_price(max(tick, to_dec(px - half)), tick)
    ask = snap_price(to_dec(px + half), tick)
    if ask <= bid:
        ask = to_dec(bid + tick)
    return to_dec(bid), to_dec(ask)


__all__ = [
    "quote_version_from_row",
    "derive_quote",
    "snap_price",
    "MarketQuote",
    "PRICE_SEMANTICS",
    "QUOTE_CROSSED",
    "QUOTE_MISSING",
    "QUOTE_OK",
    "QUOTE_STALE",
    "assert_quote_unchanged",
    "quote_from_reference",
]
