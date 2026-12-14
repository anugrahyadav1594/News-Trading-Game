/**
 * Indicator mathematics. Pure functions over a candle array. No React, no chart, no store.
 *
 * CONVENTIONS, STATED ONCE
 * ------------------------
 *   * A series is an array of `{ time, value }` in candle order, and it is allowed to be
 *     SHORTER than the input: a 200-period average simply has nothing to say about the
 *     first 199 candles. Gaps are represented by absence, never by `0` or `NaN`, because
 *     a zero plots as a spike to the bottom of the scale and a NaN silently breaks the
 *     renderer's autoscale.
 *   * `time` is the candle's record coordinate, copied verbatim from the input bar. That
 *     is what keeps a line on the candle it was computed from.
 *   * Every function is deterministic and depends only on its arguments, so it can be
 *     checked against hand-worked values in `indicators_math.test.ts`.
 *
 * SOURCE PRICE
 * ------------
 * `source` selects which part of a candle feeds an average. `close` is the default for
 * everything the brief specifies; the alternatives exist because the settings offer them.
 */

import type {
  IndicatorConfig,
  IndicatorKind,
  IndicatorPoint,
  IndicatorResult,
  OhlcvBar,
  PriceSource,
} from "./types";

/** The price a source selector maps to, for one candle. */
export function sourcePrice(bar: OhlcvBar, source: PriceSource): number {
  switch (source) {
    case "open":
      return bar.open;
    case "high":
      return bar.high;
    case "low":
      return bar.low;
    case "hl2":
      return (bar.high + bar.low) / 2;
    case "hlc3":
      return (bar.high + bar.low + bar.close) / 3;
    case "ohlc4":
      return (bar.open + bar.high + bar.low + bar.close) / 4;
    case "close":
    default:
      return bar.close;
  }
}

/** Inputs the calculator accepts. Already ordered, already de-duplicated by time. */
export interface CalcInput {
  bars: readonly OhlcvBar[];
  config: IndicatorConfig;
}

const finite = (value: number): boolean => Number.isFinite(value);

/**
 * Simple moving average.
 *
 * `SMA[t] = (Σ close[t-period+1 … t]) / period`, emitted from `t = period - 1`.
 * Computed with a running sum (O(n)), which is exactly equivalent to the naive sum and
 * avoids re-adding the window on every bar.
 */
export function sma(bars: readonly OhlcvBar[], period: number, source: PriceSource = "close"): IndicatorPoint[] {
  if (period < 1 || bars.length < period) return [];
  const out: IndicatorPoint[] = [];
  let sum = 0;
  for (let i = 0; i < bars.length; i += 1) {
    sum += sourcePrice(bars[i], source);
    if (i >= period) sum -= sourcePrice(bars[i - period], source);
    if (i >= period - 1) out.push({ time: bars[i].time, value: sum / period });
  }
  return out;
}

/**
 * Exponential moving average, seeded with the SMA of the first `period` prices.
 *
 *   multiplier = 2 / (period + 1)
 *   EMA[seed]  = SMA(period)                     at index period - 1
 *   EMA[t]     = price[t] · k + EMA[t-1] · (1 - k)
 *
 * The SMA seed is the convention TradingView uses, and it is stated here because the
 * first N values of an EMA differ materially between seed methods.
 */
export function ema(bars: readonly OhlcvBar[], period: number, source: PriceSource = "close"): IndicatorPoint[] {
  if (period < 1 || bars.length < period) return [];
  const k = 2 / (period + 1);
  const out: IndicatorPoint[] = [];
  let seed = 0;
  for (let i = 0; i < period; i += 1) seed += sourcePrice(bars[i], source);
  let previous = seed / period;
  out.push({ time: bars[period - 1].time, value: previous });
  for (let i = period; i < bars.length; i += 1) {
    const price = sourcePrice(bars[i], source);
    previous = price * k + previous * (1 - k);
    out.push({ time: bars[i].time, value: previous });
  }
  return out;
}

/**
 * Bollinger Bands.
 *
 *   middle = SMA(period)
 *   upper  = middle + stdDev · σ
 *   lower  = middle - stdDev · σ
 *
 * σ is the POPULATION standard deviation over the same window (divide by `period`), which
 * is what the classic indicator — and therefore every chart a participant has seen — uses.
 * Using the sample deviation would shift every band slightly and silently disagree with
 * the reference implementation.
 */
export function bollinger(
  bars: readonly OhlcvBar[],
  period: number,
  stdDev: number,
  source: PriceSource = "close",
): { middle: IndicatorPoint[]; upper: IndicatorPoint[]; lower: IndicatorPoint[] } {
  const middle = sma(bars, period, source);
  if (middle.length === 0) return { middle: [], upper: [], lower: [] };
  const upper: IndicatorPoint[] = [];
  const lower: IndicatorPoint[] = [];
  for (let i = 0; i < middle.length; i += 1) {
    const start = i; // middle[i] corresponds to bars[i + period - 1]
    let sumSquares = 0;
    for (let j = start; j < start + period; j += 1) {
      const delta = sourcePrice(bars[j], source) - middle[i].value;
      sumSquares += delta * delta;
    }
    const sigma = Math.sqrt(sumSquares / period);
    upper.push({ time: middle[i].time, value: middle[i].value + stdDev * sigma });
    lower.push({ time: middle[i].time, value: middle[i].value - stdDev * sigma });
  }
  return { middle, upper, lower };
}

