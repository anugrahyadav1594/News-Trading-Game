/**
 * PART D: THE SAME INSTANT MUST HAVE THE SAME PRICE EVERYWHERE.
 *
 * These are BROWSER-LEVEL tests in the sense that matters: they render the real
 * component, read the real DOM, and assert on numbers a participant can see. They do
 * not reach into a mocked store to ask what the store thinks the price is.
 *
 * WHAT THEY PIN
 * -------------
 * 1. The chart header's "Live price" IS the official mark -- the same field the
 *    watchlist row and the account valuation are built from. Not "a number close to
 *    it", not "whatever `market_price` happened to hold": the mark, first.
 * 2. The chart's live overlay line is drawn at that same mark, and it is a SEPARATE
 *    series. The candles keep the dataset's own OHLC.
 * 3. Drawing the live price never rewrites a candle's close. A completed bar's
 *    open/high/low/close are byte-for-byte what the dataset said, and the candle
 *    invariants (`low <= min(open, close)`, `high >= max(open, close)`, `high >= low`)
 *    still hold for every bar on screen.
 * 4. The reference price is shown beside the live price and is a different number
 *    when the tape has impact, so the two are visibly distinguished rather than
 *    silently equal.
 * 5. LTP says NO TRADE when nothing has executed. It is never back-filled with the
 *    mark to make the header look consistent.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeSeries {
  kind: "OHLC" | "LINE";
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

interface ChartRecord {
  removed: boolean;
  series: FakeSeries[];
}

const instances: ChartRecord[] = [];

const asPrice = (value: unknown) => Number(value);

function makeSeries(kind: "OHLC" | "LINE"): FakeSeries {
  const series: FakeSeries = {
    kind,
    data: [],
    setDataCalls: 0,
    updateCalls: 0,
    setData: (data) => {
      series.setDataCalls += 1;
      series.data = (data as Array<Record<string, unknown>>).slice();
    },
    update: (bar) => {
      series.updateCalls += 1;
      const next = bar as Record<string, unknown>;
      const at = series.data.findIndex((row) => row.time === next.time);
      if (at >= 0) series.data[at] = next;
      else series.data.push(next);
    },
    applyOptions: () => undefined,
    createPriceLine: () => ({ applyOptions: () => undefined }),
    removePriceLine: () => undefined,
    priceToCoordinate: (price: number) => 320 - (asPrice(price) - 900) * 0.32,
    coordinateToPrice: (y: number) => 900 + (320 - y) / 0.32,
    priceFormatter: () => (price: number) => price.toFixed(2),
  };
  return series;
}

vi.mock("lightweight-charts", () => {
  const createChart = () => {
    const record: ChartRecord = { removed: false, series: [] };
    instances.push(record);
    const timeScale = {
      width: () => 800,
      height: () => 320,
      logicalToCoordinate: (logical: number) => Number(logical) * 100,
      coordinateToLogical: (x: number) => x / 100,
      timeToCoordinate: () => 0,
      coordinateToTime: () => 0,
      getVisibleLogicalRange: () => ({ from: 0, to: 8 }),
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
    const add = (kind: "OHLC" | "LINE") => {
      const series = makeSeries(kind);
      record.series.push(series);
      return series;
    };
    const chart = {
      timeScale: () => timeScale,
      addCandlestickSeries: () => add("OHLC"),
      addLineSeries: () => add("LINE"),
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

const GAME = "game-unified-1";
const SYMBOL = "RELIANCE";

/**
 * A tape with real impact: the historical reference is 1000.00 and the live,
 * tradable price is 1004.90. Two different numbers, which is what makes "are they
 * being confused?" a question worth asking.
 */
const HISTORICAL_REF = "1000.00";
const LIVE_MARK = "1004.90";

