/**
 * Drawing geometry — market coordinates in, renderable primitives out.
 *
 * Everything here is pure. It takes anchors in *market* coordinates plus a
 * `Projection` that describes the current viewport, and returns pixel-space
 * primitives. Because the projection is an argument rather than a global, zooming
 * is just "call it again with a different projection", and the tests can pin exact
 * numbers without a canvas or a browser.
 *
 * The projection is deliberately a narrow interface (`toX`, `toY`, `toPrice`,
 * `bounds`) so a fake can stand in for Lightweight Charts in tests, and so this
 * module cannot reach into market data even by accident.
 */

import {
  buildPitchfork,
  pitchforkLevels,
  priceOnLine,
  type PfPoint,
  type PitchforkVariant,
} from "./pitchfork";
import { CANDLE_RECORD_EPOCH, SECONDS_PER_CANDLE } from "../format";
import { fibLevelColor, fibLevels, fibSpan } from "./fibonacci";
import {
  type Drawing,
  type DrawingAnchor,
  type DrawingStyle,
  type DrawingTool,
  isPitchforkTool,
  TOOL_ANCHOR_COUNT,
} from "./types";

/** What the renderer needs from the chart, in one small object. */
export interface Projection {
  /** Candle record time → pixel x. Extrapolates outside the plotted range. */
  toX: (time: number) => number;
  /** Price → pixel y. Extrapolates outside the visible price range. */
  toY: (price: number) => number;
  /** Pixel y → price (for hit-testing a horizontal drag). */
  toPrice: (y: number) => number;
  /** Pixel x → candle record time (for hit-testing a vertical drag). */
  toTime: (x: number) => number;
  /**
   * The drawable area in CSS pixels — the PLOT, not the chart element.
   *
   * `left` is the x of the first visible bar, which is where full-width tools (a
   * horizontal line, and therefore its price tag) must start; it defaults to 0 for
   * charts that plot from the origin.
   *
   * `right` is the x of the plot's right edge, defaulting to `width`. It exists because
   * the price label of a horizontal line belongs at the edge of the *plot*, which is
   * not always the edge of the element: the price scale lives to the right of the pane.
   *
   * `height` is the height of the PLOT, excluding the time-axis strip. It is the bottom
   * edge for a vertical line, so getting it wrong does not merely misplace a label — it
   * shortens the line itself.
   */
  bounds: { width: number; height: number; left?: number; right?: number; top?: number };
}

/** The horizontal span a full-width tool may draw across. */
function plotSpan(projection: Projection): { left: number; right: number } {
  const left = projection.bounds.left ?? 0;
  const right = Math.max(left, projection.bounds.right ?? projection.bounds.width);
  return { left, right };
}

/** The vertical span a full-height tool may draw across. */
function plotColumn(projection: Projection): { top: number; bottom: number } {
  const top = projection.bounds.top ?? 0;
  return { top, bottom: Math.max(top, projection.bounds.height) };
}

export interface Pt {
  x: number;
  y: number;
}

/** A polyline in pixels, ready to stroke. */
export interface RenderSegment {
  kind: "segment";
  points: Pt[];
  style: DrawingStyle;
  /** Draws a subtle halo beneath the line so it stays readable over candles. */
  halo?: boolean;
}

export interface RenderHandle {
  kind: "handle";
  center: Pt;
  /** 0-based anchor index, so an interaction layer knows what it grabbed. */
  anchorIndex: number;
  selected: boolean;
}

export interface RenderLabel {
  kind: "label";
  at: Pt;
  text: string;
  /** Extra lines rendered under the first, for the info line's readout. */
  detail?: string[];
  tone: "neutral" | "up" | "down";
}

/** A small marker in the price gutter (horizontal lines label their level). */
export interface RenderPriceTag {
  kind: "priceTag";
  at: Pt;
  text: string;
  style: DrawingStyle;
}

export type RenderPrimitive = RenderSegment | RenderHandle | RenderLabel | RenderPriceTag;

/** Half a price tag's height, so a label at the plot's edge stays fully visible. */
const PRICE_TAG_HALF_HEIGHT = 8;

