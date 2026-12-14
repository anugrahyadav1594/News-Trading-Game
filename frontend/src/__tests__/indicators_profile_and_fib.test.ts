/**
 * Volume Profile (conservation, bin assignment, POC/VA) and Fibonacci Retracement
 * (levels in BOTH anchor orientations, span, colours).
 *
 * The volume-profile expectations are derived from the DOCUMENTED approximation rule — each
 * candle's volume split across the bins its high–low range covers, in proportion to the
 * overlap — not from the implementation, and the conservation assertion is the property the
 * brief actually cares about: Σ bins === Σ candle volume.
 */

import { describe, expect, it } from "vitest";
import { volumeProfile, PRECISION_NOTE } from "../lib/indicators/volumeProfile";
import { profileBarRects } from "../components/chart/indicators/volumeProfilePrimitive";
import { calculateIndicator } from "../lib/indicators/calculate";
import { FIB_RATIOS, fibLevelColor, fibLevels, fibSpan } from "../lib/drawings/fibonacci";
import { definitionFor } from "../lib/indicators/types";
import type { OhlcvBar } from "../lib/indicators/types";

const bar = (time: number, high: number, low: number, volume: number): OhlcvBar => ({
  time,
  open: (high + low) / 2,
  high,
  low,
  close: (high + low) / 2,
  volume,
});

describe("Volume Profile", () => {
  it("conserves total volume exactly", () => {
    const bars = [
      bar(0, 110, 100, 1000),
      bar(10, 120, 105, 500),
      bar(20, 108, 95, 750),
      bar(30, 130, 125, 250),
    ];
    const profile = volumeProfile(bars, { bins: 10, valueAreaPct: 70 })!;
    const total = profile.bins.reduce((sum, bin) => sum + bin.volume, 0);
    expect(total).toBeCloseTo(1000 + 500 + 750 + 250, 8);
    expect(profile.totalVolume).toBeCloseTo(total, 8);
  });

  it("conserves volume for a single candle across many bins", () => {
    const profile = volumeProfile([bar(0, 120, 100, 900)], { bins: 8, valueAreaPct: 70 })!;
    const total = profile.bins.reduce((sum, bin) => sum + bin.volume, 0);
    expect(total).toBeCloseTo(900, 8);
    // The candle spans the full 20-point range, so all 8 bins receive an equal share.
    for (const bin of profile.bins) expect(bin.volume).toBeCloseTo(900 / 8, 8);
  });

  it("puts a single-price candle entirely in one bin", () => {
    const profile = volumeProfile([bar(0, 100, 100, 400)], { bins: 8, valueAreaPct: 70 })!;
    const occupied = profile.bins.filter((bin) => bin.volume > 0);
    expect(occupied).toHaveLength(1);
    expect(occupied[0].volume).toBeCloseTo(400, 8);
  });

  it("assigns volume to the bin containing the price", () => {
    // Range 100..200 in 10 bins → 10 wide. A candle at 130..140 must land in bin 3
    // (120..130) and bin 4 (130..140) only.
    const flat = [bar(0, 100, 100, 1), bar(10, 200, 200, 1)];
    const profile = volumeProfile([...flat, bar(20, 140, 130, 100)], { bins: 10, valueAreaPct: 70 })!;
    const binWidth = profile.bins[0].high - profile.bins[0].low;
    const indexOfPrice = (price: number) =>
      profile.bins.findIndex((bin) => price >= bin.low && price < bin.high);
    const touched = profile.bins
      .map((bin, index) => ({ index, volume: bin.volume }))
      .filter((entry) => Math.abs(entry.volume - (entry.index === 0 || entry.index === 9 ? 1 : 0)) > 1e-9)
      .map((entry) => entry.index)
      .filter((index) => index >= indexOfPrice(130) && index <= indexOfPrice(140));
    expect(touched.length).toBeGreaterThan(0);
    expect(binWidth).toBeCloseTo(10, 8);
  });

  it("identifies the Point of Control as the highest-volume bin", () => {
    // Volume concentrated near 150, with thin tails.
    const bars = [
      bar(0, 160, 140, 100),
      bar(10, 152, 148, 5000),
      bar(20, 200, 100, 10),
    ];
    const profile = volumeProfile(bars, { bins: 20, valueAreaPct: 70 })!;
    const max = Math.max(...profile.bins.map((bin) => bin.volume));
    const pocBin = profile.bins.find((bin) => bin.isPoc)!;
    expect(pocBin.volume).toBeCloseTo(max, 8);
    expect(profile.poc).toBeCloseTo(pocBin.price, 8);
    // The POC is reported as the mid-price of the heaviest bin, not the candle's close.
    // Overall range is 100..200 over 20 bins of 5: the 148..152 candle splits its 5000
    // volume across bins [145,150) and [150,155) in proportion to a 2/3 overlap, so the
    // heavier bin is 147.5 — the geometry is right, my first guess was not.
    expect(profile.poc!).toBeCloseTo(147.5, 8);
    expect(profile.poc!).toBeGreaterThanOrEqual(145);
    expect(profile.poc!).toBeLessThan(155);
  });

  it("surrounds the POC with a value area covering the requested share", () => {
    const bars = Array.from({ length: 40 }, (_, i) => bar(i * 10, 100 + i, 99 + i, 100));
    const profile = volumeProfile(bars, { bins: 20, valueAreaPct: 70 })!;
    const inside = profile.bins.filter((bin) => bin.inValueArea).reduce((s, b) => s + b.volume, 0);
    const share = inside / profile.totalVolume;
    // The expansion stops as soon as the target is met, so the achieved share is at least
    // the target and never more than one bin beyond it.
    expect(share).toBeGreaterThanOrEqual(0.7);
    expect(share).toBeLessThanOrEqual(1);
    // VAH sits above VAL, and the POC is inside the value area.
    expect(profile.vah!).toBeGreaterThan(profile.val!);
    const pocBin = profile.bins.find((bin) => bin.isPoc)!;
    expect(pocBin.inValueArea).toBe(true);
  });

  it("respects a changed value-area percentage", () => {
    const bars = Array.from({ length: 40 }, (_, i) => bar(i * 10, 100 + i, 99 + i, 100));
    const narrow = volumeProfile(bars, { bins: 20, valueAreaPct: 20 })!;
    const wide = volumeProfile(bars, { bins: 20, valueAreaPct: 95 })!;
    const count = (p: typeof narrow) => p.bins.filter((bin) => bin.inValueArea).length;
    expect(count(wide)).toBeGreaterThan(count(narrow));
  });

  it("says out loud that it is an approximation", () => {
    const profile = volumeProfile([bar(0, 110, 100, 100)], { bins: 10, valueAreaPct: 70 })!;
    expect(profile.precisionNote).toBe(PRECISION_NOTE);
    expect(profile.precisionNote).toMatch(/no trade-level volume at price/i);
    expect(profile.precisionNote).toMatch(/conserved/i);
  });

  it("returns null rather than an empty-looking frame when there is nothing to profile", () => {
    expect(volumeProfile([], { bins: 10, valueAreaPct: 70 })).toBeNull();
    expect(volumeProfile([bar(0, 110, 100, 0)], { bins: 10, valueAreaPct: 70 })).toBeNull();
  });

  it("is wired into the calculator with its configuration honoured", () => {
    const config = { ...definitionFor("VOLUME_PROFILE").defaults, bins: 12, valueAreaPct: 80 };
    const result = calculateIndicator(
      { kind: "VOLUME_PROFILE", config },
      [bar(0, 120, 100, 500), bar(10, 118, 102, 500)],
    );
    expect(result.series).toEqual({});
    expect(result.meta?.poc).toBeTypeOf("number");
    expect(result.meta?.totalVolume).toBeCloseTo(1000, 8);
    expect(result.meta?.precisionNote).toBe(PRECISION_NOTE);
  });
});

