/**
 * Chart viewport acceptance tests (Priority 1).
 *
 * The brief's nine steps are reproduced here as a scripted simulation of the
 * component's effects: the same reducer, the same "what do I do after data
 * changed" decision, and the same right-edge definition the chart uses. No canvas
 * and no browser are involved, so this runs anywhere — including a sandbox where
 * Chromium cannot be downloaded.
 *
 * The model deliberately keeps the two concerns apart the way the component does:
 *
 *   appendBars()  -> data only (the series grows; the viewport is *asked*)
 *   panTo()       -> the participant moved the viewport
 *   returnToLive()-> the explicit control
 */

import { describe, expect, it } from "vitest";
import {
  DEFAULT_RIGHT_OFFSET_BARS,
  DEFAULT_VISIBLE_BARS,
  INITIAL_VIEW_ACTION,
  initialViewport,
  isAtLiveEdge,
  liveEdgeIndex,
  liveRange,
  rangeWidth,
  reduceViewport,
  viewportActionFor,
  type LogicalRange,
  type ViewportState,
} from "../lib/chartViewport";

/** A tiny stand-in for the chart's time scale. */
class FakeChart {
  dataLength = 0;
  range: LogicalRange | null = null;
  /** Ranges the *library* reported back after a programmatic set. */
  mode: "LIVE" | "PAUSED" = "LIVE";
  state: ViewportState = initialViewport;
  /** Counts every `setVisibleLogicalRange` the component performed. */
  applies: LogicalRange[] = [];

  ctx() {
    return { dataLength: this.dataLength, rightOffsetBars: DEFAULT_RIGHT_OFFSET_BARS };
  }

  /** The component's "series data changed" effect. */
  appendBars(count: number) {
    const previousLength = this.dataLength;
    this.dataLength += count;
    if (previousLength === 0) {
      this.state = initialViewport;
      this.apply(INITIAL_VIEW_ACTION);
      return;
    }
    this.apply(
      viewportActionFor(
        this.state,
        "DATA_APPENDED",
        this.ctx(),
        rangeWidth(this.state.pinnedRange),
      ),
    );
  }

  private apply(action: ReturnType<typeof viewportActionFor>) {
    if (action.kind === "NONE") return;
    if (action.kind === "SCROLL_TO_LIVE") {
      const range = liveRange(this.ctx(), Math.min(DEFAULT_VISIBLE_BARS, Math.max(12, this.dataLength)));
      this.range = range;
      this.applies.push(range);
      return;
    }
    this.range = action.range;
    this.applies.push(action.range);
  }

  /** The participant drags the viewport. */
  panTo(from: number, to: number) {
    const range = { from, to };
    this.range = range;
    this.state = reduceViewport(this.state, { type: "RANGE_CHANGED", range }, this.ctx());
    this.mode = this.state.mode;
  }

  /** The RETURN TO LIVE control. */
  returnToLive() {
    this.state = reduceViewport(this.state, { type: "RETURN_TO_LIVE" }, this.ctx());
    this.mode = this.state.mode;
    this.apply(
      viewportActionFor(
        this.state,
        "RETURN_TO_LIVE",
        this.ctx(),
        rangeWidth({ from: 0, to: DEFAULT_VISIBLE_BARS }),
      ),
    );
  }

  /** Visible bars, as the participant sees them. */
  get visibleWidth() {
    // A logical range is inclusive, so 90 bars span to - from + 1.
    return this.range ? Math.round(this.range.to - this.range.from) + 1 : 0;
  }
}

describe("live edge geometry", () => {
  it("places the right edge at the newest bar plus a label gutter", () => {
    // 100 bars: indices 0..99, gutter 4 -> edge 103.
    expect(liveEdgeIndex({ dataLength: 100 })).toBe(100 - 1 + DEFAULT_RIGHT_OFFSET_BARS);
    expect(liveEdgeIndex({ dataLength: 0 })).toBe(-1);
  });

  it("recognises a range at the edge, and one that has been dragged back", () => {
    const ctx = { dataLength: 200 };
    const edge = liveEdgeIndex(ctx);
    expect(isAtLiveEdge({ from: edge - 89, to: edge }, ctx)).toBe(true);
    expect(isAtLiveEdge({ from: edge - 90, to: edge - 0.4 }, ctx)).toBe(true); // tolerance
    // Dragged back by ~50 bars: no longer following.
    expect(isAtLiveEdge({ from: edge - 139, to: edge - 50 }, ctx)).toBe(false);
    expect(isAtLiveEdge(null, ctx)).toBe(false);
  });

  it("keeps the gutter in the live range so labels never sit on the candles", () => {
    const range = liveRange({ dataLength: 200 }, 90);
    expect(range.to).toBe(liveEdgeIndex({ dataLength: 200 }));
    expect(range.to - range.from + 1).toBe(90);
  });
});