/**
 * Session VWAP.
 *
 *   typical = (high + low + close) / 3
 *   VWAP    = Σ(typical · volume) / Σ(volume)
 *
 * THE SESSION BOUNDARY. The replay engine marks every candle that belongs to the replayed
 * dataset with `is_pre_session = true`; the live simulated session starts at the first
 * candle that is not pre-session. VWAP accumulates over the LIVE session only and resets
 * at each transition into it, which is the boundary the brief asks for.
 *
 * A zero or absent volume contributes nothing and — critically — must not divide by zero:
 * when cumulative volume is still 0 the point is omitted rather than emitted as `Infinity`.
 */
export function vwap(bars: readonly OhlcvBar[], source: PriceSource = "close"): IndicatorPoint[] {
  const out: IndicatorPoint[] = [];
  if (!bars.some((bar) => bar.volume > 0)) return out;
  let cumulativePv = 0;
  let cumulativeVolume = 0;
  let inSession = false;
  for (const bar of bars) {
    const sessionBar = !bar.isPreSession;
    if (sessionBar && !inSession) {
      // A new session begins here: the previous accumulation belongs to the last one.
      cumulativePv = 0;
      cumulativeVolume = 0;
      inSession = true;
    }
    if (!inSession) continue;
    const typical =
      source === "close" ? (bar.high + bar.low + bar.close) / 3 : sourcePrice(bar, source);
    const volume = finite(bar.volume) ? Math.max(0, bar.volume) : 0;
    cumulativePv += typical * volume;
    cumulativeVolume += volume;
    if (cumulativeVolume <= 0) continue;
    out.push({ time: bar.time, value: cumulativePv / cumulativeVolume });
  }
  return out;
}

/**
 * Volume histogram. One point per candle that actually reports volume.
 *
 * A candle without volume is omitted rather than drawn as a zero bar: the source dataset
 * has no volume column at all, so "0" would be a claim about the market that the data does
 * not make. The colour is decided by the caller from `open`/`close`.
 */
export function volumeHistogram(bars: readonly OhlcvBar[]): IndicatorPoint[] {
  return bars
    .filter((bar) => finite(bar.volume) && bar.volume > 0)
    .map((bar) => ({ time: bar.time, value: bar.volume }));
}

/**
 * Wilder's smoothing, the primitive shared by RSI, ADX/DMI and ATR.
 *
 *   first = simple mean of the first `period` values
 *   next  = previous - previous / period + current / period
 *
 * This is not an EMA with k = 1/period written differently: Wilder's recursion has an
 * effective alpha of 1/period rather than 2/(period+1), and using the EMA form is the
 * single most common way an RSI ends up disagreeing with every reference chart.
 */
export function wilderSmooth(values: readonly number[], period: number): number[] {
  if (period < 1 || values.length < period) return [];
  const out: number[] = [];
  let sum = 0;
  for (let i = 0; i < period; i += 1) sum += values[i];
  let previous = sum / period;
  out.push(previous);
  for (let i = period; i < values.length; i += 1) {
    previous = previous - previous / period + values[i] / period;
    out.push(previous);
  }
  return out;
}

/**
 * Relative Strength Index, Wilder's method.
 *
 *   change   = price[t] - price[t-1]
 *   gain/loss = max/min of change against 0
 *   avgGain  = wilderSmooth(gains, period), avgLoss = wilderSmooth(losses, period)  (same)
 *   RS       = avgGain / avgLoss
 *   RSI      = 100 - 100 / (1 + RS)
 *
 * Zero average loss is not an error: with no losses the ratio is infinite and RSI is 100 by
 * definition. That case is handled explicitly instead of producing `NaN`.
 */
export function rsi(bars: readonly OhlcvBar[], period: number, source: PriceSource = "close"): IndicatorPoint[] {
  if (bars.length < period + 1) return [];
  const gains: number[] = [];
  const losses: number[] = [];
  for (let i = 1; i < bars.length; i += 1) {
    const change = sourcePrice(bars[i], source) - sourcePrice(bars[i - 1], source);
    gains.push(Math.max(0, change));
    losses.push(Math.max(0, -change));
  }
  const avgGain = wilderSmooth(gains, period);
  const avgLoss = wilderSmooth(losses, period);
  if (avgGain.length === 0) return [];
  const out: IndicatorPoint[] = [];
  for (let i = 0; i < avgGain.length; i += 1) {
    // gains[i] belongs to bar (i + 1); the smoothing window ends at bar (i + period).
    const barIndex = i + period;
    const gain = avgGain[i];
    const loss = avgLoss[i];
    if (!finite(gain) || !finite(loss)) continue;
    const value = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
    out.push({ time: bars[barIndex].time, value });
  }
  return out;
}

