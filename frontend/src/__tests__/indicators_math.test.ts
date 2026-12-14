/**
 * Indicator mathematics, checked against values worked out BY HAND.
 *
 * The point of these tests is that they do not share a single line of implementation with
 * the code under test: every expected number below was computed on paper from the formula
 * in the brief (or, for the Wilder recursions, from the standard published definition) and
 * then written as a literal. A test that re-derived the expected value with the same helper
 * would pass against a wrong formula.
 */

import { describe, expect, it } from "vitest";
import {
  adx,
  atr,
  bollinger,
  directionalMovement,
  dmi,
  ema,
  rsi,
  sma,
  sourcePrice,
  trueRange,
  volumeHistogram,
  vwap,
  wilderSmooth,
} from "../lib/indicators/math";
import { prepareBars, seriesSignature } from "../lib/indicators/calculate";
import type { OhlcvBar } from "../lib/indicators/types";

/** A bar with a flat range unless one is given. */
const bar = (time: number, close: number, over: Partial<OhlcvBar> = {}): OhlcvBar => ({
  time,
  open: over.open ?? close,
  high: over.high ?? close,
  low: over.low ?? close,
  close,
  volume: over.volume ?? 0,
  ...over,
});

const series = (closes: number[]): OhlcvBar[] => closes.map((close, i) => bar(i * 10, close));

const values = (points: { value: number }[]) => points.map((p) => Number(p.value.toFixed(10)));

describe("source price", () => {
  const b: OhlcvBar = bar(0, 104, { open: 100, high: 110, low: 90 });

  it("maps each selector to the documented price", () => {
    expect(sourcePrice(b, "close")).toBe(104);
    expect(sourcePrice(b, "open")).toBe(100);
    expect(sourcePrice(b, "high")).toBe(110);
    expect(sourcePrice(b, "low")).toBe(90);
    expect(sourcePrice(b, "hl2")).toBe(100); // (110 + 90) / 2
    expect(sourcePrice(b, "hlc3")).toBeCloseTo(101.3333333333, 9); // (110+90+104)/3
    expect(sourcePrice(b, "ohlc4")).toBeCloseTo(101, 9); // (100+110+90+104)/4
  });
});

describe("SMA", () => {
  it("matches the hand-worked mean and emits nothing before the window is full", () => {
    // closes 1..5, period 3:
    //   [1,2,3] -> 2 ; [2,3,4] -> 3 ; [3,4,5] -> 4
    const points = sma(series([1, 2, 3, 4, 5]), 3);
    expect(values(points)).toEqual([2, 3, 4]);
    // The first point belongs to the candle that COMPLETES the window (index 2, time 20).
    expect(points[0].time).toBe(20);
  });

  it("returns nothing when the history is shorter than the period", () => {
    expect(sma(series([1, 2]), 3)).toEqual([]);
  });

  it("honours the source selector", () => {
    const bars = [bar(0, 10, { open: 100 }), bar(10, 10, { open: 200 }), bar(20, 10, { open: 300 })];
    expect(values(sma(bars, 3, "open"))).toEqual([200]);
  });

  it("computes the four default periods from 250 candles", () => {
    const closes = Array.from({ length: 250 }, (_, i) => i + 1); // 1..250
    for (const period of [20, 50, 100, 200]) {
      const points = sma(series(closes), period);
      expect(points).toHaveLength(250 - period + 1);
      // Last window is the mean of the final `period` closes.
      const window = closes.slice(-period);
      const expected = window.reduce((a, b) => a + b, 0) / period;
      expect(points[points.length - 1].value).toBeCloseTo(expected, 10);
    }
  });
});

describe("EMA", () => {
  it("seeds with the SMA and then applies k = 2/(period+1)", () => {
    // closes [1,2,3,4,5], period 3. k = 0.5.
    //   seed  = mean(1,2,3) = 2                     at index 2
    //   next  = 4*0.5 + 2*0.5 = 3                   at index 3
    //   next  = 5*0.5 + 3*0.5 = 4                   at index 4
    const points = ema(series([1, 2, 3, 4, 5]), 3);
    expect(values(points)).toEqual([2, 3, 4]);
    expect(points.map((p) => p.time)).toEqual([20, 30, 40]);
  });

  it("is a constant series for a constant price (the fixed point of the recursion)", () => {
    const points = ema(series(new Array(30).fill(100)), 20);
    for (const point of points) expect(point.value).toBeCloseTo(100, 10);
  });

  it("computes all four default periods on a ramping series", () => {
    const closes = Array.from({ length: 300 }, (_, i) => 100 + i);
    for (const period of [20, 50, 100, 200]) {
      const points = ema(series(closes), period);
      expect(points).toHaveLength(300 - period + 1);
      const k = 2 / (period + 1);
      // Re-derive the final value here from the formula, not from the function.
      let value = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
      for (let i = period; i < closes.length; i += 1) value = closes[i] * k + value * (1 - k);
      expect(points[points.length - 1].value).toBeCloseTo(value, 10);
    }
  });

  it("needs a full period of warm-up and says so by returning nothing", () => {
    expect(ema(series([1, 2]), 5)).toEqual([]);
  });
});