function candles(count = 12): CandleBar[] {
  let previous = 995;
  return Array.from({ length: count }, (_, i) => {
    const open = previous;
    const close = open + (i % 3 === 0 ? 3 : -2);
    const high = Math.max(open, close) + 1.5;
    const low = Math.min(open, close) - 1.5;
    previous = close;
    return {
      time: 946684800 + i * 10,
      open,
      high,
      low,
      close,
      volume: 500 + i,
      sequence_no: i + 1,
      candle_index: i,
      is_final: i < count - 1,
      formation_elapsed_sec: 4,
      event_markers: [],
    } as unknown as CandleBar;
  });
}

function readyDataset(bars: CandleBar[]): CandleDataset {
  return {
    ...EMPTY_DATASET,
    gameId: GAME,
    symbol: SYMBOL,
    window: "candles",
    generation: 1,
    status: "READY",
    candles: bars,
  };
}

function stockRow(overrides: Record<string, unknown> = {}) {
  return {
    symbol: SYMBOL,
    company_name: "Reliance Industries",
    sector: "ENERGY",
    has_trades: true,
    last_traded_price: "1004.90",
    // `market_price` and `official_mtm_price` are written from the same source, but
    // this test makes them disagree on purpose: if any component ever prefers
    // `market_price`, it will render 1003.00 and fail. The MARK is the authority.
    market_price: "1003.00",
    official_mtm_price: LIVE_MARK,
    reference_price: HISTORICAL_REF,
    fundamental_ref_price: HISTORICAL_REF,
    best_bid: "1004.85",
    best_ask: "1004.95",
    candle_interval_sec: 10,
    candle_open: "995",
    historical_record_count: 0,
    borrow_pool: { remaining_shares: 1000, total_pool_shares: 1000 },
    impact: { impact_pct: "0.49" },
    ...overrides,
  };
}

