/**
 * Pitchfork construction — Andrews' original and its three variants.
 *
 * The four tools are NOT the same geometry with different styling. They differ in
 * where the *handle* starts, and the Inside pitchfork differs in how the whole
 * fork is assembled. Each transformation is documented below and pinned by
 * hand-worked unit tests in `src/__tests__/drawing_geometry.test.ts`.
 *
 * Coordinates
 * -----------
 * A point is `{x, y}` where `x` is the candle record coordinate (the chart's
 * horizontal axis, in seconds of record time) and `y` is price. Nothing here
 * knows about pixels, so the same numbers produce the same fork on any viewport.
 *
 * Definitions (TradingView's, which is the reference implementation for this
 * product):
 *
 * | Variant         | Handle origin O                                          |
 * | --------------- | -------------------------------------------------------- |
 * | Original        | P1                                                        |
 * | Schiff          | (P1.x, (P1.y + P2.y) / 2)                                 |
 * | Modified Schiff | midpoint of P1–P2, i.e. ((P1.x+P2.x)/2, (P1.y+P2.y)/2)   |
 * | Inside          | midpoint of P1–P2, with the fork centred on P3            |
 *
 * Original, Schiff and Modified Schiff all share one recipe: the median is the
 * line from O through M = midpoint(P2, P3), and the two tines are the parallels
 * through P2 and through P3. Those parallels are equidistant from the median by
 * construction, because a line through P2 parallel to a line through M is half the
 * P2–P3 separation away, and the same holds for P3.
 *
 * The Inside fork is assembled differently, and getting this wrong is the usual
 * way an "inside" pitchfork turns out to be a relabelled Schiff:
 *
 *   median   = line from O through P3      (O = midpoint of P1–P2)
 *   tine 1   = parallel to the median through P2
 *   tine 2   = the mirror of tine 1 across the median
 *
 * Because tine 1 passes through P2 and the median passes through the midpoint of
 * P1–P2, the mirror line necessarily passes through P1 — so the two outer lines
 * run through the first two pivots and the median bisects them. That is the
 * "one outer line from the midpoint of P1–P2 through P3, the other outer line from
 * P2 parallel to it" construction described in the literature, expressed in a form
 * that is symmetric and therefore testable to the last decimal.
 *
 * Degenerate input (two anchors at the same coordinates, a vertical median) is
 * handled by returning a fork with zero-length extensions rather than NaN: a
 * participant can drag an anchor onto another and the chart must not break.
 */

export interface PfPoint {
  x: number;
  y: number;
}

export type PitchforkVariant = "original" | "schiff" | "modifiedSchiff" | "inside";

/** A line in point–direction form, extended by callers as needed. */
export interface PfLine {
  /** A point the line passes through. */
  origin: PfPoint;
  /** Unit-length direction. */
  direction: PfPoint;
}

export interface Pitchfork {
  variant: PitchforkVariant;
  /** The (possibly transformed) handle start. */
  origin: PfPoint;
  /** Median line: origin → M (original family) or origin → P3 (inside). */
  median: PfLine;
  /** Outer chronological line, through P2. */
  upper: PfLine;
  /** Outer chronological line, through P3 (or P1 for the inside fork). */
  lower: PfLine;
  /** The point the median is aimed at (midpoint of P2–P3, or P3 for inside). */
  pivot: PfPoint;
  /** The P2–P3 "handle line" used for the warning-line band. */
  handleStart: PfPoint;
  handleEnd: PfPoint;
  /** True when the anchors are degenerate and nothing sensible can be drawn. */
  degenerate: boolean;
}

const EPSILON = 1e-9;

export function midpoint(a: PfPoint, b: PfPoint): PfPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function sub(a: PfPoint, b: PfPoint): PfPoint {
  return { x: a.x - b.x, y: a.y - b.y };
}

export function length(v: PfPoint): number {
  return Math.hypot(v.x, v.y);
}

/** Unit vector, or a zero vector when the input has no length. */
export function normalize(v: PfPoint): PfPoint {
  const len = length(v);
  if (len < EPSILON) return { x: 0, y: 0 };
  return { x: v.x / len, y: v.y / len };
}

/** A line through `origin` towards `towards`. */
export function lineThrough(origin: PfPoint, towards: PfPoint): PfLine {
  return { origin, direction: normalize(sub(towards, origin)) };
}

/** Point at `distance` (in x/y units) along a line. Negative goes backwards. */
export function pointAlong(line: PfLine, distance: number): PfPoint {
  return {
    x: line.origin.x + line.direction.x * distance,
    y: line.origin.y + line.direction.y * distance,
  };
}

/**
 * `line` shifted so that it passes through `through`, keeping its direction.
 * This is the operation that builds a tine: same slope, new intercept.
 */
export function parallelThrough(line: PfLine, through: PfPoint): PfLine {
  return { origin: through, direction: line.direction };
}

/**
 * Reflect a line across another line (a mirror, not a rotation).
 *
 * Used by the inside fork to place the second tine. Derivation: reflect the
 * direction vector across the axis and reflect the origin too, so the resulting
 * line is the mirror image of the whole line rather than a line with a reflected
 * slope bolted onto the wrong intercept.
 */
export function reflectLine(line: PfLine, axis: PfLine): PfLine {
  const reflectedOrigin = reflectPoint(line.origin, axis);
  const reflectedDirection = reflectPoint(
    { x: line.origin.x + line.direction.x, y: line.origin.y + line.direction.y },
    axis,
  );
  return {
    origin: reflectedOrigin,
    direction: normalize({ x: reflectedDirection.x - reflectedOrigin.x, y: reflectedDirection.y - reflectedOrigin.y }),
  };
}

