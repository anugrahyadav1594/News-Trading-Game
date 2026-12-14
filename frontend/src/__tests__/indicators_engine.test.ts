/**
 * Indicator engine behaviour end to end: store semantics, duplicate refusal, multiple
 * indicators at once, remove/hide/parameter change, stock + timeframe switching, and the
 * provisional-candle contract (replace the forming point, append only on a real new candle).
 *
 * These assert OBSERVABLE NUMBERS through `calculateIndicator` on real-shaped OHLCV, so a
 * stale series or a cross-stock leak fails here rather than being masked by a passing render.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { useIndicatorStore, isDuplicate } from "../store/indicatorStore";
import { calculateIndicator, prepareBars, seriesSignature, calculationKeys } from "../lib/indicators/calculate";
import { INDICATOR_CATALOG, definitionFor, sameIndicator, describeParameters } from "../lib/indicators/types";
import type { IndicatorConfig, OhlcvBar } from "../lib/indicators/types";

const bar = (time: number, close: number, over: Partial<OhlcvBar> = {}): OhlcvBar => ({
  time,
  open: over.open ?? close,
  high: over.high ?? close + 1,
  low: over.low ?? close - 1,
  close,
  volume: over.volume ?? 100,
  ...over,
});

/** A deterministic upward ramp — distinct stocks get different ramps, not different shapes. */
const ramp = (from: number, length: number, step = 1): OhlcvBar[] =>
  Array.from({ length }, (_, i) => bar(i * 10, from + i * step));

beforeEach(() => {
  useIndicatorStore.getState().reset();
});

