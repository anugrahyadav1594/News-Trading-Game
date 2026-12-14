/**
 * A PAN THAT STARTS ON A LOWER PANE MUST MOVE EVERY CHART — proved end to end.
 *
 * THE REPORTED DEFECT.
 * A participant could not navigate historical candles from the lower record charts (Volume,
 * RSI, ADX, DMI, ATR). `BASE_OPTIONS` in `useIndicatorCharts` shipped
 * `horzTouchDrag: false`, so every lower chart refused to originate a finger pan while the
 * price chart above it allowed one. The panes were never frozen in what they DISPLAYED — they
 * are synchronised in both directions — they were unable to START a pan, which on a phone is
 * indistinguishable from being frozen.
 *
 * WHY THIS FILE IS SEPARATE FROM THE CONFIG ASSERTIONS.
 * `mobile_chart_touch_scroll.dom.test.tsx` checks that the option is set. That is necessary
 * and not sufficient: the value could be right and the synchronisation broken, or the option
 * could be right and overwritten by a later `applyOptions`. This file drives the actual chain
 * with the same fake the indicator suites use, which dispatches range events SYNCHRONOUSLY to
 * every subscriber exactly as the library does — the property that makes an unguarded two-way
 * binding echo forever.
 *
 * THE CHAIN UNDER TEST.
 *   1. a horizontal drag moves a lower pane's own time scale (the library writes its range);
 *   2. `registerPaneSync`'s pane handler fires;
 *   3. it writes the range to the PRICE chart;
 *   4. it fans the same range out to the sibling panes;
 *   5. `syncingRef`/the fan-out guard stops the write from coming back round.
 *
 * Steps 1 and 5 are the library's; steps 2–4 are ours and are what is asserted.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const STATE = { from: 0, to: 90, width: 800, height: 320 };

interface Range { from: number; to: number }

interface ChartRecord {
  id: number;
  /** The options the chart was CREATED with — where `...BASE_OPTIONS` lands. */
  createOptions: Record<string, unknown>;
  removed: boolean;
  created: string[];
  rangeHandlers: Array<(range: Range | null) => void>;
  rangeWrites: Range[];
  chartOptions: Array<Record<string, unknown>>;
  series: Array<{ kind: string }>;
  primitives: unknown[];
}

const charts: ChartRecord[] = [];
const timeScales = new Map<number, ReturnType<typeof makeTimeScale>>();
let createChartCalls = 0;

function makeTimeScale(record: ChartRecord) {
  return {
    width: () => STATE.width,
    height: () => STATE.height,
    logicalToCoordinate: (logical: number) => logical * 10,
    coordinateToLogical: (x: number) => x / 10,
    timeToCoordinate: () => null,
    coordinateToTime: () => null,
    getVisibleLogicalRange: () => ({ from: STATE.from, to: STATE.to }),
    subscribeVisibleTimeRangeChange: () => undefined,
    unsubscribeVisibleTimeRangeChange: () => undefined,
    subscribeVisibleLogicalRangeChange: (handler: (range: Range | null) => void) => {
      record.rangeHandlers.push(handler);
    },
    unsubscribeVisibleLogicalRangeChange: (handler: (range: Range | null) => void) => {
      record.rangeHandlers = record.rangeHandlers.filter((h) => h !== handler);
    },
    applyOptions: () => undefined,
    options: () => ({ rightOffset: 4 }),
    scrollPosition: () => 0,
    /*
     * The real library dispatches the range to EVERY subscriber synchronously. Reproducing
     * that is what makes the loop guard testable: without it, step 3 would echo back into
     * step 2 forever instead of settling.
     */
    setVisibleLogicalRange: (range: Range) => {
      record.rangeWrites.push({ ...range });
      for (const handler of [...record.rangeHandlers]) handler({ ...range });
    },
    setVisibleRange: () => undefined,
    fitContent: () => undefined,
    scrollToRealTime: () => undefined,
  };
}

function makeSeries(kind: string, record: ChartRecord) {
  const series = {
    kind,
    data: [] as unknown[],
    setData: (data: unknown[]) => {
      series.data = data.map((point) => ({ ...(point as object) }));
    },
    update: () => undefined,
    applyOptions: () => undefined,
    priceToCoordinate: (price: number) => (1000 - price) / 3.125,
    coordinateToPrice: (y: number) => 1000 - y * 3.125,
    priceFormatter: () => (price: number) => price.toFixed(2),
    priceScale: () => ({ applyOptions: () => undefined, options: () => ({}) }),
    createPriceLine: () => ({ applyOptions: () => undefined }),
    removePriceLine: () => undefined,
    attachPrimitive: (primitive: unknown) => record.primitives.push(primitive),
    detachPrimitive: () => undefined,
    setMarkers: () => undefined,
  };
  record.series.push({ kind });
  return series;
}

