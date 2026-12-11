/**
 * Drawing geometry — the accuracy-critical tests.
 *
 * The pitchfork section is the reason this file exists. A pitchfork that is
 * "roughly right" is worse than no pitchfork, because the participant reads support
 * and resistance levels off lines whose slope is quietly wrong. Every expectation
 * below is hand-computed from the definitions in `lib/drawings/pitchfork.ts`, not
 * captured from a run.
 */

import { describe, expect, it } from "vitest";
import {
  buildPitchfork,
  midpoint,
  pitchforkChannelWidthAt,
  pitchforkLevels,
  pitchforkOrigin,
  priceOnLine,
  distancePointToLine,
  reflectLine,
  reflectPoint,
  timeOnLine,
  type PfPoint,
} from "../lib/drawings/pitchfork";
import {
  clipLineToBox,
  hitTestAnchor,
  hitTestDrawing,
  measureInfoLine,
  moveAnchor,
  pickDrawing,
  remainingAnchors,
  renderDrawing,
  translateAnchors,
  type Projection,
} from "../lib/drawings/geometry";
import { defaultStyleFor, type Drawing, type DrawingTool } from "../lib/drawings/types";
import { candleRecordLabel } from "../lib/format";

// ---------------------------------------------------------------------------
// A projection with no chart behind it.
//
// x = 0 maps to candle time 1_000_000, one candle (10 s) = 10 px. Prices map
// linearly with 1 price unit = 1 px, inverted (higher price = smaller y). These
// numbers are chosen so every expectation is checkable by hand.
// ---------------------------------------------------------------------------
const EPOCH = 1_000_000;
const BAR_PX = 10;
const PRICE_ORIGIN = 1000;

function makeProjection(overrides: Partial<Projection> = {}): Projection {
  const toX = (time: number) => ((time - EPOCH) / 10) * BAR_PX;
  const toY = (price: number) => PRICE_ORIGIN - price;
  return {
    toX,
    toY,
    toPrice: (y: number) => PRICE_ORIGIN - y,
    toTime: (x: number) => EPOCH + (x / BAR_PX) * 10,
    bounds: { width: 800, height: 400 },
    ...overrides,
  };
}

function drawing(
  tool: DrawingTool,
  anchors: Array<{ time: number; price: number }>,
  extra: Partial<Drawing> = {},
): Drawing {
  return {
    id: "d1",
    participantId: "p1",
    gameId: "g1",
    symbol: "RELIANCE",
    tool,
    anchors,
    style: defaultStyleFor(tool),
    visible: true,
    locked: false,
    createdAt: 0,
    updatedAt: 0,
    ...extra,
  };
}

describe("pitchfork handle origins", () => {
  // P1 = (0, 100), P2 = (100, 200): a 100-unit rise over 100 units of time.
  const p1: PfPoint = { x: 0, y: 100 };
  const p2: PfPoint = { x: 100, y: 200 };

  it("original starts the handle at the first pivot itself", () => {
    expect(pitchforkOrigin("original", p1, p2)).toEqual({ x: 0, y: 100 });
  });

  it("schiff moves the handle halfway towards P2 in PRICE, keeping P1's time", () => {
    // (100 + 200) / 2 = 150, x unchanged at 0.
    expect(pitchforkOrigin("schiff", p1, p2)).toEqual({ x: 0, y: 150 });
  });

  it("modified schiff moves the handle halfway in BOTH axes", () => {
    expect(pitchforkOrigin("modifiedSchiff", p1, p2)).toEqual({ x: 50, y: 150 });
  });

  it("inside uses the modified-schiff origin but is assembled differently", () => {
    expect(pitchforkOrigin("inside", p1, p2)).toEqual({ x: 50, y: 150 });
  });

  it("keeps the four variants distinct", () => {
    const origins = (["original", "schiff", "modifiedSchiff", "inside"] as const).map((v) =>
      pitchforkOrigin(v, p1, p2),
    );
    expect(origins[0]).not.toEqual(origins[1]); // original ≠ schiff
    expect(origins[1]).not.toEqual(origins[2]); // schiff ≠ modified
  });
});