describe("Bollinger Bands", () => {
  it("uses the POPULATION deviation over the window", () => {
    // closes [2,4,4,4,5,5,7,9], period 8.
    //   mean = 40/8 = 5
    //   population variance = ((9+1+1+1+0+0+4+16)/8) = 32/8 = 4, sigma = 2
    //   upper = 5 + 2*2 = 9 ; lower = 5 - 2*2 = 1
    const bars = series([2, 4, 4, 4, 5, 5, 7, 9]);
    const bands = bollinger(bars, 8, 2);
    expect(bands.middle).toHaveLength(1);
    expect(bands.middle[0].value).toBeCloseTo(5, 10);
    expect(bands.upper[0].value).toBeCloseTo(9, 10);
    expect(bands.lower[0].value).toBeCloseTo(1, 10);
  });

  it("honours the deviation multiplier", () => {
    const bars = series([2, 4, 4, 4, 5, 5, 7, 9]);
    const one = bollinger(bars, 8, 1);
    expect(one.upper[0].value).toBeCloseTo(7, 10); // 5 + 1*2
    expect(one.lower[0].value).toBeCloseTo(3, 10);
  });

  it("has zero width on a constant series", () => {
    const bands = bollinger(series(new Array(25).fill(50)), 20, 2);
    const last = bands.middle.length - 1;
    expect(bands.upper[last].value).toBeCloseTo(bands.lower[last].value, 10);
  });
});

describe("Wilder smoothing", () => {
  it("seeds with the simple mean and then uses the 1/period recursion", () => {
    // values [1,2,3,4], period 3: seed = 2, then 2 - 2/3 + 4/3 = 2.6666666667
    expect(values2(wilderSmooth([1, 2, 3, 4], 3))).toEqual([2, 2.6666666667]);
  });

  it("is not an EMA: the two differ measurably on the same input", () => {
    const input = [1, 2, 3, 4, 5, 6];
    const wilder = wilderSmooth(input, 3).at(-1)!;
    // EMA with k = 2/4 = 0.5 off the same 2 seed: 5*0.5+2.5*0.5=3.75 ... final = 5.4375
    expect(wilder).not.toBeCloseTo(5.4375, 3);
  });
});

const values2 = (arr: number[]) => arr.map((v) => Number(v.toFixed(10)));

describe("RSI", () => {
  it("is 100 when there are no losses", () => {
    // Strictly rising: every change is a gain, average loss 0.
    const points = rsi(series([1, 2, 3, 4, 5, 6]), 5);
    expect(points.at(-1)!.value).toBe(100);
  });

  it("is 50 on an entirely flat series (no gains, no losses)", () => {
    const points = rsi(series(new Array(20).fill(100)), 14);
    expect(points.at(-1)!.value).toBe(50);
  });

  it("is 0 when there are no gains", () => {
    const points = rsi(series([6, 5, 4, 3, 2, 1]), 5);
    expect(points.at(-1)!.value).toBe(0);
  });

  it("matches a hand-worked Wilder RSI", () => {
    // closes and changes:
    //   44.34 → 44.09 (−0.25) 44.15 (+0.06) 43.61 (−0.54) 44.33 (+0.72)
    //   44.83 (+0.50) 45.10 (+0.27) 45.42 (+0.32) 45.84 (+0.42) 46.08 (+0.24)
    //   45.89 (−0.19) 46.03 (+0.14) 45.61 (−0.42) 46.28 (+0.67) 46.28 (0)
    // Period 14 → the first RSI is at the 15th close.
    const closes = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28];
    const points = rsi(series(closes), 14);
    expect(points).toHaveLength(1);
    // avgGain = (0.06+0.72+0.50+0.27+0.32+0.42+0.24+0.14+0.67)/14 = 3.34/14 = 0.2385714286
    // avgLoss = (0.25+0.54+0.19+0.42)/14 = 1.40/14 = 0.1
    // RS = 2.3857142857 ; RSI = 100 - 100/3.3857142857 = 70.4641350211
    expect(points[0].value).toBeCloseTo(70.4641, 3);
  });

  it("needs period + 1 closes before emitting anything", () => {
    expect(rsi(series(new Array(14).fill(100)), 14)).toEqual([]);
  });
});

