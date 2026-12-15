"""Replay-priced close policy with a fail-closed dealer quote gate.

A valid market close uses the exact forming candle close, without tick rounding
or a price clamp. Missing, crossed or stale dealer quotes refuse the close.
The decision is indicative; execution resolves the replay again under the lock.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from decimal import Decimal

POLICY_NAME = "REPLAY_PRICE_WITH_DEALER_GATE"
POLICY_VERSION = 2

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
            "market_price": (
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
    """Price a close at replay, refusing invalid dealer quotes rather than clamping."""
    side_norm = (side or "").strip().upper()
    bid = Decimal(best_bid) if best_bid is not None else None
    ask = Decimal(best_ask) if best_ask is not None else None
    replay = Decimal(reference_price) if reference_price is not None else None
    reason = None
    if quantity <= 0 or side_norm not in ("LONG", "SHORT"):
        reason = REASON_NO_POSITION
    elif replay is None or replay <= 0 or bid is None or ask is None or bid <= 0 or ask <= 0:
        reason = REASON_QUOTE_MISSING
    elif bid - ask > tick * CROSSED_BOOK_TOLERANCE_TICKS:
        reason = REASON_CROSSED_BOOK
    else:
        dealer_side = bid if side_norm == "LONG" else ask
        if abs(dealer_side - replay) / replay * Decimal("100") > STALE_QUOTE_TOLERANCE_PCT:
            reason = "STALE_QUOTE"
    fill = quantity if reason is None else 0
    return CloseLiquidityDecision(
        side=side_norm, requested_quantity=max(quantity, 0),
        expected_fill_quantity=fill,
        expected_remaining_quantity=max(quantity, 0) - fill,
        price=replay if fill else None,
        price_basis="REPLAY" if fill else "NONE",
        best_bid=bid, best_ask=ask, reference_price=replay,
        reasons=(reason or REASON_OK,),
        warnings=((f"Close unavailable: {reason}.",) if reason else ()),
    )
