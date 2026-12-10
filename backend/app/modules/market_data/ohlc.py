"""Deterministic OHLC candle construction.

This module is deliberately pure: no database, no wall clock and no
process-global randomness. Every value is derived from persisted seeds and
source prices, so all participants, every server process and every replay see
byte-identical candles.

Vocabulary
----------
* **Source candle** - the immutable OHLC of one candle. For the dataset-backed
  stock it is one Excel row; for the other stocks it is generated from the
  persisted scenario trajectory.
* **Formation** - one candle is revealed over ``CANDLE_INTERVAL_SEC`` seconds in
  ``CANDLE_PIPS`` provisional steps. Formation values never leave
  ``[source.low, source.high]``, keep the exact source open and finish at the
  exact source close, high and low.
"""

from __future__ import annotations

import hashlib
import math
import random
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from typing import Iterable

CANDLE_INTERVAL_SEC = 10
#: One provisional update per second of the ten-second window. The forming
#: candle is therefore redrawn at t=1..9 and finalised exactly at t=10.
CANDLE_UPDATE_SEC = 1
#: Provisional steps inside one candle (10 with a 1 s cadence).
CANDLE_PIPS = CANDLE_INTERVAL_SEC // CANDLE_UPDATE_SEC
#: No wick extreme is printed before this step of the window (1-based).
EARLIEST_WICK_STEP = 3
PRICE_QUANT = Decimal("0.0001")
ZERO = Decimal("0")


# ---------------------------------------------------------------------------
# Value object and validation
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Ohlc:
    """One open-high-low-close record expressed as exact decimals."""

    open: Decimal
    high: Decimal
    low: Decimal
    close: Decimal

    def as_tuple(self) -> tuple[Decimal, Decimal, Decimal, Decimal]:
        return self.open, self.high, self.low, self.close

    def direction(self) -> str:
        if self.close > self.open:
            return "BULLISH"
        if self.close < self.open:
            return "BEARISH"
        return "NEUTRAL"

    def bounds_errors(self) -> list[str]:
        """Return every OHLC invariant this record breaks (empty when valid)."""
        problems: list[str] = []
        values = {
            "open": self.open,
            "high": self.high,
            "low": self.low,
            "close": self.close,
        }
        for name, value in values.items():
            if not value.is_finite() or value <= ZERO:
                problems.append(f"{name} must be a positive finite price")
        if problems:
            return problems
        if self.high < self.open:
            problems.append("high < open")
        if self.high < self.close:
            problems.append("high < close")
        if self.low > self.open:
            problems.append("low > open")
        if self.low > self.close:
            problems.append("low > close")
        if self.high < self.low:
            problems.append("high < low")
        return problems

    def is_valid(self) -> bool:
        return not self.bounds_errors()


def validate_series(candles: Iterable[Ohlc]) -> list[str]:
    """Validate a sequence, returning ``"#<position>: reason"`` strings."""
    failures: list[str] = []
    for index, candle in enumerate(candles, start=1):
        for problem in candle.bounds_errors():
            failures.append(f"#{index}: {problem}")
    return failures


# ---------------------------------------------------------------------------
# Deterministic helpers
# ---------------------------------------------------------------------------


def stable_unit(*parts: object) -> float:
    """Stable pseudo-uniform value in ``[0, 1)`` for the given key parts."""
    key = "|".join(str(part) for part in parts).encode()
    digest = hashlib.sha256(key).digest()
    return int.from_bytes(digest[:8], "big") / float(2**64)


def stable_rng(*parts: object) -> random.Random:
    key = "|".join(str(part) for part in parts).encode()
    seed = int.from_bytes(hashlib.sha256(key).digest()[:8], "big")
    return random.Random(seed)


def _quantize(value: Decimal) -> Decimal:
    return value.quantize(PRICE_QUANT, rounding=ROUND_HALF_UP)


def _clamp(value: Decimal, low: Decimal, high: Decimal) -> Decimal:
    return max(low, min(high, value))


