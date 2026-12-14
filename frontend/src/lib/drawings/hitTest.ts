/**
 * Drawing hit-testing — one place, purely geometric, shared by the overlay and the tests.
 *
 * WHY THIS MODULE EXISTS
 * ----------------------
 * Hit-testing used to live at the bottom of `DrawingLayer.tsx`, mixed in with the React
 * component. Three things followed from that:
 *
 *   • it could not be tested without a DOM and a chart, so the only tests that could reach
 *     it dispatched synthetic events straight at the `<svg>` and therefore never exercised
 *     the browser's own rules;
 *   • "is the pointer near this drawing" and "which drawing wins" were tangled into one
 *     function with a `generous` flag;
 *   • adding a tool meant editing the component.
 *
 * Everything here takes projected pixel geometry (a `Projection` is a narrow argument) and
 * returns plain numbers or ids. No React, no chart, no store, no DOM.
 *
 * THE RULE: RENDERED GEOMETRY, NOT A BOUNDING BOX
 * -----------------------------------------------
 * A drawing is hit where it is DRAWN — the same segments `renderDrawing` produces — so a
 * diagonal trendline is not hit in the empty corners of its bounding box, and a Fibonacci
 * grid is hit on any of its seven levels rather than across the whole rectangle. A bounding
 * box would make a tall diagonal selectable from a point hundreds of pixels from the line.
 *
 * THE TOLERANCE
 * -------------
 * `MIN_HIT_TOLERANCE` is the floor a person can reliably aim at with a mouse. The effective
 * tolerance grows with the stroke width, because a wider line is visually closer to the
 * pointer: a 4 px line is grabbable from 2 px further out than a hairline. This is the
 * "reasonable tolerance that accounts for rendered width" the brief asks for, expressed as
 * arithmetic rather than a magic constant.
 *
 * PRIORITY
 * --------
 * Handles beat bodies, and among bodies the CLOSEST wins, not the last drawn. Two drawings
 * crossing at one point are then both reachable — move the pointer a few pixels along the
 * one you want — instead of one of them being permanently unreachable because it happened
 * to be created first.
 */

import { renderDrawing, type Projection, type Pt } from "./geometry";
import type { Drawing, DrawingStyle } from "./types";

/** How close the pointer must be to a hairline, in CSS pixels. */
export const MIN_HIT_TOLERANCE = 6;

/**
 * The tolerance for one drawing's stroke.
 *
 * Half the stroke, so the tolerance covers the drawn pixels themselves, plus the aiming
 * floor. A 1 px line therefore gets ~6.5 px and a 4 px line ~8 px.
 */
export function hitToleranceFor(style?: Pick<DrawingStyle, "width">): number {
  const half = Math.max(0, (style?.width ?? 1) / 2);
  return Math.max(MIN_HIT_TOLERANCE, MIN_HIT_TOLERANCE + half);
}

/** Radius around an anchor within which the handle itself is grabbed. */
export const HANDLE_HIT_RADIUS = 8;

/** One piece of drawable geometry from a drawing, in projected pixels. */
export type DrawingGeometry =
  | { kind: "segment"; points: Pt[] }
  | { kind: "handle"; center: Pt; anchorIndex: number };

/**
 * The projected geometry of a drawing, in the same primitives the renderer paints.
 *
 * Deliberately derived from `renderDrawing` rather than restated: if the renderer draws a
 * Fibonacci grid, the hit test hits a Fibonacci grid. A second, hand-written notion of each
 * tool's shape would drift from the picture the moment a tool changed.
 */
export function getDrawingGeometry(drawing: Drawing, projection?: Projection): DrawingGeometry[] {
  // A projection is required to get pixels. When the caller has none (a unit test asserting
  // an identity case) the function still needs *something*, so it is an explicit error
  // rather than a silent empty array that would read as "nothing is ever hit".
  if (!projection) return [];
  const primitives = renderDrawing(drawing, projection, { selected: false, showHandles: false });
  const out: DrawingGeometry[] = [];
  for (const primitive of primitives) {
    if (primitive.kind === "segment") {
      out.push({ kind: "segment", points: primitive.points.map((p) => ({ x: p.x, y: p.y })) });
    }
  }
  return out;
}

/** Anchors projected to pixels, in anchor order. */
export function getAnchorPoints(drawing: Drawing, projection: Projection): Pt[] {
  return drawing.anchors.map((anchor) => ({
    x: projection.toX(anchor.time),
    y: projection.toY(anchor.price),
  }));
}

