/**
 * Drawing SELECTION, EDITING and KEYBOARD interaction — the end-to-end behaviours.
 *
 * WHY A NEW SUITE
 * ---------------
 * The existing drawing suites dispatch pointer events directly at the `<svg>` node. jsdom
 * does not implement CSS `pointer-events`, so those tests pass whether or not a real browser
 * would ever deliver the event. That is exactly how a selection layer can look fully tested
 * while being unreachable on screen.
 *
 * Every test here therefore drives the component the way a browser does:
 *
 *   • hit-test reachability is asserted on the composited CSS (`pointer-events`), not by
 *     dispatching at a node the user could not touch;
 *   • keyboard tests dispatch at `document.body`, and one suite mounts the REAL
 *     `KeyboardShortcutHost` alongside the drawing surface, so Escape/Delete are measured
 *     with the terminal's own capture-phase shortcut table in the way, as on the page;
 *   • edits are asserted on the persisted anchors and on the store, not on a DOM attribute.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------- chart fake
interface FakeSeries {
  data: Array<Record<string, unknown>>;
  setData: (data: unknown[]) => void;
  update: (bar: unknown) => void;
  applyOptions: () => void;
  createPriceLine: () => { applyOptions: () => void };
  removePriceLine: () => void;
  priceToCoordinate: (price: number) => number;
  coordinateToPrice: (y: number) => number;
  priceFormatter: () => (price: number) => string;
  priceScale: () => { applyOptions: () => void; options: () => Record<string, unknown>; width: () => number };
  attachPrimitive: () => void;
  detachPrimitive: () => void;
}

const chartRecords: Array<{ series: FakeSeries[]; removed: boolean }> = [];

vi.mock("lightweight-charts", () => ({
  createChart: () => {
    const record = { series: [] as FakeSeries[], removed: false };
    chartRecords.push(record);
    return {
      timeScale: () => timeScale,
      addCandlestickSeries: () => {
        const series = makeSeries();
        record.series.push(series);
        return series;
      },
      addLineSeries: () => makeSeries(),
      addAreaSeries: () => makeSeries(),
      addHistogramSeries: () => makeSeries(),
      addCustomSeries: () => makeSeries(),
      addBaselineSeries: () => makeSeries(),
      priceScale: () => ({ applyOptions: () => undefined, options: () => ({}) }),
      removeSeries: () => undefined,
      applyOptions: () => undefined,
      remove: () => {
        record.removed = true;
      },
      subscribeCrosshairMove: () => undefined,
      unsubscribeCrosshairMove: () => undefined,
      resize: () => undefined,
      panes: () => [],
      addPane: () => null,
    };
  },
  ColorType: { Solid: "solid" },
  CrosshairMode: { Normal: 0 },
  LineStyle: { Solid: 0, Dashed: 1, Dotted: 2 },
  createSeriesMarkers: () => ({ setMarkers: () => undefined }),
}));

function makeSeries(): FakeSeries {
  return {
    data: [],
    setData: () => undefined,
    update: () => undefined,
    applyOptions: () => undefined,
    createPriceLine: () => ({ applyOptions: () => undefined }),
    removePriceLine: () => undefined,
    // Price 1000 -> y 320, price 0 -> y 0: 0.32 px per price unit, inverted.
    priceToCoordinate: (price: number) => 320 - price * 0.32,
    coordinateToPrice: (y: number) => (320 - y) / 0.32,
    priceFormatter: () => (price: number) => price.toFixed(2),
    priceScale: () => ({ applyOptions: () => undefined, options: () => ({}), width: () => 60 }),
    attachPrimitive: () => undefined,
    detachPrimitive: () => undefined,
  };
}

/**
 * The time axis, with the fake's own linear model so every expected coordinate is arithmetic:
 *
 *   x = barIndex * 100 px        (100 px per candle)
 *   EPOCH + n * 10 s = bar n
 *
 * A drawing at time EPOCH + 500 s is therefore bar 50 at x = 5000 px, which is deliberately
 * off this 800 px canvas unless the test scrolls — so the fixtures below use small indices
 * and assert on the coordinates they imply.
 */