def round_to_tick_value(value: Decimal, tick_size: Decimal) -> Decimal:
    """Snap to the instrument tick without ever producing a non-positive price."""
    tick = tick_size if tick_size > ZERO else Decimal("0.05")
    steps = (value / tick).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
    if steps < 1:
        steps = Decimal("1")
    return _quantize(steps * tick)


# ---------------------------------------------------------------------------
# Intra-candle formation path
# ---------------------------------------------------------------------------


def _formation_shape(source: Ohlc, key: str) -> tuple[float, float, float, float]:
    """Return ``(wave_amplitude, wave_sign, high_reach, low_reach)``.

    ``high_reach`` / ``low_reach`` are the fractions of the ten second window at
    which the wick reaches its source extreme. Drawing them from the key makes
    the shape stable for a candle but different between candles, instruments and
    games, so the wick visibly grows rather than snapping to the extreme.
    """
    amplitude = 0.16 + 0.30 * stable_unit("amplitude", key)
    sign = 1.0 if stable_unit("wave-sign", key) < 0.5 else -1.0
    # Wicks reach their source extreme on a later pip (never the first update, and
    # never before the third second), so the highest/lowest value is revealed
    # gradually instead of being handed out the moment the candle opens. The two
    # reaches always differ, so high and low never print at the same moment.
    #
    # The earliest reach is pinned to step 3 of the window rather than to a fixed
    # fraction of ``CANDLE_PIPS``: with a 10 s cadence that means "not before the
    # third second" whether the updates arrive every second or every two seconds,
    # which keeps the shape identical for a given key across configurations.
    first_reach_step = min(EARLIEST_WICK_STEP, max(1, CANDLE_PIPS - 1))
    spread = max(1, CANDLE_PIPS - first_reach_step)
    hi_step = first_reach_step + int(stable_unit("high-reach", key) * spread)
    lo_step = first_reach_step + int(stable_unit("low-reach", key) * spread)
    if lo_step == hi_step:
        lo_step = first_reach_step + (hi_step - first_reach_step + 1) % spread
        if lo_step == hi_step:
            lo_step = CANDLE_PIPS
    high_reach = hi_step / CANDLE_PIPS
    low_reach = lo_step / CANDLE_PIPS
    return amplitude, sign, high_reach, low_reach


def formation_ohlc(source: Ohlc, *, elapsed_in_candle: float, key: str) -> Ohlc:
    """Provisional candle at ``elapsed_in_candle`` seconds into its formation.

    Guarantees:

    * ``0 <= elapsed`` returns exactly the source open with no body or wick.
    * every provisional value stays inside ``[source.low, source.high]``;
    * the effective open is always the exact source open;
    * ``elapsed >= CANDLE_INTERVAL_SEC`` returns the exact source record.
    """
    if elapsed_in_candle >= CANDLE_INTERVAL_SEC:
        return source
    progress = max(0.0, min(1.0, elapsed_in_candle / CANDLE_INTERVAL_SEC))
    if progress <= 0.0:
        return Ohlc(source.open, source.open, source.open, source.open)

    open_f, high_f, low_f, close_f = (float(value) for value in source.as_tuple())
    amplitude, sign, high_reach, low_reach = _formation_shape(source, key)

    span = max(high_f - low_f, abs(close_f - open_f), 1e-9)
    straight = open_f + (close_f - open_f) * progress
    wave = amplitude * span * math.sin(math.pi * progress) * sign
    close_f_provisional = min(high_f, max(low_f, straight + wave))

    body_top = max(open_f, close_f_provisional)
    body_bottom = min(open_f, close_f_provisional)
    wick_up_room = high_f - body_top
    wick_down_room = body_bottom - low_f

    gamma_high = 0.55 + 0.9 * stable_unit("gamma-high", key)
    gamma_low = 0.55 + 0.9 * stable_unit("gamma-low", key)
    up_fraction = min(1.0, (progress / high_reach) ** gamma_high) if high_reach > 0 else 1.0
    down_fraction = min(1.0, (progress / low_reach) ** gamma_low) if low_reach > 0 else 1.0

    high_f_provisional = body_top + wick_up_room * up_fraction
    low_f_provisional = body_bottom - wick_down_room * down_fraction

    close_provisional = _quantize(_clamp(Decimal(str(close_f_provisional)), source.low, source.high))
    body_top_d = max(source.open, close_provisional)
    body_bottom_d = min(source.open, close_provisional)
    high_provisional = min(
        source.high, max(_quantize(Decimal(str(high_f_provisional))), body_top_d)
    )
    low_provisional = max(
        source.low, min(_quantize(Decimal(str(low_f_provisional))), body_bottom_d)
    )
    return Ohlc(
        open=_quantize(source.open),
        high=high_provisional,
        low=low_provisional,
        close=close_provisional,
    )


