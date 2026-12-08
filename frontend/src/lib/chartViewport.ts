/**
 * Chart viewport state — live-follow vs. historical inspection.
 *
 * The chart must follow the tape while the participant is watching the live edge,
 * and must *stop* following the moment they pan back to inspect history. That is a
 * small state machine, and it lives here rather than inside the React component so
 * it can be tested without a browser or a canvas (the sandbox has neither).
 *
 * Vocabulary
 * ----------
 * * **logical range** — `{from, to}` bar indices reported by the time scale. The
 *   last bar has index `dataLength - 1`; the right gutter (the space kept free for
 *   the newest bar and the price label) extends `rightOffsetBars` past it.
 * * **live edge** — `dataLength - 1 + rightOffsetBars`. A viewport whose right
 *   edge is at (or within half a bar of) the live edge is "following".
 * * **pinned range** — the exact range a participant is looking at while paused.
 *   It is re-applied after every data update so new bars extend the series
 *   underneath without moving the picture.
 *
 * Rules
 * -----
 * 1. A workflow starts in `LIVE`.
 * 2. Any range that is not at the live edge while in `LIVE` means the participant
 *    panned back → `PAUSED`, and that range becomes the pinned range.
 * 3. In `PAUSED`, incoming bars never change the pinned range. The reducer is the
 *    only place that decides this; the component just applies the answer.
 * 4. Only an explicit `RETURN_TO_LIVE` resumes following. Coming back to the right
 *    edge by dragging stays `PAUSED` (the brief requires an explicit control, and
 *    silently resuming under the cursor is exactly the bug being fixed).
 * 5. A symbol change or a window change is a fresh look at a fresh series →
 *    `LIVE`.
 */

export type ViewportMode = "LIVE" | "PAUSED";

export interface LogicalRange {
  from: number;
  to: number;
}

export interface ViewportState {
  mode: ViewportMode;
  /** The range to hold while paused. `null` in live mode. */
  pinnedRange: LogicalRange | null;
}

/** Bars of empty space kept to the right of the newest bar. */
export const DEFAULT_RIGHT_OFFSET_BARS = 4;

/** How close to the right edge still counts as "at the live edge". */
export const EDGE_TOLERANCE_BARS = 0.5;

/** How many bars are visible after a fit / on first load. */
export const DEFAULT_VISIBLE_BARS = 90;

export const initialViewport: ViewportState = { mode: "LIVE", pinnedRange: null };

export interface ViewportContext {
  dataLength: number;
  rightOffsetBars?: number;
}

function offset(ctx: ViewportContext): number {
  return ctx.rightOffsetBars ?? DEFAULT_RIGHT_OFFSET_BARS;
}

/**
 * What to do after the series was (re)created: jump to the live edge.
 *
 * Distinct from `SCROLL_TO_LIVE` (which is an *instruction* to the chart) because
 * the two are consumed by different layers: this one is only produced by the data
 * effect for a fresh series, and viewing it as an instruction keeps the action
 * vocabulary small.
 */
export const INITIAL_VIEW_ACTION: ViewportAction = { kind: "SCROLL_TO_LIVE" };

/** Logical index of the right edge when the chart is following the tape. */
export function liveEdgeIndex(ctx: ViewportContext): number {
  return ctx.dataLength <= 0 ? -1 : ctx.dataLength - 1 + offset(ctx);
}

/** True when the range's right edge is (within tolerance) at the live edge. */
export function isAtLiveEdge(range: LogicalRange | null, ctx: ViewportContext): boolean {
  if (!range || ctx.dataLength <= 0) return false;
  if (!Number.isFinite(range.from) || !Number.isFinite(range.to)) return false;
  return range.to >= liveEdgeIndex(ctx) - EDGE_TOLERANCE_BARS;
}

/** The range a "return to live" should apply, keeping the current zoom width. */
export function liveRange(
  ctx: ViewportContext,
  visibleBars = DEFAULT_VISIBLE_BARS,
): LogicalRange {
  const width = Math.max(1, visibleBars);
  const edge = liveEdgeIndex(ctx);
  return { from: edge - width + 1, to: edge };
}