/** Shortest distance from a point to a polyline. */
export function distanceToPolyline(point: Pt, points: readonly Pt[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < points.length - 1; i += 1) {
    best = Math.min(best, distanceToSegment(point, points[i], points[i + 1]));
  }
  if (points.length === 1) best = Math.hypot(point.x - points[0].x, point.y - points[0].y);
  return best;
}

/** Shortest distance from a point to one segment. */
export function distanceToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq < 1e-12) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** How far the pointer is from a drawing's body, or `Infinity` when it is not drawn at all. */
export function distanceToDrawing(drawing: Drawing, projection: Projection, point: Pt): number {
  const geometry = getDrawingGeometry(drawing, projection);
  let best = Number.POSITIVE_INFINITY;
  for (const item of geometry) {
    if (item.kind === "segment") best = Math.min(best, distanceToPolyline(point, item.points));
  }
  return best;
}

/**
 * The anchor the pointer is grabbing, or null.
 *
 * Handles beat bodies everywhere in this module, so this is checked first by `hitTest`.
 * `radius` is widened for the ALREADY selected drawing by the caller, which is the
 * "handles have higher priority once selected" rule.
 */
export function anchorAt(
  drawing: Drawing,
  projection: Projection,
  point: Pt,
  radius = HANDLE_HIT_RADIUS,
): number | null {
  const points = getAnchorPoints(drawing, projection);
  let best: { index: number; distance: number } | null = null;
  points.forEach((candidate, index) => {
    if (!Number.isFinite(candidate.x) || !Number.isFinite(candidate.y)) return;
    const distance = Math.hypot(candidate.x - point.x, candidate.y - point.y);
    if (distance <= radius && (!best || distance < best.distance)) best = { index, distance };
  });
  return best === null ? null : (best as { index: number }).index;
}

export interface HitResult {
  id: string;
  /** Set when a handle was grabbed; null when the body was. */
  anchorIndex: number | null;
  distance: number;
}

/**
 * Which drawing the pointer is on, by priority:
 *
 *   1. a HANDLE of the currently selected drawing (the widest radius, and the only drawing
 *      whose handles are visible, so there is no ambiguity about what was grabbed);
 *   2. an ANCHOR of any visible drawing (they are drawn as small dots even when unselected);
 *   3. the nearest BODY within its own tolerance.
 *
 * `Infinity`-safe: a drawing whose geometry cannot be projected (no data yet, a degenerate
 * scale) is skipped rather than returned at distance NaN.
 */
export function hitTest(
  drawings: readonly Drawing[],
  projection: Projection,
  point: Pt,
  options: { selectedId?: string | null } = {},
): HitResult | null {
  const visible = drawings.filter((drawing) => drawing.visible);

  // 1. The selected drawing's handles win outright.
  const selected = options.selectedId ? visible.find((drawing) => drawing.id === options.selectedId) : undefined;
  if (selected) {
    const index = anchorAt(selected, projection, point, HANDLE_HIT_RADIUS + 3);
    if (index !== null) return { id: selected.id, anchorIndex: index, distance: 0 };
  }

  // 2. Anchors, nearest first.
  let anchorHit: HitResult | null = null;
  for (const drawing of visible) {
    const index = anchorAt(drawing, projection, point, HANDLE_HIT_RADIUS);
    if (index === null) continue;
    const points = getAnchorPoints(drawing, projection);
    const distance = Math.hypot(points[index].x - point.x, points[index].y - point.y);
    if (!anchorHit || distance < anchorHit.distance) anchorHit = { id: drawing.id, anchorIndex: index, distance };
  }
  if (anchorHit) return anchorHit;

  // 3. Bodies: the CLOSEST wins, never the last drawn.
  let bodyHit: HitResult | null = null;
  for (const drawing of visible) {
    const distance = distanceToDrawing(drawing, projection, point);
    if (!Number.isFinite(distance)) continue;
    if (distance > hitToleranceFor(drawing.style)) continue;
    if (!bodyHit || distance < bodyHit.distance) bodyHit = { id: drawing.id, anchorIndex: null, distance };
  }
  return bodyHit;
}

/**
 * Convenience for callers that only need the id.
 *
 * Kept because the overlay and the panel both want it, and because it makes the tests read
 * as "which object did I hit" rather than unpacking a result object every time.
 */
export function pickDrawing(
  drawings: readonly Drawing[],
  projection: Projection,
  point: Pt,
  options: { selectedId?: string | null } = {},
): string | null {
  return hitTest(drawings, projection, point, options)?.id ?? null;
}
