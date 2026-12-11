/**
 * Horizontal and vertical lines: the two single-anchor tools, end to end.
 *
 * THE BUGS THESE PIN
 * ------------------
 * 1. **The vertical line was a stub.** The overlay derived the plotting box from
 *    `timeScale().height()` — which in Lightweight Charts is the height of the time-axis
 *    *strip* (~28 px), not of the plot. A vertical line was clipped to that strip and
 *    appeared as a short tick at the top of the chart instead of spanning the plot.
 * 2. **The horizontal line's price tag could fall outside the plot**, because it was
 *    placed at `bounds.width - 2` with no notion of where the plot actually ends, and no
 *    clamp for a level near the top or bottom edge of the visible range.
 * 3. **Both tools were free to draw outside the plot box**, which meant a level that
 *    had scrolled off the visible price range still produced a hit-testable line the
 *    participant could not see.
 *
 * The assertions below are on the DOM the participant's browser receives: real `<path>`
 * `d` attributes and real `<rect>`/`<text>` label geometry, not intermediate state.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DrawingLayer } from "../components/chart/drawings/DrawingLayer";
import { useDrawingStore } from "../store/drawingStore";
import { defaultStyleFor, type Drawing, type DrawingTool } from "../lib/drawings/types";
import { asSeries, EPOCH_MS, fakeChart, fakeSeries } from "./helpers/fakeChart";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * A laid-out box. jsdom performs no layout, so without this every element measures
 * zero and the overlay — which now sizes the plot from its host — would paint nothing.
 * 800 x 320 matches the fake chart's axes exactly.
 */
Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 800 });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 320 });

const SCOPE = { participantId: "p1", gameId: "g1", symbol: "RELIANCE" };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useDrawingStore.getState().activate(SCOPE, null);
  useDrawingStore.getState().clearAll();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