describe("store", () => {
  it("adds an indicator with catalog defaults and marks it visible", () => {
    const id = useIndicatorStore.getState().add("RSI")!;
    expect(id).toBeTruthy();
    const [instance] = useIndicatorStore.getState().instances;
    expect(instance.kind).toBe("RSI");
    expect(instance.visible).toBe(true);
    // Defaults come from the catalog, not from a second copy of the numbers.
    expect(instance.config.period).toBe(definitionFor("RSI").defaults.period);
    expect(instance.config.period).toBe(14);
  });

  it("covers all ten catalogued indicators across the four categories", () => {
    const kinds = INDICATOR_CATALOG.map((entry) => entry.kind);
    expect(kinds).toEqual(["EMA", "SMA", "BOLLINGER", "VWAP", "VOLUME", "VOLUME_PROFILE", "RSI", "ADX", "DMI", "ATR"]);
    const categories = new Set(INDICATOR_CATALOG.map((entry) => entry.category));
    expect([...categories].sort()).toEqual(["momentum", "trend", "volatility", "volume"]);
    // Every entry carries the name + short description the panel shows.
    for (const entry of INDICATOR_CATALOG) {
      expect(entry.label.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(10);
    }
  });

  it("refuses a second instance with identical parameters", () => {
    useIndicatorStore.getState().add("EMA", { period: 20 });
    expect(useIndicatorStore.getState().add("EMA", { period: 20 })).toBeNull();
    expect(useIndicatorStore.getState().instances).toHaveLength(1);
  });

  it("allows the same kind at a different period, and different kinds outright", () => {
    for (const period of [20, 50, 100, 200]) {
      expect(useIndicatorStore.getState().addPreset("EMA", period)).toBeTruthy();
    }
    expect(useIndicatorStore.getState().addPreset("SMA", 20)).toBeTruthy();
    expect(useIndicatorStore.getState().instances).toHaveLength(5);
  });

  it("refuses an edit that would collide with another instance, and keeps the old config", () => {
    const first = useIndicatorStore.getState().add("EMA", { period: 20 })!;
    useIndicatorStore.getState().add("EMA", { period: 50 });
    const result = useIndicatorStore.getState().updateConfig(first, { period: 50 });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("EMA");
    const unchanged = useIndicatorStore.getState().instances.find((i) => i.id === first)!;
    expect(unchanged.config.period).toBe(20);
  });

  it("rejects invalid parameters instead of clamping them silently", () => {
    const id = useIndicatorStore.getState().add("RSI")!;
    for (const period of [0, -5, 2.5, 401, Number.NaN]) {
      const result = useIndicatorStore.getState().updateConfig(id, { period });
      expect(result.ok).toBe(false);
      expect(result.reason).toBeTruthy();
    }
    // The valid value still applies, and the refusal left no trace.
    expect(useIndicatorStore.getState().updateConfig(id, { period: 21 }).ok).toBe(true);
    expect(useIndicatorStore.getState().instances[0].config.period).toBe(21);
  });

  it("hides, shows and removes one instance without touching the others", () => {
    const a = useIndicatorStore.getState().add("EMA", { period: 20 })!;
    const b = useIndicatorStore.getState().add("RSI")!;

    useIndicatorStore.getState().toggleVisible(a);
    let instances = useIndicatorStore.getState().instances;
    expect(instances.find((i) => i.id === a)!.visible).toBe(false);
    expect(instances.find((i) => i.id === b)!.visible).toBe(true);

    useIndicatorStore.getState().toggleVisible(a);
    expect(useIndicatorStore.getState().instances.find((i) => i.id === a)!.visible).toBe(true);

    useIndicatorStore.getState().remove(a);
    instances = useIndicatorStore.getState().instances;
    expect(instances.map((i) => i.id)).toEqual([b]);
  });

  it("closes the settings form when its indicator is removed", () => {
    const id = useIndicatorStore.getState().add("ATR")!;
    useIndicatorStore.getState().openSettings(id);
    expect(useIndicatorStore.getState().settingsFor).toBe(id);
    useIndicatorStore.getState().remove(id);
    expect(useIndicatorStore.getState().settingsFor).toBeNull();
  });

  it("clears everything without touching anything else", () => {
    useIndicatorStore.getState().add("EMA");
    useIndicatorStore.getState().add("RSI");
    useIndicatorStore.getState().clearAll();
    expect(useIndicatorStore.getState().instances).toEqual([]);
  });

  it("treats sameIndicator as parameter equality, not object identity", () => {
    const config: IndicatorConfig = { ...definitionFor("EMA").defaults };
    const other: IndicatorConfig = { ...config };
    expect(sameIndicator({ kind: "EMA", config }, { kind: "EMA", config: other })).toBe(true);
    expect(sameIndicator({ kind: "EMA", config }, { kind: "SMA", config: other })).toBe(false);
    expect(isDuplicate([], "EMA", config)).toBe(false);
  });

  it("describes parameters in the panel's own words", () => {
    expect(describeParameters("EMA", { ...definitionFor("EMA").defaults, period: 50 })).toContain("50");
    expect(describeParameters("VOLUME_PROFILE", { ...definitionFor("VOLUME_PROFILE").defaults, bins: 24 })).toContain("24");
  });
});

describe("calculation", () => {
  it("produces the overlay series for every overlay kind", () => {
    const bars = ramp(100, 60);
    for (const kind of ["EMA", "SMA", "VWAP"] as const) {
      const result = calculateIndicator({ kind, config: definitionFor(kind).defaults }, bars);
      expect(Object.keys(result.series).length).toBeGreaterThan(0);
    }
    const bands = calculateIndicator({ kind: "BOLLINGER", config: definitionFor("BOLLINGER").defaults }, bars);
    expect(bands.series.upper!.length).toBeGreaterThan(0);
    expect(bands.series.middle!.length).toBe(bands.series.upper!.length);
    expect(bands.series.lower!.length).toBe(bands.series.upper!.length);
    // On a monotone ramp the bands are ordered.
    const i = bands.series.upper!.length - 1;
    expect(bands.series.upper![i].value).toBeGreaterThan(bands.series.middle![i].value);
    expect(bands.series.middle![i].value).toBeGreaterThan(bands.series.lower![i].value);
  });

  it("produces the lower-pane series for every pane kind", () => {
    const bars = ramp(100, 80);
    const volume = calculateIndicator({ kind: "VOLUME", config: definitionFor("VOLUME").defaults }, bars);
    expect(volume.series.volume!.length).toBe(bars.length);

    for (const kind of ["RSI", "ADX", "DMI", "ATR"] as const) {
      expect(definitionFor(kind).pane).toBe("lower");
      const result = calculateIndicator({ kind, config: definitionFor(kind).defaults }, bars);
      expect(Object.values(result.series).some((s) => s.length > 0)).toBe(true);
      // A lower-pane series carries nothing on the price scale.
      for (const points of Object.values(result.series)) {
        for (const point of points) expect(Number.isFinite(point.value)).toBe(true);
      }
    }
  });

  it("declares the pane each kind belongs to", () => {
    // Overlays ride the price scale; Volume Profile is a right-axis ribbon; the rest get
    // their own lower pane.
    for (const kind of ["EMA", "SMA", "BOLLINGER", "VWAP"] as const) {
      expect(definitionFor(kind).pane).toBe("overlay");
    }
    expect(definitionFor("VOLUME_PROFILE").pane).toBe("profile");
    for (const kind of ["VOLUME", "RSI", "ADX", "DMI", "ATR"] as const) {
      expect(definitionFor(kind).pane).toBe("lower");
    }
  });

  it("runs several indicators at once without any of them reading another's state", () => {
    const bars = ramp(100, 120);
    const configs = ["EMA", "SMA", "BOLLINGER", "VWAP", "VOLUME", "RSI", "ATR"].map((kind) => ({
      kind: kind as never,
      config: definitionFor(kind as never).defaults,
    }));
    const together = configs.map((config) => calculateIndicator(config, bars));
    // Each result is identical to the same indicator run on its own.
    const alone = configs.map((config) => calculateIndicator(config, bars));
    expect(together.map((r) => seriesSignatureOf(r))).toEqual(alone.map((r) => seriesSignatureOf(r)));
  });

  it("emits nothing rather than a half-warmed line when history is short", () => {
    const config = { ...definitionFor("EMA").defaults, period: 200 };
    expect(calculateIndicator({ kind: "EMA", config }, ramp(100, 50)).series.ema).toEqual([]);
    // Exactly one bar short of the period is still short: the seed needs `period` candles.
    expect(calculateIndicator({ kind: "EMA", config }, ramp(100, 199)).series.ema).toEqual([]);
    const exactly = calculateIndicator({ kind: "EMA", config }, ramp(100, 200)).series.ema!;
    expect(exactly).toHaveLength(1);
    // The seed is the SMA of the window, so it equals the plain mean of 100..299.
    expect(exactly[0].value).toBeCloseTo((100 + 299) / 2, 8);
    expect(exactly[0].time).toBe(199 * 10);
  });

  it("never returns data from a previously calculated stock (no caching across datasets)", () => {
    const stockA = ramp(1000, 60);
    const stockB = ramp(10, 60, 0.5);
    const config = { kind: "SMA" as const, config: { ...definitionFor("SMA").defaults, period: 20 } };
    const a = calculateIndicator(config, stockA);
    const b = calculateIndicator(config, stockB);
    // Stock B's SMA must sit near its own prices, never near A's.
    const lastB = b.series.sma!.at(-1)!.value;
    expect(lastB).toBeLessThan(100);
    expect(a.series.sma!.at(-1)!.value).toBeGreaterThan(900);
  });

  it("changes its output when the timeframe changes the candle sequence", () => {
    // A zig-zag 1-minute series, and the same market aggregated to 5-minute candles.
    const oneMinute = Array.from({ length: 80 }, (_, i) => bar(i * 10, 100 + (i % 2 === 0 ? i * 0.5 : -i * 0.5)));
    const fiveMinute = Array.from({ length: 16 }, (_, i) => {
      const slice = oneMinute.slice(i * 5, i * 5 + 5);
      const closes = slice.map((b) => b.close);
      return bar(i * 50, closes.at(-1)!, {
        open: closes[0],
        high: Math.max(...closes) + 1,
        low: Math.min(...closes) - 1,
      });
    });
    const config = { kind: "RSI" as const, config: definitionFor("RSI").defaults };
    const fast = calculateIndicator(config, oneMinute).series.rsi!;
    const slow = calculateIndicator(config, fiveMinute).series.rsi!;
    expect(fast.length).toBeGreaterThan(0);
    expect(slow.length).toBeGreaterThan(0);
    // Different sampling, different timestamps, different values.
    expect(fast.at(-1)!.time).not.toBe(slow.at(-1)!.time);
    expect(fast.at(-1)!.value).not.toBeCloseTo(slow.at(-1)!.value, 6);
  });

  it("only recalculates when the calculation keys change — and colour is not one of them", () => {
    const config = { ...definitionFor("EMA").defaults, period: 20 };
    const a = calculationKeys("EMA", config);
    expect(calculationKeys("EMA", { ...config })).toBe(a);
    // A parameter that changes the pixels' meaning forces a recalculation...
    expect(calculationKeys("EMA", { ...config, period: 50 })).not.toBe(a);
    expect(calculationKeys("SMA", config)).not.toBe(a);
    // ...whereas recolouring does not.
    expect(calculationKeys("EMA", { ...config, color: "#FF0000" })).toBe(a);
  });
});

describe("provisional candle contract", () => {
  it("replaces the forming point instead of appending a duplicate timestamp", () => {
    const closed = ramp(100, 30);
    const config = { kind: "SMA" as const, config: { ...definitionFor("SMA").defaults, period: 10 } };

    const beforeTick = calculateIndicator(config, closed);
    // Same candle, mid-update: same timestamp, new close.
    const ticked = [...closed.slice(0, -1), { ...closed.at(-1)!, close: closed.at(-1)!.close + 25 }];
    const afterTick = calculateIndicator(config, ticked);

    const times = (points: { time: number }[]) => points.map((p) => p.time);
    // Timestamp count is unchanged: a provisional update is not a new candle.
    expect(new Set(times(afterTick.series.sma!)).size).toBe(times(afterTick.series.sma!).length);
    expect(times(afterTick.series.sma!)).toEqual(times(beforeTick.series.sma!));
    // ...but the value moved, because the last point was replaced.
    expect(afterTick.series.sma!.at(-1)!.value).not.toBe(beforeTick.series.sma!.at(-1)!.value);
    expect(afterTick.series.sma!.at(-1)!.value).toBeGreaterThan(beforeTick.series.sma!.at(-1)!.value);
  });

  it("appends exactly one point when a genuinely new candle arrives", () => {
    const closed = ramp(100, 30);
    const config = { kind: "SMA" as const, config: { ...definitionFor("SMA").defaults, period: 10 } };
    const before = calculateIndicator(config, closed).series.sma!;
    const after = calculateIndicator(config, [...closed, bar(300, 131)]).series.sma!;
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)!.time).toBe(300);
    expect(before.every((point, i) => point.time === after[i].time && point.value === after[i].value)).toBe(true);
  });
});

/**
 * Stable signature of an arbitrary calculation result, for the isolation test. Covers every
 * point's timestamp AND value, so a value leak from another indicator would change it.
 */
function seriesSignatureOf(result: ReturnType<typeof calculateIndicator>) {
  return Object.entries(result.series)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, points]) => `${key}:${points.map((p) => `${p.time}@${p.value.toFixed(6)}`).join(",")}`)
    .join("|");
}

describe("bar preparation guards", () => {
  it("keeps the authoritative order even when input arrives out of order", () => {
    const prepared = prepareBars([bar(20, 3), bar(0, 1), bar(10, 2)]);
    expect(prepared.map((b) => b.time)).toEqual([0, 10, 20]);
  });
});
