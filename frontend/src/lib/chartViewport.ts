/**
 * Chart viewport — the chart stays exactly where the participant put it.
 *
 * THE ONE RULE
 * ------------
 * **A candle forming never moves the chart.** Not the bar, not the zoom, not the right
 * gutter. The series grows underneath the picture; the picture is the participant's.
 *
 * That replaced a "live-follow" model which rebuilt the visible range as
 * `{dataLength - 1 + gutter - 90 … dataLength - 1 + gutter}` on every appended candle.
 * Rebuilding a range from the *end* of the data is inherently a jump: it re-anchors the
 * view to the newest bar and it resets the zoom, which is why the chart snapped back to
 * the right edge once per candle.
 *
 * WHY "NEVER SCROLL" IS ALSO THE RIGHT ANSWER FOR *FOLLOWING*
 * ----------------------------------------------------------
 * Lightweight Charts already gets this right at the library level. With
 * `shiftVisibleRangeOnNewBar: false` the time scale compensates the right offset as bars
 * are appended, so points hold their pixel positions. That means an **absolute** logical
 * range — `{from: 10, to: 100}` — keeps the same bars under the same pixels forever, and
 * the newest bar simply draws itself further right, into the gutter reserved for it.
 *
 * So the two things a participant wants turn out to be the same mechanism with different
 * numbers: staying put is "remember the range and re-apply it", and following the tape is
 * a range whose numbers grow by one with each new bar. Neither needs the view rebuilt from
 * `dataLength`, and neither touches the zoom.
 *
 * What this module therefore is:
 *   • `holdRange` / `releaseReservation` — freeze an absolute range;
 *   • `advanceForAppendedBars` — slide the frozen window one bar per new bar, keeping the
 *     width, used only while the participant is at the right edge ("following");
 *   • the gutter reservation that lets a forming candle reach the edge of the pane without
 *     clipping;
 *   • `reduceViewport` — a viewport-change listener and nothing more. It records what the
 *     participant chose and it *never* produces an action that moves the chart.
 *
 * There is no `LIVE`/`PAUSED` state and there is no snap-back, because there is nothing to
 * snap away from: the viewport belongs to the participant at all times.
 */

export interface LogicalRange {
  from: number;
  to: number;
}

export interface ViewportState {
  /**
   * The absolute range the participant is looking at. `null` means "nothing captured
   * yet" — the very first load, or a fresh instrument where the chart fitted itself.
   */
  range: LogicalRange | null;
  /**
   * True when the participant is watching the newest candle rather than inspecting the
   * past. It is *derived feedback* (it decides whether an append slides the window by one
   * bar), never a reason to re-anchor the view.
   */
  following: boolean;
}

export const initialViewport: ViewportState = { range: null, following: true };

/** Bars of empty space kept to the right of the newest bar. */
export const DEFAULT_RIGHT_OFFSET_BARS = 4;

/**
 * How many bars of empty space to reserve on the right so a forming candle can reach the
 * edge of the pane without being clipped.
 *
 * Lightweight Charts will not let the viewport scroll past `maxRightOffset`, which is
 * `width / barSpacing - min(2, points)`. Realistically that is 70–120 bars at typical zoom,
 * and the chart's own `rightOffset` of 4 barely dents it. Reserving a *known* right edge
 * lets `releaseReservation` restore it exactly, so the gutter the participant had is the
 * gutter they keep.
 */
export const EDGE_RESERVATION_BARS = 3;

export const DEFAULT_VISIBLE_BARS = 90;

/** How many bars the window slides per appended candle. Always exactly one. */
export const ADVANCE_BARS = 1;

/** True when the range's right edge is at (or within tolerance of) `rightEdge`. */
export function isAtLiveEdge(range: LogicalRange | null, rightEdge: number, tolerance = 0.5): boolean {
  if (!range) return false;
  if (!Number.isFinite(range.from) || !Number.isFinite(range.to)) return false;
  if (!Number.isFinite(rightEdge)) return false;
  return range.to >= rightEdge - tolerance;
}

export function rangeWidth(range: LogicalRange | null): number {
  if (!range) return DEFAULT_VISIBLE_BARS;
  const width = range.to - range.from;
  return Number.isFinite(width) && width > 0 ? width : DEFAULT_VISIBLE_BARS;
}

function sameRange(a: LogicalRange | null, b: LogicalRange | null): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a.from - b.from) < 1e-6 && Math.abs(a.to - b.to) < 1e-6;
}

/**
 * The range to hold, given a width and a right edge.
 *
 * Pure arithmetic, no reference to how many bars exist: that is the whole point. A range
 * expressed in absolute indices does not care that the series grew.
 */
export function holdRange(rightEdge: number, width: number): LogicalRange {
  const safeWidth = Math.max(1, width);
  const safeEdge = Number.isFinite(rightEdge) ? rightEdge : safeWidth;
  return { from: safeEdge - safeWidth, to: safeEdge };
}

/**
 * Slide a range by `bars`, preserving its width exactly.
 *
 * Used when a bar is appended while the participant is following: the window moves by one
 * bar so the newest candle enters the reserved gutter. One bar, not "re-fit to the data" —
 * the zoom the participant chose survives every candle.
 */
export function advanceForAppendedBars(range: LogicalRange, bars: number): LogicalRange {
  if (!Number.isFinite(bars) || bars === 0) return range;
  if (!Number.isFinite(range.from) || !Number.isFinite(range.to)) return range;
  return { from: range.from + bars, to: range.to + bars };
}

export type ViewportEvent =
  /** The time scale reported a range. */
  | { type: "RANGE_CHANGED"; range: LogicalRange }
  /** The participant chose a different instrument: a new series on screen. */
  | { type: "SERIES_RESET" }
  /** The participant chose a different candle window. */
  | { type: "WINDOW_CHANGED" };

/**
 * Record the participant's viewport intent.
 *
 * This is a **listener, not a controller**. It stores what the participant is looking at
 * and whether that is the newest candle, and it never returns anything that would move the
 * chart. `SERIES_RESET` / `WINDOW_CHANGED` clear the capture because a new series is a
 * fresh fit; the chart then fits itself once and the participant owns it from there.
 */
export function reduceViewport(
  state: ViewportState,
  event: ViewportEvent,
  context: { rightEdge: number },
): ViewportState {
  switch (event.type) {
    case "RANGE_CHANGED": {
      // A range reported while the library has no usable geometry (first layout,
      // zero-width container) must not be recorded as a choice.
      if (!Number.isFinite(event.range.from) || !Number.isFinite(event.range.to)) return state;
      if (event.range.to <= event.range.from) return state;
      const following = isAtLiveEdge(event.range, context.rightEdge);
      if (sameRange(state.range, event.range) && state.following === following) return state;
      return { range: { ...event.range }, following };
    }
    case "SERIES_RESET":
    case "WINDOW_CHANGED":
      return initialViewport;
    default:
      return state;
  }
}

/**
 * The right edge of the visible clock, i.e. the logical index currently drawn at the right
 * edge of the pane. Read from the chart rather than computed from `dataLength`, because the
 * gutter is a property of the current viewport, not of the data.
 */
export function rightEdgeOf(range: LogicalRange | null): number {
  return range ? range.to : DEFAULT_VISIBLE_BARS;
}

/** Bar index of the newest candle, for deciding whether it is already on screen. */
export function lastBarIndex(dataLength: number): number {
  return dataLength <= 0 ? -1 : dataLength - 1;
}
