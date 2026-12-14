/**
 * The calculator: one indicator instance in, one renderable result out.
 *
 * This is the only place that knows which math function belongs to which kind, which keeps
 * the renderers dumb and the formulas independently testable. Nothing here touches React,
 * the chart, the store or the network.
 */

import {
  adx,
  atr,
  bollinger,
  dmi,
  ema,
  rsi,
  sma,
  volumeHistogram,
  vwap,
} from "./math";
import type { IndicatorConfig, IndicatorInstance, IndicatorKind, IndicatorResult, OhlcvBar } from "./types";
import { volumeProfile } from "./volumeProfile";

export interface CalculateOptions {
  /**
   * Volume Profile: restrict the profile to these bars (the visible chart range). When
   * absent, the whole supplied set is profiled ("session" mode).
   */
  profileBars?: readonly OhlcvBar[];
}

/**
 * Runs the calculation for one instance.
 *
 * `profileBars` exists because Volume Profile is the one indicator whose data set is the
 * VISIBLE RANGE rather than the loaded series; every other indicator uses all the bars it
 * is given, which is what keeps its warm-up honest.
 */
export function calculateIndicator(
  instance: Pick<IndicatorInstance, "kind" | "config">,
  bars: readonly OhlcvBar[],
  options: CalculateOptions = {},
): IndicatorResult {
  const { kind, config } = instance;

  if (bars.length === 0) {
    return { series: {} };
  }

  switch (kind) {
    case "EMA":
      return { series: { ema: ema(bars, config.period, config.source) } };
    case "SMA":
      return { series: { sma: sma(bars, config.period, config.source) } };
    case "BOLLINGER": {
      const bands = bollinger(bars, config.period, config.stdDev, config.source);
      return { series: { upper: bands.upper, middle: bands.middle, lower: bands.lower } };
    }
    case "VWAP":
      return { series: { vwap: vwap(bars, config.source) } };
    case "VOLUME":
      return { series: { volume: volumeHistogram(bars) } };
    case "RSI":
      return { series: { rsi: rsi(bars, config.period, config.source) } };
    case "ADX":
      return { series: { adx: adx(bars, config.period) } };
    case "DMI": {
      const movement = dmi(bars, config.period);
      return { series: { plus: movement.plus, minus: movement.minus } };
    }
    case "ATR":
      return { series: { atr: atr(bars, config.period) } };
    case "VOLUME_PROFILE": {
      const scoped = options.profileBars ?? bars;
      const profile = volumeProfile(scoped, {
        bins: config.bins,
        valueAreaPct: config.valueAreaPct,
      });
      if (!profile) return { series: {} };
      return {
        series: {},
        meta: {
          poc: profile.poc ?? undefined,
          vah: profile.vah ?? undefined,
          val: profile.val ?? undefined,
          totalVolume: profile.totalVolume,
          precisionNote: profile.precisionNote,
        },
      };
    }
    default: {
      // Exhaustiveness guard: a new kind must be wired here, not silently ignored.
      const unreachable: never = kind;
      throw new Error(`Unhandled indicator kind: ${String(unreachable)}`);
    }
  }
}

/**
 * The bar array an indicator is allowed to see.
 *
 * One dataset, already ordered and unique by time — this is the same array the candlestick
 * series is drawn from, which is what guarantees an indicator cannot be computed from a
 * different instrument, a different session or a different timeframe than the candles on
 * screen. The function exists so that guarantee is stated in ONE place and can be tested.
 */
export function prepareBars(input: readonly OhlcvBar[]): OhlcvBar[] {
  const byTime = new Map<number, OhlcvBar>();
  for (const bar of input) {
    if (
      !Number.isFinite(bar.time) ||
      ![bar.open, bar.high, bar.low, bar.close].every(Number.isFinite) ||
      bar.high < bar.low
    ) {
      continue;
    }
    // Last write wins for a repeated time: a provisional candle replaces the previous
    // provisional value rather than being appended as a second candle at the same x.
    byTime.set(bar.time, bar);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/**
 * A cheap identity for "the same series, unchanged".
 *
 * The chart effect uses this to skip a full recalculation when only a tab or a colour
 * changed. It deliberately includes volume and the provisional flags, because a forming
 * candle can change its close (and therefore every indicator's tail) without changing its
 * time or its length.
 */
export function seriesSignature(bars: readonly OhlcvBar[]): string {
  if (bars.length === 0) return "0";
  const first = bars[0];
  const last = bars[bars.length - 1];
  let volumeSum = 0;
  for (const bar of bars) volumeSum += bar.volume;
  return [
    bars.length,
    first.time,
    last.time,
    last.open.toFixed(4),
    last.high.toFixed(4),
    last.low.toFixed(4),
    last.close.toFixed(4),
    Math.round(volumeSum),
    last.isFinal === false ? "forming" : "final",
  ].join("|");
}

/**
 * Which config fields actually change a REQUEST to the chart.
 *
 * Used by the panel to decide whether a settings change needs a recalculation or only a
 * restyle. Colour changes are applied to existing series; anything here is a real change.
 */
export function calculationKeys(kind: IndicatorKind, config: IndicatorConfig): string {
  return [
    kind,
    config.period,
    config.source,
    config.stdDev,
    config.bins,
    config.valueAreaPct,
    config.mode,
  ].join("|");
}