/** Fraction of the width a forward extension travels past the last anchor. */
const FUTURE_PROJECTION_FRACTION = 1;

/** How far back a fully extended line reaches toward and past the first candle. */
const EXTENSION_MARGIN_PX = 4000;

function pt(p: PfPoint, projection: Projection): Pt {
  return { x: projection.toX(p.x), y: projection.toY(p.y) };
}

function segmentsOf(points: Pt[]): Pt[][] {
  const out: Pt[][] = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    out.push([points[i], points[i + 1]]);
  }
  return out;
}

/** How much of the parameter range a clip keeps. */
export type ClipMode = "segment" | "ray" | "line";

/**
 * Clip a line to the drawable box (Liang–Barsky).
 *
 * The mode is not a detail. A **trendline must stop at its anchors**, so it is
 * clipped as a `segment` (t ∈ [0, 1]). A **ray** keeps only what is ahead of its
 * first anchor (t ∈ [0, ∞)) and an **extended line** keeps both directions
 * (t ∈ (-∞, ∞)). Getting this wrong is how a trendline quietly turns into a ray,
 * which is exactly the class of bug that makes a drawing tool untrustworthy.
 *
 * The box is padded generously so a ray's reach and a pitchfork's future
 * projections are not cut short before the SVG layer clips for real.
 */
export function clipLineToBox(
  a: Pt,
  b: Pt,
  box: { left: number; right: number; top: number; bottom: number },
  mode: ClipMode = "segment",
): [Pt, Pt] | null {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.abs(dx) < 1e-12 && Math.abs(dy) < 1e-12) return null;

  let t0 = mode === "line" ? -Number.MAX_VALUE : 0;
  let t1 = mode === "line" || mode === "ray" ? Number.MAX_VALUE : 1;

  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-12) return q >= 0; // parallel: inside iff inside
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };

  if (
    !clip(-dx, a.x - box.left) ||
    !clip(dx, box.right - a.x) ||
    !clip(-dy, a.y - box.top) ||
    !clip(dy, box.bottom - a.y)
  ) {
    return null;
  }
  return [
    { x: a.x + t0 * dx, y: a.y + t0 * dy },
    { x: a.x + t1 * dx, y: a.y + t1 * dy },
  ];
}

function boxFor(projection: Projection) {
  const { width, height } = projection.bounds;
  return {
    left: projection.bounds.left ?? 0,
    right: width + EXTENSION_MARGIN_PX,
    top: -EXTENSION_MARGIN_PX,
    bottom: height + EXTENSION_MARGIN_PX,
  };
}

function directionOf(a: Pt, b: Pt): Pt {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return { x: 0, y: 0 };
  return { x: dx / len, y: dy / len };
}

/** Long enough to cross any plausible viewport from either anchor. */
const INFINITE_REACH = 20000;

function farPoint(from: Pt, dir: Pt, sign: 1 | -1): Pt {
  return { x: from.x + dir.x * INFINITE_REACH * sign, y: from.y + dir.y * INFINITE_REACH * sign };
}

/**
 * Info-line measurement: price change, percentage, bars and direction.
 *
 * Bars are derived from the record-time delta and the 10-second candle interval,
 * which is the same relationship the chart's own x axis uses. Returns null when
 * either anchor is unusable, so the label can be omitted without breaking the line.
 */
export function measureInfoLine(a: DrawingAnchor, b: DrawingAnchor, intervalSec = 10): {
  priceDelta: number;
  pctChange: number;
  bars: number;
  up: boolean;
  label: string;
  detail: string[];
} | null {
  if (!Number.isFinite(a.price) || !Number.isFinite(b.price) || !Number.isFinite(a.time) || !Number.isFinite(b.time)) {
    return null;
  }
  const priceDelta = b.price - a.price;
  const pctChange = a.price !== 0 ? (priceDelta / a.price) * 100 : 0;
  const bars = Math.round((b.time - a.time) / Math.max(1, intervalSec));
  const up = priceDelta >= 0;
  const sign = priceDelta >= 0 ? "+" : "";
  return {
    priceDelta,
    pctChange,
    bars,
    up,
    label: `${sign}${priceDelta.toFixed(2)} (${sign}${pctChange.toFixed(2)}%)`,
    detail: [`${Math.abs(bars)} candle${Math.abs(bars) === 1 ? "" : "s"}`, up ? "UP" : "DOWN"],
  };
}