export type ViewportEvent =
  /** A range the time scale reported. `programmatic` is set by our own applies. */
  | { type: "RANGE_CHANGED"; range: LogicalRange }
  /** Data grew (or shrank); carries the new length. */
  | { type: "DATA_CHANGED"; dataLength: number }
  /** The participant pressed RETURN TO LIVE. */
  | { type: "RETURN_TO_LIVE" }
  /** A different instrument: a new series on screen. */
  | { type: "SERIES_RESET" }
  /** The participant chose a different candle window. */
  | { type: "WINDOW_CHANGED" };

/** Width of a range in bars, clamped to something usable. */
export function rangeWidth(range: LogicalRange | null): number {
  if (!range) return DEFAULT_VISIBLE_BARS;
  const width = range.to - range.from;
  return Number.isFinite(width) && width > 0 ? width : DEFAULT_VISIBLE_BARS;
}

/**
 * One viewport transition.
 *
 * `RANGE_CHANGED` is where the participant's intent is read: the only way to end
 * up with a range that is not at the live edge is to have moved it there, because
 * every programmatic move we make either targets the live edge or re-applies the
 * pinned range (which is already off the edge, and therefore leaves the state
 * alone).
 */
export function reduceViewport(
  state: ViewportState,
  event: ViewportEvent,
  ctx: ViewportContext,
): ViewportState {
  switch (event.type) {
    case "RANGE_CHANGED": {
      // A range the library reports while it has no usable geometry (first
      // layout, zero-width container) must not be read as a pan.
      if (!Number.isFinite(event.range.from) || !Number.isFinite(event.range.to)) {
        return state;
      }
      const atEdge = isAtLiveEdge(event.range, ctx);
      if (state.mode === "LIVE") {
        if (atEdge) return state;
        // The participant panned back into history.
        return { mode: "PAUSED", pinnedRange: { ...event.range } };
      }
      // Already paused: remember the newest position they scrolled to, but never
      // resume just because they reached the edge again (that needs the button).
      if (sameRange(state.pinnedRange, event.range)) return state;
      return { mode: "PAUSED", pinnedRange: { ...event.range } };
    }
    case "DATA_CHANGED":
      // Data alone never changes the mode. A paused viewport keeps its pinned
      // range, which is exactly why appending bars cannot move it.
      return state;
    case "RETURN_TO_LIVE":
      return initialViewport;
    case "SERIES_RESET":
    case "WINDOW_CHANGED":
      return initialViewport;
    default:
      return state;
  }
}

export function sameRange(a: LogicalRange | null, b: LogicalRange | null): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a.from - b.from) < 1e-6 && Math.abs(a.to - b.to) < 1e-6;
}

/**
 * What to do to the chart after the series data was updated.
 *
 * Returned to the component as an instruction so the effect body has no
 * branching of its own: this is the single place that can move the viewport, and
 * it only ever returns `null` (touch nothing) while paused.
 */
export type ViewportAction =
  | { kind: "NONE" }
  | { kind: "SCROLL_TO_LIVE" }
  | { kind: "APPLY_RANGE"; range: LogicalRange; animate: boolean };

export function viewportActionFor(
  state: ViewportState,
  event: "DATA_APPENDED" | "RETURN_TO_LIVE" | "RESET" | "PINNED_DRIFT",
  ctx: ViewportContext,
  visibleBars = DEFAULT_VISIBLE_BARS,
): ViewportAction {
  if (event === "RESET") {
    return { kind: "SCROLL_TO_LIVE" };
  }
  if (event === "RETURN_TO_LIVE") {
    // Smooth, and the same width the participant was looking at.
    return { kind: "APPLY_RANGE", range: liveRange(ctx, visibleBars), animate: true };
  }
  if (state.mode === "PAUSED") {
    if (event === "PINNED_DRIFT" && state.pinnedRange) {
      // The library shifted the viewport (e.g. on resize); put it back.
      return { kind: "APPLY_RANGE", range: state.pinnedRange, animate: false };
    }
    // New bars arrived while inspecting history: the picture must not move.
    return { kind: "NONE" };
  }
  if (event === "DATA_APPENDED") {
    return { kind: "SCROLL_TO_LIVE" };
  }
  return { kind: "NONE" };
}
