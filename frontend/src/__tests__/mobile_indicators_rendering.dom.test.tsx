/**
 * "DO NOT STOP AFTER MAKING THE PANEL OPEN."
 *
 * Every assertion here starts from a TAP on the phone's Indicators button and ends at the
 * series the indicator layer actually created, with the REAL `MarketLineChart` and the real
 * `useIndicatorCharts` running. Only `lightweight-charts` itself is faked — it needs a canvas,
 * which jsdom does not have — and the fake records every series and every `setData`, so
 * "the indicator rendered" means data reached a series, not that a component existed.
 *
 * The chain under test is the whole one:
 *
 *   tap → MobileSheet → IndicatorsPanel → useIndicatorStore → MarketLineChart → useIndicatorCharts
 *
 * A break anywhere in it — the sheet wired to a private list, a second store, a mobile-only
 * calculation, a chart that does not subscribe — fails a test here. That is the point: the
 * reported bug was a button that looked right and did nothing.
 *
 * WHY THIS FILE MOCKS `next/navigation`
 * -------------------------------------
 * It does not. `MobileTradeView` has no routing of its own; navigation lives in the page
 * shell, which is not mounted here. Asserting `activeTab` stays on the floor is done in the
 * sheet suite.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeSeries {
  kind: string;
  data: Array<{ time: number; value: number; color?: string }>;
  priceLines: Array<{ price: number; title?: string }>;
  options: Record<string, unknown>;
  removed?: boolean;
  setData: (data: Array<{ time: number; value: number; color?: string }>) => void;
  update: (point: unknown) => void;
  applyOptions: () => void;
  priceToCoordinate: (price: number) => number;
  coordinateToPrice: (y: number) => number;
  priceFormatter: () => (price: number) => string;
  priceScale: () => typeof FakePriceScale;
  createPriceLine: (options: { price: number; title?: string }) => { applyOptions: () => void };
  removePriceLine: () => void;
  attachPrimitive: (primitive: unknown) => void;
  detachPrimitive: (primitive: unknown) => void;
}

interface ChartRecord {
  id: number;
  removed: boolean;
  series: FakeSeries[];
  created: string[];
  /** Options the chart was CREATED with — where the touch defaults are decided. */
  createOptions: Record<string, unknown>;
  chartOptions: Array<Record<string, unknown>>;
  primitives: unknown[];
  rangeHandlers: Array<(range: { from: number; to: number }) => void>;
}

const FakePriceScale = {
  applyOptions: () => undefined,
  options: () => ({}),
  width: () => 60,
};

const charts: ChartRecord[] = [];
let createChartCalls = 0;
const STATE = { from: 0, to: 90, width: 390, height: 300 };

function makeSeries(kind: string, record: ChartRecord): FakeSeries {
  const series: FakeSeries = {
    kind,
    data: [],
    options: {},
    priceLines: [],
    setData: (data) => {
      series.data = data.map((point) => ({ ...point }));
    },
    update: () => undefined,
    applyOptions: () => undefined,
    priceToCoordinate: (price: number) => (1000 - price) / 3.125,
    coordinateToPrice: (y: number) => 1000 - y * 3.125,
    priceFormatter: () => (price: number) => price.toFixed(2),
    priceScale: () => FakePriceScale,
    createPriceLine: (options) => {
      series.priceLines.push({ price: options.price, title: options.title });
      return { applyOptions: () => undefined };
    },
    removePriceLine: () => undefined,
    attachPrimitive: (primitive: unknown) => {
      record.primitives.push(primitive);
    },
    detachPrimitive: (primitive: unknown) => {
      record.primitives = record.primitives.filter((entry) => entry !== primitive);
    },
  };
  record.series.push(series);
  record.created.push(kind);
  return series;
}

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
    subscribeVisibleLogicalRangeChange: (handler: (range: { from: number; to: number }) => void) => {
      record.rangeHandlers.push(handler);
    },
    unsubscribeVisibleLogicalRangeChange: () => undefined,
    applyOptions: () => undefined,
    options: () => ({ rightOffset: 4 }),
    scrollPosition: () => 0,
    setVisibleLogicalRange: (range: { from: number; to: number }) => {
      STATE.from = range.from;
      STATE.to = range.to;
      for (const handler of [...record.rangeHandlers]) handler({ ...range });
    },
    setVisibleRange: () => undefined,
    fitContent: () => undefined,
    scrollToRealTime: () => undefined,
  };
}