def formation_volume(total_volume: int, *, elapsed_in_candle: float) -> int:
    """Provisional volume that grows monotonically towards the final total."""
    if total_volume <= 0:
        return 0
    progress = max(0.0, min(1.0, elapsed_in_candle / CANDLE_INTERVAL_SEC))
    if progress >= 1.0:
        return total_volume
    return int(total_volume * (progress**0.85))


# ---------------------------------------------------------------------------
# Synthetic source candles for the scenario-driven instruments
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SyntheticProfile:
    """Per-instrument behaviour used by the synthetic OHLC generator."""

    symbol: str
    tick_size: Decimal
    wick_ratio: float
    base_volume: int
    volume_swing: float


def synthetic_source_candle(
    *,
    profile: SyntheticProfile,
    candle_index: int,
    start_price: Decimal,
    end_price: Decimal,
    seed: int,
    regime: str = "BASE",
) -> tuple[Ohlc, int]:
    """Build one validated synthetic candle from the scenario trajectory.

    ``start_price`` and ``end_price`` come from persisted trajectory points, so
    the candle chain is continuous (``close[i] == open[i+1]``) and the motion is
    scenario-driven, per-instrument and independent of participant orders. The
    wicks, the occasional inside/pullback body and the volume are derived from a
    persistent seed so a restart reproduces exactly the same candle.
    """
    rng = stable_rng("synthetic-candle", seed, profile.symbol, candle_index, regime)
    opening = round_to_tick_value(start_price, profile.tick_size)
    closing = round_to_tick_value(end_price, profile.tick_size)

    reference = max(float(opening), float(profile.tick_size), 1.0)
    body = abs(float(closing) - float(opening)) / reference
    wick_scale = max(profile.wick_ratio, body * profile.wick_ratio * 9.0)
    upper = profile.tick_size * Decimal(str(1 + int(rng.random() * 6)))
    lower = profile.tick_size * Decimal(str(1 + int(rng.random() * 6)))
    upper += Decimal(str(round(reference * wick_scale * rng.uniform(0.15, 1.0), 4)))
    lower += Decimal(str(round(reference * wick_scale * rng.uniform(0.15, 1.0), 4)))

    high = round_to_tick_value(max(opening, closing) + upper, profile.tick_size)
    low = round_to_tick_value(min(opening, closing) - lower, profile.tick_size)
    if low <= ZERO:
        low = profile.tick_size
    if high <= max(opening, closing):
        high = round_to_tick_value(max(opening, closing) + profile.tick_size, profile.tick_size)
    if low >= min(opening, closing):
        low = round_to_tick_value(max(profile.tick_size, min(opening, closing) - profile.tick_size), profile.tick_size)

    candle = Ohlc(opening, high, low, closing)
    errors = candle.bounds_errors()
    if errors:  # pragma: no cover - defensive only, construction above is bounded
        raise ValueError(f"synthetic candle violated OHLC invariants: {errors}")

    swing = 1.0 + rng.uniform(-profile.volume_swing, profile.volume_swing)
    body_boost = 1.0 + min(1.4, body * 60.0)
    volume = max(1, int(profile.base_volume * swing * body_boost))
    return candle, volume


__all__ = [
    "CANDLE_INTERVAL_SEC",
    "CANDLE_PIPS",
    "EARLIEST_WICK_STEP",
    "CANDLE_UPDATE_SEC",
    "Ohlc",
    "SyntheticProfile",
    "formation_ohlc",
    "formation_volume",
    "round_to_tick_value",
    "stable_rng",
    "stable_unit",
    "synthetic_source_candle",
    "validate_series",
]
