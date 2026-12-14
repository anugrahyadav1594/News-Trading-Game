/**
 * Volume Profile — and an honest account of what it is.
 *
 * WHAT THE DATA ACTUALLY IS
 * -------------------------
 * There is **no trade-level volume-at-price data in this system.** The replay's source
 * files (`data/market/historical/*.csv`) have exactly four columns —
 * `Candle,Open,High,Low,Close` — with no volume at all; `market_data/replay.dataset_volume`
 * therefore returns a single flat base volume for every source row, and the simulated live
 * candles carry a *modelled* volume (`ohlc.py`: base volume × a swing factor × a body
 * boost). So neither the historical dataset nor the live feed contains a record of "N
 * shares traded at price P".
 *
 * Consequently this profile is an **approximation**: each candle's volume is distributed
 * across the price bins its high–low range covers. It is a standard approach (and it is
 * the only honest one available here), but it is NOT traded volume at each price, and the
 * UI says so — `PRECISION_NOTE` is rendered in the indicator panel, not hidden in a comment.
 *
 * THE DISTRIBUTION RULE (deterministic, and volume-conserving)
 * -----------------------------------------------------------
 *   1. Every bin the candle's `[low, high]` overlaps receives a weight equal to the
 *      overlap length in price.
 *   2. The candle's volume is split across bins in proportion to those weights, so the
 *      parts sum EXACTLY to the candle's volume (the last bin absorbs the rounding
 *      remainder, never dropped or invented).
 *   3. A zero-range candle (high === low) puts its whole volume in the single bin
 *      containing that price.
 *
 * Bins are uniform in price across the range of the candles being profiled. Because the
 * distribution is a partition, `Σ bins = Σ candle volumes` to floating-point precision —
 * asserted by tests rather than assumed.
 */

import type { OhlcvBar } from "./types";

export const PRECISION_NOTE =
  "Volume Profile is approximated from candle ranges: the dataset has no trade-level " +
  "volume at price, so each candle's volume is spread across the bins its high–low range " +
  "covers. Totals are conserved; individual bin heights are estimates, not tick data.";

export interface VolumeProfileBin {
  /** Lower edge of the bin, in price. */
  low: number;
  /** Upper edge of the bin, in price. */
  high: number;
  /** Bin midpoint — where the bar is anchored on the price scale. */
  price: number;
  /** Distributed volume. */
  volume: number;
  /** True when this bin is inside the value area. */
  inValueArea: boolean;
  /** True when this is the Point of Control (the highest-volume bin). */
  isPoc: boolean;
}

export interface VolumeProfileResult {
  bins: VolumeProfileBin[];
  /** Price of the Point of Control (bin with the most volume), or null if empty. */
  poc: number | null;
  /** Value Area High / Low — the price bounds containing `valueAreaPct` of the volume. */
  vah: number | null;
  val: number | null;
  /** Σ of all bin volumes. Equals Σ candle volume, by construction. */
  totalVolume: number;
  /** How many candles contributed. */
  candleCount: number;
  precisionNote: string;
}

export interface VolumeProfileOptions {
  bins: number;
  /** Percentage of total volume the value area should contain. Default 70. */
  valueAreaPct: number;
}

/**
 * Build the profile for a set of candles.
 *
 * Returns `null` when there is nothing to profile (no candles, no volume, or a degenerate
 * price range with no volume) — the caller renders an explanation rather than an empty
 * frame that looks like a calculation that produced zero.
 */
export function volumeProfile(
  bars: readonly OhlcvBar[],
  options: VolumeProfileOptions,
): VolumeProfileResult | null {
  const usable = bars.filter(
    (bar) =>
      Number.isFinite(bar.high) &&
      Number.isFinite(bar.low) &&
      Number.isFinite(bar.volume) &&
      bar.volume > 0 &&
      bar.high >= bar.low,
  );
  if (usable.length === 0) return null;

  const binCount = Math.max(4, Math.min(100, Math.round(options.bins)));
  let min = Infinity;
  let max = -Infinity;
  for (const bar of usable) {
    if (bar.low < min) min = bar.low;
    if (bar.high > max) max = bar.high;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  // A perfectly flat range still needs a width to divide: widen it by a hair so the single
  // occupied level lands in a bin instead of dividing by zero.
  if (max - min <= 0) {
    min -= 0.005;
    max += 0.005;
  }
  const width = (max - min) / binCount;
  const volumes = new Array<number>(binCount).fill(0);

  for (const bar of usable) {
    const lowIndex = Math.min(binCount - 1, Math.max(0, Math.floor((bar.low - min) / width)));
    const highIndex = Math.min(binCount - 1, Math.max(0, Math.floor((bar.high - min) / width)));

    if (highIndex === lowIndex || bar.high === bar.low) {
      volumes[lowIndex] += bar.volume;
      continue;
    }

    // Weight each overlapped bin by the length of the candle's range inside it.
    const weights: number[] = [];
    let totalWeight = 0;
    for (let index = lowIndex; index <= highIndex; index += 1) {
      const binLow = min + index * width;
      const binHigh = binLow + width;
      const overlap = Math.min(bar.high, binHigh) - Math.max(bar.low, binLow);
      const weight = overlap > 0 ? overlap : 0;
      weights.push(weight);
      totalWeight += weight;
    }
    if (totalWeight <= 0) {
      volumes[lowIndex] += bar.volume;
      continue;
    }
    // Distribute proportionally, then give the rounding remainder to the last touched bin
    // so the parts sum to the candle's volume exactly.
    let assigned = 0;
    for (let i = 0; i < weights.length; i += 1) {
      const share = i === weights.length - 1
        ? bar.volume - assigned
        : (bar.volume * weights[i]) / totalWeight;
      volumes[lowIndex + i] += share;
      assigned += share;
    }
  }

  const totalVolume = volumes.reduce((sum, value) => sum + value, 0);

  // Point of Control: the bin with the most volume. Ties resolve to the lower price, which
  // is deterministic and matches how the level reads on a chart.
  let pocIndex = 0;
  for (let i = 1; i < binCount; i += 1) {
    if (volumes[i] > volumes[pocIndex]) pocIndex = i;
  }

  // Value area: grow outward from the POC, always taking the larger of the two neighbours,
  // until the accumulated volume reaches the requested share. This is the standard
  // "expansion from the POC" construction rather than a percentile of prices.
  const target = (Math.max(1, Math.min(100, options.valueAreaPct)) / 100) * totalVolume;
  let lower = pocIndex;
  let upper = pocIndex;
  let accumulated = volumes[pocIndex];
  while (accumulated < target && (lower > 0 || upper < binCount - 1)) {
    const below = lower > 0 ? volumes[lower - 1] : -1;
    const above = upper < binCount - 1 ? volumes[upper + 1] : -1;
    if (above >= below) {
      upper += 1;
      accumulated += volumes[upper];
    } else {
      lower -= 1;
      accumulated += volumes[lower];
    }
  }

  const bins: VolumeProfileBin[] = volumes.map((volume, index) => {
    const low = min + index * width;
    const high = low + width;
    return {
      low,
      high,
      price: (low + high) / 2,
      volume,
      inValueArea: index >= lower && index <= upper,
      isPoc: index === pocIndex,
    };
  });

  return {
    bins,
    poc: bins[pocIndex]?.price ?? null,
    vah: bins[upper]?.high ?? null,
    val: bins[lower]?.low ?? null,
    totalVolume,
    candleCount: usable.length,
    precisionNote: PRECISION_NOTE,
  };
}
