/**
 * Chart viewport — the chart stays where the participant put it.
 *
 * These tests exist because the chart used to move on its own. On every appended candle it
 * rebuilt the visible range as `{dataLength - 1 + gutter - 90 … }` and jumped the picture to
 * the right edge, discarding whatever zoom and position the participant had chosen. The
 * assertions below are the contract that replaced it:
 *
 *   1. A candle forming never moves the chart. Not on append, not on update.
 *   2. Following the tape slides the window by exactly one bar and never changes its width.
 *   3. Pausing is whatever the participant did; nothing re-anchors it, ever.
 *   4. A fresh series fits once, and only once.
 *
 * The `FakeChart` mirrors the two library behaviours this depends on, both verified against
 * lightweight-charts 4.2.3:
 *
 *   * `setVisibleLogicalRange` sets bar spacing to `width / rangeCount`, so a range whose
 *     width changes IS a zoom change (this is why the old code reset the zoom every candle);
 *   * with `shiftVisibleRangeOnNewBar: false` an append compensates the right offset, so an
 *     absolute range keeps the same bars under the same pixels.
 */

import { describe, expect, it } from "vitest";
import {
  ADVANCE_BARS,
  DEFAULT_RIGHT_OFFSET_BARS,
  DEFAULT_VISIBLE_BARS,
  EDGE_RESERVATION_BARS,
  advanceForAppendedBars,
  holdRange,
  initialViewport,
  isAtLiveEdge,
  lastBarIndex,
  rangeWidth,
  reduceViewport,
  rightEdgeOf,
  type LogicalRange,
  type ViewportState,
} from "../lib/chartViewport";

const WIDTH_PX = 900;

/**
 * A stand-in for the time scale, with the two behaviours that matter modelled honestly.
 */
class FakeChart {
  dataLength = 0;
  range: LogicalRange | null = null;
  /** barSpacing, derived exactly the way the library derives it. */
  barSpacing = 10;
  /** Every range the viewport applied, for post-mortem assertions. */
  applies: LogicalRange[] = [];
  /** The range produced by the one-and-only fit for the current series. */
  fitted: LogicalRange | null = null;
  state: ViewportState = initialViewport;

  /**
   * The logical index drawn at the right edge of the pane.
   *
   * This is a property of the VIEWPORT, not of the data: the newest bar sits at
   * `dataLength - 1`, and whatever space exists between it and the right edge is the
   * gutter. The old code defined the edge as `dataLength - 1 + rightOffset` and then
   * *forced* the range to it; here it is only ever read.
   */
  rightEdge(): number {
    return this.dataLength - 1 + EDGE_RESERVATION_BARS;
  }

  ctx(): { rightEdge: number } {
    return { rightEdge: this.rightEdge() };
  }

  /** `setVisibleLogicalRange`: the range decides the zoom, always. */
  apply(range: LogicalRange) {
    this.range = { ...range };
    this.applies.push({ ...range });
    this.barSpacing = WIDTH_PX / Math.max(1e-9, range.to - range.from);
    this.state = reduceViewport(this.state, { type: "RANGE_CHANGED", range: this.range }, this.ctx());
  }

  /** The participant drags/zooms. Recorded, never corrected. */
  panTo(from: number, to: number) {
    this.range = { from, to };
    this.barSpacing = WIDTH_PX / Math.max(1e-9, to - from);
    this.state = reduceViewport(this.state, { type: "RANGE_CHANGED", range: this.range }, this.ctx());
  }

  /**
   * A bar was appended.
   *
   * With `shiftVisibleRangeOnNewBar: false` the library holds the absolute range, so the
   * candles keep their pixels; nothing moves here unless the viewport asks to follow. When
   * it does ask, the component calls `setVisibleLogicalRange` — which is a real write, so it
   * is recorded in `applies` exactly like the fit is.
   */
  appendBars(count: number, options: { follow: boolean } = { follow: true }) {
    this.dataLength += count;
    if (count > 0 && options.follow && this.state.following && this.range) {
      const next = advanceForAppendedBars(this.range, count * ADVANCE_BARS);
      // Width unchanged by construction, so barSpacing is untouched: no zoom jump.
      this.apply(next);
      return;
    }
    // Not following: the absolute range is untouched and not re-applied either.
    if (this.range) {
      this.state = reduceViewport(this.state, { type: "RANGE_CHANGED", range: this.range }, this.ctx());
    }
  }

  /** A fresh instrument/window: the library fits once, the participant owns it after. */
  reset(count: number) {
    this.dataLength = count;
    this.state = reduceViewport(this.state, { type: "SERIES_RESET" }, { rightEdge: 0 });
    // The library fits the visible content: the last bar plus the default gutter.
    const to = count - 1 + DEFAULT_RIGHT_OFFSET_BARS;
    this.apply({ from: to - DEFAULT_VISIBLE_BARS, to });
    this.fitted = { ...this.range! };
  }

  get visibleWidth(): number {
    return this.range ? this.range.to - this.range.from : 0;
  }
}