function lineStyleFor(style: DrawingStyle): DrawingStyle {
  return style;
}

/** Project the anchors of a drawing, in order. */
export function anchorPoints(drawing: Drawing, projection: Projection): Pt[] {
  return drawing.anchors.map((a) => pt({ x: a.time, y: a.price }, projection));
}

/**
 * The interactive primitives for one drawing.
 *
 * `selected` adds anchor handles and a highlight; the market chart is untouched
 * either way, because everything returned here is an overlay primitive.
 */
export function renderDrawing(
  drawing: Drawing,
  projection: Projection,
  options: { selected: boolean; showHandles: boolean; intervalSec?: number } = { selected: false, showHandles: true },
): RenderPrimitive[] {
  const out: RenderPrimitive[] = [];
  const style = lineStyleFor(drawing.style);
  if (!drawing.visible) return out;

  const points = anchorPoints(drawing, projection);
  if (points.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
    // A projection that cannot place an anchor (empty chart, no data yet) must
    // not produce NaN segments — that is how an overlay ends up painting nothing
    // at random while the chart is still loading.
    return out;
  }
  const box = boxFor(projection);
  const push = (a: Pt, b: Pt, halo = true, mode: ClipMode = "segment") => {
    const clipped = clipLineToBox(a, b, box, mode);
    if (!clipped) return;
    out.push({ kind: "segment", points: [...clipped], style, halo });
  };

  switch (drawing.tool) {
    case "trendline": {
      if (points.length < 2) break;
      push(points[0], points[1]);
      break;
    }
    case "ray": {
      if (points.length < 2) break;
      const dir = directionOf(points[0], points[1]);
      push(points[0], farPoint(points[0], dir, 1), true, "ray");
      break;
    }
    case "extendedLine": {
      if (points.length < 2) break;
      const dir = directionOf(points[0], points[1]);
      push(farPoint(points[0], dir, -1), farPoint(points[0], dir, 1), true, "line");
      break;
    }
    case "infoLine": {
      if (points.length < 2) break;
      push(points[0], points[1], false);
      const measurement = measureInfoLine(drawing.anchors[0], drawing.anchors[1], options.intervalSec ?? 10);
      if (measurement) {
        out.push({
          kind: "label",
          at: { x: (points[0].x + points[1].x) / 2, y: Math.min(points[0].y, points[1].y) - 10 },
          text: measurement.label,
          detail: measurement.detail,
          tone: measurement.up ? "up" : "down",
        });
      }
      break;
    }
    case "horizontalLine": {
      if (points.length < 1) break;
      // A horizontal line has ONE degree of freedom: its price. The anchor's time is
      // irrelevant to the geometry (it only records where it was placed). The y comes
      // from the price through the chart's own scale, so the line stays on its level
      // through any zoom, pan or resize.
      const y = projection.toY(drawing.anchors[0].price);
      if (!Number.isFinite(y)) break;
      const { left, right } = plotSpan(projection);
      const { top, bottom } = plotColumn(projection);
      // Clip against the plot box: a level outside the visible price range produces no
      // segment (drawing it off-screen would be a line the participant cannot see but
      // can accidentally hit-test).
      const clipped = clipLineToBox({ x: left, y }, { x: right, y }, {
        left,
        right,
        top,
        bottom,
      });
      if (clipped) {
        out.push({ kind: "segment", points: [...clipped], style, halo: true });
        // The price label sits at the RIGHT edge of the plot, vertically centred on the
        // line, and is clamped so a line at the very top or bottom of the visible range
        // still shows a readable tag instead of half a box.
        const labelY = Math.min(Math.max(y, top + PRICE_TAG_HALF_HEIGHT), bottom - PRICE_TAG_HALF_HEIGHT);
        out.push({
          kind: "priceTag",
          at: { x: right, y: labelY },
          text: drawing.anchors[0].price.toFixed(2),
          style,
        });
      }
      break;
    }
    case "verticalLine": {
      if (points.length < 1) break;
      // The mirror image: one degree of freedom, its candle. The x comes from the
      // record time through the time scale, and the line spans the PLOT's full height —
      // not the chart element's, which would run under the time axis, and certainly not
      // the axis strip's, which was the bug that made this tool draw a stub at the top.
      const x = projection.toX(drawing.anchors[0].time);
      if (!Number.isFinite(x)) break;
      const { left, right } = plotSpan(projection);
      const { top, bottom } = plotColumn(projection);
      if (x < left || x > right) break; // the marked candle has scrolled out of view
      const clipped = clipLineToBox({ x, y: top }, { x, y: bottom }, {
        left,
        right,
        top,
        bottom,
      });
      if (clipped) {
        out.push({ kind: "segment", points: [...clipped], style, halo: true });
        out.push({
          kind: "label",
          at: { x: Math.min(Math.max(x, left), right), y: top + 12 },
          text: `REC ${Math.max(
            1,
            Math.round((drawing.anchors[0].time - CANDLE_RECORD_EPOCH) / SECONDS_PER_CANDLE) + 1,
          )}`,
          tone: "neutral",
        });
      }
      break;
    }
    case "pitchfork":
    case "schiffPitchfork":
    case "modifiedSchiffPitchfork":
    case "insidePitchfork": {
      if (points.length < 3) break;
      out.push(...renderPitchfork(drawing, projection));
      break;
    }
    case "fibRetracement": {
      if (drawing.anchors.length < 2) break;
      out.push(...renderFibonacci(drawing, projection));
      break;
    }
    default:
      break;
  }

  if (options.showHandles && points.length) {
    points.forEach((center, anchorIndex) => {
      out.push({ kind: "handle", center, anchorIndex, selected: options.selected });
    });
  } else if (options.selected && points.length) {
    // Selected but handles suppressed (e.g. mid-drag): still show the anchors so
    // the participant can see what a move will carry.
    points.forEach((center, anchorIndex) => {
      out.push({ kind: "handle", center, anchorIndex, selected: true });
    });
  }

  return out;
}