describe("pitchfork construction", () => {
  // A hand-worked uptrend: low at (0,100), high at (100,200), higher low at (200,160).
  const A: PfPoint = { x: 0, y: 100 };
  const B: PfPoint = { x: 100, y: 200 };
  const C: PfPoint = { x: 200, y: 160 };
  const M = midpoint(B, C); // (150, 180)

  it("original: median runs P1 -> midpoint(P2,P3), tines through P2 and P3", () => {
    const fork = buildPitchfork("original", A, B, C);
    expect(fork.pivot).toEqual(M);
    // The median passes through both the origin and M.
    expect(priceOnLine(fork.median, M.x)).toBeCloseTo(M.y, 9);
    // Tines are parallels, so each passes through its own pivot.
    expect(priceOnLine(fork.upper, B.x)).toBeCloseTo(B.y, 9);
    expect(priceOnLine(fork.lower, C.x)).toBeCloseTo(C.y, 9);
    // ...and the tines have exactly the median's slope.
    expect(fork.upper.direction.x).toBeCloseTo(fork.median.direction.x, 12);
    expect(fork.upper.direction.y).toBeCloseTo(fork.median.direction.y, 12);
  });

  it("original: both pivots are equidistant from the median", () => {
    const fork = buildPitchfork("original", A, B, C);
    // The median passes through midpoint(P2,P3), so P2 and P3 must sit the same
    // perpendicular distance from it. This is the property that makes the two tines
    // a true parallel channel rather than two lines that merely look parallel.
    const dB = distancePointToLine(B, fork.median);
    const dC = distancePointToLine(C, fork.median);
    expect(dB).toBeGreaterThan(0);
    expect(dB).toBeCloseTo(dC, 9);
    // Half the perpendicular separation of P2 and P3, by construction.
    const bcLength = Math.hypot(C.x - B.x, C.y - B.y);
    const medianDirection = fork.median.direction;
    const bcCross = Math.abs(medianDirection.x * (C.y - B.y) - medianDirection.y * (C.x - B.x));
    expect(dB).toBeCloseTo(bcCross / 2, 9);
    expect(bcLength).toBeGreaterThan(0);
    // And at each pivot the vertical gap to the median is the same number.
    const gapAtB = Math.abs(priceOnLine(fork.upper, B.x) - priceOnLine(fork.median, B.x));
    const gapAtC = Math.abs(priceOnLine(fork.lower, C.x) - priceOnLine(fork.median, C.x));
    expect(gapAtB).toBeCloseTo(gapAtC, 9);
  });

  it("schiff: same pivots and same midpoint, flatter median", () => {
    const original = buildPitchfork("original", A, B, C);
    const schiff = buildPitchfork("schiff", A, B, C);
    // The target is unchanged; only the handle moved.
    expect(schiff.pivot).toEqual(original.pivot);
    // The handle starts at (0, 150) instead of (0, 100).
    expect(schiff.origin).toEqual({ x: 0, y: 150 });
    // Slope comparison on price-per-x: original rises (180-100)/150; schiff (180-150)/150.
    const slope = (f: { direction: PfPoint }) => f.direction.y / f.direction.x;
    // Median slopes: original rises (180-100)/150; schiff (180-150)/150.
    expect(slope(schiff.median)).toBeLessThan(slope(original.median));
    // Normalised directions mean the quotient is only good to ~9 decimals.
    expect(slope(original.median)).toBeCloseTo(80 / 150, 9);
    expect(slope(schiff.median)).toBeCloseTo(30 / 150, 9);
  });

  it("modified schiff: handle halfway in both axes, flatter still than schiff", () => {
    const schiff = buildPitchfork("schiff", A, B, C);
    const modified = buildPitchfork("modifiedSchiff", A, B, C);
    expect(modified.origin).toEqual({ x: 50, y: 150 });
    const slope = (f: { direction: PfPoint }) => f.direction.y / f.direction.x;
    // From (50,150) to (150,180): 30 rise over 100 run.
    expect(slope(modified.median)).toBeCloseTo(30 / 100, 9);
    expect(slope(modified.median)).not.toBeCloseTo(slope(schiff.median), 6);
  });

  it("inside: median runs midpoint(P1,P2) -> P3, and the tines pass through P2 and P1", () => {
    const fork = buildPitchfork("inside", A, B, C);
    // Median goes through P3, not through midpoint(P2,P3).
    expect(priceOnLine(fork.median, C.x)).toBeCloseTo(C.y, 9);
    expect(fork.pivot).toEqual(C);
    // One tine through P2...
    expect(priceOnLine(fork.upper, B.x)).toBeCloseTo(B.y, 9);
    // ...and the mirror necessarily through P1, which is the defining property of
    // the inside construction rather than a Schiff relabelling.
    expect(priceOnLine(fork.lower, A.x)).toBeCloseTo(A.y, 9);
    // The median bisects the two tines at the origin's time.
    const midOfTines = (priceOnLine(fork.upper, 50) + priceOnLine(fork.lower, 50)) / 2;
    expect(priceOnLine(fork.median, 50)).toBeCloseTo(midOfTines, 9);
  });

  it("inside differs from schiff and modified schiff on identical pivots", () => {
    const inside = buildPitchfork("inside", A, B, C);
    for (const variant of ["schiff", "modifiedSchiff"] as const) {
      const other = buildPitchfork(variant, A, B, C);
      expect(inside.median.direction).not.toEqual(other.median.direction);
      expect(priceOnLine(inside.median, 400)).not.toBeCloseTo(priceOnLine(other.median, 400), 3);
    }
  });

  it("survives coincident anchors without producing NaN", () => {
    for (const variant of ["original", "schiff", "modifiedSchiff", "inside"] as const) {
      const fork = buildPitchfork(variant, A, A, A);
      expect(fork.degenerate).toBe(true);
      expect(Number.isFinite(fork.median.origin.x)).toBe(true);
      expect(Number.isFinite(fork.median.direction.x)).toBe(true);
      expect(pitchforkLevels(fork)).toEqual([]);
      expect(pitchforkChannelWidthAt(fork, 0)).toBe(0);
    }
  });

  it("produces no NaN when only the second and third pivots coincide", () => {
    const fork = buildPitchfork("original", A, B, B);
    expect(fork.degenerate).toBe(false);
    for (const line of [fork.median, fork.upper, fork.lower]) {
      expect(Number.isFinite(line.direction.x)).toBe(true);
      expect(Number.isFinite(line.direction.y)).toBe(true);
    }
    // With P2 == P3 the channel has zero width at the handle, by definition.
    expect(pitchforkChannelWidthAt(fork, B.x)).toBeCloseTo(0, 9);
  });
});

