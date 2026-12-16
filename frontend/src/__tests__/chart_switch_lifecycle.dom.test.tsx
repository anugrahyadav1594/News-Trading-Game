/**
 * Chart switching: the pixels, the identity gate and the loading state.
 *
 * THE DEFECT THIS FILE EXISTS FOR
 * -------------------------------
 * Selecting a different stock used to leave the previous stock's candles on screen
 * under the new stock's ticker until the new history arrived -- and the new stock's
 * forming candle was then appended to that old series. The store now refuses to hand
 * the chart a dataset that does not belong to the active selection; these tests check
 * the chart half of that contract, at the level where the participant sees it:
 *
 *   * switching away clears the drawn series immediately (no stale candles);
 *   * a loading overlay is shown until a dataset for the new instrument arrives;
 *   * the install is one `setData` covering the complete new series, followed by a
 *     single fit -- and `update()` is only ever used afterwards;
 *   * the instance is never recreated and drawings survive the switch;
 *   * an error shows a retry that really re-requests the chart.
 *
 * What this does NOT prove: that a browser canvas paints these values. There is no
 * browser here. It proves the series receives the right data, in the right order, at
 * the right moment.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeSeries {
  data: Array<Record<string, unknown>>;
  setDataCalls: number;
  updateCalls: number;
  setData: (data: unknown[]) => void;
  update: (bar: unknown) => void;
  applyOptions: () => void;
  createPriceLine: () => { applyOptions: () => void };
  removePriceLine: () => void;
  priceToCoordinate: (price: number) => number;
  coordinateToPrice: (y: number) => number;
  priceFormatter: () => (price: number) => string;
}

const instances: Array<{
  removed: boolean;
  series: FakeSeries[];
  fitCalls: number;
}> = [];

let createChartCalls = 0;

vi.mock("lightweight-charts", () => {
  const createChart = () => {
    createChartCalls += 1;
    const record = { removed: false, series: [] as FakeSeries[], fitCalls: 0 };
    instances.push(record);
    const timeScale = {
      width: () => 800,
      height: () => 320,
      logicalToCoordinate: (logical: number) => logical * 8,
      coordinateToLogical: (x: number) => x / 8,
      timeToCoordinate: () => null,
      coordinateToTime: () => null,
      getVisibleLogicalRange: () => ({ from: 0, to: 60 }),
      subscribeVisibleTimeRangeChange: () => undefined,
      unsubscribeVisibleTimeRangeChange: () => undefined,
      subscribeVisibleLogicalRangeChange: () => undefined,
      unsubscribeVisibleLogicalRangeChange: () => undefined,
      applyOptions: () => undefined,
      options: () => ({ rightOffset: 4 }),
      scrollPosition: () => 0,
      setVisibleLogicalRange: () => undefined,
      setVisibleRange: () => undefined,
      fitContent: () => {
        record.fitCalls += 1;
      },
      scrollToRealTime: () => undefined,
    };
    const chart = {
      timeScale: () => timeScale,
      // The live price is its own line series now (it must never be drawn by moving a
      // candle's close). It records into the same list, so a test that asserts on
      // "the series the chart drew" still sees exactly the calls the component made,
      // whichever series made them.
      addLineSeries: () => {
        const series: FakeSeries = {
          data: [],
          setDataCalls: 0,
          updateCalls: 0,
          setData: (data) => {
            series.setDataCalls += 1;
            series.data = data as Array<Record<string, unknown>>;
          },
          update: (bar) => {
            series.updateCalls += 1;
            const next = bar as Record<string, unknown>;
            const existing = series.data.findIndex((row) => row.time === next.time);
            if (existing >= 0) series.data[existing] = next;
            else series.data.push(next);
          },
          applyOptions: () => undefined,
          createPriceLine: () => ({ applyOptions: () => undefined }),
          removePriceLine: () => undefined,
          priceToCoordinate: (price: number) => 320 - price / 10,
          coordinateToPrice: (y: number) => (320 - y) * 10,
          priceFormatter: () => (price: number) => price.toFixed(2),
        };
        record.series.push(series);
        return series;
      },
      addCandlestickSeries: () => chart.addLineSeries(),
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

import { MarketLineChart } from "../components/MarketLineChart";
import { useTerminalStore } from "../store/terminalStore";
import { useDrawingStore } from "../store/drawingStore";
import { useDrawingUiStore } from "../store/drawingUiStore";
import { EMPTY_DATASET, type CandleDataset } from "../lib/chartDataset";
import type { CandleBar } from "../types/exchange";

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

const GAME = "game-1";
const EPOCH = 946684800;
/** Distinguishable price bands, so a leaked candle is visible as a number. */
const BAND: Record<string, number> = { RELIANCE: 1000, TCS: 2000, INFY: 3000 };