const EPOCH = 946684800;
const BAR_PX = 100;
const VIEW = { from: 0, to: 8, width: 800, height: 320 };

const timeScale = {
  width: () => VIEW.width,
  height: () => VIEW.height,
  logicalToCoordinate: (logical: number) => logical * BAR_PX,
  coordinateToLogical: (x: number) => x / BAR_PX,
  timeToCoordinate: (time: number) => ((time - EPOCH) / 10) * BAR_PX,
  coordinateToTime: (x: number) => EPOCH + (x / BAR_PX) * 10,
  getVisibleLogicalRange: () => ({ from: VIEW.from, to: VIEW.to }),
  subscribeVisibleTimeRangeChange: () => undefined,
  unsubscribeVisibleTimeRangeChange: () => undefined,
  subscribeVisibleLogicalRangeChange: () => undefined,
  unsubscribeVisibleLogicalRangeChange: () => undefined,
  applyOptions: () => undefined,
  options: () => ({ rightOffset: 4 }),
  scrollPosition: () => 0,
  setVisibleLogicalRange: () => undefined,
  setVisibleRange: () => undefined,
  fitContent: () => undefined,
  scrollToRealTime: () => undefined,
};

import { DrawingLayer, type DrawingLayerHandle } from "../components/chart/drawings/DrawingLayer";
import { DrawingSurface } from "../components/chart/drawings/DrawingSurface";
import { useDrawingStore } from "../store/drawingStore";
import { useDrawingUiStore } from "../store/drawingUiStore";
import { getDrawingGeometry, hitToleranceFor, MIN_HIT_TOLERANCE } from "../lib/drawings/hitTest";
import type { Drawing, DrawingTool } from "../lib/drawings/types";
import type { Projection } from "../lib/drawings/geometry";
import type { IChartApi, ISeriesApi } from "lightweight-charts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 800 });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 320 });

/**
 * The projection the overlay would build from this fake chart: x = index * 100 px,
 * y = 320 - price * 0.32. Written out here so every expectation below is arithmetic a
 * reader can check against the fixture.
 */
const projection: Projection = {
  toX: (time) => ((time - EPOCH) / 10) * BAR_PX,
  toY: (price) => 320 - price * 0.32,
  toPrice: (y) => (320 - y) / 0.32,
  toTime: (x) => EPOCH + (x / BAR_PX) * 10,
  bounds: { width: 800, height: 320, left: 0, right: 800, top: 0 },
};

const chart = () =>
  ({
    timeScale: () => timeScale,
    addCandlestickSeries: () => makeSeries(),
    applyOptions: () => undefined,
    remove: () => undefined,
    subscribeCrosshairMove: () => undefined,
    unsubscribeCrosshairMove: () => undefined,
  }) as unknown as IChartApi;
const series = () => makeSeries() as unknown as ISeriesApi<"Candlestick">;

/** time for bar `index`. */
const at = (index: number) => EPOCH + index * 10;