/**
 * Fibonacci retracement primitives: seven horizontal levels, each with its percentage and
 * its price, drawn across the anchor span.
 *
 * The levels themselves are computed in market coordinates by `fibLevels`, so they are
 * independent of zoom; this function only projects them and attaches the labels. The grid
 * lines are hairlines (`width: 1`, no halo) so seven of them stay legible over candles
 * instead of becoming a bright cage — the two boundaries are drawn faintly, the retracements
 * in their own colours.
 */
export function renderFibonacci(drawing: Drawing, projection: Projection): RenderPrimitive[] {
  const out: RenderPrimitive[] = [];
  const [a, b] = drawing.anchors;
  if (!a || !b) return out;
  const levels = fibLevels(a, b);
  if (levels.length === 0) return out;

  const span = fibSpan(a, b);
  const left = projection.toX(span.left);
  const right = projection.toX(span.right);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return out;
  const { top, bottom } = plotColumn(projection);
  const box = { left: Math.min(left, right), right: Math.max(left, right), top: 0, bottom: plotColumn(projection).bottom };

  for (const level of levels) {
    const y = projection.toY(level.price);
    if (!Number.isFinite(y)) continue;
    const style = {
      ...drawing.style,
      color: fibLevelColor(level.label),
      width: level.isBoundary ? 1 : 1,
      lineStyle: level.isBoundary ? ("dashed" as const) : ("solid" as const),
    };
    const clipped = clipLineToBox({ x: box.left, y }, { x: box.right, y }, box);
    if (clipped) {
      out.push({ kind: "segment", points: [...clipped], style, halo: false });
    }
    // The percentage at the left end of the span, the price at the right — the same
    // convention the rest of the toolset uses for level labels.
    if (y >= top && y <= bottom) {
      out.push({
        kind: "label",
        at: { x: box.left + 4, y: y - 9 },
        text: level.label,
        tone: "neutral",
      });
      out.push({
        kind: "priceTag",
        at: { x: box.right, y: Math.min(Math.max(y, top + PRICE_TAG_HALF_HEIGHT), bottom - PRICE_TAG_HALF_HEIGHT) },
        text: level.price.toFixed(2),
        style,
      });
    }
  }
  return out;
}