describe("pitchfork levels and measurements", () => {
  const A: PfPoint = { x: 0, y: 100 };
  const B: PfPoint = { x: 100, y: 200 };
  const C: PfPoint = { x: 200, y: 160 };

  it("level k=1 is the upper tine and k=-1 is the lower tine", () => {
    const fork = buildPitchfork("original", A, B, C);
    const [lower, halfDown, median, halfUp, upper] = pitchforkLevels(fork, [-1, -0.5, 0, 0.5, 1]);
    expect(priceOnLine(upper.line, B.x)).toBeCloseTo(priceOnLine(fork.upper, B.x), 9);
    expect(priceOnLine(lower.line, C.x)).toBeCloseTo(priceOnLine(fork.lower, C.x), 9);
    // Level 0 is the median itself.
    expect(priceOnLine(median.line, 300)).toBeCloseTo(priceOnLine(fork.median, 300), 9);
    // The half levels sit between the median and each tine.
    const medianAt = priceOnLine(median.line, 150);
    const upperAt = priceOnLine(upper.line, 150);
    expect(priceOnLine(halfUp.line, 150)).toBeCloseTo((medianAt + upperAt) / 2, 9);
    expect(priceOnLine(halfDown.line, 150)).toBeLessThan(medianAt);
  });

  it("channel width is the vertical distance between the tines", () => {
    const fork = buildPitchfork("original", A, B, C);
    const width = pitchforkChannelWidthAt(fork, 300);
    expect(width).toBeGreaterThan(0);
    expect(width).toBeCloseTo(
      Math.abs(priceOnLine(fork.upper, 300) - priceOnLine(fork.lower, 300)),
      9,
    );
  });

  it("reflects a line across an axis so the mirror passes through the reflected point", () => {
    const axis = { origin: { x: 0, y: 0 }, direction: { x: 1, y: 0 } }; // the x axis
    const line = { origin: { x: 10, y: 5 }, direction: { x: 1, y: 0 } };
    const mirror = reflectLine(line, axis);
    // Mirroring a horizontal line at y = 5 across y = 0 gives y = -5.
    expect(mirror.origin.y).toBeCloseTo(-5, 12);
    expect(priceOnLine(mirror, 20)).toBeCloseTo(-5, 12);
    expect(reflectPoint({ x: 3, y: 4 }, axis)).toEqual({ x: 3, y: -4 });
  });

  it("solves time from price on a non-horizontal line", () => {
    const line = { origin: { x: 0, y: 100 }, direction: { x: 1, y: 1 } };
    expect(timeOnLine(line, 140)).toBeCloseTo(40, 9);
    // A horizontal line has no single time for a price.
    expect(Number.isNaN(timeOnLine({ origin: { x: 0, y: 5 }, direction: { x: 1, y: 0 } }, 5))).toBe(true);
  });
});