function seed(overrides: Record<string, unknown> = {}) {
  const bars = candles();
  useTerminalStore.setState({
    activeGameId: GAME,
    selectedSymbol: SYMBOL,
    candleWindow: "candles",
    candles: bars,
    chartDataset: readyDataset(bars),
    stocks: [stockRow(overrides)] as never,
    portfolio: { game_participant_id: "participant-1" } as never,
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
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

/** The chart's series, by the role the component gave them. */
const ohlcSeries = () => instances[0].series.find((s) => s.kind === "OHLC")!;
const liveSeries = () => instances[0].series.find((s) => s.kind === "LINE")!;

/**
 * The header readout, read the way a participant reads it: find the label, take the
 * text beside it. `container.textContent` alone cannot tell "1004.90" under "Historical
 * ref" from "1004.90" under "Live price".
 */
function readout(label: string): string {
  const blocks = Array.from(container.querySelectorAll("div"));
  for (const block of blocks) {
    const heading = block.querySelector(":scope > div:first-child");
    if (heading && heading.textContent?.trim().toLowerCase() === label.toLowerCase()) {
      const value = block.querySelector(":scope > div:nth-child(2)");
      if (value) return (value.textContent ?? "").replace(/\s+/g, " ").trim();
    }
  }
  return "";
}

/** The number part of a readout like "1,004.90 +0.494% flow". */
function numberIn(text: string): number {
  const match = text.replace(/,/g, "").match(/-?\d+(\.\d+)?/);
  return match ? Number(match[0]) : NaN;
}

describe("one instant, one price", () => {
  it("shows the official mark as the live price, not the display field", async () => {
    render();
    await settle();

    const live = numberIn(readout("Live price"));
    expect(live).toBeCloseTo(Number(LIVE_MARK), 6);
    // The store deliberately holds a different `market_price`. If the component ever
    // reads that first, this is the assertion that catches it.
    expect(live).not.toBeCloseTo(Number("1003.00"), 6);
  });

  it("draws the live overlay at the mark, as a series of its own", async () => {
    render();
    await settle();

    const live = liveSeries();
    expect(live).toBeDefined();
    expect(live.data.length).toBeGreaterThan(0);
    const last = live.data[live.data.length - 1];
    expect(asPrice(last.value)).toBeCloseTo(Number(LIVE_MARK), 6);
  });

  it("keeps the historical reference visible and distinct from the live price", async () => {
    render();
    await settle();

    const reference = numberIn(readout("Historical ref"));
    expect(reference).toBeCloseTo(Number(HISTORICAL_REF), 6);
    // The whole point: these are two numbers, and the UI shows both.
    expect(reference).not.toBeCloseTo(Number(LIVE_MARK), 6);
    expect(container.textContent).toContain("Historical OHLC");
    expect(container.textContent).toContain("Live (tradable)");
  });

  it("never rewrites a candle's close with the live price", async () => {
    render();
    await settle();

    const drawn = ohlcSeries().data;
    const source = candles();
    expect(drawn).toHaveLength(source.length);

    drawn.forEach((bar, index) => {
      expect(bar.open).toBeCloseTo(source[index].open, 6);
      expect(bar.high).toBeCloseTo(source[index].high, 6);
      expect(bar.low).toBeCloseTo(source[index].low, 6);
      expect(bar.close).toBeCloseTo(source[index].close, 6);
    });

    // And specifically: no candle close has been replaced by the live mark.
    const closes = drawn.map((bar) => asPrice(bar.close));
    expect(closes).not.toContain(Number(LIVE_MARK));
  });

  it("preserves the candle invariants on every bar it draws", async () => {
    render();
    await settle();

    for (const bar of ohlcSeries().data) {
      const open = asPrice(bar.open);
      const high = asPrice(bar.high);
      const low = asPrice(bar.low);
      const close = asPrice(bar.close);
      expect(low).toBeLessThanOrEqual(Math.min(open, close));
      expect(high).toBeGreaterThanOrEqual(Math.max(open, close));
      expect(high).toBeGreaterThanOrEqual(low);
    }
  });

  it("reports NO TRADE for LTP when nothing has executed", async () => {
    seed({ has_trades: false, last_traded_price: null });
    render();
    await settle();

    expect(readout("LTP")).toContain("NO TRADE");
    // The mark must NOT be substituted into the LTP slot to make the header look
    // consistent. That would be a fabricated last-traded price.
    expect(numberIn(readout("LTP"))).toBeNaN();
    // The live price is still shown -- it is a quote, and a quote exists.
    expect(numberIn(readout("Live price"))).toBeCloseTo(Number(LIVE_MARK), 6);
  });

  it("shows a real LTP when a trade has printed, separate from the mark", async () => {
    seed({ has_trades: true, last_traded_price: "1004.10" });
    render();
    await settle();

    expect(numberIn(readout("LTP"))).toBeCloseTo(1004.1, 6);
    expect(numberIn(readout("LTP"))).not.toBeCloseTo(Number(LIVE_MARK), 6);
    expect(numberIn(readout("Live price"))).toBeCloseTo(Number(LIVE_MARK), 6);
  });

  it("follows the mark when a later quote revision moves it", async () => {
    render();
    await settle();
    expect(numberIn(readout("Live price"))).toBeCloseTo(Number(LIVE_MARK), 6);

    // The next quote revision for the same instrument.
    act(() => {
      useTerminalStore.setState({ stocks: [stockRow({ official_mtm_price: "1012.35" })] as never });
    });
    await settle();

    expect(numberIn(readout("Live price"))).toBeCloseTo(1012.35, 6);
    // The overlay followed too, rather than staying at the old mark.
    const live = liveSeries();
    expect(asPrice(live.data[live.data.length - 1].value)).toBeCloseTo(1012.35, 6);
    // ...and the candles still did not move.
    const drawn = ohlcSeries().data;
    expect(asPrice(drawn[drawn.length - 1].close)).toBeCloseTo(candles()[candles().length - 1].close, 6);
  });
});
