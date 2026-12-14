/**
 * Indicators on the REAL chart component, with a fake `lightweight-charts`.
 *
 * THE THREE THINGS THAT MUST NOT BREAK
 * ------------------------------------
 *  1. Adding an indicator must not recreate the price chart. `MarketLineChart` creates its
 *     chart in an effect, and a re-run means candles reload and the viewport jumps.
 *  2. Each overlay must land on the PRICE chart and each lower indicator on its own pane
 *     chart, with the same timestamps as the candles — no fabricated points, no cross-stock
 *     residue after a switch.
 *  3. The pane range mirror must not echo: a range written by the price chart must not come
 *     back and be re-applied, which would fight the participant's scroll.
 *
 * The fake chart records every series and every `setData`, so the assertions are on the
 * data that actually reached the chart, not on the presence of a component.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeSeries {
  kind: string;
  data: Array<{ time: number; value: number; color?: string }>;
  priceLines: Array<{ price: number; title?: string }>;
  setData: (data: Array<{ time: number; value: number }>) => void;
  update: (point: unknown) => void;
  /** The options the series was created with, so a title/colour is assertable. */
  options: Record<string, unknown>;
  applyOptions: (options?: Record<string, unknown>) => void;
  priceToCoordinate: (price: number) => number;
  coordinateToPrice: (y: number) => number;
  priceFormatter: () => (price: number) => string;
  priceScale: () => typeof FakePriceScale;
  /** Set by `chart.removeSeries`, so a hidden overlay is distinguishable from a live one. */
  removed?: boolean;
  attachPrimitive: (primitive: unknown) => void;
  detachPrimitive: (primitive: unknown) => void;
  createPriceLine: (options: { price: number; title?: string }) => { applyOptions: () => void };
  removePriceLine: () => void;
}

interface ChartRecord {
  id: number;
  removed: boolean;
  series: FakeSeries[];
  /** Series created by data kind, for readability in assertions. */
  created: string[];
  panesOption: Record<string, unknown> | null;
  rangeHandlers: Array<(range: { from: number; to: number }) => void>;
  rangeWrites: Array<{ from: number; to: number }>;
  chartOptions: Array<Record<string, unknown>>;
  /** Primitives currently attached to the candle series (Volume Profile bars). */
  primitives: unknown[];
}

/** The one price-scale double shared by every series and chart in the fake. */
const FakePriceScale = {
  applyOptions: () => undefined,
  options: () => ({}),
  width: () => 60,
};

const charts: ChartRecord[] = [];
/** Record id → its time scale, so a test can pan a specific chart. */
const timeScales = new Map<number, ReturnType<typeof makeTimeScale>>();

const getTimeScale = (record: ChartRecord) => timeScales.get(record.id)!;
let createChartCalls = 0;

const STATE = { from: 0, to: 90, width: 800, height: 320 };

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
    // Volume Profile attaches its bars to the candle SERIES, so the primitive calls live
    // here; they are recorded on the chart so an assertion can see what is attached.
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

/**
 * The chart now draws the LIVE PRICE as a line series of its own, above the candles.
 * It is a line series with a data point from the first tick, so an assertion that
 * says "every line series is an indicator overlay" is no longer true -- and would
 * pass or fail for a reason that has nothing to do with indicators.
 *
 * These are the indicator overlays: line series the indicator layer created, which
 * are the ones carrying a `title` that is not the live overlay's.
 */
function isIndicatorOverlay(series: FakeSeries): boolean {
  const title = (series.options as { title?: string } | undefined)?.title;
  return series.kind === "line" && title !== "Live (tradable)";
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
      record.rangeWrites.push({ ...range });
      STATE.from = range.from;
      STATE.to = range.to;
      // The real library dispatches this synchronously to EVERY subscriber, which is
      // exactly why an unguarded two-way binding echoes. Reproduce that.
      for (const handler of [...record.rangeHandlers]) handler({ ...range });
    },
    setVisibleRange: () => undefined,
    fitContent: () => undefined,
    scrollToRealTime: () => undefined,
  };
}

