/**
 * Fibonacci Retracement geometry.
 *
 * Not a chart overlay and not an indicator: this is a DRAWING, expressed in the same market
 * coordinates as every other tool (`time`, `price`) so it survives zoom, pan, resize and a
 * reconnect exactly like a trendline. Everything here is pure and is checked against
 * hand-worked values in the drawing tests.
 *
 * ORIENTATION
 * -----------
 * The brief asks for both directions. The rule that makes both correct is to derive the
 * levels from the two anchors rather than from an assumed up-move:
 *
 *     range = p2 - p1                      (SIGNED — negative for a high→low draw)
 *     level = p2 - range * ratio
 *
 * With p1 = 100 (low) and p2 = 200 (high): range = +100, and 0% sits at 200, 100% at 100 —
 * a retracement of an upward move, measured down from the high. With the anchors the other
 * way round (p1 = 200, p2 = 100): range = -100, 0% sits at 100 and 100% at 200 — the mirror
 * image, which is exactly right for a downward move. The same expression serves both, so
 * there is no orientation branch to get wrong.
 *
 * `0%` is always at the SECOND anchor, because that is how the tool is drawn: the last click
 * is the swing point the retracement is measured back from.
 */

export const FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1] as const;

export interface FibAnchor {
  time: number;
  price: number;
}

export interface FibLevel {
  ratio: number;
  /** `0.236` → "23.6%" */
  label: string;
  price: number;
  /** 0% and 100% are the anchor extremes; they are drawn as the boundaries. */
  isBoundary: boolean;
}

/**
 * The seven default levels for a pair of anchors, in ratio order.
 *
 * Returns `[]` for anchors that cannot define a range (non-finite prices), so a half-placed
 * drawing paints nothing instead of a stack of NaNs.
 */
export function fibLevels(a: FibAnchor, b: FibAnchor): FibLevel[] {
  if (!Number.isFinite(a.price) || !Number.isFinite(b.price)) return [];
  const range = b.price - a.price;
  return FIB_RATIOS.map((ratio) => ({
    ratio,
    // Trailing zero trimmed so the labels read 0%, 23.6%, 38.2%, 50%, 61.8%, 78.6%, 100%
    // rather than the inconsistent "50.0%" the naive one-decimal format produced.
    label: `${Number((ratio * 100).toFixed(1))}%`,
    price: b.price - range * ratio,
    isBoundary: ratio === 0 || ratio === 1,
  }));
}

/**
 * The horizontal span of a Fibonacci drawing.
 *
 * `left`/`right` are the two anchor times, in either order. The brief asks for lines
 * "spanning the selected anchor range", so the drawing is bounded by its anchors rather than
 * extended across the whole chart.
 */
export function fibSpan(a: FibAnchor, b: FibAnchor): { left: number; right: number } {
  return {
    left: Math.min(a.time, b.time),
    right: Math.max(a.time, b.time),
  };
}

/**
 * A distinct colour per level, in the terminal's palette.
 *
 * The boundaries are muted (they are the anchors, not the signal) and the three most-watched
 * retracements — 38.2, 50, 61.8 — carry the warmer accents so the golden pocket reads first.
 */
const LEVEL_COLORS: Record<string, string> = {
  "0%": "#64748B",
  "23.6%": "#38BDF8",
  "38.2%": "#22D3EE",
  "50%": "#FBBF24",
  "61.8%": "#F59E0B",
  "78.6%": "#A78BFA",
  "100%": "#64748B",
};

export function fibLevelColor(label: string): string {
  return LEVEL_COLORS[label] ?? "#38BDF8";
}