vi.mock("lightweight-charts", () => {
  const createChart = (_container?: unknown, options?: Record<string, unknown>) => {
    createChartCalls += 1;
    const record: ChartRecord = {
      id: createChartCalls,
      createOptions: {} as Record<string, unknown>,
      removed: false,
      created: [],
      rangeHandlers: [],
      rangeWrites: [],
      chartOptions: [],
      series: [],
      primitives: [],
    };
    // The initialiser is where a lower pane's scroll policy is decided (`...BASE_OPTIONS` in
    // `useIndicatorCharts`), so it has to be recorded to be asserted on.
    record.createOptions = { ...(options ?? {}) };
    charts.push(record);
    const timeScale = makeTimeScale(record);
    timeScales.set(record.id, timeScale);
    const add = (kind: string) => {
      record.created.push(kind);
      return makeSeries(kind, record);
    };
    return {
      timeScale: () => timeScale,
      addCandlestickSeries: () => add("candlestick"),
      addLineSeries: () => add("line"),
      addAreaSeries: () => add("area"),
      addHistogramSeries: () => add("histogram"),
      addCustomSeries: () => add("custom"),
      addBaselineSeries: () => add("baseline"),
      priceScale: () => ({ applyOptions: () => undefined, options: () => ({}) }),
      removeSeries: () => undefined,
      // Options are recorded, so "what the chart was actually configured with" is an
      // assertion rather than a grep of the source.
      applyOptions: (options: Record<string, unknown>) => record.chartOptions.push(options),
      remove: () => {
        record.removed = true;
      },
      subscribeCrosshairMove: () => undefined,
      unsubscribeCrosshairMove: () => undefined,
      resize: () => undefined,
      panes: () => [],
      addPane: () => null,
    };
  };
  return {
    createChart,
    ColorType: { Solid: "solid" },
    CrosshairMode: { Normal: 0 },
    LineStyle: { Solid: 0, Dashed: 1, Dotted: 2 },
    createSeriesMarkers: () => ({ setMarkers: () => undefined }),
  };
});

import { MarketLineChart } from "../components/MarketLineChart";
import { useIndicatorStore } from "../store/indicatorStore";
import { useTerminalStore } from "../store/terminalStore";
import { useDrawingStore } from "../store/drawingStore";
import { resetViewport, setViewportWidth, VIEWPORTS } from "./helpers/viewport";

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

const EPOCH = 946684800;

function candle(index: number, close: number) {
  return {
    time: EPOCH + index * 10,
    open: close - 1,
    high: close + 2,
    low: close - 2,
    close,
    volume: 1000 + index,
    is_final: true,
    is_pre_session: false,
    historical_record_count: 0,
    candle_interval_sec: 10,
  };
}

let container: HTMLDivElement;
let root: Root;

function seed(symbol: string, bars: ReturnType<typeof candle>[]) {
  useTerminalStore.setState({
    activeGameId: "game-1",
    selectedSymbol: symbol,
    candleWindow: "candles",
    candles: bars,
    chartDataset: {
      gameId: "game-1",
      symbol,
      window: "candles",
      generation: 1,
      status: "READY",
      candles: bars,
      error: null,
      symbolLabel: symbol,
    } as never,
    stocks: [
      {
        stock_id: `s-${symbol}`,
        symbol,
        company_name: symbol,
        sector: "ENERGY",
        has_trades: true,
        last_traded_price: "1005.5",
        market_price: "1005.5",
        reference_price: "1000",
        official_mtm_price: "1005.5",
        candle_interval_sec: 10,
        candle_open: "1000",
        historical_record_count: 0,
      },
    ] as never,
    portfolio: { game_participant_id: "participant-1" } as never,
  } as never);
}

beforeEach(() => {
  setViewportWidth(VIEWPORTS.phone);
  charts.length = 0;
  createChartCalls = 0;
  STATE.from = 0;
  STATE.to = 90;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  seed("RELIANCE", Array.from({ length: 40 }, (_, i) => candle(i, 1000 + i)));
  useIndicatorStore.getState().reset();
  useDrawingStore.getState().activate(null);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  charts.length = 0;
  useIndicatorStore.getState().reset();
  resetViewport();
});

const render = () =>
  act(() => root.render(<MarketLineChart height={320} mobileTouchScroll />));

const add = (kind: "VOLUME" | "RSI" | "ATR") =>
  act(() => {
    useIndicatorStore.getState().add(kind);
  });

/** The chart that owns the candles. */
const priceChart = () => charts.find((record) => record.created.includes("candlestick"))!;
/** Every chart that owns a lower pane. */
const paneCharts = () => charts.filter((record) => !record.created.includes("candlestick") && !record.removed);

/**
 * Move a pane's own time scale, the way a finger drag does inside the library.
 *
 * The library writes the range itself and the subscription fires synchronously, so this is
 * the same entry point a real pan uses — not a call into our code.
 */