const VARIANT_BY_TOOL: Record<string, PitchforkVariant> = {
  pitchfork: "original",
  schiffPitchfork: "schiff",
  modifiedSchiffPitchfork: "modifiedSchiff",
  insidePitchfork: "inside",
};

/**
 * Pitchfork primitives: the median, two tines, the handle line and the quartiles.
 *
 * The fork is built in market coordinates (see `pitchfork.ts`) and only then
 * projected, so the levels stay mathematically correct at any zoom: a quartile of
 * a fork drawn at low zoom is the same line as at high zoom.
 */
export function renderPitchfork(drawing: Drawing, projection: Projection): RenderPrimitive[] {
  const variant = VARIANT_BY_TOOL[drawing.tool];
  if (!variant) return [];
  const [a1, a2, a3] = drawing.anchors;
  const fork = buildPitchfork(
    variant,
    { x: a1.time, y: a1.price },
    { x: a2.time, y: a2.price },
    { x: a3.time, y: a3.price },
  );
  if (fork.degenerate) return [];

  const out: RenderPrimitive[] = [];
  const box = boxFor(projection);
  const style = drawing.style;

  /** Draw a market-coordinate line from its origin, forward past the right edge. */
  const paintForward = (line: { origin: PfPoint; direction: PfPoint }, lineStyle: DrawingStyle) => {
    const start = pt(line.origin, projection);
    const towards = pt(
      { x: line.origin.x + line.direction.x * 1, y: line.origin.y + line.direction.y * 1 },
      projection,
    );
    const dir = directionOf(start, towards);
    if (dir.x === 0 && dir.y === 0) return;
    const clipped = clipLineToBox(start, farPoint(start, dir, 1), box, "ray");
    if (clipped) out.push({ kind: "segment", points: [...clipped], style: lineStyle, halo: true });
  };

  // The median starts at the handle origin and runs forward.
  paintForward(fork.median, { ...style, width: style.width + 0.5 });

  // The two tines start at their pivots.
  const upperStyle: DrawingStyle = { ...style, width: Math.max(1, style.width) };
  const lowerStyle: DrawingStyle = { ...style, width: Math.max(1, style.width) };
  paintForward(fork.upper, upperStyle);
  paintForward(fork.lower, lowerStyle);

  // Quartile levels are faint, dashed and never on top of a tine.
  const levels = pitchforkLevels(fork, [-1, -0.5, 0.5, 1]);
  for (const level of levels) {
    const isTine = Math.abs(Math.abs(level.k) - 1) < 1e-9;
    if (isTine) continue;
    paintForward(level.line, { ...style, width: 1, lineStyle: "dotted", color: style.color });
  }

  // The handle line joins the second and third pivots. It is what makes the fork
  // legible as a construction rather than three floating lines.
  const handleFrom = pt(fork.handleStart, projection);
  const handleTo = pt(fork.handleEnd, projection);
  const handleClipped = clipLineToBox(handleFrom, handleTo, box);
  if (handleClipped) {
    out.push({
      kind: "segment",
      points: [...handleClipped],
      style: { ...style, width: 1, lineStyle: "dashed" },
      halo: false,
    });
  }

  // A readout of the channel width where the third pivot sits: the number a
  // participant actually reads off a fork.
  const width = Math.abs(priceOnLine(fork.upper, a3.time) - priceOnLine(fork.lower, a3.time));
  if (Number.isFinite(width) && width > 0) {
    const midY = (projection.toY(priceOnLine(fork.upper, a3.time)) + projection.toY(priceOnLine(fork.lower, a3.time))) / 2;
    out.push({
      kind: "label",
      at: { x: projection.toX(a3.time) + 8, y: midY },
      text: `${width.toFixed(2)} wide`,
      tone: "neutral",
    });
  }

  return out;
}