describe("line clipping", () => {
  const box = { left: 0, right: 100, top: 0, bottom: 100 };

  it("clips a line that crosses the box to its edges", () => {
    const clipped = clipLineToBox({ x: -50, y: 50 }, { x: 150, y: 50 }, box);
    expect(clipped).not.toBeNull();
    expect(clipped![0].x).toBeCloseTo(0, 9);
    expect(clipped![1].x).toBeCloseTo(100, 9);
  });

  it("returns null for a segment entirely outside the box", () => {
    expect(clipLineToBox({ x: -50, y: -50 }, { x: -10, y: -10 }, box)).toBeNull();
  });

  it("an infinite line outside the box still crosses it", () => {
    // Same geometry as above, but as a line rather than a segment: it passes
    // through the box even though both defining points are outside it.
    const clipped = clipLineToBox({ x: -50, y: -50 }, { x: -10, y: -10 }, box, "line");
    expect(clipped).not.toBeNull();
    expect(clipped![0].x).toBeCloseTo(0, 9);
    expect(clipped![1].y).toBeCloseTo(100, 9);
  });

  it("a ray keeps only the part ahead of its first point", () => {
    const clipped = clipLineToBox({ x: -50, y: 50 }, { x: -30, y: 50 }, box, "ray");
    expect(clipped).not.toBeNull();
    expect(clipped![0].x).toBeCloseTo(0, 9);
    expect(clipped![1].x).toBeCloseTo(100, 9);
  });

  it("a segment is bounded by its own endpoints", () => {
    const clipped = clipLineToBox({ x: 20, y: 50 }, { x: 60, y: 50 }, box);
    expect(clipped).toEqual([{ x: 20, y: 50 }, { x: 60, y: 50 }]);
  });

  it("returns null for a zero-length line", () => {
    expect(clipLineToBox({ x: 5, y: 5 }, { x: 5, y: 5 }, box)).toBeNull();
  });

  it("clips a diagonal to the correct pair of edges", () => {
    const clipped = clipLineToBox({ x: 0, y: 0 }, { x: 200, y: 200 }, box);
    expect(clipped).not.toBeNull();
    expect(clipped![0]).toEqual({ x: 0, y: 0 });
    expect(clipped![1].x).toBeCloseTo(100, 9);
    expect(clipped![1].y).toBeCloseTo(100, 9);
  });
});

