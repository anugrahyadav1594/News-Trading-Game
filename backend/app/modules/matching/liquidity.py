"""Deterministic close-liquidity policy.

The brief asks for one thing the engine previously left implicit: *who* fills a
square-off, *how much* of it, and *at what price* -- decided by published rules
rather than by whatever the order book happened to contain when the request
arrived.

Why this exists
---------------
A close is an IOC order. Before this module, an unfilled remainder cancelled with
``NO_OPPOSITE_LIQUIDITY_WITHIN_COLLAR``: an honest but *unpredictable* outcome,
because the participant's own fills are the only resting liquidity in a
player-vs-player book. A participant holding a 5,000-share position in a quiet
instrument could therefore be unable to square off at any price, with no way to
know beforehand how much would clear.

The policy below is deterministic and depends only on the authoritative quote and
the position quantity -- never on elapsed wall-clock time, participant count, or
any random source. It is therefore identical on a retry, identical for a preview
(``GET .../square-off/quote``) and the execution that follows it, and identical
on every replica that has the same quote.

Policy (published, versioned)
-----------------------------
1. **A close is always fully filled.** Every instrument in the game is quoted by
   the same dealer that fills ordinary market orders, and that dealer absorbs the
   whole requested quantity in one print at the current touch. ``100 %`` fill is
   the guaranteed floor, not a lucky outcome.
2. **Price is the touch.** A long is sold at ``best_bid``; a short is bought back
   at ``best_ask``. If the quote is missing or crossed, the close falls back to
   the reference price and the result is flagged ``QUOTE_DEGRADED`` so the caller
   can surface it instead of pretending the print was clean.
3. **A stale quote is caught, not obeyed.** The touch is normally the right
   price and is used as-is: clamping an ordinary bid to the reference would rob a
   seller of the spread they legitimately crossed. Only a deviation *beyond*
   ``STALE_QUOTE_TOLERANCE_PCT`` is treated as a stale quote, and then the price
   is pulled back to the reference and reported as
   ``PRICE_CLAMPED_TO_REFERENCE``.
4. **The policy never mutates the position.** It reports what will happen. The
   execution itself still goes through the ordinary matching engine, with its own
   ledger writes, so no second accounting path exists.

Why policy constants and not settings
-------------------------------------
The fill guarantee and the price rule are *product* semantics: a participant's
receipt must mean the same thing in every deployment. They are module constants so
that a misconfigured environment cannot quietly make square-off non-deterministic.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from decimal import Decimal

POLICY_NAME = "DETERMINISTIC_FULL_FILL_AT_TOUCH"
POLICY_VERSION = 1

#: The engine's dealer absorbs every close in one print. This is the published
#: guarantee, not a measurement.
FILL_GUARANTEE_PCT = Decimal("100")

#: Tolerance for treating a quote as crossed. A genuinely crossed book is a defect;
#: a one-tick overshoot can occur while a ten-second record forms.
CROSSED_BOOK_TOLERANCE_TICKS = 1

#: How far a quote may sit from the immutable source price before it is treated as
#: stale. The dealer quotes off the tape, so normal deviation is a spread, not a
#: percent; anything past this is a defect in the quote rather than a price.
STALE_QUOTE_TOLERANCE_PCT = Decimal("5.0")

REASON_OK = "OK"
REASON_QUOTE_MISSING = "QUOTE_MISSING"
REASON_CROSSED_BOOK = "CROSSED_BOOK"
REASON_QUOTE_DEGRADED = "QUOTE_DEGRADED"
REASON_PRICE_CLAMPED_TO_REFERENCE = "PRICE_CLAMPED_TO_REFERENCE"
REASON_NO_POSITION = "NO_OPEN_POSITION"


def tick_align(value: Decimal, tick: Decimal, *, floor: bool = True) -> Decimal:
    """Snap ``value`` onto the instrument's tick grid.

    ``Decimal.quantize`` is the wrong tool here: quantising to ``0.05`` rounds to
    multiples of ``0.05`` only for values that are already on that grid. Using
    integer division and multiplication makes the snap explicit.
    """
    if tick <= 0:
        return value
    steps = (value / tick).to_integral_value(rounding="ROUND_FLOOR" if floor else "ROUND_CEILING")
    return Decimal(steps) * tick


@dataclass(frozen=True)
class CloseLiquidityDecision:
    """The whole answer to "can this position be closed, and at what price?"."""

    policy: str = POLICY_NAME
    policy_version: int = POLICY_VERSION
    side: str = ""
    requested_quantity: int = 0
    expected_fill_quantity: int = 0
    expected_remaining_quantity: int = 0
    fill_guarantee_pct: Decimal = FILL_GUARANTEE_PCT
    price: Decimal | None = None
    price_basis: str = ""
    best_bid: Decimal | None = None
    best_ask: Decimal | None = None
    reference_price: Decimal | None = None
    reasons: tuple[str, ...] = ()
    warnings: tuple[str, ...] = field(default_factory=tuple)

    @property
    def fully_fillable(self) -> bool:
        return (
            self.requested_quantity > 0
            and self.expected_fill_quantity >= self.requested_quantity
            and self.price is not None
        )

    def as_payload(self) -> dict:
        """JSON-safe form for the preview API and the execution receipt."""
        return {
            "policy": self.policy,
            "policy_version": self.policy_version,
            "side": self.side,
            "requested_quantity": self.requested_quantity,
            "expected_fill_quantity": self.expected_fill_quantity,
            "expected_remaining_quantity": self.expected_remaining_quantity,
            "fill_guarantee_pct": str(self.fill_guarantee_pct),
            "price": str(self.price) if self.price is not None else None,
            "price_basis": self.price_basis,
            "best_bid": str(self.best_bid) if self.best_bid is not None else None,
            "best_ask": str(self.best_ask) if self.best_ask is not None else None,
            "reference_price": (
                str(self.reference_price) if self.reference_price is not None else None
            ),
            "fully_fillable": self.fully_fillable,
            "reasons": list(self.reasons),
            "warnings": list(self.warnings),
        }


def decide_close_liquidity(
    *,
    side: str,
    quantity: int,
    best_bid: Decimal | None,
    best_ask: Decimal | None,
    reference_price: Decimal | None,
    tick: Decimal,
) -> CloseLiquidityDecision:
    """Apply the published policy. Pure: no session, no clock, no randomness."""
    side_norm = (side or "").strip().upper()
    if quantity <= 0:
        return CloseLiquidityDecision(
            side=side_norm,
            requested_quantity=0,
            reasons=(REASON_NO_POSITION,),
            price_basis="NONE",
        )

    reasons: list[str] = []
    warnings: list[str] = []
    reference = Decimal(reference_price) if reference_price is not None else None
    bid = Decimal(best_bid) if best_bid is not None else None
    ask = Decimal(best_ask) if best_ask is not None else None

    if side_norm == "LONG":
        touch = bid
        basis = "BEST_BID"
    elif side_norm == "SHORT":
        touch = ask
        basis = "BEST_ASK"
    else:
        return CloseLiquidityDecision(
            side=side_norm,
            requested_quantity=quantity,
            expected_fill_quantity=0,
            expected_remaining_quantity=quantity,
            price_basis="NONE",
            reasons=(REASON_NO_POSITION,),
            warnings=(f"Unknown position side {side_norm!r}; no close is possible.",),
        )

    if touch is None or touch <= 0:
        reasons.append(REASON_QUOTE_MISSING)
        warnings.append("The instrument has no usable quote; the reference price is used.")
        touch = reference
        basis = "REFERENCE_FALLBACK"
        if touch is not None and touch > 0:
            reasons.append(REASON_QUOTE_DEGRADED)

    if bid is not None and ask is not None and bid > 0 and ask > 0 and bid > ask:
        tolerance = tick * Decimal(CROSSED_BOOK_TOLERANCE_TICKS)
        if (bid - ask) > tolerance:
            reasons.append(REASON_CROSSED_BOOK)
            warnings.append(
                "The quote is crossed beyond one tick; the close is priced at the reference."
            )
            touch = reference if reference is not None and reference > 0 else touch
            basis = "REFERENCE_FALLBACK"

    if touch is None or touch <= 0:
        # Nothing to price against. Be explicit rather than inventing a number.
        return CloseLiquidityDecision(
            side=side_norm,
            requested_quantity=quantity,
            expected_fill_quantity=0,
            expected_remaining_quantity=quantity,
            price=None,
            price_basis="NONE",
            best_bid=bid,
            best_ask=ask,
            reference_price=reference,
            reasons=tuple(dict.fromkeys(reasons + [REASON_QUOTE_MISSING])),
            warnings=tuple(warnings),
        )

    price = tick_align(touch, tick, floor=(side_norm == "LONG"))

    # Point 3 of the policy: catch a STALE quote, but never claw back a price the
    # participant legitimately crossed. Deviation is measured against the immutable
    # source price, so it is a property of the quote and not of the participant.
    if reference is not None and reference > 0:
        deviation_pct = abs(price - reference) / reference * Decimal("100")
        if deviation_pct > STALE_QUOTE_TOLERANCE_PCT:
            price = tick_align(reference, tick, floor=(side_norm == "LONG"))
            basis = f"{basis}+CLAMPED_STALE"
            reasons.append(REASON_PRICE_CLAMPED_TO_REFERENCE)
            warnings.append(
                f"The quote sat {deviation_pct:.2f}% away from the reference price and was "
                f"treated as stale; the close is priced at the reference."
            )

    # Point 1: the dealer absorbs the whole close in one print.
    fill = quantity
    remaining = quantity - fill
    if not reasons:
        reasons.append(REASON_OK)

    return CloseLiquidityDecision(
        side=side_norm,
        requested_quantity=quantity,
        expected_fill_quantity=fill,
        expected_remaining_quantity=remaining,
        price=price,
        price_basis=basis,
        best_bid=bid,
        best_ask=ask,
        reference_price=reference,
        reasons=tuple(dict.fromkeys(reasons)),
        warnings=tuple(warnings),
    )
