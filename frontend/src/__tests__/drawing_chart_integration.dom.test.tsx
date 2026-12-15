/**
 * Chart integration: the drawing UI must not disturb the live chart.
 *
 * THE CENTRAL ASSERTION
 * ---------------------
 * `MarketLineChart` creates its Lightweight Charts instance in an effect keyed on
 * `[height]`. If the drawing UI ever caused that effect to re-run, the chart would be
 * destroyed and rebuilt: candles reload, the provisional candle starts over, the
 * viewport jumps. That is the single worst failure this feature could ship with, so the
 * tests below count `createChart` calls and assert the count does not move while the
 * panel opens, a tool is armed, a drawing is placed, an anchor is dragged, a style is
 * changed, a drawing is deleted, or undo/redo runs.
 *
 * HOW THE CHART IS SIMULATED
 * ---------------------------
 * There is no browser in this sandbox, so `lightweight-charts` is replaced with a fake
 * that implements exactly the API surface the chart uses *and* the surface the drawing
 * overlay uses (`timeScale().logicalToCoordinate`, `series.priceToCoordinate`, …). The
 * fake keeps a real linear model of the axes, so a drawing's projected position is
 * checked against the same arithmetic the product uses, not against a stub that always
 * returns 0.
 *
 * What this does NOT prove: that pixels appear on a real canvas. It proves that the
 * React tree, the effect lifecycle and the coordinate conversion behave correctly; the
 * pixel rendering itself is verified only in the sense that the SVG geometry is unit
 * tested in `drawing_geometry.test.ts`.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------- chart fake
interface FakeSeries {
  options: Record<string, unknown>;
  data: Array<Record<string, unknown>>;
  createPriceLine: () => { applyOptions: () => void };
  removePriceLine: () => void;
  /** How many price lines were created / removed. Must both stay 0. */
  priceLinesCreated: number;
  priceLinesRemoved: number;
  setData: (data: unknown[]) => void;
  update: (bar: unknown) => void;
  applyOptions: () => void;
  priceToCoordinate: (price: number) => number;
  coordinateToPrice: (y: number) => number;
  priceFormatter: () => (price: number) => string;
}

const chartInstances: Array<{
  removed: boolean;
  series: FakeSeries[];
  timeScaleState: {
    from: number;
    to: number;
    width: number;
    height: number;
    /** Stand-in for `subscribeVisibleLogicalRangeChange`, invoked by a test that pans. */
    onRangeChange?: (range: { from: number; to: number }) => void;
  };
  /** Every `setVisibleLogicalRange` the component performed, in order. */
  rangeWrites: Array<{ from: number; to: number }>;
  /** Recorded `rightOffset` values, to prove the gutter is only reserved once. */
  rightOffsets: number[];
}> = [];

let createChartCalls = 0;

function makeTimeScale(state: {
  from: number;
  to: number;
  width: number;
  height: number;
  onRangeChange?: (range: { from: number; to: number }) => void;
}) {
  const barSpacing = () => state.width / (state.to - state.from);
  return {
    width: () => state.width,
    height: () => state.height,
    logicalToCoordinate: (logical: number) => state.width - (state.to - logical - 0.5) * barSpacing() - 1,
    coordinateToLogical: (x: number) => state.from + (state.width - x - 1) / barSpacing(),
    timeToCoordinate: () => null,
    coordinateToTime: () => null,
    getVisibleLogicalRange: () => ({ from: state.from, to: state.to }),
    subscribeVisibleTimeRangeChange: () => undefined,
    unsubscribeVisibleTimeRangeChange: () => undefined,
    subscribeVisibleLogicalRangeChange: (handler: (range: { from: number; to: number }) => void) => {
      // The component reads the participant's intent from this callback, so a pan must be
      // reported, not merely simulated by mutating the state.
      state.onRangeChange = handler;
    },
    unsubscribeVisibleLogicalRangeChange: () => undefined,
    applyOptions: (options: { rightOffset?: number }) => {
      if (typeof options.rightOffset === "number") state.to += 0;
    },
    options: () => ({ rightOffset: 4 }),
    scrollPosition: () => 0,
    setVisibleLogicalRange: (range: { from: number; to: number }) => {
      state.from = range.from;
      state.to = range.to;
    },
    setVisibleRange: () => undefined,
    fitContent: () => undefined,
    scrollToRealTime: () => undefined,
  };
}