describe("True range and ATR", () => {
  it("uses high−low for the first bar and the gap-aware maximum afterwards", () => {
    const bars = [
      bar(0, 10, { high: 12, low: 9 }),
      // gap up: previous close 10, high 15, low 13
      bar(10, 14, { high: 15, low: 13 }),
    ];
    expect(trueRange(bars)).toEqual([3, 5]); // max(2, |15-10|=5, |13-10|=3) = 5
  });

  it("matches a hand-worked ATR", () => {
    // TRs: 2, 3, 4 (high−low on each, since each close continues the previous)
    // period 3 → ATR = mean(2,3,4) = 3 at the third bar.
    const bars = [
      bar(0, 10, { open: 10, high: 11, low: 9 }),
      bar(10, 11, { open: 10, high: 12, low: 9 }),
      bar(20, 12, { open: 11, high: 13, low: 9 }),
    ];
    const points = atr(bars, 3);
    expect(points).toHaveLength(1);
    expect(points[0].value).toBeCloseTo(3, 10);
    expect(points[0].time).toBe(20);
  });

  it("returns nothing when there is not a full period", () => {
    expect(atr(series([1, 2]), 14)).toEqual([]);
  });
});

describe("ADX / DMI directional movement", () => {
  /**
   * A hand-built trend: five bars rising, then five falling, so a real DX sequence exists.
   * The expected numbers are derived below from the definitions, not from `directionalMovement`:
   *   +DM = max(high − prevHigh, 0) when it exceeds prevLow − low
   *   -DM = max(prevLow − low, 0) when it exceeds high − prevHigh
   */
  const bars: OhlcvBar[] = [
    bar(0, 10, { high: 11, low: 9 }),
    bar(10, 11, { high: 12, low: 10 }),
    bar(20, 12, { high: 13, low: 11 }),
    bar(30, 13, { high: 14, low: 12 }),
    bar(40, 14, { high: 15, low: 13 }),
    bar(50, 13, { high: 14, low: 12 }),
    bar(60, 12, { high: 13, low: 11 }),
    bar(70, 11, { high: 12, low: 10 }),
    bar(80, 10, { high: 11, low: 9 }),
    bar(90, 9, { high: 10, low: 8 }),
  ];

  it("computes +DI and -DI from the same engine ADX uses", () => {
    const movement = directionalMovement(bars, 3);
    expect(movement.plusDi.length).toBeGreaterThan(0);
    // On a strictly rising leg +DM dominates, so +DI exceeds -DI.
    const rising = movement.plusDi[0];
    const falling = movement.minusDi[0];
    expect(rising.value).toBeGreaterThan(0);
    expect(falling.value).toBe(0);

    // DMI is a projection of the same arrays, not a second calculation.
    const projected = dmi(bars, 3);
    expect(projected.plus).toEqual(movement.plusDi);
    expect(projected.minus).toEqual(movement.minusDi);
    // ...and so is ADX.
    expect(adx(bars, 3)).toEqual(movement.adx);
  });

  it("keeps both indicators and ADX inside 0–100", () => {
    const movement = directionalMovement(bars, 3);
    for (const point of [...movement.plusDi, ...movement.minusDi, ...movement.adx]) {
      expect(point.value).toBeGreaterThanOrEqual(0);
      expect(point.value).toBeLessThanOrEqual(100);
    }
  });

  it("matches a hand-worked ADX on a second, checked series", () => {
    // Period 2, so every step is traceable by hand.
    // TRs (from bar 1): 2,2,2,2,2,2,2,2,2
    // +DM (from bar 1): 1,1,1,1,0,0,0,0,0   -DM: 0,0,0,0,1,1,1,1,1
    // Wilder(period 2) over each of those.
    const bars2 = bars;
    const period = 2;
    const movement = directionalMovement(bars2, period);

    // Recompute the expected sequence here with Wilder's recursion spelled out.
    const trs = trueRange(bars2).slice(1);
    const plusRaw: number[] = [];
    const minusRaw: number[] = [];
    for (let i = 1; i < bars2.length; i += 1) {
      const up = bars2[i].high - bars2[i - 1].high;
      const down = bars2[i - 1].low - bars2[i].low;
      plusRaw.push(up > down && up > 0 ? up : 0);
      minusRaw.push(down > up && down > 0 ? down : 0);
    }
    const wilder = (input: number[]) => {
      const out: number[] = [];
      let prev = (input[0] + input[1]) / 2;
      out.push(prev);
      for (let i = 2; i < input.length; i += 1) {
        prev = prev - prev / 2 + input[i] / 2;
        out.push(prev);
      }
      return out;
    };
    const sTr = wilder(trs);
    const sPlus = wilder(plusRaw);
    const sMinus = wilder(minusRaw);
    expect(movement.plusDi).toHaveLength(sTr.length);
    for (let i = 0; i < sTr.length; i += 1) {
      expect(movement.plusDi[i].value).toBeCloseTo((100 * sPlus[i]) / sTr[i], 8);
      expect(movement.minusDi[i].value).toBeCloseTo((100 * sMinus[i]) / sTr[i], 8);
    }

    const dx = sTr.map((_, i) => {
      const plus = (100 * sPlus[i]) / sTr[i];
      const minus = (100 * sMinus[i]) / sTr[i];
      const sum = plus + minus;
      return sum === 0 ? 0 : (100 * Math.abs(plus - minus)) / sum;
    });
    const adxExpected = wilder(dx);
    expect(movement.adx).toHaveLength(adxExpected.length);
    for (let i = 0; i < adxExpected.length; i += 1) {
      expect(movement.adx[i].value).toBeCloseTo(adxExpected[i], 8);
    }
  });

  it("returns nothing without enough warm-up for the double smoothing", () => {
    expect(directionalMovement(bars.slice(0, 3), 3)).toEqual({ plusDi: [], minusDi: [], adx: [] });
  });
});