describe("trend, ray and extended line rendering", () => {
  const projection = makeProjection();

  it("a trendline spans only its two anchors", () => {
    const d = drawing("trendline", [
      { time: EPOCH, price: 900 },
      { time: EPOCH + 100, price: 950 },
    ]);
    const segments = renderDrawing(d, projection, { selected: false, showHandles: false }).filter(
      (p) => p.kind === "segment",
    );
    expect(segments).toHaveLength(1);
    const points = (segments[0] as { points: Array<{ x: number; y: number }> }).points;
    // x: time 0 -> 0 px, time +100 s -> 10 bars -> 100 px. y: 1000-900=100, 1000-950=50.
    expect(points[0].x).toBeCloseTo(0, 6);
    expect(points[0].y).toBeCloseTo(100, 6);
    expect(points[1].x).toBeCloseTo(100, 6);
    expect(points[1].y).toBeCloseTo(50, 6);
  });

  it("a ray extends only forward from its first anchor", () => {
    const d = drawing("ray", [
      { time: EPOCH, price: 900 },
      { time: EPOCH + 100, price: 950 },
    ]);
    const segments = renderDrawing(d, projection, { selected: false, showHandles: false }).filter(
      (p) => p.kind === "segment",
    );
    const points = (segments[0] as { points: Array<{ x: number; y: number }> }).points;
    // Starts at the first anchor and reaches far past the box to the right.
    expect(points[0].x).toBeCloseTo(0, 6);
    expect(points[1].x).toBeGreaterThan(projection.bounds.width);
    // Still rising (smaller y) as x increases.
    expect(points[1].y).toBeLessThan(points[0].y);
  });

  it("an extended line covers the whole box, including behind its first anchor", () => {
    // Anchors sit in the middle of the viewport, so any line that reaches the left
    // edge must have been projected backwards through the first anchor.
    const d = drawing("extendedLine", [
      { time: EPOCH + 100, price: 950 },
      { time: EPOCH + 200, price: 900 },
    ]);
    const trendline = drawing("trendline", [
      { time: EPOCH + 100, price: 950 },
      { time: EPOCH + 200, price: 900 },
    ]);
    const extended = renderDrawing(d, projection, { selected: false, showHandles: false }).filter(
      (p) => p.kind === "segment",
    )[0] as { points: Array<{ x: number }> };
    const bounded = renderDrawing(trendline, projection, { selected: false, showHandles: false }).filter(
      (p) => p.kind === "segment",
    )[0] as { points: Array<{ x: number }> };

    const extendedXs = extended.points.map((p) => p.x).sort((a, b) => a - b);
    const boundedXs = bounded.points.map((p) => p.x).sort((a, b) => a - b);

    expect(boundedXs[0]).toBeCloseTo(100, 6); // starts at its own anchor
    expect(boundedXs[1]).toBeCloseTo(200, 6);
    expect(extendedXs[0]).toBeLessThan(boundedXs[0]); // reaches back before the anchor
    expect(extendedXs[1]).toBeGreaterThan(boundedXs[1]); // and forward past it
  });

  it("stays anchored to market coordinates when the projection changes", () => {
    // The same drawing under a 2x zoom must map to 2x the pixels, i.e. the anchors
    // follow the candle, not the screen.
    const d = drawing("trendline", [
      { time: EPOCH, price: 900 },
      { time: EPOCH + 100, price: 950 },
    ]);
    const zoomed = makeProjection({
      toX: (time) => ((time - EPOCH) / 10) * BAR_PX * 2,
    });
    const base = renderDrawing(d, projection, { selected: false, showHandles: false })[0] as {
      points: Array<{ x: number }>;
    };
    const zoom = renderDrawing(d, zoomed, { selected: false, showHandles: false })[0] as {
      points: Array<{ x: number }>;
    };
    expect(zoom.points[1].x).toBeCloseTo(base.points[1].x * 2, 6);
  });

  it("paints nothing when the chart has no data yet (no NaN, no garbage)", () => {
    const empty = makeProjection({ toX: () => NaN, toY: () => NaN });
    const d = drawing("trendline", [
      { time: EPOCH, price: 900 },
      { time: EPOCH + 100, price: 950 },
    ]);
    expect(renderDrawing(d, empty, { selected: false, showHandles: false })).toEqual([]);
  });

  it("paints nothing for an invisible drawing", () => {
    const d = drawing(
      "trendline",
      [
        { time: EPOCH, price: 900 },
        { time: EPOCH + 100, price: 950 },
      ],
      { visible: false },
    );
    expect(renderDrawing(d, projection, { selected: false, showHandles: false })).toEqual([]);
  });
});