/** True range for one bar (the first bar uses its own high/low, having no previous close). */
export function trueRange(bars: readonly OhlcvBar[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    if (i === 0) {
      out.push(bar.high - bar.low);
      continue;
    }
    const previousClose = bars[i - 1].close;
    out.push(
      Math.max(
        bar.high - bar.low,
        Math.abs(bar.high - previousClose),
        Math.abs(bar.low - previousClose),
      ),
    );
  }
  return out;
}

/**
 * Average True Range, Wilder's smoothing over the true range.
 *
 * The first bar contributes `high - low`, because there is no previous close to gap
 * against. Its ATR is therefore the mean of the first `period` true ranges.
 */
export function atr(bars: readonly OhlcvBar[], period: number): IndicatorPoint[] {
  if (bars.length < period) return [];
  const smoothed = wilderSmooth(trueRange(bars), period);
  const out: IndicatorPoint[] = [];
  for (let i = 0; i < smoothed.length; i += 1) {
    out.push({ time: bars[i + period - 1].time, value: smoothed[i] });
  }
  return out;
}

/**
 * The directional-movement engine: ONE calculation, shared by ADX and DMI.
 *
 *   +DM = (high - prevHigh) if that exceeds (prevLow - low) and is positive, else 0
 *   -DM = (prevLow - low) if that exceeds (high - prevHigh) and is positive, else 0
 *   +DI = 100 · smoothed(+DM) / smoothed(TR)
 *   -DI = 100 · smoothed(-DM) / smoothed(TR)
 *   DX  = 100 · |+DI - -DI| / (+DI + -DI)
 *   ADX = Wilder-smoothed DX
 *
 * ADX and DMI are separate *panes* but must not be separate *mathematics*: if each grew its
 * own copy, one of them would eventually be fixed and the other would quietly disagree. The
 * brief is explicit about this, and the structure enforces it — `adx()` is a thin
 * projection of this function's output.
 */
export interface DirectionalMovement {
  plusDi: IndicatorPoint[];
  minusDi: IndicatorPoint[];
  adx: IndicatorPoint[];
}

export function directionalMovement(bars: readonly OhlcvBar[], period: number): DirectionalMovement {
  if (period < 1 || bars.length < period * 2) return { plusDi: [], minusDi: [], adx: [] };

  const plusDm: number[] = [0];
  const minusDm: number[] = [0];
  const tr = trueRange(bars);
  for (let i = 1; i < bars.length; i += 1) {
    const up = bars[i].high - bars[i - 1].high;
    const down = bars[i - 1].low - bars[i].low;
    plusDm.push(up > down && up > 0 ? up : 0);
    minusDm.push(down > up && down > 0 ? down : 0);
  }

  // Smooth from index 1 onward: the first bar has no movement to measure.
  const smoothedTr = wilderSmooth(tr.slice(1), period);
  const smoothedPlus = wilderSmooth(plusDm.slice(1), period);
  const smoothedMinus = wilderSmooth(minusDm.slice(1), period);
  if (smoothedTr.length === 0) return { plusDi: [], minusDi: [], adx: [] };

  const plusDi: IndicatorPoint[] = [];
  const minusDi: IndicatorPoint[] = [];
  const dx: number[] = [];
  const dxTimes: number[] = [];
  for (let i = 0; i < smoothedTr.length; i += 1) {
    const barIndex = i + period; // window of period movements ends at this bar
    const denominator = smoothedTr[i];
    const plus = denominator === 0 ? 0 : (100 * smoothedPlus[i]) / denominator;
    const minus = denominator === 0 ? 0 : (100 * smoothedMinus[i]) / denominator;
    const time = bars[barIndex].time;
    plusDi.push({ time, value: plus });
    minusDi.push({ time, value: minus });
    const sum = plus + minus;
    dx.push(sum === 0 ? 0 : (100 * Math.abs(plus - minus)) / sum);
    dxTimes.push(time);
  }

  // ADX = Wilder smoothing of DX over the same period; it therefore needs `period` DX
  // values, so it starts one period later again.
  const smoothedDx = wilderSmooth(dx, period);
  const adx: IndicatorPoint[] = [];
  for (let i = 0; i < smoothedDx.length; i += 1) {
    adx.push({ time: dxTimes[i + period - 1], value: smoothedDx[i] });
  }
  return { plusDi, minusDi, adx };
}

/** ADX alone — a projection of the shared engine, so it can never diverge from DMI. */
export function adx(bars: readonly OhlcvBar[], period: number): IndicatorPoint[] {
  return directionalMovement(bars, period).adx;
}

/** +DI / -DI alone — the same projection. */
export function dmi(bars: readonly OhlcvBar[], period: number): { plus: IndicatorPoint[]; minus: IndicatorPoint[] } {
  const movement = directionalMovement(bars, period);
  return { plus: movement.plusDi, minus: movement.minusDi };
}