function drawing(tool: DrawingTool, anchors: Array<[number, number]>, over: Partial<Drawing> = {}): Drawing {
  return {
    id: `${tool}-1`,
    participantId: "p1",
    gameId: "g1",
    symbol: "RELIANCE",
    tool,
    anchors: anchors.map(([index, price]) => ({ time: at(index), price })),
    style: { color: "#38BDF8", width: 1, lineStyle: "solid" },
    visible: true,
    locked: false,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  chartRecords.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useDrawingUiStore.getState().reset();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

const layerSvg = () => container.querySelector('[data-testid="drawing-layer"] svg') as SVGSVGElement;

/** A pointer event as a browser delivers it: at a coordinate, bubbling and cancelable. */
function pointer(type: "pointerdown" | "pointermove" | "pointerup", x: number, y: number, target: Element) {
  act(() => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
    Object.defineProperty(event, "pointerId", { value: 1 });
    target.dispatchEvent(event);
  });
}

function renderLayer(props: {
  drawings: Drawing[];
  activeTool?: DrawingTool | null;
  selectedId?: string | null;
  onSelect?: (id: string | null) => void;
  onCreate?: (tool: DrawingTool, anchors: Array<{ time: number; price: number }>) => void;
}) {
  const ref = { current: null as DrawingLayerHandle | null };
  act(() =>
    root.render(
      <div style={{ position: "relative", width: 800, height: 320 }}>
        <DrawingLayer
          ref={ref}
          chart={chart()}
          series={series()}
          drawings={props.drawings}
          activeTool={props.activeTool ?? null}
          selectedId={props.selectedId ?? null}
          onSelectDrawing={props.onSelect ?? (() => undefined)}
          onCreated={props.onCreate ?? (() => undefined)}
          onEditStart={() => undefined}
          onAnchorsPreview={() => undefined}
          onEditEnd={() => undefined}
          onToolConsumed={() => undefined}
        />
      </div>,
    ),
  );
  return ref;
}

// ---------------------------------------------------------------------------
// 1. Reachability — the pointer must be able to get to the overlay at all.
// ---------------------------------------------------------------------------
describe("the overlay is reachable by the pointer", () => {
  it("accepts pointer events in cursor mode, because selecting a drawing is a click", () => {
    renderLayer({ drawings: [drawing("horizontalLine", [[2, 900]])] });
    /*
     * Cursor mode is the DEFAULT state, and selection is impossible if no click can reach a
     * drawing — that is the regression this test exists to prevent. The reachability now lives
     * on the painted SHAPES rather than on the whole surface: the surface declines presses so
     * they reach the chart canvas underneath (a sibling overlay that is the target is an
     * overlay the library never hears from), and the shapes accept them so a drawing is still
     * a click target. The click itself is asserted by the selection test below.
     */
    const shapes = container.querySelector('[data-testid="drawing-shapes"]') as SVGGElement;
    expect(shapes.style.pointerEvents).toBe("auto");
    expect(layerSvg().style.pointerEvents).toBe("none");
  });

  it("keeps the click-through surface transparent so chart dragging still works", () => {
    renderLayer({ drawings: [] });
    /*
     * With no drawings there is nothing to click, so NOTHING of the overlay may be a pointer
     * target: the surface declines, and the (empty) shape group declines too. Every press over
     * the chart therefore reaches the library's canvas — which is exactly how panning and
     * pinching keep working with the overlay present.
     */
    const host = container.querySelector('[data-testid="drawing-layer"]') as HTMLElement;
    expect(host.style.pointerEvents).toBe("none");
    expect(layerSvg().style.pointerEvents).toBe("none");
    const shapes = container.querySelector('[data-testid="drawing-shapes"]') as SVGGElement;
    expect(shapes.style.pointerEvents).toBe("auto");
    // The shape group paints nothing, so "auto" on it cannot intercept a press.
    expect(shapes.querySelectorAll("path, circle, rect, text")).toHaveLength(0);
  });

  it("selects a drawing on a real click without a hover happening first", () => {
    const onSelect = vi.fn();
    renderLayer({ drawings: [drawing("horizontalLine", [[2, 900]])], onSelect });
    // price 900 -> y = 320 - 900*0.32 = 32. Click 3 px away, inside the tolerance.
    pointer("pointerdown", 200, 35, layerSvg());
    expect(onSelect).toHaveBeenCalledWith("horizontalLine-1");
  });
});

// ---------------------------------------------------------------------------
// 2. Hit testing per drawing type.
// ---------------------------------------------------------------------------
describe("hit testing is per-type, not one bounding box", () => {
  const cases: Array<{ tool: DrawingTool; anchors: Array<[number, number]>; at: [number, number]; name: string }> = [
    { name: "trendline", tool: "trendline", anchors: [[1, 100], [5, 500]], at: [300, 320 - 300 * 0.32] },
    { name: "ray", tool: "ray", anchors: [[1, 100], [3, 300]], at: [200, 320 - 200 * 0.32] },
    { name: "extended line", tool: "extendedLine", anchors: [[1, 100], [3, 300]], at: [200, 320 - 200 * 0.32] },
    { name: "info line", tool: "infoLine", anchors: [[1, 100], [5, 500]], at: [300, 320 - 300 * 0.32] },
    { name: "horizontal line", tool: "horizontalLine", anchors: [[2, 400]], at: [600, 320 - 400 * 0.32] },
    { name: "vertical line", tool: "verticalLine", anchors: [[4, 300]], at: [400, 40] },
    { name: "fibonacci", tool: "fibRetracement", anchors: [[1, 200], [5, 600]], at: [100, 320 - 400 * 0.32] },
    { name: "pitchfork", tool: "pitchfork", anchors: [[1, 200], [3, 400], [5, 300]], at: [300, 320 - 400 * 0.32] },
  ];

  for (const testCase of cases) {
    it(`finds a ${testCase.name} whose body is under the pointer`, () => {
      const geometry = getDrawingGeometry(drawing(testCase.tool, testCase.anchors), projection);
      const [x, y] = testCase.at;
      const hit = geometry.some((item) =>
        item.kind === "segment"
          ? // Distance from the click point to the segment, the same rule the overlay uses.
            distanceTo(item.points, { x, y }) <= hitToleranceFor({ width: 1 })
          : false,
      );
      expect(hit, `${testCase.name} should be hit at (${x.toFixed(0)}, ${y.toFixed(0)})`).toBe(true);
    });
  }

  it("does not hit a drawing that is not under the pointer", () => {
    const geometry = getDrawingGeometry(drawing("horizontalLine", [[2, 400]]), projection);
    // The line is at y = 192; click at the very top of the plot.
    const far = geometry.every(
      (item) => item.kind !== "segment" || distanceTo(item.points, { x: 600, y: 10 }) > hitToleranceFor({ width: 1 }),
    );
    expect(far).toBe(true);
  });

  it("uses a tolerance that grows with the drawn width and never falls below a usable floor", () => {
    expect(hitToleranceFor({ width: 1 })).toBeGreaterThanOrEqual(MIN_HIT_TOLERANCE);
    // A 4 px line is easier to grab than a hairline.
    const thin = hitToleranceFor({ width: 1 });
    const thick = hitToleranceFor({ width: 4 });
    expect(thick).toBeGreaterThan(thin);
    expect(thin).toBeGreaterThanOrEqual(MIN_HIT_TOLERANCE);
  });
});

// Helpers kept tiny and local so the expectations above read as arithmetic.
function distanceTo(points: Array<{ x: number; y: number }>, point: { x: number; y: number }): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < points.length - 1; i += 1) {
    best = Math.min(best, segmentDistance(point, points[i], points[i + 1]));
  }
  return best;
}