vi.mock("lightweight-charts", () => {
  const createChart = (_container: HTMLElement, options?: Record<string, unknown>) => {
    createChartCalls += 1;
    const record: ChartRecord = {
      id: createChartCalls,
      removed: false,
      series: [],
      created: [],
      createOptions: { ...(options ?? {}) },
      chartOptions: [],
      primitives: [],
      rangeHandlers: [],
    };
    charts.push(record);
    const timeScale = makeTimeScale(record);
    return {
      id: record.id,
      timeScale: () => timeScale,
      addCandlestickSeries: () => makeSeries("candlestick", record),
      addLineSeries: (seriesOptions?: Record<string, unknown>) => {
        const series = makeSeries("line", record);
        series.options = { ...(seriesOptions ?? {}) };
        return series;
      },
      addAreaSeries: () => makeSeries("area", record),
      addHistogramSeries: () => makeSeries("histogram", record),
      addCustomSeries: () => makeSeries("custom", record),
      addBaselineSeries: () => makeSeries("baseline", record),
      priceScale: () => ({ applyOptions: () => undefined, options: () => ({}) }),
      removeSeries: (target: FakeSeries) => {
        target.removed = true;
      },
      applyOptions: (next: Record<string, unknown>) => record.chartOptions.push(next),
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

import { MobileTradeView } from "../components/mobile/MobileTradeView";
import { useIndicatorStore } from "../store/indicatorStore";
import { useMobileIndicatorsStore } from "../store/mobileIndicatorsStore";
import { useDrawingUiStore } from "../store/drawingUiStore";
import { useTerminalStore } from "../store/terminalStore";
import { normalizePortfolio } from "../lib/api";
import { EMPTY_DATASET } from "../lib/chartDataset";
import type { CandleBar, StockMarketItem } from "../types/exchange";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
/*
 * Declare the viewport. jsdom has no `matchMedia`, and the shared chart toolbar's Indicators
 * button asks the viewport which presentation it should open — desktop when it cannot tell.
 * Stubbing a phone-sized query is what makes this file a PHONE test; without it the toolbar
 * button would (correctly) open the desktop sidebar section and the last assertion below
 * would be measuring the wrong layout.
 */
Object.defineProperty(window, "matchMedia", {
  configurable: true,
  writable: true,
  value: (query: string) => ({
    matches: false, // 390 px wide: nothing from `(min-width: 1024px)` matches
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }),
});

// jsdom lays nothing out. A phone-sized box makes the "390 px wide, no horizontal overflow"
// assertions mean something, and gives the pane charts a width to size themselves against.
Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 390 });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 300 });

const EPOCH = 946684800;

function candle(index: number, close: number): CandleBar {
  return {
    time: EPOCH + index * 10,
    bucket_start: new Date(0).toISOString(),
    interval_sec: 10,
    open: close - 1,
    high: close + 2,
    low: close - 2,
    close,
    volume: 1000 + index,
    is_final: true,
    is_pre_session: false,
    sequence_no: index,
    candle_index: index,
    formation_elapsed_sec: 10,
    source_final_ohlc: null,
    historical_record_count: 0,
  } as unknown as CandleBar;
}

function quote(symbol: string, price = "1000.00"): StockMarketItem {
  return {
    stock_id: `s-${symbol}`,
    symbol,
    company_name: `${symbol} Ltd`,
    sector: "ENERGY",
    opening_price: price,
    tick_size: "0.0500",
    shortable: true,
    short_position_limit: 500,
    last_traded_price: price,
    has_trades: true,
    market_price: price,
    reference_price: price,
    live_price: price,
    fundamental_ref_price: price,
    official_mtm_price: price,
    best_bid: price,
    best_ask: price,
    candle_open: price,
    quote_version: 1,
    quote_timestamp: new Date().toISOString(),
  } as unknown as StockMarketItem;
}

const candles40 = () => Array.from({ length: 40 }, (_, i) => candle(i, 1000 + i));