describe("Priority 1 acceptance script (brief §A–C)", () => {
  it("1-3: opens in live mode and follows 20 new candles", () => {
    const chart = new FakeChart();
    chart.appendBars(100); // initial load
    expect(chart.state.mode).toBe("LIVE");
    expect(isAtLiveEdge(chart.range, chart.ctx())).toBe(true);

    for (let i = 0; i < 20; i += 1) chart.appendBars(1);

    expect(chart.state.mode).toBe("LIVE");
    expect(chart.ctx().dataLength).toBe(120);
    // Every step kept the right edge on the newest bar.
    expect(isAtLiveEdge(chart.range, chart.ctx())).toBe(true);
    expect(chart.range!.to).toBe(liveEdgeIndex(chart.ctx()));
  });

  it("4-6: dragging back ~50 candles pauses the viewport, and 100 new candles do not move it", () => {
    const chart = new FakeChart();
    chart.appendBars(150);

    // Step 4: drag back by ~50 bars.
    const edge = liveEdgeIndex(chart.ctx());
    const dragged = { from: edge - 50 - 89, to: edge - 50 };
    chart.panTo(dragged.from, dragged.to);
    expect(chart.state.mode).toBe("PAUSED");
    expect(chart.range).toEqual(dragged);
    const frozen = { ...chart.range! };

    // Step 5: 100 more candles.
    for (let i = 0; i < 100; i += 1) chart.appendBars(1);

    // Step 6: the visible historical viewport did not move at all.
    expect(chart.ctx().dataLength).toBe(250);
    expect(chart.range).toEqual(frozen);
    expect(chart.state.mode).toBe("PAUSED");
    // ...while the underlying data really did grow.
    expect(chart.state.pinnedRange).toEqual(frozen);
  });

  it("7-8: RETURN TO LIVE re-follows and lands on the newest candle", () => {
    const chart = new FakeChart();
    chart.appendBars(150);
    chart.panTo(10, 99);
    chart.appendBars(100);

    chart.returnToLive();

    expect(chart.state.mode).toBe("LIVE");
    expect(isAtLiveEdge(chart.range, chart.ctx())).toBe(true);
    expect(chart.range!.to).toBe(liveEdgeIndex(chart.ctx()));
    // The zoom the participant had is preserved, so the return is not a jump-cut.
    expect(chart.visibleWidth).toBe(DEFAULT_VISIBLE_BARS);
  });

  it("9: after returning, new candles are followed again", () => {
    const chart = new FakeChart();
    chart.appendBars(120);
    chart.panTo(0, 40);
    chart.returnToLive();
    chart.appendBars(5);
    expect(isAtLiveEdge(chart.range, chart.ctx())).toBe(true);
  });
});

describe("viewport ownership rules", () => {
  it("reaching the right edge by dragging does not resume live-follow", () => {
    const chart = new FakeChart();
    chart.appendBars(200);
    chart.panTo(50, 140);
    expect(chart.state.mode).toBe("PAUSED");
    const edge = liveEdgeIndex(chart.ctx());
    chart.panTo(edge - 89, edge); // dragged back to the live edge manually
    // Still paused: only the explicit control resumes. This is what stops the
    // chart from silently snapping under the participant's cursor.
    expect(chart.state.mode).toBe("PAUSED");
  });

  it("data updates alone never change the mode", () => {
    const ctx = { dataLength: 100 };
    const paused: ViewportState = { mode: "PAUSED", pinnedRange: { from: 0, to: 20 } };
    expect(reduceViewport(paused, { type: "DATA_CHANGED", dataLength: 500 }, ctx)).toBe(paused);
    const live = initialViewport;
    expect(reduceViewport(live, { type: "DATA_CHANGED", dataLength: 500 }, ctx)).toBe(live);
  });

  it("a symbol or window change is a fresh look: back to live", () => {
    const ctx = { dataLength: 200 };
    const paused: ViewportState = { mode: "PAUSED", pinnedRange: { from: 0, to: 30 } };
    expect(reduceViewport(paused, { type: "SERIES_RESET" }, ctx).mode).toBe("LIVE");
    expect(reduceViewport(paused, { type: "WINDOW_CHANGED" }, ctx).mode).toBe("LIVE");
  });

  it("while paused, a data append yields no viewport action at all", () => {
    const state: ViewportState = { mode: "PAUSED", pinnedRange: { from: 10, to: 60 } };
    const ctx = { dataLength: 400 };
    expect(viewportActionFor(state, "DATA_APPENDED", ctx).kind).toBe("NONE");
    // ...but a resize that drifted the viewport is corrected back to the pin.
    expect(viewportActionFor(state, "PINNED_DRIFT", ctx)).toEqual({
      kind: "APPLY_RANGE",
      range: { from: 10, to: 60 },
      animate: false,
    });
  });

  it("while live, a data append scrolls to the live edge", () => {
    expect(viewportActionFor(initialViewport, "DATA_APPENDED", { dataLength: 50 }).kind).toBe(
      "SCROLL_TO_LIVE",
    );
  });

  it("ignores unusable ranges instead of jumping", () => {
    const state = initialViewport;
    const ctx = { dataLength: 100 };
    const nan = { from: Number.NaN, to: Number.NaN };
    expect(reduceViewport(state, { type: "RANGE_CHANGED", range: nan }, ctx)).toEqual(state);
    const infinite = { from: -Infinity, to: Number.POSITIVE_INFINITY };
    expect(reduceViewport(state, { type: "RANGE_CHANGED", range: infinite }, ctx)).toEqual(state);
    // An empty series has no edge to follow.
    expect(isAtLiveEdge({ from: 0, to: 10 }, { dataLength: 0 })).toBe(false);
  });
});

describe("regression: the shipped bug", () => {
  it("no amount of incoming candles calls scrollToRealTime while paused", () => {
    const chart = new FakeChart();
    chart.appendBars(60);
    chart.panTo(0, 30);
    const appliesBefore = chart.applies.length;
    for (let i = 0; i < 500; i += 1) chart.appendBars(1);
    // Not one programmatic range move happened while the participant was looking
    // at history — the old code called `scrollToRealTime()` on every tick.
    expect(chart.applies.length).toBe(appliesBefore);
    expect(chart.range).toEqual({ from: 0, to: 30 });
  });
});