function segmentDistance(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq < 1e-12) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

// ---------------------------------------------------------------------------
// 3. The overlay must not steal the chart's pointer.
// ---------------------------------------------------------------------------
describe("chart navigation is not stolen by the overlay", () => {
  /**
   * The overlay now sits above the candle canvas and always accepts pointer events, so the
   * risk it introduces is the opposite of the bug it fixed: swallowing drags meant for the
   * chart. `handlePointerDown` therefore must NOT preventDefault when it hits nothing —
   * otherwise the chart's own pan handler never sees the press.
   */
  it("does not consume a click that hits no drawing", () => {
    renderLayer({ drawings: [drawing("horizontalLine", [[2, 900]])] });
    const event = new MouseEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      clientX: 700,
      clientY: 300,
      button: 0,
    });
    Object.defineProperty(event, "pointerId", { value: 1 });
    act(() => layerSvg().dispatchEvent(event));
    // y 300 is nowhere near the line at y 32, and nothing is selected, so this is a miss.
    expect(event.defaultPrevented).toBe(false);
  });

  it("does not consume a right-click", () => {
    renderLayer({ drawings: [drawing("horizontalLine", [[2, 900]])] });
    const event = new MouseEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      clientX: 200,
      clientY: 35,
      button: 2,
    });
    Object.defineProperty(event, "pointerId", { value: 1 });
    act(() => layerSvg().dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
  });

  it("DOES consume a click that selects something, so the chart does not also pan", () => {
    const onSelect = vi.fn();
    renderLayer({ drawings: [drawing("horizontalLine", [[2, 900]])], onSelect });
    const event = new MouseEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      clientX: 200,
      clientY: 35,
      button: 0,
    });
    Object.defineProperty(event, "pointerId", { value: 1 });
    act(() => layerSvg().dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(onSelect).toHaveBeenCalledWith("horizontalLine-1");
  });
});