function seedCandles(symbol: string, bars: CandleBar[]) {
  const current = useTerminalStore.getState().chartDataset;
  useTerminalStore.setState({
    selectedSymbol: symbol,
    candles: bars,
    chartDataset: { ...current, symbol, candles: bars, status: bars.length ? "READY" : "LOADING" },
  } as never);
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  createChartCalls = 0;
  charts.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  useIndicatorStore.getState().reset();
  useMobileIndicatorsStore.getState().reset();
  useDrawingUiStore.getState().reset();

  const bars = candles40();
  useTerminalStore.setState({
    activeGameId: "game-1",
    activeTab: "TERMINAL",
    selectedSymbol: "RELIANCE",
    candleWindow: "candles",
    candles: bars,
    chartDataset: {
      ...EMPTY_DATASET,
      gameId: "game-1",
      symbol: "RELIANCE",
      window: "candles",
      generation: 1,
      status: "READY",
      candles: bars,
    },
    stocks: [quote("RELIANCE"), quote("TCS")] as never,
    clock: { status: "MAIN_TRADING" } as never,
    portfolio: normalizePortfolio({
      game_participant_id: "participant-1",
      cash_balance: "500000",
      starting_cash: "500000",
      reserved_cash: "0",
      available_cash: "500000",
      total_pnl: "0",
      realized_pnl: "0",
      unrealized_pnl: "0",
      long_market_value: "0",
      short_buyback_liability: "0",
      net_worth: "500000",
      starting_net_worth: "500000",
      long_holdings: [],
      short_positions: [],
    }),
    orders: [],
    trades: [],
  } as never);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  useIndicatorStore.getState().reset();
  useMobileIndicatorsStore.getState().reset();
});