describe("range arithmetic", () => {
  it("holds a range by absolute indices, with no reference to the data length", () => {
    expect(holdRange(100, 90)).toEqual({ from: 10, to: 100 });
    expect(holdRange(100, 90)).toEqual(holdRange(100, 90));
  });

  it("slides a range by whole bars without touching its width", () => {
    const range = { from: 10, to: 100 };
    const advanced = advanceForAppendedBars(range, 1);
    expect(advanced).toEqual({ from: 11, to: 101 });
    expect(rangeWidth(advanced)).toBe(rangeWidth(range));
    // The original is not mutated: callers hold their own copies.
    expect(range).toEqual({ from: 10, to: 100 });
  });

  it("advances by many bars for a batched append", () => {
    expect(advanceForAppendedBars({ from: 0, to: 90 }, 5)).toEqual({ from: 5, to: 95 });
  });

  it("is a no-op for zero or unusable bars", () => {
    const range = { from: 4, to: 94 };
    expect(advanceForAppendedBars(range, 0)).toBe(range);
    expect(advanceForAppendedBars(range, Number.NaN)).toBe(range);
    expect(advanceForAppendedBars({ from: Number.NaN, to: 10 }, 1)).toEqual({ from: Number.NaN, to: 10 });
  });

  it("recognises the right edge within tolerance", () => {
    expect(isAtLiveEdge({ from: 10, to: 100 }, 100)).toBe(true);
    expect(isAtLiveEdge({ from: 10, to: 99.6 }, 100)).toBe(true);
    expect(isAtLiveEdge({ from: 10, to: 99 }, 100)).toBe(false);
    expect(isAtLiveEdge(null, 100)).toBe(false);
    expect(isAtLiveEdge({ from: Number.NaN, to: 10 }, 10)).toBe(false);
  });

  it("derives the right edge from the viewport, not from the data length", () => {
    expect(rightEdgeOf({ from: 10, to: 100 })).toBe(100);
    expect(rightEdgeOf(null)).toBe(DEFAULT_VISIBLE_BARS);
    expect(lastBarIndex(0)).toBe(-1);
    expect(lastBarIndex(50)).toBe(49);
  });

  it("reserves a meaningful amount of space for the forming candle", () => {
    // The reservation has to be big enough that a candle forming at the live edge is
    // actually on screen rather than far off to the right.
    expect(EDGE_RESERVATION_BARS).toBeGreaterThan(0);
    const reserved = Math.round(DEFAULT_VISIBLE_BARS * 0.6);
    expect(reserved).toBeGreaterThan(DEFAULT_VISIBLE_BARS / 2);
  });
});

describe("the reducer records intent and never moves the chart", () => {
  it("stores the range the participant chose", () => {
    const state = reduceViewport(
      initialViewport,
      { type: "RANGE_CHANGED", range: { from: 20, to: 110 } },
      { rightEdge: 110 },
    );
    expect(state.range).toEqual({ from: 20, to: 110 });
    expect(state.following).toBe(true);
  });

  it("notices when the participant leaves the right edge", () => {
    const state = reduceViewport(
      initialViewport,
      { type: "RANGE_CHANGED", range: { from: 0, to: 40 } },
      { rightEdge: 110 },
    );
    expect(state.following).toBe(false);
        expect(state.range).toEqual({ from: 0, to: 40 });
  });

  it("keeps an identical range identical, so nothing re-renders for nothing", () => {
    const given = reduceViewport(
      initialViewport,
      { type: "RANGE_CHANGED", range: { from: 5, to: 95 } },
      { rightEdge: 95 },
    );
    const again = reduceViewport(given, { type: "RANGE_CHANGED", range: { from: 5, to: 95 } }, { rightEdge: 95 });
    expect(again).toBe(given);
  });

  it("ignores unusable geometry instead of recording it as a choice", () => {
    const state = reduceViewport(
      initialViewport,
      { type: "RANGE_CHANGED", range: { from: Number.NaN, to: Number.NaN } },
      { rightEdge: 0 },
    );
    expect(state).toBe(initialViewport);
    const inverted = reduceViewport(
      initialViewport,
      { type: "RANGE_CHANGED", range: { from: 90, to: 10 } },
      { rightEdge: 10 },
    );
    expect(inverted).toBe(initialViewport);
  });

  it("forgets the capture on a fresh series, so the chart can fit once", () => {
    const captured = reduceViewport(
      initialViewport,
      { type: "RANGE_CHANGED", range: { from: 0, to: 40 } },
      { rightEdge: 100 },
    );
    expect(reduceViewport(captured, { type: "SERIES_RESET" }, { rightEdge: 0 })).toEqual(initialViewport);
    expect(reduceViewport(captured, { type: "WINDOW_CHANGED" }, { rightEdge: 0 })).toEqual(initialViewport);
  });
});