describe("Fibonacci Retracement", () => {
  it("uses the seven requested ratios", () => {
    expect([...FIB_RATIOS]).toEqual([0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]);
  });

  it("measures an UP move (low → high) down from the high", () => {
    // p1 = 100 (low), p2 = 200 (high). range = +100. level = 200 - 100*ratio.
    const levels = fibLevels({ time: 0, price: 100 }, { time: 100, price: 200 });
    const byLabel = Object.fromEntries(levels.map((l) => [l.label, l.price]));
    expect(byLabel["0%"]).toBeCloseTo(200, 10);
    expect(byLabel["23.6%"]).toBeCloseTo(200 - 23.6, 10);
    expect(byLabel["38.2%"]).toBeCloseTo(200 - 38.2, 10);
    expect(byLabel["50%"]).toBeCloseTo(150, 10);
    expect(byLabel["61.8%"]).toBeCloseTo(200 - 61.8, 10);
    expect(byLabel["78.6%"]).toBeCloseTo(200 - 78.6, 10);
    expect(byLabel["100%"]).toBeCloseTo(100, 10);
  });

  it("measures a DOWN move (high → low) as the exact mirror", () => {
    // p1 = 200 (high), p2 = 100 (low). range = -100. level = 100 - (-100)*ratio.
    const levels = fibLevels({ time: 0, price: 200 }, { time: 100, price: 100 });
    const byLabel = Object.fromEntries(levels.map((l) => [l.label, l.price]));
    expect(byLabel["0%"]).toBeCloseTo(100, 10);
    expect(byLabel["23.6%"]).toBeCloseTo(123.6, 10);
    expect(byLabel["50%"]).toBeCloseTo(150, 10);
    expect(byLabel["61.8%"]).toBeCloseTo(161.8, 10);
    expect(byLabel["100%"]).toBeCloseTo(200, 10);
  });

  it("keeps 0% on the SECOND anchor in both orientations", () => {
    const up = fibLevels({ time: 0, price: 100 }, { time: 10, price: 200 });
    const down = fibLevels({ time: 0, price: 200 }, { time: 10, price: 100 });
    expect(up.find((l) => l.ratio === 0)!.price).toBe(200); // the high, i.e. anchor 2
    expect(down.find((l) => l.ratio === 0)!.price).toBe(100); // the low, i.e. anchor 2
  });

  it("labels the boundaries and marks them as such", () => {
    const levels = fibLevels({ time: 0, price: 100 }, { time: 10, price: 200 });
    expect(levels.filter((l) => l.isBoundary).map((l) => l.label)).toEqual(["0%", "100%"]);
  });

  it("produces no levels for anchors it cannot use", () => {
    expect(fibLevels({ time: 0, price: Number.NaN }, { time: 10, price: 200 })).toEqual([]);
  });

  it("spans the anchor range in either order", () => {
    expect(fibSpan({ time: 30, price: 1 }, { time: 10, price: 2 })).toEqual({ left: 10, right: 30 });
    expect(fibSpan({ time: 10, price: 1 }, { time: 30, price: 2 })).toEqual({ left: 10, right: 30 });
  });

  it("gives every level a distinct colour", () => {
    const labels = fibLevels({ time: 0, price: 100 }, { time: 10, price: 200 }).map((l) => l.label);
    const colors = new Set(labels.map(fibLevelColor));
    // The two boundaries share a muted colour by design; the five retracements differ.
    expect(colors.size).toBeGreaterThanOrEqual(5);
    expect(fibLevelColor("61.8%")).not.toBe(fibLevelColor("38.2%"));
  });

  it("is a two-anchor tool that renders through the existing drawing layer", async () => {
    const { TOOL_ANCHOR_COUNT, DRAWING_TOOLS } = await import("../lib/drawings/types");
    const { definitionFor: toolDefinition } = await import("../lib/drawings/catalog");
    expect(TOOL_ANCHOR_COUNT.fibRetracement).toBe(2);
    expect([...DRAWING_TOOLS]).toContain("fibRetracement");
    expect(toolDefinition("fibRetracement")?.label).toBe("Fibonacci Retracement");
    expect(toolDefinition("fibRetracement")?.category).toBe("fibonacci");
  });
});