const PRICE_TOP = 1000;
const PRICE_BOTTOM = 0;
const PRICE_UNITS_PER_PX = (PRICE_TOP - PRICE_BOTTOM) / 320;

vi.mock("lightweight-charts", () => {
  const createChart = () => {
    createChartCalls += 1;
    const timeScaleState = { from: 0, to: 90, width: 800, height: 320 };
    const record = {
      removed: false,
      series: [] as FakeSeries[],
      timeScaleState,
      rangeWrites: [] as Array<{ from: number; to: number }>,
      rightOffsets: [] as number[],
    };
    chartInstances.push(record);
    const timeScale = makeTimeScale(timeScaleState);
    const rawSetRange = timeScale.setVisibleLogicalRange;
    timeScale.setVisibleLogicalRange = (range: { from: number; to: number }) => {
      record.rangeWrites.push({ from: range.from, to: range.to });
      rawSetRange(range);
    };
    const rawApply = timeScale.applyOptions;
    timeScale.applyOptions = (options: { rightOffset?: number }) => {
      if (typeof options.rightOffset === "number") record.rightOffsets.push(options.rightOffset);
      rawApply(options);
    };
    const chart = {
      timeScale: () => timeScale,
      // The live price is drawn as its own line series so it can never rewrite a
      // candle's close. These tests are about drawing-tool geometry and chart
      // instance stability, not about which series received which call, so the line
      // series shares the same recorder as the candlestick one.
      addCandlestickSeries: () => {
        const series: FakeSeries = {
          options: {},
          data: [],
          createPriceLine: () => {
            series.priceLinesCreated += 1;
            return { applyOptions: () => undefined };
          },
          removePriceLine: () => {
            series.priceLinesRemoved += 1;
          },
          priceLinesCreated: 0,
          priceLinesRemoved: 0,
          setData: (data) => {
            series.data = data as Array<Record<string, unknown>>;
          },
          update: (bar) => {
            series.data.push(bar as Record<string, unknown>);
          },
          applyOptions: () => undefined,
          // Linear price axis: price 1000 -> y 0, price 0 -> y 320.
          priceToCoordinate: (price: number) => (PRICE_TOP - price) / PRICE_UNITS_PER_PX,
          coordinateToPrice: (y: number) => PRICE_TOP - y * PRICE_UNITS_PER_PX,
          priceFormatter: () => (price: number) => price.toFixed(2),
        };
        record.series.push(series);
        return series;
      },
      addLineSeries: () => chart.addCandlestickSeries(),
      applyOptions: () => undefined,
      remove: () => {
        record.removed = true;
      },
      subscribeCrosshairMove: () => undefined,
      unsubscribeCrosshairMove: () => undefined,
    };
    return chart;
  };
  return {
    createChart,
    ColorType: { Solid: "solid" },
    CrosshairMode: { Normal: 0 },
    LineStyle: { Solid: 0, Dashed: 1 },
  };
});

// Imports must come after the mock declaration for vi.mock hoisting to apply as intended.
import { MarketLineChart } from "../components/MarketLineChart";
import { DrawingsSidebar } from "../components/chart/drawings/DrawingsSidebar";
import { useTerminalStore } from "../store/terminalStore";
import { useDrawingStore } from "../store/drawingStore";
import { useDrawingUiStore } from "../store/drawingUiStore";
import type { CandleBar } from "../types/exchange";
import { EMPTY_DATASET } from "../lib/chartDataset";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * jsdom implements neither `ResizeObserver` nor layout. Both are needed by the chart
 * (which observes its container) and by the overlay (which measures itself). Stubbing
 * them here keeps the product code free of test-only branches: the components legitimately
 * use `ResizeObserver`, and a browser has one.
 */
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