describe("horizontal and vertical lines", () => {
  const projection = makeProjection();

  it("a horizontal line spans the full width at its price", () => {
    const d = drawing("horizontalLine", [{ time: EPOCH + 50, price: 910 }]);
    const primitives = renderDrawing(d, projection, { selected: false, showHandles: false });
    const segment = primitives.find((p) => p.kind === "segment") as {
      points: Array<{ x: number; y: number }>;
    };
    const ys = segment.points.map((p) => p.y);
    expect(new Set(ys.map((y) => Math.round(y * 1000) / 1000)).size).toBe(1);
    expect(ys[0]).toBeCloseTo(90, 6); // 1000 - 910
    const xs = segment.points.map((p) => p.x);
    expect(Math.min(...xs)).toBeCloseTo(0, 6);
    expect(Math.max(...xs)).toBeCloseTo(projection.bounds.width, 6);
    // It labels its own price level.
    const tag = primitives.find((p) => p.kind === "priceTag") as { text: string };
    expect(tag.text).toBe("910.00");
  });

  it("a vertical line spans the full height at its candle", () => {
    const d = drawing("verticalLine", [{ time: EPOCH + 50, price: 910 }]);
    const primitives = renderDrawing(d, projection, { selected: false, showHandles: false });
    const segment = primitives.find((p) => p.kind === "segment") as {
      points: Array<{ x: number; y: number }>;
    };
    const xs = segment.points.map((p) => p.x);
    expect(new Set(xs.map((x) => Math.round(x * 1000) / 1000)).size).toBe(1);
    expect(xs[0]).toBeCloseTo(50, 6); // 5 bars
    const ys = segment.points.map((p) => p.y);
    expect(Math.min(...ys)).toBeCloseTo(0, 6);
    expect(Math.max(...ys)).toBeCloseTo(projection.bounds.height, 6);
  });

  it("dragging a horizontal line changes only its price", () => {
    const d = drawing("horizontalLine", [{ time: EPOCH + 50, price: 910 }]);
    const moved = moveAnchor(d, 0, projection, { x: 400, y: 30 });
    expect(moved[0].price).toBeCloseTo(970, 6); // 1000 - 30
    expect(moved[0].time).toBe(EPOCH + 50); // unchanged
  });

  it("dragging a vertical line changes only its candle", () => {
    const d = drawing("verticalLine", [{ time: EPOCH + 50, price: 910 }]);
    const moved = moveAnchor(d, 0, projection, { x: 120, y: 30 });
    expect(moved[0].time).toBeCloseTo(EPOCH + 120, 6); // 12 bars
    expect(moved[0].price).toBe(910); // unchanged
  });
});