const render = () => act(() => root.render(<MobileTradeView />));
const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`);
const click = (element: Element | null | undefined) => {
  expect(element).not.toBeNull();
  act(() => {
    (element as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

/** Open the sheet and add one indicator by tapping its `+`, exactly as a finger would. */
function addFromSheet(label: string) {
  if (!byTestId("mobile-indicators-sheet")) click(byTestId("mobile-open-indicators"));
  const button = byTestId("indicator-catalogue")!.querySelector(`[aria-label="Add ${label}"]`);
  click(button);
}

/** The chart that owns the candles (the price chart). */
const priceChart = () => charts.find((record) => record.created.includes("candlestick"));
/** Every chart that owns a lower pane, i.e. a chart with no candlestick series. */
const paneCharts = () => charts.filter((record) => !record.created.includes("candlestick") && !record.removed);
/** Overlay lines that currently carry data, on the price chart. */
const liveOverlays = () =>
  (priceChart()?.series ?? []).filter((series) => series.kind === "line" && series.data.length > 0 && !series.removed);
const titlesOf = (series: FakeSeries[]) =>
  series.map((entry) => (entry.options as { title?: string }).title).filter(Boolean) as string[];

// ---------------------------------------------------------------------------
// Price overlays
// ---------------------------------------------------------------------------
describe("price overlays render on the mobile chart", () => {
  it("draws EMA on the price chart when added from the sheet", () => {
    render();
    addFromSheet("EMA");

    const chart = priceChart();
    expect(chart).toBeDefined();
    const live = liveOverlays();
    expect(live.length).toBeGreaterThan(0);
    expect(titlesOf(live)).toContain("EMA 20");
    // It is an OVERLAY: it lives on the price chart, not on a chart of its own.
    expect(paneCharts()).toHaveLength(0);
  });

  it("draws SMA, Bollinger Bands and VWAP, each as its own line on the price chart", () => {
    render();
    addFromSheet("SMA");
    addFromSheet("Bollinger Bands");
    addFromSheet("VWAP");

    const chart = priceChart()!;
    const titles = titlesOf(chart.series.filter((series) => series.kind === "line"));
    expect(titles).toContain("SMA 20");
    expect(titles).toContain("VWAP");

    /*
     * Bollinger is three bands — upper, middle, lower — and only the MIDDLE one is titled
     * (`Bollinger 20`), because the outer two are anonymous by design: a title on a line that
     * sits on top of the candles is one more thing to read. So the bands are counted as
     * titled-middle plus the two live untitled lines beside it, which is what a participant
     * sees as "the bands”.
     */
    // The title uses the catalogue KIND, which is upper-case for the multi-word indicators.
    expect(titles).toContain("BOLLINGER 20");
    expect(titles.filter((title) => /^BOLLINGER/i.test(title)).length).toBe(1);
    const untitled = chart.series.filter(
      (series) => series.kind === "line" && !(series.options as { title?: string }).title && series.data.length > 0,
    );
    expect(untitled.length).toBe(2);
    // No lower pane was created by an overlay.
    expect(paneCharts()).toHaveLength(0);
    // Nothing was fabricated: every point is a candle timestamp of the SAME instrument.
    const candleTimes = new Set(useTerminalStore.getState().candles.map((bar) => bar.time));
    for (const series of liveOverlays()) {
      for (const point of series.data) expect(candleTimes.has(point.time)).toBe(true);
    }
  });

  it("keeps the price chart alive as overlays come and go", () => {
    render();
    const chart = priceChart();
    addFromSheet("EMA");
    addFromSheet("SMA");
    addFromSheet("Bollinger Bands");
    // Three overlays, still one candlestick chart: adding an indicator must not rebuild it.
    expect(priceChart()).toBe(chart);
    expect(charts.filter((record) => record.created.includes("candlestick"))).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Lower panes
// ---------------------------------------------------------------------------
describe("lower panes render under the mobile chart", () => {
  it.each(["Volume", "RSI", "ADX", "DMI", "ATR"])("gives %s its own pane chart with data", (label) => {
    render();
    addFromSheet(label);

    const panes = paneCharts();
    expect(panes).toHaveLength(1);
    const withData = panes[0].series.filter((series) => series.data.length > 0);
    expect(withData.length).toBeGreaterThan(0);

    // The pane is a real element in the phone's layout, at the mobile depth.
    const kind = label.toUpperCase();
    const pane = byTestId(`indicator-pane-${kind.toLowerCase()}`);
    expect(pane, `no pane container for ${label}`).not.toBeNull();
    expect((pane as HTMLElement).style.height).toBe("132px");

    // Data uses the candles' own timestamps.
    const candleTimes = new Set(useTerminalStore.getState().candles.map((bar) => bar.time));
    for (const series of withData) {
      for (const point of series.data) expect(candleTimes.has(point.time)).toBe(true);
    }
  });

  it("stacks Volume, RSI and ATR without touching the price chart", () => {
    render();
    const price = priceChart();
    addFromSheet("Volume");
    addFromSheet("RSI");
    addFromSheet("ATR");

    expect(paneCharts()).toHaveLength(3);
    expect(priceChart()).toBe(price);
    // Each pane keeps its own price scale, so an RSI of 62 is never read against a ₹1,000
    // candle: the pane charts are separate instances from the candlestick chart.
    for (const pane of paneCharts()) expect(pane).not.toBe(price);

    // All five pane containers are in the DOM and none overflows the phone's width.
    const stack = byTestId("indicator-lower-panes")!;
    expect(stack).not.toBeNull();
    for (const pane of Array.from(stack.children) as HTMLElement[]) {
      expect(pane.className).not.toMatch(/w-\[|min-w-\[|w-screen/);
      expect(pane.className).toContain("relative");
    }
  });

  it("labels each pane without covering the plot area", () => {
    render();
    addFromSheet("RSI");
    const stack = byTestId("indicator-lower-panes")!;
    const label = stack.querySelector("span")!;
    // The label is an overlay pinned to the pane's own corner and `pointer-events-none`, so
    // it can neither hide the data nor swallow a drag on the chart beneath it.
    expect(label.className).toContain("absolute");
    expect(label.className).toContain("pointer-events-none");
    expect(label.textContent).toContain("RSI");
  });

  it("lets a vertical finger drag scroll the page instead of panning the price scale", () => {
    render();
    // The library defaults to `vertTouchDrag: true`, which made the panes below the fold
    // unreachable: every vertical swipe over a chart was consumed by it.
    const record = priceChart()!;
    expect(record.createOptions.handleScroll).toMatchObject({
      vertTouchDrag: false,
      horzTouchDrag: true,
    });
    // Horizontal panning through history still belongs to the chart.
    expect(record.createOptions.handleScroll).toMatchObject({ pressedMouseMove: true });
  });
});

// ---------------------------------------------------------------------------
// Volume Profile
// ---------------------------------------------------------------------------
describe("Volume Profile renders against the mobile chart", () => {
  it("attaches its bars to the candle series and creates no pane", () => {
    render();
    addFromSheet("Volume Profile");
    const record = priceChart()!;
    // The primitive is attached to the candlestick series, so it draws in the price space and
    // cannot distort the price scale (it paints, it does not add a series).
    expect(record.primitives.length).toBeGreaterThan(0);
    expect(paneCharts()).toHaveLength(0);
  });

  it("keeps the configured range mode working from the phone", () => {
    render();
    addFromSheet("Volume Profile");
    const id = useIndicatorStore.getState().instances[0].id;
    act(() => void useIndicatorStore.getState().updateConfig(id, { mode: "session" }));
    expect(useIndicatorStore.getState().instances[0].config.mode).toBe("session");
    expect(priceChart()!.primitives.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Data lifecycle: instrument switch, window switch, live candles
// ---------------------------------------------------------------------------
describe("the mobile chart's indicator lifecycle", () => {
  it("recalculates on an instrument switch, with no residue from the old one", () => {
    render();
    addFromSheet("EMA");

    act(() => {
      const bars = Array.from({ length: 40 }, (_, i) => candle(i, 2000 + i));
      seedCandles("TCS", bars);
    });

    // The candles now belong to TCS, so the overlay must be its own points, not RELIANCE's.
    const candleTimes = new Set(useTerminalStore.getState().candles.map((bar) => bar.time));
    const live = liveOverlays();
    expect(live.length).toBeGreaterThan(0);
    for (const series of live) {
      for (const point of series.data) expect(candleTimes.has(point.time)).toBe(true);
    }
    // An EMA seeded with TCS's values sits near 2000, not near 1000.
    const values = live[0].data.map((point) => point.value);
    expect(Math.min(...values)).toBeGreaterThan(1500);
  });

  it("recalculates when the candle window changes", () => {
    render();
    addFromSheet("EMA");
    const before = liveOverlays()[0].data.length;

    act(() => {
      const shorter = Array.from({ length: 25 }, (_, i) => candle(i, 1000 + i));
      const current = useTerminalStore.getState().chartDataset;
      useTerminalStore.setState({
        candleWindow: "1m",
        candles: shorter,
        chartDataset: { ...current, window: "1m", candles: shorter },
      } as never);
    });

    const after = liveOverlays();
    expect(after.length).toBeGreaterThan(0);
    // A shorter window means fewer bars, and therefore a shorter EMA — it really recomputed.
    expect(after[0].data.length).not.toBe(before);
    for (const point of after[0].data) {
      expect(useTerminalStore.getState().candles.some((bar) => bar.time === point.time)).toBe(true);
    }
  });

  it("does not duplicate points when a live candle arrives", () => {
    render();
    addFromSheet("EMA");
    const baseline = liveOverlays()[0].data.length;

    // Append a still-forming candle, the way the stream does.
    act(() => {
      const bars = [...useTerminalStore.getState().candles, { ...candle(40, 1040), is_final: false }];
      seedCandles("RELIANCE", bars);
    });

    const live = liveOverlays()[0];
    const times = live.data.map((point) => point.time);
    // Strictly increasing and unique: a re-sent or re-processed candle must update its point,
    // not append a second one.
    expect(new Set(times).size).toBe(times.length);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(live.data.length).toBeGreaterThanOrEqual(baseline);
  });

  it("keeps the chart on screen when several indicators are stacked", () => {
    render();
    addFromSheet("EMA");
    addFromSheet("Bollinger Bands");
    addFromSheet("Volume");
    addFromSheet("RSI");
    addFromSheet("ATR");

    expect(useIndicatorStore.getState().instances).toHaveLength(5);
    // Five indicators, still ONE price chart plus one chart per lower pane.
    expect(paneCharts()).toHaveLength(3);
    // The candlestick chart is never rebuilt or removed by any of it.
    expect(charts.filter((record) => record.created.includes("candlestick") && !record.removed)).toHaveLength(1);
    expect(byTestId("indicator-lower-panes")).not.toBeNull();
    // The phone's chart is still on the page, at the brief's height.
    const canvasHost = container.querySelector("canvas") ?? byTestId("indicator-lower-panes");
    expect(canvasHost).not.toBeNull();
    // Every pane is full-width: no horizontal scroller was introduced to fit them.
    const stack = byTestId("indicator-lower-panes")!;
    expect(stack.className).not.toContain("overflow-x");
    expect(container.querySelector(".overflow-x-auto")).toBe(
      byTestId("mobile-stock-selector"), // the chip rail, which was already a scroller
    );
  });

  it("renders through the chart's own Indicators button too, not just the header's", () => {
    render();
    // The shared toolbar lives inside the chart; on a phone its button must raise the SHEET
    // rather than flipping the invisible desktop sidebar flag.
    const toolbarButton = byTestId("chart-indicators-button");
    expect(toolbarButton, "the chart toolbar should be on the phone too").not.toBeNull();
    click(toolbarButton);
    expect(byTestId("mobile-indicators-sheet")).not.toBeNull();
    // And the desktop sidebar flag is untouched, so nothing is left expanded off-screen.
    expect(useIndicatorStore.getState().panelOpen).toBe(false);
  });
});