vi.mock("lightweight-charts", () => {
  const createChart = () => {
    createChartCalls += 1;
    const record: ChartRecord = {
      id: createChartCalls,
      removed: false,
      series: [],
      created: [],
      panesOption: null,
      rangeHandlers: [],
      rangeWrites: [],
      chartOptions: [],
      primitives: [],
    };
    charts.push(record);
    const timeScale = makeTimeScale(record);
    timeScales.set(record.id, timeScale);
    const chart = {
      id: record.id,
      timeScale: () => timeScale,
      addCandlestickSeries: () => makeSeries("candlestick", record),
      addLineSeries: (options?: Record<string, unknown>) => {
        const series = makeSeries("line", record);
        series.options = { ...(options ?? {}) };
        return series;
      },
      addAreaSeries: () => makeSeries("area", record),
      addHistogramSeries: () => makeSeries("histogram", record),
      addCustomSeries: () => makeSeries("custom", record),
      addBaselineSeries: () => makeSeries("baseline", record),
      priceScale: () => ({ applyOptions: () => undefined, options: () => ({}) }),
      // A hidden or removed indicator takes its series off the chart. Modelling this is
      // what makes "hiding removes the data" a real assertion rather than a memory read.
      removeSeries: (target: FakeSeries) => {
        target.removed = true;
      },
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
    return chart;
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
import type { CandleBar } from "../types/exchange";
import { EMPTY_DATASET } from "../lib/chartDataset";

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

function stock(symbol: string) {
  return {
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
    borrow_pool: { remaining_shares: 1000, total_pool_shares: 1000 },
    impact: { impact_pct: "0" },
  };
}

function seed(symbol: string, candles: CandleBar[]) {
  useTerminalStore.setState({
    activeGameId: "game-1",
    selectedSymbol: symbol,
    candleWindow: "candles",
    candles,
    chartDataset: {
      ...EMPTY_DATASET,
      gameId: "game-1",
      symbol,
      window: "candles",
      generation: 1,
      status: "READY",
      candles,
    },
    stocks: [stock("RELIANCE"), stock("TCS")] as never,
    portfolio: { game_participant_id: "participant-1" } as never,
  });
}

/**
 * Push new candles the way the store does — dataset and mirror in one write.
 *
 * Wrapped in `act`: a store write is an external event as far as React is concerned, and the
 * indicator recalculation runs in a passive effect. Outside `act` the assertion below would
 * race the flush and read the previous frame.
 */
function setCandles(candles: CandleBar[]) {
  const current = useTerminalStore.getState().chartDataset;
  act(() => {
    useTerminalStore.setState({
      candles,
      chartDataset: { ...current, candles, status: candles.length ? "READY" : "LOADING" },
    });
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  createChartCalls = 0;
  charts.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  seed("RELIANCE", Array.from({ length: 40 }, (_, i) => candle(i, 1000 + i)));
  useIndicatorStore.getState().reset();
  useDrawingStore.getState().activate(null);
  window.localStorage.clear();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  charts.length = 0;
  useIndicatorStore.getState().reset();
});

function render() {
  act(() => root.render(<MarketLineChart height={320} />));
}

/**
 * Turn a logical index into the timestamp of the candle loaded at that index.
 *
 * The indicator layer keys its series on the SAME synthetic record time as the candles
 * (`CANDLE_RECORD_EPOCH + index * 10`), so an indicator point's timestamp must equal the
 * candle's, whatever the logical layout of the viewport happens to be.
 */
function timeAtIndex(index: number): number {
  return EPOCH + index * 10;
}

/** The chart that owns the candles. */
const priceChart = () => charts.find((record) => record.created.includes("candlestick"))!;
/** Every chart that owns a lower pane (a line/histogram series but no candles). */
const paneCharts = () => charts.filter((record) => !record.created.includes("candlestick") && !record.removed);

const add = (kind: Parameters<typeof useIndicatorStore.getState> extends never ? never : never) => kind;
const arm = (kind: string, patch?: Record<string, unknown>) =>
  act(() => {
    useIndicatorStore.getState().add(kind as never, patch as never);
  });

describe("the price chart is never rebuilt by an indicator", () => {
  it("keeps one candlestick chart while indicators are added, hidden and removed", () => {
    render();
    expect(createChartCalls).toBe(1);
    const before = priceChart();

    arm("EMA", { period: 20 });
    arm("SMA", { period: 50 });
    arm("BOLLINGER");
    arm("VWAP");
    expect(createChartCalls).toBe(1);
    expect(priceChart()).toBe(before);

    const id = useIndicatorStore.getState().instances[0].id;
    act(() => useIndicatorStore.getState().toggleVisible(id));
    act(() => useIndicatorStore.getState().toggleVisible(id));
    act(() => useIndicatorStore.getState().updateConfig(id, { period: 200 }));
    act(() => useIndicatorStore.getState().remove(id));
    expect(createChartCalls).toBe(1);
    expect(priceChart()).toBe(before);
  });

  it("keeps the chart when the last indicator is cleared", () => {
    arm("RSI");
    render();
    expect(createChartCalls).toBe(2); // price chart + one pane
    const before = priceChart();
    act(() => useIndicatorStore.getState().clearAll());
    expect(priceChart()).toBe(before);
    expect(createChartCalls).toBe(2);
  });
});

describe("overlays land on the price chart with the candle timestamps", () => {
  it("feeds EMA/BOLLINGER/VWAP onto line series beside the candles", () => {
    render();
    act(() => {
      useIndicatorStore.getState().add("EMA", { period: 20 });
      useIndicatorStore.getState().add("BOLLINGER");
      useIndicatorStore.getState().add("VWAP");
    });
    const chart = priceChart();
    // One candlestick series plus the overlay lines; no lower-pane chart was needed.
    expect(chart.created.filter((kind) => kind === "candlestick")).toHaveLength(1);
    expect(chart.created.filter((kind) => kind === "line").length).toBeGreaterThanOrEqual(4); // EMA + 3 bands + VWAP
    expect(paneCharts()).toHaveLength(0);
  });

  it("shows EMA/SMA with their period and VWAP without one", () => {
    render();
    act(() => {
      useIndicatorStore.getState().add("EMA", { period: 50 });
      useIndicatorStore.getState().add("VWAP");
    });
    const titles = priceChart()
      .series.filter((series) => series.kind === "line")
      .map((series) => (series.options as { title?: string }).title);
    expect(titles).toContain("EMA 50");
    expect(titles).toContain("VWAP");
    // No phantom period on the session-anchored line.
    expect(titles).not.toContain("VWAP 50");
  });

  it("uses the candles' own timestamps, never invented ones", () => {
    render();
    act(() => useIndicatorStore.getState().add("EMA", { period: 20 }));
    const candles = useTerminalStore.getState().candles;
    const line = priceChart()
      .series.filter((series) => series.kind === "line" && series.data.length > 0)
      .pop()!;
    const candleTimes = new Set(candles.map((bar) => bar.time));
    expect(line.data.length).toBeGreaterThan(0);
    for (const point of line.data) expect(candleTimes.has(point.time)).toBe(true);
    // The EMA is seeded after 20 candles, so the first point is the 20th candle's time.
    expect(line.data[0].time).toBe(candles[19].time);
  });

  it("hides an overlay by removing its data, not by rebuilding the chart", () => {
    render();
    act(() => useIndicatorStore.getState().add("EMA", { period: 20 }));
    const chart = priceChart();
    expect(chart.series.some((series) => series.data.length > 0)).toBe(true);
    const id = useIndicatorStore.getState().instances[0].id;
    act(() => useIndicatorStore.getState().toggleVisible(id));
    // Hiding takes the overlay off the chart; the candle series and the chart survive.
    const overlays = chart.series.filter(isIndicatorOverlay);
    expect(overlays.length).toBeGreaterThan(0);
    for (const series of overlays) expect(series.removed).toBe(true);
    expect(chart.series.find((series) => series.kind === "candlestick")!.removed).toBeFalsy();
    expect(priceChart()).toBe(chart);

    // Showing it again creates a fresh overlay rather than reviving a disposed one.
    act(() => useIndicatorStore.getState().toggleVisible(id));
    const revived = priceChart().series.filter(isIndicatorOverlay);
    expect(revived.some((series) => series.data.length > 0 && !series.removed)).toBe(true);
  });
});

describe("lower panes", () => {
  it("gives each lower indicator its own chart", () => {
    render();
    act(() => {
      useIndicatorStore.getState().add("VOLUME");
      useIndicatorStore.getState().add("RSI");
      useIndicatorStore.getState().add("ATR");
    });
    const panes = paneCharts();
    expect(panes).toHaveLength(3);
    // Every pane uses its own time coordinate space but the candle timestamps.
    const candleTimes = new Set(useTerminalStore.getState().candles.map((bar) => bar.time));
    for (const pane of panes) {
      const withData = pane.series.filter((series) => series.data.length > 0);
      expect(withData.length).toBeGreaterThan(0);
      for (const series of withData) {
        for (const point of series.data) expect(candleTimes.has(point.time)).toBe(true);
      }
    }
  });

  it("adds the RSI reference levels as price lines, not as data", () => {
    render();
    act(() => useIndicatorStore.getState().add("RSI"));
    const pane = paneCharts()[0];
    const carrier = pane.series.find((series) => series.priceLines.length > 0)!;
    expect(carrier.priceLines.map((line) => line.price).sort((a, b) => a - b)).toEqual([30, 50, 70]);
  });

  it("removes a pane's chart when its indicator goes away", () => {
    render();
    act(() => {
      useIndicatorStore.getState().add("RSI");
      useIndicatorStore.getState().add("ATR");
    });
    expect(paneCharts()).toHaveLength(2);
    const id = useIndicatorStore.getState().instances.find((i) => i.kind === "RSI")!.id;
    act(() => useIndicatorStore.getState().remove(id));
    expect(paneCharts()).toHaveLength(1);
  });

  it("survives several indicators coexisting without sharing a scale", () => {
    render();
    expect(() =>
      act(() => {
        useIndicatorStore.getState().add("EMA", { period: 20 });
        useIndicatorStore.getState().add("EMA", { period: 50 });
        useIndicatorStore.getState().add("BOLLINGER");
        useIndicatorStore.getState().add("VWAP");
        useIndicatorStore.getState().add("VOLUME");
        useIndicatorStore.getState().add("RSI");
        useIndicatorStore.getState().add("ATR");
      }),
    ).not.toThrow();
    // Six overlay-ish lines on the price chart, three pane charts.
    expect(paneCharts()).toHaveLength(3);
    // The panes are not scaled to the candles: an RSI near 50 is not a price near 1,005.
    const rsiPane = paneCharts().find((pane) => pane.series.some((s) => s.priceLines.length === 3))!;
    const rsi = rsiPane.series.find((series) => series.data.length > 0)!;
    expect(Math.max(...rsi.data.map((p) => p.value))).toBeLessThanOrEqual(100);
  });

  it("writes one range to the panes and does not echo it back", () => {
    render();
    act(() => {
      useIndicatorStore.getState().add("RSI");
      useIndicatorStore.getState().add("ATR");
    });
    const panes = paneCharts();
    // The price chart carries: its own Volume Profile visible-range subscriber, its
    // viewport reducer, and the one fan-out subscription that mirrors the viewport into
    // every pane. That single listener is the whole design — adding a listener per pane
    // would let a pan start in one pane and never reach its siblings.
    expect(priceChart().rangeHandlers.length).toBe(3);
    const writesBefore = panes.map((pane) => pane.rangeWrites.length);

    // The participant scrolls the PRICE chart. Driving this through the time scale is the
    // faithful simulation: the real library dispatches the event to every subscriber.
    const priceScale = priceChart();
    act(() => {
      getTimeScale(priceChart()).setVisibleLogicalRange({ from: 10, to: 60 });
    });
    expect(priceScale.rangeWrites.at(-1)).toEqual({ from: 10, to: 60 });
    panes.forEach((pane, index) => {
      expect(pane.rangeWrites.length).toBeGreaterThan(writesBefore[index]);
      expect(pane.rangeWrites.at(-1)).toEqual({ from: 10, to: 60 });
    });

    // Panning a PANE must move the price chart AND its sibling panes. This is the case that
    // the one-directional binding got wrong: the gesture started in pane 0, nothing told
    // pane 1, and the two panes ended up showing different windows.
    const siblingWritesBefore = panes[1].rangeWrites.length;
    act(() => getTimeScale(panes[0]).setVisibleLogicalRange({ from: 20, to: 70 }));
    expect(priceChart().rangeWrites.at(-1)).toEqual({ from: 20, to: 70 });
    expect(panes[1].rangeWrites.at(-1)).toEqual({ from: 20, to: 70 });
    expect(panes[1].rangeWrites.length).toBeGreaterThan(siblingWritesBefore);

    // ...and it terminates. A missing guard turns this into an infinite echo, so the test
    // is that N gestures produce a bounded number of writes, growing linearly rather than
    // exploding. The exact constant is an implementation detail; the bound is not.
    const beforeGestures = [
      priceChart().rangeWrites.length,
      panes[0].rangeWrites.length,
      panes[1].rangeWrites.length,
    ];
    for (let step = 0; step < 10; step += 1) {
      act(() => getTimeScale(panes[0]).setVisibleLogicalRange({ from: 20 + step, to: 70 + step }));
    }
    const afterGestures = [
      priceChart().rangeWrites.length,
      panes[0].rangeWrites.length,
      panes[1].rangeWrites.length,
    ];
    afterGestures.forEach((writes, index) => {
      const delta = writes - beforeGestures[index];
      expect(delta).toBeGreaterThan(0); // the sync actually happened
      expect(delta).toBeLessThanOrEqual(10 * 4); // ...and did not run away
    });
    // Every pane agrees with the price chart after the last gesture.
    expect(panes[0].rangeWrites.at(-1)).toEqual({ from: 29, to: 79 });
    expect(panes[1].rangeWrites.at(-1)).toEqual({ from: 29, to: 79 });
  });
});

describe("Volume Profile bars", () => {
  it("attaches a primitive to the candle series rather than a custom series", () => {
    render();
    act(() => useIndicatorStore.getState().add("VOLUME_PROFILE"));
    const chart = priceChart();
    expect(chart.primitives).toHaveLength(1);
    // No new series was created: the profile is an annotation, not price data, so it must
    // not enter the price scale and disturb the candles' autoscale.
    // No indicator series was created. The chart's own live-price overlay is not an
    // indicator and is not counted here; it is created once, when the chart is built.
    expect(chart.series.filter(isIndicatorOverlay)).toHaveLength(0);
    expect(chart.created.filter((kind) => kind === "custom")).toHaveLength(0);
  });

  it("detaches the primitive when the profile is removed", () => {
    render();
    act(() => useIndicatorStore.getState().add("VOLUME_PROFILE"));
    expect(priceChart().primitives).toHaveLength(1);
    const id = useIndicatorStore.getState().instances[0].id;
    act(() => useIndicatorStore.getState().remove(id));
    expect(priceChart().primitives).toHaveLength(0);
  });

  it("marks the POC and the value area with price lines as well", () => {
    render();
    act(() => useIndicatorStore.getState().add("VOLUME_PROFILE"));
    const candleSeries = priceChart().series.find((series) => series.kind === "candlestick")!;
    const titles = candleSeries.priceLines.map((line) => line.title).sort();
    expect(titles).toEqual(["POC", "VAH", "VAL"]);
  });
});

describe("the toolbar button and the sidebar section share one store", () => {
  it("opens the sidebar section from the chart's own Indicators button", async () => {
    const { DesktopIndicatorSidebar } = await import("../components/chart/indicators/IndicatorsPanel");
    // Both places on the real page: the button lives in the chart's toolbar, the section
    // lives in the left column. They are not parent and child, so the only thing that can
    // connect them is the store — which is exactly what this asserts.
    act(() =>
      root.render(
        <div>
          <MarketLineChart height={320} />
          <DesktopIndicatorSidebar />
        </div>,
      ),
    );

    const button = container.querySelector('[data-testid="chart-indicators-button"]') as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-testid="indicators-sidebar-collapsed"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="indicators-panel"]')).toBeNull();

    act(() => button.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    expect(useIndicatorStore.getState().panelOpen).toBe(true);
    expect(container.querySelector('[data-testid="indicators-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="indicators-sidebar-collapsed"]')).toBeNull();
    // The button reflects the state it caused, so the two can never disagree.
    expect(
      (container.querySelector('[data-testid="chart-indicators-button"]') as HTMLElement).getAttribute("aria-expanded"),
    ).toBe("true");

    // Closing from the button collapses the section again.
    act(() =>
      (container.querySelector('[data-testid="chart-indicators-button"]') as HTMLElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      ),
    );
    expect(useIndicatorStore.getState().panelOpen).toBe(false);
    expect(container.querySelector('[data-testid="indicators-sidebar-collapsed"]')).not.toBeNull();
  });

  it("shows the active count on the toolbar button", () => {
    act(() => {
      useIndicatorStore.getState().add("EMA", { period: 20 });
      useIndicatorStore.getState().add("RSI");
      useIndicatorStore.getState().add("ATR");
    });
    render();
    const button = container.querySelector('[data-testid="chart-indicators-button"]')!;
    expect(button.textContent).toContain("3");
  });

  it("never covers the chart: opening the panel leaves the canvas mounted", () => {
    render();
    const canvases = () => container.querySelectorAll("canvas").length;
    const before = canvases();
    act(() => useIndicatorStore.getState().openPanel(true));
    // No portal, no dialog, no full-screen scrim.
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector("[aria-modal]")).toBeNull();
    expect(canvases()).toBe(before);
    expect(priceChart().removed).toBe(false);
  });
});

describe("data lifecycle", () => {
  it("takes a new candle without duplicating the previous one", () => {
    render();
    act(() => useIndicatorStore.getState().add("VOLUME"));
    const candles = useTerminalStore.getState().candles;
    setCandles([...candles, candle(candles.length, 1040)]);
    const pane = paneCharts()[0];
    const histogram = pane.series.find((series) => series.data.length > 0)!;
    const times = histogram.data.map((point) => point.time);
    expect(new Set(times).size).toBe(times.length);
    expect(times).toContain(timeAtIndex(candles.length));
  });

  it("replaces the forming candle's point rather than appending a second one", () => {
    const candles = Array.from({ length: 40 }, (_, i) => candle(i, 1000 + i));
    const forming = { ...candles[candles.length - 1], is_final: false, close: 1200, high: 1210 } as CandleBar;
    seed("RELIANCE", [...candles.slice(0, -1), forming]);
    render();
    act(() => useIndicatorStore.getState().add("SMA", { period: 5 }));
    const chart = priceChart();
    const line = chart.series.filter((series) => series.data.length > 0).pop()!;
    const count = line.data.length;

    // A one-second tick on the SAME candle.
    setCandles([...candles.slice(0, -1), { ...forming, close: 1250, high: 1260 } as CandleBar]);
    const after = priceChart().series.filter((series) => series.data.length > 0).pop()!;
    expect(after.data.length).toBe(count);
    const times = after.data.map((point) => point.time);
    expect(new Set(times).size).toBe(times.length);
  });

  it("does not carry a series across a stock switch", () => {
    render();
    act(() => useIndicatorStore.getState().add("SMA", { period: 5 }));
    const firstSeries = priceChart().series.filter((series) => series.data.length > 0).pop()!;
    const firstValue = firstSeries.data.at(-1)!.value;

    // A different instrument at a very different price level. The dataset carries its own
    // symbol, so the chart's identity gate has something to check — a dataset that still
    // named RELIANCE would (correctly) be discarded as stale.
    // The generation must advance, exactly as `setSelectedSymbol` does: a new authoritative
    // snapshot is what tells the chart the series it holds is not the series it wants.
    const candles = Array.from({ length: 40 }, (_, i) => candle(i, 200 + i * 0.5));
    act(() => {
      useTerminalStore.setState({
        selectedSymbol: "TCS",
        candles,
        chartDataset: {
          ...EMPTY_DATASET,
          gameId: "game-1",
          symbol: "TCS",
          window: "candles",
          generation: useTerminalStore.getState().chartDataset.generation + 1,
          status: "READY",
          candles,
        },
      });
    });
    const secondChart = priceChart();
    const secondSeries = secondChart.series.filter((series) => series.data.length > 0).pop()!;
    expect(secondSeries.data.at(-1)!.value).toBeLessThan(300);
    expect(firstValue).toBeGreaterThan(1000);
    // And the times are the same axis, so no stale point from the old instrument survives.
    const candleTimes = new Set(useTerminalStore.getState().candles.map((bar) => bar.time));
    for (const point of secondSeries.data) expect(candleTimes.has(point.time)).toBe(true);
  });
});