/** Mirror a point across a line. */
export function reflectPoint(point: PfPoint, axis: PfLine): PfPoint {
  const dx = axis.direction.x;
  const dy = axis.direction.y;
  const vx = point.x - axis.origin.x;
  const vy = point.y - axis.origin.y;
  // Projection of v onto the axis direction.
  const projection = vx * dx + vy * dy;
  const projected: PfPoint = {
    x: axis.origin.x + dx * projection,
    y: axis.origin.y + dy * projection,
  };
  // point' = 2 * projection - point
  return { x: 2 * projected.x - point.x, y: 2 * projected.y - point.y };
}

/** The handle origin for each variant. Pure coordinate transformation. */
export function pitchforkOrigin(variant: PitchforkVariant, p1: PfPoint, p2: PfPoint): PfPoint {
  switch (variant) {
    case "original":
      // Andrews' original: the median starts at the literal first pivot.
      return { ...p1 };
    case "schiff":
      // Schiff: keep P1's time, move the price halfway towards P2.
      return { x: p1.x, y: (p1.y + p2.y) / 2 };
    case "modifiedSchiff":
    case "inside":
      // Modified Schiff (and the inside fork's origin): halfway in BOTH axes.
      return midpoint(p1, p2);
    default:
      return { ...p1 };
  }
}

function degenerateFork(variant: PitchforkVariant, origin: PfPoint, p2: PfPoint, p3: PfPoint): Pitchfork {
  const flat: PfLine = { origin, direction: { x: 1, y: 0 } };
  return {
    variant,
    origin,
    median: flat,
    upper: flat,
    lower: flat,
    pivot: midpoint(p2, p3),
    handleStart: p2,
    handleEnd: p3,
    degenerate: true,
  };
}

/**
 * Build the fork for three pivots, in chronological order.
 *
 * Returns a structure that is deliberately independent of the viewport: callers
 * decide how far to extend each line (a pitchfork extends forward in time; how
 * far "forward" is on screen is a rendering question, not a geometric one).
 */
export function buildPitchfork(
  variant: PitchforkVariant,
  p1: PfPoint,
  p2: PfPoint,
  p3: PfPoint,
): Pitchfork {
  const origin = pitchforkOrigin(variant, p1, p2);

  if (variant === "inside") {
    // median = origin → P3, tines through P2 and its mirror.
    const median = lineThrough(origin, p3);
    if (length(median.direction) < EPSILON) {
      return degenerateFork(variant, origin, p2, p3);
    }
    const upper = parallelThrough(median, p2);
    const lower = reflectLine(upper, median);
    return {
      variant,
      origin,
      median,
      upper,
      lower,
      pivot: { ...p3 },
      handleStart: p2,
      handleEnd: p3,
      degenerate: false,
    };
  }

  const pivot = midpoint(p2, p3);
  const median = lineThrough(origin, pivot);
  if (length(median.direction) < EPSILON) {
    return degenerateFork(variant, origin, p2, p3);
  }
  return {
    variant,
    origin,
    median,
    upper: parallelThrough(median, p2),
    lower: parallelThrough(median, p3),
    pivot,
    handleStart: p2,
    handleEnd: p3,
    degenerate: false,
  };
}

/**
 * Warning lines: parallels at ±k × (P2–P3 half-width) from the median.
 *
 * Level 1 is the median itself (k = 0). Level 0.5 is a quarter-line, which is
 * what TradingView's default quartile overlay draws. Returned in ascending `k`
 * so a renderer can paint them in a stable order.
 */
export function pitchforkLevels(
  fork: Pitchfork,
  levels: readonly number[] = [-1, -0.5, 0, 0.5, 1],
): Array<{ k: number; line: PfLine }> {
  if (fork.degenerate) return [];
  // The vector from the median to the upper tine, measured at the handle.
  const offsetX = fork.upper.origin.x - fork.median.origin.x;
  const offsetY = fork.upper.origin.y - fork.median.origin.y;
  return levels.map((k) => ({
    k,
    line: {
      origin: { x: fork.median.origin.x + offsetX * k, y: fork.median.origin.y + offsetY * k },
      direction: fork.median.direction,
    },
  }));
}

/**
 * The horizontal separation between the tines, in price units, at a given time.
 *
 * A participant reading a pitchfork wants to know how wide the channel is where
 * price is now, not at the pivot. Degenerate forks return 0.
 */
export function pitchforkChannelWidthAt(fork: Pitchfork, x: number): number {
  if (fork.degenerate) return 0;
  return Math.abs(priceOnLine(fork.upper, x) - priceOnLine(fork.lower, x));
}

/**
 * Perpendicular distance from a point to a line.
 *
 * This is the invariant that proves a fork is built correctly: the two outer
 * pivots must be equidistant from the median, because the median runs through their
 * midpoint. A fork that satisfies it cannot have a median "off by a pixel".
 */
export function distancePointToLine(point: PfPoint, line: PfLine): number {
  const vx = point.x - line.origin.x;
  const vy = point.y - line.origin.y;
  // |cross(direction, v)| for a unit direction.
  return Math.abs(line.direction.x * vy - line.direction.y * vx);
}

/** Price on a line at a given horizontal coordinate. Returns NaN if vertical. */
export function priceOnLine(line: PfLine, x: number): number {
  const dx = line.direction.x;
  if (Math.abs(dx) < EPSILON) return NaN;
  const t = (x - line.origin.x) / dx;
  return line.origin.y + line.direction.y * t;
}

/** Horizontal coordinate on a line at a given price. Returns NaN if horizontal. */
export function timeOnLine(line: PfLine, y: number): number {
  const dy = line.direction.y;
  if (Math.abs(dy) < EPSILON) return NaN;
  const t = (y - line.origin.y) / dy;
  return line.origin.x + line.direction.x * t;
}