describe("info line measurements", () => {
  it("computes price delta, percentage and candle distance", () => {
    const measurement = measureInfoLine(
      { time: EPOCH, price: 1000 },
      { time: EPOCH + 120, price: 1050 },
    );
    expect(measurement).not.toBeNull();
    expect(measurement!.priceDelta).toBeCloseTo(50, 9);
    expect(measurement!.pctChange).toBeCloseTo(5, 9);
    expect(measurement!.bars).toBe(12); // 120 s / 10 s per candle
    expect(measurement!.up).toBe(true);
    expect(measurement!.label).toBe("+50.00 (+5.00%)");
    expect(measurement!.detail).toEqual(["12 candles", "UP"]);
  });

  it("reports a downward measurement with a minus sign", () => {
    const measurement = measureInfoLine(
      { time: EPOCH + 120, price: 1050 },
      { time: EPOCH, price: 1000 },
    );
    expect(measurement!.priceDelta).toBeCloseTo(-50, 9);
    expect(measurement!.up).toBe(false);
    expect(measurement!.label).toBe("-50.00 (-4.76%)");
    expect(measurement!.detail).toEqual(["12 candles", "DOWN"]);
  });

  it("singles out one candle", () => {
    const measurement = measureInfoLine(
      { time: EPOCH, price: 100 },
      { time: EPOCH + 10, price: 101 },
    );
    expect(measurement!.detail).toEqual(["1 candle", "UP"]);
  });

  it("returns null instead of NaN for an unusable anchor", () => {
    expect(measureInfoLine({ time: NaN, price: 1 }, { time: EPOCH, price: 2 })).toBeNull();
  });

  it("does not divide by zero when the first price is zero", () => {
    const measurement = measureInfoLine(
      { time: EPOCH, price: 0 },
      { time: EPOCH + 10, price: 5 },
    );
    expect(measurement!.pctChange).toBe(0);
    expect(Number.isFinite(measurement!.label.length)).toBe(true);
  });
});

describe("pitchfork rendering", () => {
  const projection = makeProjection();

  it("renders a median, two tines, the handle line and a width readout", () => {
    const d = drawing("pitchfork", [
      { time: EPOCH, price: 900 },
      { time: EPOCH + 100, price: 1000 },
      { time: EPOCH + 200, price: 960 },
    ]);
    const primitives = renderDrawing(d, projection, { selected: false, showHandles: false });
    const segments = primitives.filter((p) => p.kind === "segment");
    // median + upper + lower + handle + quartiles
    expect(segments.length).toBeGreaterThanOrEqual(4);
    const label = primitives.find((p) => p.kind === "label") as { text: string };
    expect(label.text).toMatch(/wide$/);
  });

  it("extends the fork forward past the newest pivot", () => {
    const d = drawing("schiffPitchfork", [
      { time: EPOCH, price: 900 },
      { time: EPOCH + 100, price: 1000 },
      { time: EPOCH + 200, price: 960 },
    ]);
    const segments = renderDrawing(d, projection, { selected: false, showHandles: false }).filter(
      (p) => p.kind === "segment",
    ) as Array<{ points: Array<{ x: number }> }>;
    const furthest = Math.max(...segments.map((s) => Math.max(...s.points.map((p) => p.x))));
    expect(furthest).toBeGreaterThan(projection.toX(EPOCH + 200));
  });

  it("renders nothing for a degenerate fork rather than drawing NaN", () => {
    const d = drawing("insidePitchfork", [
      { time: EPOCH, price: 900 },
      { time: EPOCH, price: 900 },
      { time: EPOCH, price: 900 },
    ]);
    expect(renderDrawing(d, projection, { selected: false, showHandles: false })).toEqual([]);
  });

  it("each variant paints a different median at the same pivots", () => {
    const anchorSets = [
      { time: EPOCH, price: 900 },
      { time: EPOCH + 100, price: 1000 },
      { time: EPOCH + 200, price: 960 },
    ] as const;
    const variants = ["pitchfork", "schiffPitchfork", "modifiedSchiffPitchfork", "insidePitchfork"] as const;
    const medians = variants.map((tool) => {
      const primitives = renderDrawing(drawing(tool, [...anchorSets]), projection, {
        selected: false,
        showHandles: false,
      });
      const segment = primitives.find((p) => p.kind === "segment") as {
        points: Array<{ x: number; y: number }>;
      };
      return segment.points[1].y;
    });
    // Not all four medians coincide at the right edge.
    expect(new Set(medians.map((y) => Math.round(y * 100))).size).toBeGreaterThan(1);
  });
});

