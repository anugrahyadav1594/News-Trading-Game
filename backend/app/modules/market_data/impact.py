"""Participant-driven price impact on top of the historical replay.

The historical dataset is the only source of the *reference* price. Nothing else
moves it: no news shocks, no scenario drift, no random walk, no synthetic
continuation. The only thing a participant can change is the **live** price,
which is the reference price plus a bounded function of their own net executed
order flow::

    Q_net = executed_buy_quantity - executed_sell_quantity
    I     = Q_net / Q_reference
    P_live = P_reference * (1 + alpha * tanh(I))

Properties that matter:

* Only *fills* count. A pending, cancelled, rejected or unfilled order moves
  nothing; a partial fill contributes exactly its executed quantity.
* The window is time-decayed, so yesterday's print cannot hold the price up
  forever: a fill's weight halves every ``IMPACT_HALF_LIFE_SEC`` seconds.
* ``tanh`` is bounded by 1, so ``|P_live / P_reference - 1| < alpha`` for any
  flow. ``alpha`` is clamped to ``MAX_IMPACT_ALPHA`` (0.05) at every call site,
  which is what makes "impact strictly below 5%" a property of the formula
  rather than a hope.
* The function is pure and deterministic: every process and every reconnect
  derives the same live price from the same fills.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal

from app.core.decimal_utils import round_to_tick, to_dec

#: Default impact coefficient. Two percent of reference at saturation.
DEFAULT_IMPACT_ALPHA = Decimal("0.02")

#: Hard ceiling for ``alpha``. The brief requires impact strictly below 0.05, so
#: a configured value above this is clamped rather than trusted.
MAX_IMPACT_ALPHA = Decimal("0.0499")

#: A fill's influence halves every five minutes.
IMPACT_HALF_LIFE_SEC = 300.0

#: Normalising flow size. One "reference clip" of net flow reaches tanh(1) ~ 76%
#: of the maximum impact. The clip is participant-sized -- a multiple of the
#: seeded allocation when one exists, otherwise a fixed clip -- never the
#: workbook volume, which is a daily figure three orders of magnitude larger than
#: anything a tournament participant trades and would make impact invisible.
IMPACT_REFERENCE_ALLOCATION_MULTIPLE = Decimal("5")
DEFAULT_IMPACT_REFERENCE_CLIP = Decimal("1000")

_DECAY_LN2 = math.log(2.0)


@dataclass(frozen=True)
class FlowFill:
    """One executed print that contributes to order-flow imbalance."""

    side: str  # "BUY" | "SELL"
    quantity: int
    executed_at: datetime

    def signed_quantity(self) -> int:
        return self.quantity if self.side.upper() == "BUY" else -self.quantity


@dataclass(frozen=True)
class ImpactQuote:
    """Everything the API/websocket needs to explain the live price."""

    reference_price: Decimal
    live_price: Decimal
    net_executed_quantity: Decimal
    normalised_imbalance: float
    impact_alpha: Decimal
    impact_fraction: float  # signed P_live/P_reference - 1
    executed_buy_quantity: Decimal
    executed_sell_quantity: Decimal
    reference_flow_quantity: Decimal
    decay_half_life_sec: float

    @property
    def impact_pct(self) -> float:
        return round(self.impact_fraction * 100.0, 4)

    def as_payload(self) -> dict[str, object]:
        return {
            "reference_price": str(self.reference_price),
            "live_price": str(self.live_price),
            "net_executed_quantity": str(self.net_executed_quantity),
            "normalised_imbalance": round(self.normalised_imbalance, 6),
            "impact_alpha": str(self.impact_alpha),
            "impact_fraction": round(self.impact_fraction, 8),
            "impact_pct": self.impact_pct,
            "executed_buy_quantity": str(self.executed_buy_quantity),
            "executed_sell_quantity": str(self.executed_sell_quantity),
            "reference_flow_quantity": str(self.reference_flow_quantity),
            "decay_half_life_sec": self.decay_half_life_sec,
        }


def clamp_alpha(alpha: Decimal | float | None) -> Decimal:
    """Clamp a configured coefficient into ``(0, 0.05)``."""
    try:
        value = to_dec(alpha) if alpha is not None else DEFAULT_IMPACT_ALPHA
    except (TypeError, ValueError):
        return DEFAULT_IMPACT_ALPHA
    if value <= 0:
        return DEFAULT_IMPACT_ALPHA
    return min(value, MAX_IMPACT_ALPHA)


def reference_flow_quantity(
    *, dataset_volume: int = 0, initial_allocation_shares: int = 0
) -> Decimal:
    """Flow size that maps to one unit of tanh argument (``Q_reference``).

    The scale is deliberately *participant*-sized. A workbook row's volume is a
    daily figure (tens of thousands of shares), so normalising against it would
    make a 100-share trade move the price by one millionth of the 2% band. The
    clip is therefore:

    * ``5 x`` the seeded allocation, when the game seeds shares per participant;
    * otherwise a fixed 1,000-share clip.

    ``dataset_volume`` is accepted for call-site symmetry but is deliberately not
    used as the clip; it stays a display metric.

    Never returns zero, so the normalisation cannot divide by zero.
    """
    allocation = max(0, int(initial_allocation_shares))
    if allocation > 0:
        return Decimal(allocation) * IMPACT_REFERENCE_ALLOCATION_MULTIPLE
    return DEFAULT_IMPACT_REFERENCE_CLIP


def decayed_net_flow(
    fills: list[FlowFill],
    *,
    now: datetime,
    half_life_sec: float = IMPACT_HALF_LIFE_SEC,
) -> tuple[float, float, float]:
    """Time-decayed ``(net, buy, sell)`` executed flow.

    A fill executed at ``t`` contributes ``qty * 2 ** (-(now - t) / half_life)``.
    Fills in the future (clock skew between two processes) are treated as just
    executed rather than amplifying the result.
    """
    net = buy = sell = 0.0
    for fill in fills:
        age = max(0.0, (now - fill.executed_at).total_seconds())
        weight = math.exp(-_DECAY_LN2 * age / half_life_sec) if half_life_sec > 0 else 1.0
        magnitude = abs(fill.quantity) * weight
        if fill.side.upper() == "BUY":
            buy += magnitude
            net += magnitude
        else:
            sell += magnitude
            net -= magnitude
    return net, buy, sell


def compute_live_price(
    *,
    reference_price: Decimal,
    fills: list[FlowFill],
    now: datetime,
    reference_flow: Decimal,
    alpha: Decimal | float | None = DEFAULT_IMPACT_ALPHA,
    tick_size: Decimal | None = None,
    half_life_sec: float = IMPACT_HALF_LIFE_SEC,
) -> ImpactQuote:
    """``P_live = P_reference * (1 + alpha * tanh(Q_net / Q_reference))``."""
    ref = to_dec(reference_price)
    if ref < 0:
        ref = Decimal("0")
    coefficient = clamp_alpha(alpha)
    flow_scale = reference_flow if reference_flow > 0 else Decimal("1")

    net, buy, sell = decayed_net_flow(fills, now=now, half_life_sec=half_life_sec)
    imbalance = float(net / float(flow_scale)) if flow_scale > 0 else 0.0
    fraction = float(coefficient) * math.tanh(imbalance)

    # tanh is bounded by 1, so this clamp is belt-and-braces for float rounding.
    ceiling = float(MAX_IMPACT_ALPHA)
    fraction = max(-ceiling, min(ceiling, fraction))

    live = ref * (Decimal(1) + Decimal(str(fraction)))
    if live < 0:
        live = Decimal("0")
    if tick_size is not None and tick_size > 0:
        # 4-decimal fixed point; NOT snapped to the instrument tick.
        #
        # The live price is a *reference* quantity -- the tape close plus bounded flow
        # impact -- audited against that close (``impact_tolerance``). Snapping it to a
        # coarse tick moved it off the chart's own close (980.42 -> 980.40) while the
        # chart still drew 980.42, so the same instant had two prices. Tick alignment
        # belongs to *quote framing*, which ``pricing/quote.derive_quote`` applies to
        # the bid/ask it publishes, on top of this reference.
        live = to_dec(live)

    return ImpactQuote(
        reference_price=ref,
        live_price=live,
        net_executed_quantity=Decimal(str(round(net, 6))),
        normalised_imbalance=imbalance,
        impact_alpha=coefficient,
        impact_fraction=fraction,
        executed_buy_quantity=Decimal(str(round(buy, 6))),
        executed_sell_quantity=Decimal(str(round(sell, 6))),
        reference_flow_quantity=flow_scale,
        decay_half_life_sec=float(half_life_sec),
    )