/**
 * Hit-testing.
 *
 * Returns the anchor a pointer is nearest to, within `tolerance` pixels, or
 * `null`. Testing against *projected* geometry means a hit always matches what the
 * participant sees; testing against market coordinates would drift with zoom.
 */
export function hitTestAnchor(
  drawing: Drawing,
  projection: Projection,
  pointer: Pt,
  tolerance = 9,
): number | null {
  const points = anchorPoints(drawing, projection);
  let best: { index: number; distance: number } | null = null;
  points.forEach((point, index) => {
    const distance = Math.hypot(point.x - pointer.x, point.y - pointer.y);
    if (distance <= tolerance && (best === null || distance < best.distance)) {
      best = { index, distance };
    }
  });
  return best === null ? null : (best as { index: number }).index;
}

function distanceToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq < 1e-12) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** True when the pointer is within `tolerance` of any rendered segment. */
export function hitTestDrawing(
  drawing: Drawing,
  projection: Projection,
  pointer: Pt,
  tolerance = 6,
): boolean {
  const primitives = renderDrawing(drawing, projection, { selected: false, showHandles: false });
  for (const primitive of primitives) {
    if (primitive.kind !== "segment") continue;
    const pts = primitive.points;
    for (let i = 0; i < pts.length - 1; i += 1) {
      if (distanceToSegment(pointer, pts[i], pts[i + 1]) <= tolerance) return true;
    }
  }
  return false;
}

/**
 * Topmost drawing under the pointer.
 *
 * Later drawings win, because they were painted later — matching what the
 * participant sees when two lines cross.
 */
export function pickDrawing(
  drawings: readonly Drawing[],
  projection: Projection,
  pointer: Pt,
  tolerance = 6,
): string | null {
  for (let i = drawings.length - 1; i >= 0; i -= 1) {
    const drawing = drawings[i];
    if (!drawing.visible) continue;
    if (hitTestAnchor(drawing, projection, pointer, tolerance + 3) !== null) return drawing.id;
    if (hitTestDrawing(drawing, projection, pointer, tolerance)) return drawing.id;
  }
  return null;
}

/** Move a whole drawing by a pixel delta, returning new anchors. */
export function translateAnchors(
  anchors: readonly DrawingAnchor[],
  projection: Projection,
  delta: Pt,
): DrawingAnchor[] {
  return anchors.map((anchor) => {
    const x = projection.toX(anchor.time) + delta.x;
    const y = projection.toY(anchor.price) + delta.y;
    return { time: projection.toTime(x), price: projection.toPrice(y) };
  });
}

/**
 * Apply a pixel delta to one anchor, constrained by the tool.
 *
 * Single-anchor tools only move on the axis that defines them: dragging a
 * horizontal line vertically must not silently change its candle, and dragging a
 * vertical line horizontally must not change its price. That constraint is what
 * makes "drag-to-adjust" feel correct rather than merely possible.
 */
export function moveAnchor(
  drawing: Drawing,
  anchorIndex: number,
  projection: Projection,
  pointer: Pt,
): DrawingAnchor[] {
  const anchors = drawing.anchors.map((a) => ({ ...a }));
  if (anchorIndex < 0 || anchorIndex >= anchors.length) return anchors;
  const x = projection.toTime(pointer.x);
  const y = projection.toPrice(pointer.y);
  if (drawing.tool === "horizontalLine") {
    anchors[anchorIndex] = { time: anchors[anchorIndex].time, price: y };
  } else if (drawing.tool === "verticalLine") {
    anchors[anchorIndex] = { time: x, price: anchors[anchorIndex].price };
  } else {
    anchors[anchorIndex] = { time: x, price: y };
  }
  return anchors;
}

/** Number of anchors still needed to complete a drawing. */
export function remainingAnchors(tool: DrawingTool, placed: number): number {
  return Math.max(0, TOOL_ANCHOR_COUNT[tool] - placed);
}

/** True when the tool draws lines between anchors (used for the ghost preview). */
export function isPitchfork(drawing: Drawing): boolean {
  return isPitchforkTool(drawing.tool);
}