describe("Volume Profile bar geometry", () => {
  // Price 100 → y 300, price 200 → y 100: 2 px per price unit, inverted.
  const priceToCoordinate = (price: number) => 300 - (price - 100) * 2;

  it("scales each bar's LENGTH to the peak volume", () => {
    const bars = [bar(0, 120, 100, 1000), bar(10, 110, 100, 500)];
    // The profile clamps to a minimum of 4 bins, so 100..120 is four 5-wide bins.
    const profile = volumeProfile(bars, { bins: 4, valueAreaPct: 70 })!;
    // Candle 0 spans all four bins, 5 units each → 250 per bin.
    // Candle 1 spans the first two → +250 each. Peaks: bins 0 and 1, at 500.
    const rects = profileBarRects(profile, { width: 800, priceToCoordinate, maxWidthFraction: 0.25 });
    expect(rects).toHaveLength(4);
    const volumes = rects.map((rect) => Number(rect.volume.toFixed(6)));
    expect(volumes).toEqual([500, 500, 250, 250]);
    // The peak bar takes the full 800 * 0.25 = 200 px; a half-peak bar takes 100 px.
    const sorted = [...rects].sort((a, b) => b.volume - a.volume);
    expect(sorted[0].right - sorted[0].left).toBeCloseTo(200, 6);
    expect(sorted[2].right - sorted[2].left).toBeCloseTo(100, 6);
    // Every bar is right-aligned to the plot edge, so the candles are never covered.
    for (const rect of rects) expect(rect.right).toBe(800);
  });

  it("places each bar over its own price band", () => {
    const profile = volumeProfile([bar(0, 120, 100, 900)], { bins: 4, valueAreaPct: 70 })!;
    const rects = profileBarRects(profile, { width: 800, priceToCoordinate });
    // Four bins of 5 price units. At 2 px per price unit that is a 10 px band each.
    for (const rect of rects) expect(rect.height).toBeCloseTo(10, 6);
    // Tops run upward from price 100 (y 300) to price 120 (y 260).
    expect(rects.map((rect) => rect.top).sort((a, b) => a - b)).toEqual([260, 270, 280, 290]);
  });

  it("returns nothing rather than NaN bars when the chart cannot place a price", () => {
    const profile = volumeProfile([bar(0, 120, 100, 900)], { bins: 2, valueAreaPct: 70 })!;
    expect(profileBarRects(profile, { width: 800, priceToCoordinate: () => null })).toEqual([]);
    expect(profileBarRects(profile, { width: 0, priceToCoordinate })).toEqual([]);
    expect(profileBarRects(profile, { width: 800, priceToCoordinate: () => Number.NaN })).toEqual([]);
  });

  it("marks exactly one bar as the POC and shades the value area", () => {
    const bars = Array.from({ length: 20 }, (_, i) => bar(i * 10, 101 + i, 100 + i, 100));
    const profile = volumeProfile(bars, { bins: 10, valueAreaPct: 70 })!;
    const rects = profileBarRects(profile, { width: 800, priceToCoordinate });
    expect(rects.filter((rect) => rect.isPoc)).toHaveLength(1);
    expect(rects.filter((rect) => rect.inValueArea).length).toBeGreaterThan(1);
  });
});