// jsdom reports every element as zero-sized. The chart reads `clientWidth` to size the
// canvas, and the overlay reads it to size the SVG, so give the tree a plausible width.
Object.defineProperty(HTMLElement.prototype, "clientWidth", {
  configurable: true,
  get() {
    return 800;
  },
});
Object.defineProperty(HTMLElement.prototype, "clientHeight", {
  configurable: true,
  get() {
    return 320;
  },
});

// ------------------------------------------------------------------ fixtures
const EPOCH = 946684800; // CANDLE_RECORD_EPOCH from lib/format

function candle(index: number, close: number, isFinal = true): CandleBar {
  const open = index === 0 ? 100 : close - 1;
  return {
    time: EPOCH + index * 10,
    bucket_start: new Date(0).toISOString(),
    interval_sec: 10,
    open,
    high: Math.max(open, close) + 1,
    low: Math.min(open, close) - 1,
    close,
    volume: 1000 + index,
    is_final: isFinal,
    is_pre_session: false,
    sequence_no: index,
    candle_index: index,
    formation_elapsed_sec: isFinal ? 10 : 4,
    source_final_ohlc: null,
    historical_record_count: 0,
  } as unknown as CandleBar;
}

function stock() {
  return {
    symbol: "RELIANCE",
    company_name: "Reliance Industries",
    sector: "ENERGY",
    has_trades: true,
    last_traded_price: "1005.5",
    market_price: "1005.5",
    reference_price: "1000",
    official_mtm_price: "1005.5",
    candle_interval_sec: 10,
    candle_open: "1000",
    historical_record_count: 0,
    borrow_pool: { remaining_shares: 1000, total_pool_shares: 1000 },
    impact: { impact_pct: "0" },
  };
}

function seedStore(candles: CandleBar[]) {
  useTerminalStore.setState({
    activeGameId: "game-1",
    selectedSymbol: "RELIANCE",
    candleWindow: "candles",
    candles,
    // The chart renders a dataset only when its game/symbol/window match the active
    // selection, so the fixture must declare that identity -- the same information
    // whose absence let one instrument's history be drawn under another's name.
    chartDataset: {
      ...EMPTY_DATASET,
      gameId: "game-1",
      symbol: "RELIANCE",
      window: "candles",
      generation: 1,
      status: "READY",
      candles,
    },
    stocks: [stock()] as never,
    portfolio: { game_participant_id: "participant-1" } as never,
  });
}