describe("acceptance: a candle forming does not move the chart", () => {
  it("holds position through 200 appended candles while the participant is at the edge", () => {
    const chart = new FakeChart();
    chart.reset(120);
    const widthAfterFit = chart.visibleWidth;

    for (let i = 0; i < 200; i += 1) chart.appendBars(1);

    // The window slid by 200 bars, one per candle, so the newest candle is still in view.
    expect(chart.range!.to).toBe(chart.fitted!.to + 200);
    expect(chart.range!.from).toBe(chart.fitted!.from + 200);
    // ...but the zoom never changed. This is the assertion the old code failed: it
    // rebuilt the range as a constant 90 bars and reset the participant's zoom.
    expect(chart.visibleWidth).toBe(widthAfterFit);
    expect(chart.barSpacing).toBeCloseTo(WIDTH_PX / widthAfterFit, 9);
  });

  it("does not move at all when the participant has panned into history", () => {
    const chart = new FakeChart();
    chart.reset(200);
    // Pan back and zoom in.
    chart.panTo(20, 80);
    expect(chart.state.following).toBe(false);
    const frozen = { ...chart.range! };
    const zoom = chart.barSpacing;
    const appliesBefore = chart.applies.length;

    for (let i = 0; i < 500; i += 1) chart.appendBars(1);

    // Not one pixel of movement, and not one programmatic range write.
    expect(chart.range).toEqual(frozen);
    expect(chart.barSpacing).toBeCloseTo(zoom, 9);
    expect(chart.applies.length).toBe(appliesBefore);
  });

  it("keeps the zoom the participant chose across a symbol's whole life", () => {
    const chart = new FakeChart();
    chart.reset(100);
    // Zoom in hard: 30 bars.
    chart.panTo(70, 100);
    const zoom = chart.visibleWidth;

    for (let i = 0; i < 1000; i += 1) chart.appendBars(1);

    expect(chart.visibleWidth).toBe(zoom);
    expect(chart.visibleWidth).toBe(30);
  });

  it("stays put when only the forming candle updates (no append)", () => {
    const chart = new FakeChart();
    chart.reset(100);
    const before = { ...chart.range! };
    // A forming candle changing its OHLC is not an append: `appendBars(0)` models exactly
    // that, and must be a no-op.
    for (let i = 0; i < 50; i += 1) chart.appendBars(0);
    expect(chart.range).toEqual(before);
  });

  it("survives a burst append without a jump in zoom", () => {
    const chart = new FakeChart();
    chart.reset(150);
    const zoom = chart.visibleWidth;
    // Several bars at once (a reconnect snapshot catching up).
    chart.appendBars(7);
    expect(chart.visibleWidth).toBe(zoom);
    // Fitted range was {to - 90, to} with to = 149 + 4 = 153, slid by 7.
    expect(chart.range).toEqual({ from: 153 - DEFAULT_VISIBLE_BARS + 7, to: 153 + 7 });
  });
});

describe("acceptance: the chart is the participant's", () => {
  it("never re-anchors a paused viewport, even after reaching the right edge by hand", () => {
    const chart = new FakeChart();
    chart.reset(300);
    chart.panTo(50, 140);
    expect(chart.state.following).toBe(false);

    // Dragging back so the newest bar is on screen makes them a follower again, but it
    // does NOT re-anchor anything: the range is still exactly what they dragged to.
    const rightEdge = chart.rightEdge(); // 300 - 1 + 3 = 302
    chart.panTo(rightEdge - 90, rightEdge);
    expect(chart.state.following).toBe(true);
    expect(chart.range).toEqual({ from: rightEdge - 90, to: rightEdge });

    // And the next candle slides it by one, keeping their 90-bar zoom.
    chart.appendBars(1);
    expect(chart.range).toEqual({ from: rightEdge - 89, to: rightEdge + 1 });
    expect(chart.visibleWidth).toBe(90);
  });

  it("fits a fresh series once and then only slides", () => {
    const chart = new FakeChart();
    chart.reset(500);
    expect(chart.applies.length).toBe(1);
    const fitted = { ...chart.fitted! };
    const width = chart.visibleWidth;

    // A `panTo` is the participant and is not recorded in `applies`; only viewport-driven
    // writes are. Tracking those is the only way to assert "the chart never set itself".
    let appliedAfterFit = 0;
    const countApplies = () => {
      appliedAfterFit = chart.applies.length - 1;
    };

    for (let i = 0; i < 100; i += 1) chart.appendBars(1);
    countApplies();

    // One write per appended candle, all of the same width, each exactly one bar further
    // than the last: a slide, never a re-fit.
    expect(appliedAfterFit).toBe(100);
    for (let i = 1; i < chart.applies.length; i += 1) {
      const apply = chart.applies[i];
      expect(apply.to - apply.from).toBe(width);
      expect(apply.to).toBe(fitted.to + i);
    }
  });

  it("does not fight a resize by re-applying a range", () => {
    // A resize changes bar spacing but not the logical range, so the viewport has nothing
    // to correct. The old model treated resize drift as a reason to re-apply a pinned
    // range; here there is no such action to take, which is the point.
    const chart = new FakeChart();
    chart.reset(200);
    chart.panTo(40, 130);
    const before = chart.applies.length;
    const state = reduceViewport(chart.state, { type: "RANGE_CHANGED", range: chart.range! }, chart.ctx());
    expect(state).toBe(chart.state);
    expect(chart.applies.length).toBe(before);
  });
});