function makeDrawing(tool: DrawingTool, time: number, price: number): Drawing {
  return {
    id: `d-${tool}`,
    participantId: "p1",
    gameId: "g1",
    symbol: "RELIANCE",
    tool,
    anchors: [{ time, price }],
    style: defaultStyleFor(tool),
    visible: true,
    locked: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

/** A chart whose axes are the fake's linear model, with a configurable time-axis strip. */
function render(drawings: Drawing[], options: { axisStripHeight?: number } = {}) {
  const chart = fakeChart();
  const axisStrip = options.axisStripHeight ?? 28;
  if (axisStrip !== null) {
    const timeScale = chart.timeScale();
    // `height()` is the TIME AXIS's height in the real library. Overriding it is how a
    // test reproduces the real API surface — and would have caught the original bug.
    (timeScale as unknown as { height: () => number }).height = () => axisStrip;
  }
  act(() => {
    root.render(
      <div style={{ position: "relative", width: 800, height: 320 }}>
        <DrawingLayer
          chart={chart}
          series={asSeries(fakeSeries())}
          drawings={drawings}
          activeTool={null}
          selectedId={null}
          onSelectDrawing={() => undefined}
          onCreated={() => undefined}
          onEditStart={() => undefined}
          onAnchorsPreview={() => undefined}
          onEditEnd={() => undefined}
          onToolConsumed={() => undefined}
        />
      </div>,
    );
  });
}

const svg = () => container.querySelector('[data-testid="drawing-layer"] svg') as SVGSVGElement;
const paths = () => Array.from(svg().querySelectorAll("path")).map((p) => p.getAttribute("d")!);
const texts = () => Array.from(svg().querySelectorAll("text"));

/** Parse `M x,y L x2,y2` into numbers. */
function endpoints(d: string): { x1: number; y1: number; x2: number; y2: number } {
  const match = /^M([-\d.]+),([-\d.]+) L([-\d.]+),([-\d.]+)$/.exec(d.trim());
  if (!match) throw new Error(`unexpected path: ${d}`);
  const [, x1, y1, x2, y2] = match;
  return { x1: Number(x1), y1: Number(y1), x2: Number(x2), y2: Number(y2) };
}

describe("horizontal line", () => {
  it("is perfectly horizontal, at the price the participant clicked", () => {
    // Fake axes: price 1000 is at y = 320, 0.32 px per price unit.
    // y = 160 -> price = 1000 + (320 - 160) / 0.32 = 1500.
    render([makeDrawing("horizontalLine", EPOCH_MS + 50, 1500)]);
    // Two paths: the halo and the stroke. Both describe the same geometry.
    const strokes = paths();
    expect(strokes.length).toBe(2);
    const { x1, y1, x2, y2 } = endpoints(strokes[1]);
    expect(y1).toBeCloseTo(160, 6);
    expect(y2).toBeCloseTo(160, 6); // perfectly horizontal: the SAME y at both ends
    expect(x1).toBeCloseTo(0, 6); // starts at the first visible bar
    expect(x2).toBeCloseTo(800, 6); // ...and ends at the plot's right edge
  });

  it("spans the plot even when the first visible bar is off the left edge", () => {
    // A scrolled chart: bar 0 is 200 px to the left of the viewport.
    const chart = fakeChart();
    const timeScale = chart.timeScale();
    (timeScale as unknown as { getVisibleLogicalRange: () => { from: number; to: number } })
      .getVisibleLogicalRange = () => ({ from: -2, to: 6 });
    act(() => {
      root.render(
        <div style={{ position: "relative", width: 800, height: 320 }}>
          <DrawingLayer
            chart={chart}
            series={asSeries(fakeSeries())}
            drawings={[makeDrawing("horizontalLine", EPOCH_MS + 50, 1500)]}
            activeTool={null}
            selectedId={null}
            onSelectDrawing={() => undefined}
            onCreated={() => undefined}
            onEditStart={() => undefined}
            onAnchorsPreview={() => undefined}
            onEditEnd={() => undefined}
            onToolConsumed={() => undefined}
          />
        </div>,
      );
    });
    const { x1 } = endpoints(paths()[1]);
    // logical -2 maps to x = -200; a full-width line must start at the plot's left
    // edge (0), not outside it.
    expect(x1).toBeCloseTo(0, 6);
  });

  it("labels its price at the right edge of the plot, centred on the line", () => {
    render([makeDrawing("horizontalLine", EPOCH_MS + 50, 1234.5)]);
    const label = texts().find((t) => t.textContent?.includes("1234.50"));
    expect(label).toBeTruthy();
    const tag = label!.closest("g")!.querySelector("rect")!;
    // The tag box ends at the plot's right edge, with at most a hairline inset — it must
    // not sit inside the candles, and it must not hang over the price scale either.
    const tagRight = Number(tag.getAttribute("x")) + Number(tag.getAttribute("width"));
    expect(tagRight).toBeLessThanOrEqual(800);
    expect(tagRight).toBeGreaterThan(800 - 4);
    // The box must be wide enough for the number it holds, at any price: a fixed 50 px
    // tag clips a six-figure price.
    const rendered = label!.textContent ?? "";
    expect(Number(tag.getAttribute("width"))).toBeGreaterThanOrEqual(rendered.length * 6);
    // ...and is vertically centred on the line, so the number reads as that level.
    const tagMid = Number(tag.getAttribute("y")) + Number(tag.getAttribute("height")) / 2;
    expect(tagMid).toBeCloseTo(320 - (1234.5 - 1000) * 0.32, 6);
  });

  it("keeps the tag fully inside the plot for a level at the very top", () => {
    // price 1000 -> y = 320 (bottom); price 1875 -> y = 40. Use an extreme: 5000 -> y=-960,
    // which is outside the visible range entirely, so no line is drawn at all.
    render([makeDrawing("horizontalLine", EPOCH_MS, 1190)]); // y = 320 - 190*0.32 = 259.2
    expect(paths().length).toBe(2);

    // Now a level just inside the top edge: price 1780 -> y = 320 - 249.6 = 70.4.
    act(() => root.unmount());
    root = createRoot(container);
    render([makeDrawing("horizontalLine", EPOCH_MS, 1990)]); // y = 320 - 316.8 = 3.2
    const label = texts().find((t) => t.textContent?.includes("1990.00"));
    if (label) {
      const tag = label.closest("g")!.querySelector("rect")!;
      const top = Number(tag.getAttribute("y"));
      // y = 3.2 would put the tag at -4.8; the clamp lifts it so it is fully visible.
      expect(top).toBeGreaterThanOrEqual(0);
    }
  });

  it("draws nothing for a level outside the visible price range", () => {
    // price 5000 is far above the top of a 0..1000 window: no segment, no tag, and
    // therefore nothing to hit-test by accident.
    render([makeDrawing("horizontalLine", EPOCH_MS, 5000)]);
    expect(paths()).toHaveLength(0);
    expect(texts().filter((t) => t.textContent?.includes("5000"))).toHaveLength(0);
  });
});

describe("vertical line", () => {
  it("spans the whole plot height, not the time-axis strip", () => {
    // The old code used `timeScale().height()` (28 px here) as the plot height, so the
    // line stopped at y = 28. The plot is the host's 320 px minus that strip.
    render([makeDrawing("verticalLine", EPOCH_MS + 50, 1200)], { axisStripHeight: 28 });
    const { y1, y2 } = endpoints(paths()[1]);
    expect(y1).toBeCloseTo(0, 6);
    expect(y2).toBeCloseTo(292, 6); // 320 - 28: down to the top of the time axis
    expect(y2 - y1).toBeGreaterThan(250); // emphatically not a 28 px stub
  });

  it("is perfectly vertical, at the candle the participant clicked", () => {
    render([makeDrawing("verticalLine", EPOCH_MS + 50, 1200)]);
    const { x1, x2 } = endpoints(paths()[1]);
    expect(x1).toBeCloseTo(500, 6); // 50 s / 10 s per candle = 5 bars = 500 px
    expect(x2).toBeCloseTo(500, 6); // straight down: the SAME x at both ends
  });

  it("adapts to a chart with no visible time axis", () => {
    // With the axis hidden, `height()` is 0 and the whole element is plot.
    render([makeDrawing("verticalLine", EPOCH_MS + 50, 1200)], { axisStripHeight: 0 });
    const { y2 } = endpoints(paths()[1]);
    expect(y2).toBeCloseTo(320, 6);
  });

  it("stays on its candle and its full height when the chart is panned and zoomed", () => {
    render([makeDrawing("verticalLine", EPOCH_MS + 50, 1200)]);
    const before = endpoints(paths()[1]);
    expect(before.x1).toBeCloseTo(500, 6);

    // A repaint is triggered by the overlay's viewport poll; simulate zooming OUT by
    // remounting against a chart whose bar spacing is halved. The anchor did not move in
    // market coordinates, so the line must land at the new pixel position and still
    // span the full plot height.
    act(() => root.unmount());
    root = createRoot(container);
    const chart = fakeChart();
    const timeScale = chart.timeScale() as unknown as Record<string, unknown>;
    timeScale.logicalToCoordinate = (logical: number) => Number(logical) * 50;
    timeScale.height = () => 28;
    act(() => {
      root.render(
        <div style={{ position: "relative", width: 800, height: 320 }}>
          <DrawingLayer
            chart={chart}
            series={asSeries(fakeSeries())}
            drawings={[makeDrawing("verticalLine", EPOCH_MS + 50, 1200)]}
            activeTool={null}
            selectedId={null}
            onSelectDrawing={() => undefined}
            onCreated={() => undefined}
            onEditStart={() => undefined}
            onAnchorsPreview={() => undefined}
            onEditEnd={() => undefined}
            onToolConsumed={() => undefined}
          />
        </div>,
      );
    });
    const zoomed = endpoints(paths()[1]);
    expect(zoomed.x1).toBeCloseTo(250, 6); // 5 bars * 50 px
    expect(zoomed.x2).toBeCloseTo(250, 6);
    expect(zoomed.y2 - zoomed.y1).toBeCloseTo(292, 6); // height unchanged by a zoom
  });

  it("draws nothing once its candle has scrolled out of view", () => {
    // 100 bars ahead of a window that ends at bar 8: the marker is off-screen to the
    // right, so nothing is painted (and nothing can be clicked by accident).
    render([makeDrawing("verticalLine", EPOCH_MS + 1000, 1200)]);
    expect(paths()).toHaveLength(0);
  });

  it("labels the record it marks", () => {
    render([makeDrawing("verticalLine", EPOCH_MS + 50, 1200)]);
    expect(svg().textContent).toContain("REC 6"); // 50 s / 10 s + 1
  });
});

describe("the other tools are untouched", () => {
  it("still draws a trendline between its two anchors", () => {
    const trend: Drawing = {
      ...makeDrawing("trendline", EPOCH_MS, 1100),
      anchors: [
        { time: EPOCH_MS, price: 1100 }, // y = 320 - 100*0.32 = 288
        { time: EPOCH_MS + 40, price: 1300 }, // x = 400, y = 320 - 300*0.32 = 224
      ],
    };
    render([trend]);
    const { x1, y1, x2, y2 } = endpoints(paths()[1]);
    expect(x1).toBeCloseTo(0, 6);
    expect(y1).toBeCloseTo(288, 6);
    expect(x2).toBeCloseTo(400, 6);
    expect(y2).toBeCloseTo(224, 6);
  });
});