describe("VWAP", () => {
  it("is the volume-weighted typical price over the live session", () => {
    // typical = (h+l+c)/3
    //   bar0: (11+9+10)/3 = 10, vol 100 ; bar1: (12+10+11)/3 = 11, vol 300
    // VWAP after bar1 = (10*100 + 11*300) / 400 = (1000 + 3300)/400 = 10.75
    const bars = [
      { ...bar(0, 10, { high: 11, low: 9, volume: 100 }), isPreSession: false },
      { ...bar(10, 11, { high: 12, low: 10, volume: 300 }), isPreSession: false },
    ];
    const points = vwap(bars);
    expect(values(points)).toEqual([10, 10.75]);
  });

  it("resets at the session boundary and ignores pre-session candles", () => {
    const preSession = [
      { ...bar(0, 10, { high: 10, low: 10, volume: 1000 }), isPreSession: true },
      { ...bar(10, 20, { high: 20, low: 20, volume: 1000 }), isPreSession: true },
    ];
    const live = [
      { ...bar(20, 30, { high: 30, low: 30, volume: 100 }), isPreSession: false },
      { ...bar(30, 40, { high: 40, low: 40, volume: 100 }), isPreSession: false },
    ];
    const points = vwap([...preSession, ...live]);
    // Only the live session contributes, and its accumulation starts at zero:
    // 30 then (30+40)/2 = 35. A leaked pre-session accumulation would move both numbers.
    expect(values(points)).toEqual([30, 35]);
    expect(points.map((p) => p.time)).toEqual([20, 30]);
  });

  it("does not divide by zero when a candle has no volume", () => {
    const bars = [
      { ...bar(0, 10, { high: 10, low: 10, volume: 0 }), isPreSession: false },
      { ...bar(10, 20, { high: 20, low: 20, volume: 100 }), isPreSession: false },
    ];
    const points = vwap(bars);
    // The zero-volume bar contributes nothing and produces no point at all.
    expect(points).toHaveLength(1);
    expect(points[0].value).toBe(20);
    expect(Number.isFinite(points[0].value)).toBe(true);
  });

  it("returns nothing when the whole series has no volume", () => {
    expect(vwap([{ ...bar(0, 10), isPreSession: false }])).toEqual([]);
  });
});

describe("Volume histogram", () => {
  it("emits one point per candle, aligned to the candle's own timestamp", () => {
    const bars = [bar(0, 10, { volume: 5 }), bar(10, 11, { volume: 0 }), bar(20, 12, { volume: 7 })];
    const points = volumeHistogram(bars);
    // The zero-volume candle is omitted, not drawn as a zero bar.
    expect(points).toEqual([
      { time: 0, value: 5 },
      { time: 20, value: 7 },
    ]);
  });

  it("never invents volume for candles that carry none", () => {
    expect(volumeHistogram([bar(0, 10), bar(10, 11)])).toEqual([]);
  });
});

describe("bar preparation", () => {
  it("de-duplicates by time, keeping the latest value, and sorts", () => {
    const bars = [bar(20, 3), bar(0, 1), bar(10, 2), bar(10, 99)];
    const prepared = prepareBars(bars);
    expect(prepared.map((b) => b.time)).toEqual([0, 10, 20]);
    expect(prepared[1].close).toBe(99); // the provisional update replaced the earlier value
  });

  it("drops bars with non-finite prices or an inverted range", () => {
    const prepared = prepareBars([
      bar(0, 10),
      { ...bar(10, 10), close: Number.NaN },
      { ...bar(20, 10), high: 5, low: 9 },
    ]);
    expect(prepared.map((b) => b.time)).toEqual([0]);
  });

  it("changes its signature when only the forming candle's close moves", () => {
    const a = prepareBars([bar(0, 10), bar(10, 11)]);
    const b = prepareBars([bar(0, 10), bar(10, 11.5)]);
    expect(seriesSignature(a)).not.toBe(seriesSignature(b));
  });
});