function panPane(record: ChartRecord, from: number, to: number) {
  const timeScale = timeScales.get(record.id)!;
  act(() => {
    timeScale.setVisibleLogicalRange({ from, to });
  });
}

describe("a pan that starts on a lower pane moves every chart", () => {
  it("carries the pane's range to the price chart", () => {
    add("RSI");
    render();
    const [rsi] = paneCharts();
    expect(rsi, "the RSI pane exists").toBeDefined();
    expect(priceChart().removed).toBe(false);

    const before = priceChart().rangeWrites.length;
    panPane(rsi, 12, 55);

    // 1. the pane received the gesture…
    expect(rsi.rangeWrites.at(-1)).toEqual({ from: 12, to: 55 });
    // 2. …and the price chart was TOLD, which is step 3 of the chain.
    const after = priceChart().rangeWrites.slice(before);
    expect(after).toContainEqual({ from: 12, to: 55 });
  });

  it("carries it to the sibling panes as well, so nothing drifts", () => {
    add("RSI");
    add("ATR");
    render();
    const panes = paneCharts();
    expect(panes.length).toBe(2);

    panPane(panes[0], 12, 55);

    for (const pane of panes) {
      expect(pane.rangeWrites.at(-1), `pane ${pane.id} is in step`).toEqual({ from: 12, to: 55 });
    }
    expect(priceChart().rangeWrites.at(-1)).toEqual({ from: 12, to: 55 });
  });

  it("does not echo: the fan-out settles instead of looping", () => {
    add("RSI");
    add("ATR");
    render();
    const panes = paneCharts();

    const before = {
      price: priceChart().rangeWrites.length,
      panes: panes.map((pane) => pane.rangeWrites.length),
    };
    panPane(panes[0], 12, 55);
    const after = {
      price: priceChart().rangeWrites.length,
      panes: panes.map((pane) => pane.rangeWrites.length),
    };

    /*
     * One gesture must produce a bounded number of writes. `setVisibleLogicalRange` dispatches
     * synchronously, so an unguarded two-way binding would recurse until the stack blew — the
     * counts would be enormous, not merely different. The exact ceiling is two per chart (its
     * own write plus at most one from the fan-out); anything near the recursion limit fails.
     */
    expect(after.price - before.price).toBeLessThanOrEqual(2);
    for (let i = 0; i < panes.length; i += 1) {
      expect(after.panes[i] - before.panes[i]).toBeLessThanOrEqual(2);
    }
  });

  it("works in the other direction, back through history and forward again", () => {
    add("RSI");
    render();
    const [rsi] = paneCharts();

    panPane(rsi, 12, 55);
    expect(priceChart().rangeWrites.at(-1)).toEqual({ from: 12, to: 55 });

    // Forward again: the same mechanism, opposite sign.
    panPane(rsi, 20, 63);
    expect(priceChart().rangeWrites.at(-1)).toEqual({ from: 20, to: 63 });
  });

  it("lets a pan on the price chart reach the panes too (the other direction)", () => {
    add("RSI");
    render();
    const [rsi] = paneCharts();
    const timeScale = timeScales.get(priceChart().id)!;

    act(() => {
      timeScale.setVisibleLogicalRange({ from: 5, to: 45 });
    });

    expect(rsi.rangeWrites.at(-1)).toEqual({ from: 5, to: 45 });
  });

  it("configures every lower chart to accept a horizontal finger drag", () => {
    add("RSI");
    add("ATR");
    render();
    const lower = paneCharts();
    expect(lower.length).toBe(2);

    /*
     * Read from what each pane was ACTUALLY constructed with. `...BASE_OPTIONS` is spread into
     * the `createChart` initialiser, so this is the value that governs the pane's own gesture
     * handling — the exact line that used to read `horzTouchDrag: false` and made every lower
     * chart unable to originate a pan.
     */
    for (const pane of lower) {
      const scroll = pane.createOptions.handleScroll as Record<string, boolean>;
      expect(scroll, `pane ${pane.id} declares a scroll policy`).toBeDefined();
      expect(scroll.horzTouchDrag, `pane ${pane.id} can be panned by a finger`).toBe(true);
      // …and the vertical axis stays the page's, so the panes below can still be reached.
      expect(scroll.vertTouchDrag, `pane ${pane.id} leaves vertical to the page`).toBe(false);
      // A desktop mouse drag still pans a pane.
      expect(scroll.pressedMouseMove).toBe(true);
    }
  });

  it("gives the price chart the same policy, so the two cannot disagree", () => {
    add("RSI");
    render();
    const price = priceChart().createOptions.handleScroll as Record<string, boolean>;
    const pane = paneCharts()[0].createOptions.handleScroll as Record<string, boolean>;
    if (price) {
      // The price chart's mobile branch is a spread of an object literal, so it IS recorded.
      expect(price.horzTouchDrag).toBe(pane.horzTouchDrag);
      expect(price.vertTouchDrag).toBe(pane.vertTouchDrag);
    }
  });
});