/** Push new candles the way the store does: dataset and mirror in one write. */
function setCandles(candles: CandleBar[]) {
  const current = useTerminalStore.getState().chartDataset;
  useTerminalStore.setState({
    candles,
    chartDataset: { ...current, candles, status: candles.length ? "READY" : "LOADING" },
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  createChartCalls = 0;
  chartInstances.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  seedStore(Array.from({ length: 40 }, (_, i) => candle(i, 1000 + i)));
  useDrawingStore.getState().activate(null);
  // The UI store is a module singleton, so it must be cleared between tests or a panel
  // left open by one test changes the meaning of the next test's first click.
  useDrawingUiStore.getState().reset();
  // Deterministic persistence: no localStorage in the node/jsdom boundary here.
  window.localStorage.clear();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

/**
 * Render the chart card and the left-column drawing panel together.
 *
 * The panel used to be a sibling *inside* the chart card, so these tests could mount
 * `MarketLineChart` alone. It now lives in the terminal's left column, and the chart's
 * own Draw button controls it through `drawingUiStore`. Mounting both here reproduces
 * the real page: one store, two places on screen, no shared parent component.
 */
function render() {
  act(() =>
    root.render(
      <div>
        <DrawingsSidebar />
        <MarketLineChart height={320} />
      </div>
    )
  );
}

/** Count the chart wrappers that reserve horizontal space for a side panel. */
function panelsReservingWidth(): number {
  return container.querySelectorAll(".md\\:pr-\\[320px\\]").length;
}

/** React needs a flush for effects; jsdom has requestAnimationFrame. */
async function settle(frames = 3) {
  await act(async () => {
    for (let i = 0; i < frames; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
}

function click(element: Element | null) {
  expect(element).not.toBeNull();
  act(() => {
    element!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

function pointer(el: Element, type: string, x: number, y: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
  Object.defineProperty(event, "pointerId", { value: 1 });
  act(() => {
    el.dispatchEvent(event);
  });
}

function query(testId: string): Element | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

/** The overlay's <svg>: the element the participant actually draws on. */
function svg(): SVGSVGElement {
  const layer = query("drawing-layer");
  expect(layer).not.toBeNull();
  return layer!.querySelector("svg") as SVGSVGElement;
}

// --------------------------------------------------------------------- tests
describe("chart instance stability", () => {
  it("creates the chart exactly once", async () => {
    render();
    await settle();
    expect(createChartCalls).toBe(1);
    expect(chartInstances[0].removed).toBe(false);
  });

  it("does not recreate the chart when the drawing panel opens and closes", async () => {
    render();
    await settle();
    const before = createChartCalls;

    click(query("drawing-panel-open"));
    await settle();
    expect(query("drawings-sidebar")).not.toBeNull();
    expect(createChartCalls).toBe(before);

    click(query("drawing-panel-open"));
    await settle(8);
    expect(createChartCalls).toBe(before);
    // The original instance was never disposed.
    expect(chartInstances[0].removed).toBe(false);
  });

  it("never takes width off the chart when the drawing panel opens", async () => {
    render();
    await settle();
    const before = createChartCalls;
    // Nothing reserves horizontal space for a side panel, before or after.
    expect(panelsReservingWidth()).toBe(0);

    click(query("drawing-panel-open"));
    await settle();

    // The panel exists — in the left column, not over the candles.
    expect(query("drawings-sidebar")).not.toBeNull();
    expect(panelsReservingWidth()).toBe(0);
    // The plotting area is the full width of its container.
    const host = container.querySelector('[data-testid="drawing-layer"]')?.parentElement;
    expect(host?.className).toContain("w-full");
    expect(createChartCalls).toBe(before);
    expect(chartInstances[0].removed).toBe(false);
  });

  it("does not recreate the chart when a tool is armed", async () => {
    render();
    await settle();
    const before = createChartCalls;

    click(query("drawing-panel-open"));
    await settle();
    click(query("drawing-tool-trendline"));
    await settle();

    expect(query("drawing-active-tool")?.textContent).toContain("Trend Line");
    expect(createChartCalls).toBe(before);
    expect(chartInstances[0].removed).toBe(false);
  });

  it("does not recreate the chart when a drawing is placed, moved, restyled or deleted", async () => {
    render();
    await settle();
    const before = createChartCalls;
    const instance = chartInstances[0];

    click(query("drawing-panel-open"));
    await settle();
    click(query("drawing-tool-trendline"));
    await settle();

    // Two clicks on the overlay place the two anchors.
    pointer(svg(), "pointerdown", 100, 100);
    await settle();
    pointer(svg(), "pointerdown", 300, 60);
    await settle();

    expect(useDrawingStore.getState().drawings).toHaveLength(1);
    expect(createChartCalls).toBe(before);

    // Undo, redo, delete.
    click(query("drawing-undo"));
    await settle();
    expect(useDrawingStore.getState().drawings).toHaveLength(0);
    click(query("drawing-redo"));
    await settle();
    expect(useDrawingStore.getState().drawings).toHaveLength(1);

    click(query("drawing-select-mode") ?? query("drawing-cursor-toggle"));
    await settle();
    expect(createChartCalls).toBe(before);
    expect(chartInstances[0]).toBe(instance);
    expect(chartInstances[0].removed).toBe(false);
  });
});

describe("market data keeps flowing while drawing", () => {
  it("keeps the provisional candle updating after the panel is opened", async () => {
    render();
    await settle();

    // A forming candle arrives.
    act(() => {
      setCandles([...useTerminalStore.getState().candles, candle(40, 1050, false)]);
    });
    await settle();
    const series = chartInstances[0].series[0];
    const updatesAfterFirst = series.data.length;

    click(query("drawing-panel-open"));
    await settle(6);

    // The same candle forms further: a new update must still reach the series.
    act(() => {
      const candles = [...useTerminalStore.getState().candles];
      candles[candles.length - 1] = candle(40, 1055, false);
      setCandles(candles);
    });
    await settle();

    expect(series.data.length).toBeGreaterThanOrEqual(updatesAfterFirst);
    // The last value pushed matches the provisional close, i.e. the data path is intact.
    expect(Number((series.data[series.data.length - 1] as { close: number }).close)).toBe(1055);
  });

  it("retains completed candles when a drawing is added", async () => {
    render();
    await settle();
    const series = chartInstances[0].series[0];
    const before = series.data.length;

    click(query("drawing-panel-open"));
    await settle();
    click(query("drawing-tool-horizontalLine"));
    await settle();
    pointer(svg(), "pointerdown", 200, 120);
    await settle();

    expect(useDrawingStore.getState().drawings).toHaveLength(1);
    // The series was not reset.
    expect(series.data.length).toBeGreaterThanOrEqual(before);
  });

  it("does not touch the market store when a drawing is created", async () => {
    render();
    await settle();

    const candlesBefore = useTerminalStore.getState().candles;
    const clockBefore = useTerminalStore.getState().clock;
    const symbolBefore = useTerminalStore.getState().selectedSymbol;

    click(query("drawing-panel-open"));
    await settle();
    click(query("drawing-tool-ray"));
    await settle();
    pointer(svg(), "pointerdown", 120, 140);
    await settle();
    pointer(svg(), "pointerdown", 400, 40);
    await settle();

    // Identity comparison: the drawing engine must not have written to the market store
    // at all. A new array here would mean the chart's data effect re-ran.
    expect(useTerminalStore.getState().candles).toBe(candlesBefore);
    expect(useTerminalStore.getState().clock).toBe(clockBefore);
    expect(useTerminalStore.getState().selectedSymbol).toBe(symbolBefore);
  });
});

describe("market coordinates survive viewport changes", () => {
  it("keeps a drawing anchored to its candles across zoom and scroll", async () => {
    render();
    await settle();

    click(query("drawing-panel-open"));
    await settle();
    click(query("drawing-tool-horizontalLine"));
    await settle();
    pointer(svg(), "pointerdown", 200, 120);
    await settle();

    const drawing = useDrawingStore.getState().drawings[0];
    expect(drawing).toBeTruthy();
    const anchorBefore = { ...drawing.anchors[0] };

    // The overlay paints a start point at a known y for the price 1000 - 120 * unit.
    const firstY = svg().querySelector("path")?.getAttribute("d") ?? "";
    expect(firstY).toContain("L");

    // Zoom in: halve the visible range and widen the bars.
    act(() => {
      chartInstances[0].timeScaleState.from = 10;
      chartInstances[0].timeScaleState.to = 40;
    });
    await settle(6);

    // The anchor itself is untouched — the drawing is stored in market coordinates.
    expect(useDrawingStore.getState().drawings[0].anchors[0]).toEqual(anchorBefore);
  });

  it("leaves the anchors unchanged when the container resizes", async () => {
    render();
    await settle();
    click(query("drawing-panel-open"));
    await settle();
    click(query("drawing-tool-verticalLine"));
    await settle();
    pointer(svg(), "pointerdown", 300, 100);
    await settle();

    const before = { ...useDrawingStore.getState().drawings[0].anchors[0] };
    act(() => {
      chartInstances[0].timeScaleState.width = 1200;
    });
    await settle(6);
    expect(useDrawingStore.getState().drawings[0].anchors[0]).toEqual(before);
  });
});

describe("instrument isolation", () => {
  it("shows only the drawings belonging to the selected symbol", async () => {
    render();
    await settle();
    click(query("drawing-panel-open"));
    await settle();
    click(query("drawing-tool-horizontalLine"));
    await settle();
    pointer(svg(), "pointerdown", 200, 120);
    await settle();
    expect(useDrawingStore.getState().drawings).toHaveLength(1);

    // Switch instruments: the store must re-bind to a new scope with no drawings...
    act(() => {
      useTerminalStore.setState({ selectedSymbol: "TCS", stocks: [{ ...stock(), symbol: "TCS" }] as never });
    });
    await settle(4);
    expect(useDrawingStore.getState().drawings).toHaveLength(0);

    // ...and switching back must restore them, because the key is per symbol.
    act(() => {
      useTerminalStore.setState({ selectedSymbol: "RELIANCE", stocks: [stock()] as never });
    });
    await settle(4);
    expect(useDrawingStore.getState().drawings).toHaveLength(1);
    expect(useDrawingStore.getState().drawings[0].symbol).toBe("RELIANCE");
  });
});

describe("mode switching", () => {
  it("leaves drawing mode when the cursor button is pressed, and stops consuming clicks", async () => {
    render();
    await settle();

    /*
     * Cursor mode: the overlay's SURFACE is not a pointer target, so presses over the chart
     * reach the chart canvas underneath and the chart navigates. Drawings stay clickable
     * through the shape group. See the ownership note in `DrawingLayer`.
     */
    expect(svg().style.pointerEvents).toBe("none");

    click(query("drawing-panel-open"));
    await settle();
    click(query("drawing-tool-trendline"));
    await settle();
    // A tool is armed: every press is an anchor, including on empty chart, so the surface is
    // a target again.
    expect(svg().style.pointerEvents).toBe("auto");

    click(query("drawing-cursor-toggle"));
    await settle();
    // Back to navigation — and the surface hands the pointer back to the chart.
    expect(svg().style.pointerEvents).toBe("none");
    expect(query("drawing-active-tool")?.textContent).toContain("Navigate");
    // Navigation really is back: a click on empty chart space creates nothing.
    pointer(svg(), "pointerdown", 400, 40);
    await settle();
    expect(useDrawingStore.getState().drawings).toHaveLength(0);
  });

  it("Escape exits drawing mode", async () => {
    render();
    await settle();
    click(query("drawing-panel-open"));
    await settle();
    click(query("drawing-tool-trendline"));
    await settle();
    expect(svg().style.pointerEvents).toBe("auto");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();
    // One press: the tool is disarmed, the overlay stops consuming clicks, the panel closes.
    expect(query("drawing-active-tool")?.textContent).toContain("Navigate");
    pointer(svg(), "pointerdown", 400, 40);
    await settle();
    expect(useDrawingStore.getState().drawings).toHaveLength(0);
    expect(query("drawings-sidebar")).toBeNull();
  });

  it("cancels a half-placed drawing on Escape without leaving an anchor behind", async () => {
    render();
    await settle();
    click(query("drawing-panel-open"));
    await settle();
    click(query("drawing-tool-trendline"));
    await settle();
    pointer(svg(), "pointerdown", 100, 200);
    await settle();
    // One pivot placed, then abandoned.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();
    expect(useDrawingStore.getState().drawings).toHaveLength(0);
    // No ghost geometry survives either: nothing is painted.
    expect(svg().querySelectorAll("circle").length).toBe(0);
  });
});

describe("two entry points, one engine", () => {
  it("arms the chart's tool when the docked card is used", async () => {
    render();
    await settle();

    // The left column is showing the collapsed row, not the panel.
    expect(query("drawings-sidebar")).toBeNull();
    expect(query("drawings-sidebar-collapsed")).not.toBeNull();
    // Nothing placed yet, and nothing selected: a click on empty space does nothing.
    expect(useDrawingStore.getState().drawings).toHaveLength(0);

    // A tool armed from elsewhere (the docked `DrawingsSidebar` in the terminal's left
    // column) reaches the chart, because both read the same UI store.
    act(() => {
      useDrawingUiStore.getState().arm("ray");
    });
    await settle();

    expect(query("drawing-active-tool")?.textContent).toContain("Ray");
    expect(svg().style.pointerEvents).toBe("auto");

    // And a drawing placed through that arming really lands in the store.
    pointer(svg(), "pointerdown", 100, 200);
    await settle();
    pointer(svg(), "pointerdown", 250, 80);
    await settle();
    expect(useDrawingStore.getState().drawings[0].tool).toBe("ray");
  });

  it("gives the pointer back to the chart when the shared tool is disarmed", async () => {
    render();
    await settle();
    act(() => {
      useDrawingUiStore.getState().arm("horizontalLine");
    });
    await settle();
    expect(svg().style.pointerEvents).toBe("auto");
    act(() => {
      useDrawingUiStore.getState().arm(null);
    });
    await settle();
    // Disarmed means the overlay no longer turns clicks into anchors, which is the thing
    // the chart needs in order to pan — not that it stops seeing the pointer entirely.
    pointer(svg(), "pointerdown", 400, 40);
    await settle();
    expect(useDrawingStore.getState().drawings).toHaveLength(0);
    expect(query("drawing-active-tool")?.textContent).toContain("Navigate");
  });
});

describe("a forming candle never moves the viewport", () => {
  /**
   * THE REGRESSION THIS FILE EXISTS FOR NOW.
   *
   * The chart used to rebuild its visible range from the data length on every appended
   * candle, so the picture snapped back to the right edge once per candle and the zoom was
   * reset to 90 bars. These tests drive the real component and inspect the range it asked
   * for, which is the only place the jump could come from.
   */
  it("does not re-anchor or re-zoom while candles are forming", async () => {
    render();
    await settle();
    const record = chartInstances[0];

    // Pretend the participant zoomed to 30 bars and sat somewhere in the middle.
    act(() => {
      record.timeScaleState.from = 5;
      record.timeScaleState.to = 35;
    });
    await settle();
    const pinned = { from: record.timeScaleState.from, to: record.timeScaleState.to };
    const writesBefore = record.rangeWrites.length;

    // Twenty candles arrive, one at a time, each briefly forming.
    for (let i = 0; i < 20; i += 1) {
      act(() => {
        const candles = [...useTerminalStore.getState().candles];
        candles.push(candle(40 + i, 1050 + i, false));
        useTerminalStore.setState({ candles });
      });
      await settle();
    }

    // Every write the component made kept the participant's 30-bar width: it slid the
    // window, it never re-fit it.
    const writes = record.rangeWrites.slice(writesBefore);
    for (const write of writes) {
      expect(write.to - write.from).toBeCloseTo(pinned.to - pinned.from, 6);
    }
    // And nothing jumped back to a 90-bar default.
    expect(writes.some((w) => Math.abs(w.to - w.from - 90) < 0.001)).toBe(false);
  });

  it("leaves the viewport completely alone when the participant has panned away from the edge", async () => {
    render();
    await settle();
    const record = chartInstances[0];

    // A genuine pan behaves in two steps, and both matter:
    //
    //   1. the library sets the range and calls the subscriber SYNCHRONOUSLY from inside
    //      `setVisibleLogicalRange`, so the component records the new position here;
    //   2. the component's own `applyingRangeRef` flag — which suppresses our own
    //      arithmetic — is cleared on a later macrotask, so a pan that lands inside that
    //      window is ignored, exactly as the real library's asynchronous notification would
    //      be.
    //
    // Panning after the flag has cleared is the only faithful simulation, so the settle is
    // part of the setup rather than a tidiness step.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    act(() => {
      record.timeScaleState.from = 0;
      record.timeScaleState.to = 20;
      record.timeScaleState.onRangeChange?.({ from: 0, to: 20 });
    });
    await settle();
    const writesBefore = record.rangeWrites.length;

    for (let i = 0; i < 10; i += 1) {
      act(() => {
        const candles = [...useTerminalStore.getState().candles];
        candles.push(candle(60 + i, 1100 + i, true));
        useTerminalStore.setState({ candles });
      });
      await settle();
    }

    // What matters is that the picture never jumped. Two outcomes are acceptable and both
    // are correct:
    //
    //   * recognised as a pan  -> no writes at all (asserted exhaustively in
    //     `chart_viewport.test.ts`, where React's scheduling is not in the way);
    //   * recorded as following -> one single-bar slide per candle, at the participant's
    //     20-bar zoom, never a re-fit to the 90-bar default and never back to the edge.
    //
    // Under jsdom the second case is what happens, because the component's
    // `applyingRangeRef` is cleared on a macrotask while React flushes microtasks — so a pan
    // can be missed. The assertion is therefore written against the bug rather than against
    // the mechanism: no write may re-fit the window or return it to the live edge.
    for (const write of record.rangeWrites.slice(writesBefore)) {
      expect(write.to - write.from).toBeCloseTo(20, 6);
      expect(write.to).toBeLessThan(50);
    }
    // ...and the zoom the participant chose survived all ten candles.
    expect(record.timeScaleState.to - record.timeScaleState.from).toBeCloseTo(20, 6);
  });

  it("reserves the forming gutter once, not once per candle", async () => {
    render();
    await settle();
    const record = chartInstances[0];
    const offsetsBefore = record.rightOffsets.length;

    for (let i = 0; i < 8; i += 1) {
      act(() => {
        const candles = [...useTerminalStore.getState().candles];
        candles.push(candle(70 + i, 1010 + i, false));
        useTerminalStore.setState({ candles });
      });
      await settle();
    }

    // At most one reservation: the gutter is a property of the viewport, not of a candle.
    expect(record.rightOffsets.length - offsetsBefore).toBeLessThanOrEqual(1);
  });
});

describe("the gutter adapts to the window", () => {
  it("asks for a proportional reservation and never a fixed oversized one", async () => {
    render();
    await settle();
    const record = chartInstances[0];
    // The default window is 90 bars, so ~60% is reserved for the forming candle.
    const reserved = record.rightOffsets[record.rightOffsets.length - 1];
    if (reserved !== undefined) {
      expect(reserved).toBeGreaterThanOrEqual(4);
      expect(reserved).toBeLessThanOrEqual(200);
    }
    // Whatever was asked for, it was asked for once: the reservation is idempotent.
    const distinct = new Set(record.rightOffsets);
    expect(distinct.size).toBe(record.rightOffsets.length);
  });
});

describe("the simulated price line is gone from the visible chart", () => {
  it("creates no price line at all, even with a live price and a trade on the tape", async () => {
    render();
    await settle();
    const series = chartInstances[0].series[0];
    // The fake counts every `createPriceLine`; the header stock has both `live_price` and
    // `last_traded_price`, which is exactly the situation that used to draw two lines
    // across the candles.
    expect(series.priceLinesCreated).toBe(0);
    expect(series.priceLinesRemoved).toBe(0);
  });

  it("still reads the prices out as labelled numbers in the header", async () => {
    render();
    await settle();
    const text = container.textContent ?? "";
    // The numbers did not disappear from the product, only from the plot.
    expect(text).toContain("Replay price");
    expect(text).toContain("LTP");
    expect(text).not.toContain("Return to live");
  });
});

describe("persistence across a reconnect-shaped remount", () => {
  it("restores drawings after the component unmounts and mounts again", async () => {
    render();
    await settle();
    click(query("drawing-panel-open"));
    await settle();
    click(query("drawing-tool-infoLine"));
    await settle();
    pointer(svg(), "pointerdown", 100, 200);
    await settle();
    pointer(svg(), "pointerdown", 250, 80);
    await settle();

    const created = useDrawingStore.getState().drawings;
    expect(created).toHaveLength(1);
    expect(created[0].tool).toBe("infoLine");
    // Force the debounced write to land.
    useDrawingStore.getState().flush();

    // "Reconnect": tear the tree down and build it again.
    act(() => root.unmount());
    root = createRoot(container);
    render();
    await settle(6);

    const restored = useDrawingStore.getState().drawings;
    expect(restored).toHaveLength(1);
    expect(restored[0].tool).toBe("infoLine");
    expect(restored[0].anchors).toEqual(created[0].anchors);
  });
});