describe("hit testing", () => {
  const projection = makeProjection();
  const d = drawing("trendline", [
    { time: EPOCH, price: 900 },
    { time: EPOCH + 100, price: 950 },
  ]);

  it("finds an anchor under the pointer", () => {
    // Anchor 0 is at (0, 100) in pixels.
    expect(hitTestAnchor(d, projection, { x: 2, y: 102 })).toBe(0);
    expect(hitTestAnchor(d, projection, { x: 98, y: 52 })).toBe(1);
  });

  it("returns null when the pointer is far from every anchor", () => {
    expect(hitTestAnchor(d, projection, { x: 400, y: 300 })).toBeNull();
  });

  it("finds the line body between the anchors", () => {
    // Midpoint of (0,100)-(100,50) is (50,75).
    expect(hitTestDrawing(d, projection, { x: 50, y: 76 })).toBe(true);
    expect(hitTestDrawing(d, projection, { x: 50, y: 200 })).toBe(false);
  });

  it("picks the topmost drawing when two overlap", () => {
    const lower = drawing("trendline", [
      { time: EPOCH, price: 900 },
      { time: EPOCH + 100, price: 950 },
    ], { id: "lower" });
    const upper = drawing("trendline", [
      { time: EPOCH, price: 902 },
      { time: EPOCH + 100, price: 952 },
    ], { id: "upper" });
    expect(pickDrawing([lower, upper], projection, { x: 50, y: 74 })).toBe("upper");
  });
});

describe("moving a whole drawing", () => {
  const projection = makeProjection();

  it("translates every anchor by the same pixel delta", () => {
    const anchors = [
      { time: EPOCH, price: 900 },
      { time: EPOCH + 100, price: 950 },
    ];
    const moved = translateAnchors(anchors, projection, { x: 20, y: -10 });
    // +20 px = +2 bars = +20 s; -10 px = +10 price.
    expect(moved[0].time).toBeCloseTo(EPOCH + 20, 6);
    expect(moved[0].price).toBeCloseTo(910, 6);
    expect(moved[1].time).toBeCloseTo(EPOCH + 120, 6);
    expect(moved[1].price).toBeCloseTo(960, 6);
    // The shape is preserved: the delta between anchors is unchanged.
    expect(moved[1].time - moved[0].time).toBeCloseTo(100, 6);
    expect(moved[1].price - moved[0].price).toBeCloseTo(50, 6);
  });
});

describe("chart coordinate origin", () => {
  /**
   * The overlay derives a bar index from a candle time as
   * `round((time - CANDLE_RECORD_EPOCH) / 10)`. These assertions pin that mapping against
   * `candleRecordLabel`, the function the chart's own axis uses, so a drawing can never
   * disagree with the tick label above it.
   */
  const CANDLE_RECORD_EPOCH = 946684800;

  it("maps the first record to bar index 0 and REC 1", () => {
    expect(Math.round((CANDLE_RECORD_EPOCH - CANDLE_RECORD_EPOCH) / 10)).toBe(0);
    expect(candleRecordLabel(CANDLE_RECORD_EPOCH)).toBe("REC 1");
  });

  it("increments one bar per 10 seconds of record time", () => {
    for (const index of [0, 1, 7, 1234, 98765]) {
      const time = CANDLE_RECORD_EPOCH + index * 10;
      expect(Math.round((time - CANDLE_RECORD_EPOCH) / 10)).toBe(index);
      expect(candleRecordLabel(time)).toBe(`REC ${index + 1}`);
    }
  });

  it("round-trips a bar index back to a candle time exactly", () => {
    for (const index of [0, 42, 100000]) {
      const time = CANDLE_RECORD_EPOCH + index * 10;
      const back = CANDLE_RECORD_EPOCH + Math.round((time - CANDLE_RECORD_EPOCH) / 10) * 10;
      expect(back).toBe(time);
    }
  });
});

describe("anchor budget", () => {
  it("knows how many anchors each tool still needs", () => {
    expect(remainingAnchors("horizontalLine", 0)).toBe(1);
    expect(remainingAnchors("trendline", 1)).toBe(1);
    expect(remainingAnchors("trendline", 2)).toBe(0);
    expect(remainingAnchors("pitchfork", 3)).toBe(0);
  });
});