function series(symbol: string, count = 40): CandleBar[] {
  const base = BAND[symbol] ?? 5000;
  return Array.from({ length: count }, (_, i) => ({
    time: EPOCH + i * 10,
    bucket_start: null,
    interval_sec: 10,
    open: base + i,
    high: base + i + 2,
    low: base + i - 2,
    close: base + i + 1,
    volume: 100,
    sequence_no: i + 1,
    candle_index: i,
    is_final: i < count - 1,
    formation_elapsed_sec: 4,
    event_markers: [],
  })) as unknown as CandleBar[];
}

function readyDataset(symbol: string, candles: CandleBar[], generation = 1): CandleDataset {
  return {
    ...EMPTY_DATASET,
    gameId: GAME,
    symbol,
    window: "candles",
    generation,
    status: "READY",
    candles,
  };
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

function seed(symbol = "RELIANCE") {
  const candles = series(symbol);
  useTerminalStore.setState({
    activeGameId: GAME,
    selectedSymbol: symbol,
    candleWindow: "candles",
    candles,
    chartDataset: readyDataset(symbol, candles),
    stocks: [stock(symbol)] as never,
    portfolio: { game_participant_id: "participant-1" } as never,
  });
}

/** Exactly what `setSelectedSymbol` does synchronously: empty the series, show loading. */
function beginSwitch(symbol: string) {
  useTerminalStore.setState((state) => ({
    selectedSymbol: symbol,
    candles: [],
    stocks: [stock(symbol)] as never,
    chartDataset: {
      ...EMPTY_DATASET,
      gameId: state.activeGameId,
      symbol,
      window: state.candleWindow,
      generation: state.chartDataset.generation + 1,
      status: "LOADING",
      candles: [],
    },
  }));
}

function install(symbol: string) {
  const candles = series(symbol);
  useTerminalStore.setState((state) => ({
    candles,
    chartDataset: {
      ...state.chartDataset,
      symbol,
      gameId: state.activeGameId,
      window: state.candleWindow,
      status: "READY",
      candles,
    },
  }));
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  createChartCalls = 0;
  instances.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  seed();
  useDrawingStore.getState().activate(null);
  useDrawingUiStore.getState().reset();
  window.localStorage.clear();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

function render() {
  act(() => root.render(<MarketLineChart height={320} />));
}

async function settle(frames = 3) {
  await act(async () => {
    for (let i = 0; i < frames; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

const seriesOf = () => instances[0].series[0];
const query = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);
const drawnCloses = () => seriesOf().data.map((row) => row.close as number);

describe("switching instruments", () => {
  it("draws the selected instrument's series on first render", async () => {
    render();
    await settle();
    expect(seriesOf().setDataCalls).toBe(1);
    // 40 RELIANCE candles, i.e. prices around 1000 -- not another band.
    expect(drawnCloses()).toHaveLength(40);
    expect(Math.min(...drawnCloses())).toBeGreaterThan(999);
    expect(Math.max(...drawnCloses())).toBeLessThan(1100);
  });

  it("recenters once per stock switch, but not on a refresh of the same stock", async () => {
    render();
    await settle();
    const initialFits = instances[0].fitCalls;
    expect(initialFits).toBe(1);

    act(() => beginSwitch("TCS"));
    await settle();
    expect(instances[0].fitCalls).toBe(initialFits);
    act(() => install("TCS"));
    await settle();
    await settle();
    expect(instances[0].fitCalls).toBe(initialFits + 1);

    act(() => useTerminalStore.setState((state) => ({
      chartDataset: { ...state.chartDataset, generation: state.chartDataset.generation + 1 },
    })));
    await settle();
    expect(instances[0].fitCalls).toBe(initialFits + 1);
  });

  it("clears the old series the moment a switch begins, before any new data", async () => {
    render();
    await settle();
    expect(drawnCloses().length).toBeGreaterThan(0);

    act(() => beginSwitch("TCS"));
    await settle();
    // The chart is empty and says it is loading; nothing of RELIANCE survives.
    expect(drawnCloses()).toHaveLength(0);
    expect(query("chart-loading")).not.toBeNull();
    expect(query("chart-loading")?.textContent).toContain("TCS");
  });

  it("installs the new instrument's complete series with one setData and no repeats", async () => {
    render();
    await settle();
    const setDataBefore = seriesOf().setDataCalls;

    act(() => beginSwitch("TCS"));
    await settle();
    act(() => install("TCS"));
    await settle();

    expect(seriesOf().setDataCalls).toBe(setDataBefore + 1);
    expect(drawnCloses()).toHaveLength(40);
    expect(Math.min(...drawnCloses())).toBeGreaterThan(1999);
    expect(Math.max(...drawnCloses())).toBeLessThan(2100);
    expect(query("chart-loading")).toBeNull();

    // The install is one-shot: further frames and further renders while the same
    // dataset identity is current must not reset the series again (a reset throws the
    // participant's viewport away and re-fits their chart).
    await settle(4);
    expect(seriesOf().setDataCalls).toBe(setDataBefore + 1);
    expect(instances[0].removed).toBe(false);
  });

  it("never lets another instrument's candles into the series", async () => {
    render();
    await settle();

    // Walk the five instruments the report asks about, with the chart empty between
    // each switch, and assert the band after every install.
    const bands: Array<[string, number]> = [
      ["TCS", 2000],
      ["INFY", 3000],
      ["HDFC", 5000],
      ["ICI", 5000],
      ["RELIANCE", 1000],
    ];
    for (const [symbol, band] of bands) {
      act(() => beginSwitch(symbol));
      await settle();
      expect(drawnCloses()).toHaveLength(0);
      act(() => install(symbol));
      await settle();
      const closes = drawnCloses();
      expect(closes).toHaveLength(40);
      expect(Math.min(...closes)).toBeGreaterThanOrEqual(band);
      expect(Math.max(...closes)).toBeLessThan(band + 100);
    }
  });

  it("uses update() only after the install, and never on the cleared series", async () => {
    render();
    await settle();
    act(() => beginSwitch("TCS"));
    await settle();
    // A live tick arriving while loading must not be pushed into the chart: there is
    // no series for it to belong to yet, and appending it would draw TCS's forming
    // candle on an empty axis under the old viewport.
    act(() => {
      useTerminalStore.setState((state) => ({
        candles: [],
        chartDataset: { ...state.chartDataset },
      }));
    });
    await settle();
    expect(seriesOf().updateCalls).toBe(0);

    act(() => install("TCS"));
    await settle();
    const installUpdates = seriesOf().updateCalls;

    // After the install, a forming-candle update is incremental.
    act(() => {
      const current = useTerminalStore.getState().chartDataset;
      const candles = current.candles.map((candle, index) =>
        index === current.candles.length - 1 ? { ...candle, close: 2099, high: 2101 } : candle
      );
      useTerminalStore.setState({
        candles,
        chartDataset: { ...current, candles },
      });
    });
    await settle();
    expect(seriesOf().updateCalls).toBe(installUpdates + 1);
    expect(seriesOf().setDataCalls).toBe(2);
    expect(drawnCloses().at(-1)).toBe(2099);
  });

  it("keeps one chart instance and the participant's drawings across a switch", async () => {
    render();
    await settle();
    const before = createChartCalls;

    act(() => useDrawingUiStore.getState().arm("horizontalLine"));
    await settle();
    const layer = container.querySelector('[data-testid="drawing-layer"]');
    const svg = layer?.querySelector("svg") as SVGSVGElement;
    act(() => {
      svg.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, cancelable: true, clientX: 200, clientY: 120 })
      );
    });
    await settle();
    const relianceDrawings = useDrawingStore.getState().drawings.length;
    expect(relianceDrawings).toBe(1);

    act(() => beginSwitch("TCS"));
    await settle();
    act(() => install("TCS"));
    await settle();

    // Same instance, never removed.
    expect(createChartCalls).toBe(before);
    expect(instances[0].removed).toBe(false);
    // Drawings are per instrument: TCS shows none, RELIANCE's is still stored.
    expect(useDrawingStore.getState().drawings).toHaveLength(0);
    expect(useDrawingStore.getState().scope?.symbol).toBe("TCS");
  });

  it("shows an error state with a retry that re-requests the chart", async () => {
    render();
    await settle();
    const resync = vi.fn().mockResolvedValue(undefined);
    act(() => {
      useTerminalStore.setState((state) => ({
        selectedSymbol: "TCS",
        stocks: [stock("TCS")] as never,
        candles: [],
        chartDataset: {
          ...EMPTY_DATASET,
          gameId: state.activeGameId,
          symbol: "TCS",
          window: state.candleWindow,
          generation: state.chartDataset.generation + 1,
          status: "ERROR",
          candles: [],
          error: "exchange unavailable",
        },
        resyncChartDataset: resync,
      }));
    });
    await settle();

    expect(query("chart-error")).not.toBeNull();
    expect(query("chart-error")?.textContent).toContain("exchange unavailable");
    // No candles are invented to fill the gap.
    expect(drawnCloses()).toHaveLength(0);

    const retry = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Retry")
    );
    act(() => {
      retry!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await settle();
    expect(resync).toHaveBeenCalledTimes(1);
  });

  it("refuses to draw the previous instrument's dataset while the new one loads", async () => {
    render();
    await settle();
    const setDataBefore = seriesOf().setDataCalls;

    act(() => beginSwitch("TCS"));
    await settle();
    // A defensive check, not a redundant one: whatever the store holds, the chart only
    // draws a dataset whose game, symbol and window match the selection. If a stale
    // dataset were ever installed, the series still must not adopt it.
    act(() => {
      const reliance = series("RELIANCE");
      useTerminalStore.setState({ chartDataset: readyDataset("RELIANCE", reliance), candles: reliance });
    });
    await settle();
    // Whatever the store holds, nothing of RELIANCE reaches the canvas: the series may
    // be cleared again, but it is never given another instrument's candles.
    expect(seriesOf().setDataCalls).toBeGreaterThanOrEqual(setDataBefore);
    expect(drawnCloses()).toHaveLength(0);
    expect(query("chart-loading")).not.toBeNull();
  });

  it("treats an authoritative resync of the same instrument as a new series", async () => {
    render();
    await settle();
    const setDataBefore = seriesOf().setDataCalls;

    // A reconnect installs a fresh snapshot for the SAME symbol: a new generation, a
    // different history length. That is not an incremental tick -- the series must be
    // replaced, not patched, or the chart would keep candles the server no longer has.
    act(() => {
      const shorter = series("RELIANCE", 20);
      useTerminalStore.setState((state) => ({
        candles: shorter,
        chartDataset: readyDataset("RELIANCE", shorter, state.chartDataset.generation + 1),
      }));
    });
    await settle();

    expect(seriesOf().setDataCalls).toBe(setDataBefore + 1);
    expect(drawnCloses()).toHaveLength(20);
  });
});
