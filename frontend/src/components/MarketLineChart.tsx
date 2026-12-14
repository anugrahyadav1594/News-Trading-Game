"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  datasetMatches,
  renderableCandles,
  type CandleDataset,
} from "@/lib/chartDataset";
import { ColorType, CrosshairMode, type IChartApi, type IPriceLine, type ISeriesApi,
  type CandlestickData, type Time, type UTCTimestamp, createChart } from "lightweight-charts";
import { candleRecordLabel, formatPrice, formatQty, formatSignedPct, toNum } from "@/lib/format";
import { useStableStocks } from "@/lib/selectors";
import { useTerminalStore } from "@/store/terminalStore";
import {
  DEFAULT_RIGHT_OFFSET_BARS,
  advanceForAppendedBars,
  reduceViewport,
  rightEdgeOf,
  type LogicalRange,
  type ViewportState,
} from "@/lib/chartViewport";
import type { CandleBar, CandleWindow } from "@/types/exchange";
import { useDrawingSurface } from "@/components/chart/drawings/DrawingSurface";
import { MOBILE_CHART_TOUCH_ACTION } from "@/lib/chartTouch";
import { useIndicatorCharts } from "@/components/chart/indicators/useIndicatorCharts";
import { useIndicatorStore } from "@/store/indicatorStore";
import type { OhlcvBar } from "@/lib/indicators/types";

interface Props {
  height?: number;
  /**
   * Height of each LOWER INDICATOR PANE, in px. Omitted on the desktop, which keeps the
   * existing 110 px; the phone layout passes a taller value because there the page scrolls
   * instead of a fixed column having to fit.
   *
   * It is a prop rather than a breakpoint inside the chart for the same reason the drawing
   * overlay is: the chart is shared by both layouts and must not consult the viewport itself,
   * so nothing about the desktop rendering depends on a media query.
   */
  paneHeight?: number;
  /**
   * Let a vertical finger drag scroll the PAGE instead of panning the chart's price scale.
   *
   * False on the desktop (a mouse drag pans nothing vertically there anyway) and TRUE on the
   * phone, where a chart plus three 132 px indicator panes is far taller than the screen. With
   * the library's default (`vertTouchDrag: true`) every vertical swipe that began on a chart
   * panned the price axis and the page never moved, so the panes below the fold were
   * unreachable — the "can't scroll through the indicator panes" report.
   *
   * Passed as a prop for the same reason as `paneHeight`: the chart must not consult the
   * viewport, so the desktop path is decided by the caller and stays exactly as it was.
   */
  mobileTouchScroll?: boolean;
}

/**
 * Chart coordinate origin. Candle times are synthetic "record ordinals"
 * (10 s apart), never calendar timestamps, because the workbook's Date column is
 * a source sequence label rather than a real date.
 */


function candleWindowLabel(window: CandleWindow): string {
  return WINDOWS.find((entry) => entry.id === window)?.label ?? String(window);
}

const WINDOWS: Array<{ id: CandleWindow; label: string }> = [
  { id: "candles", label: "10s CANDLES" },
  { id: "1m", label: "LAST 6" },
  { id: "5m", label: "LAST 30" },
  { id: "session", label: "FULL SESSION" },
];

const recordLabel = candleRecordLabel;

export function MarketLineChart({ height = 320, paneHeight, mobileTouchScroll = false }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  /**
   * Last-traded-price overlay line.
   *
   * REMOVED for now (temporary product decision): the LTP and LIVE lines drew straight
   * across the price action — a dashed orange line at the last trade and a solid cyan line
   * at the simulated price, plus two axis labels — and a participant reading the candles
   * had to look past two horizontal bands to do it. The numbers are still in the header
   * (``LAST TRADED`` and ``MARKET``), which is where a readout belongs.
   *
   * Nothing was deleted from the engine: `stock.last_traded_price` and `stock.live_price`
   * still arrive on every tick and the header still shows them. Restoring the lines is the
   * block marked "PRICE LINES" further down plus the two refs below.
   */
  const ltpLineRef = useRef<IPriceLine | null>(null);
  const liveLineRef = useRef<IPriceLine | null>(null);
  /** The live tradable price, drawn as a line over the historical candles. */
  const liveSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const loadedSymbolRef = useRef<string>("");
  /** Which candle window the series currently holds (a change is a fresh fit). */
  const loadedWindowRef = useRef<string>("");
  /**
   * Identity of the dataset the series currently holds.
   *
   * `loadedSymbolRef` records the symbol whose data was last pushed; these record
   * *which request and which game* that data came from. Together they are what stops
   * a late response, or another game's snapshot, from being drawn as the active one.
   */
  const loadedGenerationRef = useRef<number>(-1);
  const loadedGameRef = useRef<string | null>(null);
  const lastTimeRef = useRef<number | null>(null);
  /**
   * Viewport ownership.
   *
   * `viewportRef` is the authoritative state (kept in a ref so range callbacks and
   * effects always read the latest value without re-subscribing); `viewMode` is a
   * mirror that only exists to re-render the LIVE/PAUSED badge and the RETURN TO
   * LIVE control. `applyingRangeRef` marks the ranges *we* set, so our own
   * programmatic moves are never mistaken for the participant panning.
   */
  const viewportRef = useRef<ViewportState>({ range: null, following: true });
  const applyingRangeRef = useRef(false);
  const applyTimerRef = useRef<number | null>(null);
  /** How many bars are currently in the series (drives the live-edge index). */
  const loadedLengthRef = useRef(0);

  /**
   * Drawing tools.
   *
   * A render-visible handle on the chart instance.
   *
   * `chartRef` is a ref, so setting it does not re-render — the overlay would mount with
   * `null` and never learn the chart exists. Publishing the pair to state once, from
   * inside the existing init effect, gives the overlay a value to consume without adding
   * anything to that effect's dependency list: the effect still runs only on `[height]`.
   *
   * That dependency list is the whole contract. `useDrawingSurface` is called from the
   * component body and the overlay is rendered as a sibling of the canvas, so opening the
   * panel, arming a tool or dragging an anchor cannot re-create the Lightweight Charts
   * instance, reset the candle series, or restart the forming candle.
   */
  const [chartHandle, setChartHandle] = useState<{
    chart: IChartApi;
    series: ISeriesApi<"Candlestick">;
  } | null>(null);

  const drawingSurface = useDrawingSurface({
    chart: chartHandle?.chart ?? null,
    series: chartHandle?.series ?? null,
    height,
    mobileTouchScroll,
  });

  const selectedSymbol = useTerminalStore((s) => s.selectedSymbol);
  const stocks = useStableStocks();
  /**
   * The identified dataset, not a bare array.
   *
   * Rendering reads `chartDataset` because the array alone cannot say *what* it is:
   * the bug this guards against was the previous instrument's history being drawn
   * under the new instrument's name, which is invisible to an array of candles.
   */
  const chartDataset = useTerminalStore((s) => s.chartDataset);
  const activeGameId = useTerminalStore((s) => s.activeGameId);
  const resyncChartDataset = useTerminalStore((s) => s.resyncChartDataset);
  const candleWindow = useTerminalStore((s) => s.candleWindow);

  /**
   * What may be drawn right now: the dataset's candles only when the dataset belongs
   * to the active game, symbol and window. Anything else renders as an empty series,
   * so a stale dataset can never be mistaken for the current instrument.
   */
  const points = useMemo(
    () =>
      renderableCandles(chartDataset, {
        gameId: activeGameId,
        symbol: selectedSymbol,
        window: candleWindow,
      }),
    [chartDataset, activeGameId, selectedSymbol, candleWindow]
  );
  const setCandleWindow = useTerminalStore((s) => s.setCandleWindow);

  const stock = stocks.find((s) => s.symbol === selectedSymbol);

  /**
   * THE ONE NUMBER EVERY PANEL SHOWS AS "the price right now".
   *
   * `official_mtm_price` is the official mark the worker publishes -- the same field
   * the watchlist row and the account valuation use. `market_price` is the fallback
   * for an older snapshot; it is written from the same source, so it cannot disagree
   * in practice, but the order is stated rather than left implicit: the mark is the
   * authority, the display field is the fallback, never the other way round.
   *
   * This is what the live overlay line is drawn at. It is deliberately NOT a candle
   * close: the candles are the historical record and their close belongs to the
   * dataset, so overlaying the live price by rewriting a close would corrupt the bar.
   */
  const livePriceNow = toNum(stock?.official_mtm_price ?? stock?.market_price, 0);

  const sorted = useMemo(
    () =>
      [...points]
        .filter((p) => Number.isFinite(p.time) && [p.open, p.high, p.low, p.close].every(Number.isFinite))
        .sort((a, b) => a.time - b.time)
        .filter((p, index, arr) => index === 0 || p.time > arr[index - 1].time),
    [points]
  );

  /*
   * INDICATORS ARE COMPUTED FROM THIS EXACT ARRAY.
   *
   * `indicatorBars` is derived from the same `sorted` candles the candlestick series is
   * drawn from — same instrument, same window, same de-duplication, same order. That is
   * the requirement stated in one line of code rather than argued in a comment: there is
   * no second fetch and no second filter, so an indicator cannot be computed from a
   * different instrument or a stale session than the candles on screen.
   *
   * `isPreSession` carries the replay's own session boundary through to VWAP's reset.
   */
  const indicatorBars: OhlcvBar[] = useMemo(
    () =>
      sorted.map((bar) => ({
        time: bar.time,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: Number.isFinite(bar.volume) ? bar.volume : 0,
        isFinal: bar.is_final,
        isPreSession: bar.is_pre_session,
      })),
    [sorted],
  );

  const indicatorInstances = useIndicatorStore((s) => s.instances);

  /*
   * Volume Profile's "visible range" mode.
   *
   * The profile is scoped to the candles inside the chart's CURRENT visible logical range,
   * and recomputed when that range changes — which is what the brief asks for. The range is
   * read from the viewport state the chart already maintains, so no extra subscription is
   * needed on the lattice of chart events.
   */
  const [visibleRange, setVisibleRange] = useState<{ from: number; to: number } | null>(null);
  useEffect(() => {
    const chart = chartHandle?.chart;
    if (!chart) return;
    const timeScale = chart.timeScale();
    const onRange = (range: { from: number; to: number } | null) => {
      setVisibleRange(range ? { from: range.from, to: range.to } : null);
    };
    timeScale.subscribeVisibleLogicalRangeChange(onRange);
    const current = timeScale.getVisibleLogicalRange();
    if (current) setVisibleRange({ from: current.from, to: current.to });
    return () => timeScale.unsubscribeVisibleLogicalRangeChange(onRange);
  }, [chartHandle?.chart]);

  const profileBars: OhlcvBar[] = useMemo(() => {
    if (!visibleRange || indicatorBars.length === 0) return indicatorBars;
    // The time scale is a candle-index axis: logical index i is indicatorBars[i].
    const from = Math.max(0, Math.floor(visibleRange.from));
    const to = Math.min(indicatorBars.length - 1, Math.ceil(visibleRange.to));
    if (to < from) return indicatorBars;
    return indicatorBars.slice(from, to + 1);
  }, [indicatorBars, visibleRange]);

  const [chartWidth, setChartWidth] = useState(0);
  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    setChartWidth(node.clientWidth);
    const observer = new ResizeObserver(() => setChartWidth(node.clientWidth));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // Only "visible range" profiles follow the viewport; "session" profiles use everything.
  const indicatorProfileBars = useMemo(
    () =>
      indicatorInstances.some((instance) => instance.kind === "VOLUME_PROFILE" && instance.config.mode === "session")
        ? indicatorBars
        : profileBars,
    [indicatorInstances, indicatorBars, profileBars],
  );

  const { registerPane } = useIndicatorCharts({
    chart: chartHandle?.chart ?? null,
    series: chartHandle?.series ?? null,
    instances: indicatorInstances,
    bars: indicatorBars,
    profileBars: indicatorProfileBars,
    width: chartWidth,
    // `undefined` falls back to `PANE_HEIGHT` inside the hook, so the desktop value is
    // decided in exactly one place.
    paneHeight,
  });

  const datasetIsCurrent = datasetMatches(chartDataset, {
    gameId: activeGameId,
    symbol: selectedSymbol,
    window: candleWindow,
  });
  const loadStatus: CandleDataset["status"] = datasetIsCurrent ? chartDataset.status : "LOADING";

  const latest: CandleBar | undefined = sorted[sorted.length - 1];
  const historicalCount = stock?.historical_record_count
    ?? latest?.historical_record_count
    ?? sorted.filter((candle) => candle.is_pre_session).length;
  const liveCandles = sorted.filter((candle) => !candle.is_pre_session);

  // ---------------------------------------------------------------- chart init
  useEffect(() => {
    if (!containerRef.current) return;
    const chart = createChart(containerRef.current, {
      width: containerRef.current.clientWidth,
      height,
      layout: {
        background: { type: ColorType.Solid, color: "#0B0F17" },
        textColor: "#8A99B0",
        fontFamily: "JetBrains Mono, monospace",
        fontSize: 11,
      },
      grid: { vertLines: { color: "#151D2B" }, horzLines: { color: "#151D2B" } },
      crosshair: { mode: CrosshairMode.Normal },
      // Vertical insets only. The price *axis* gutter is created by the time-scale
      // `rightOffset` below: it reserves bars of empty space at the right edge so
      // the newest candle, its price label and the LTP/LIVE lines never sit on top
      // of each other.
      rightPriceScale: { borderColor: "#1C2536", scaleMargins: { top: 0.12, bottom: 0.12 } },
      timeScale: {
        borderColor: "#1C2536",
        timeVisible: false,
        secondsVisible: false,
        // THE auto-scroll fix, at the library level: the chart no longer shifts
        // itself when a bar is appended. Only our viewport state may move the
        // visible range, and it refuses while the participant is inspecting
        // history. (`scrollToRealTime()` is also gone from the data effect.)
        shiftVisibleRangeOnNewBar: false,
        rightOffset: DEFAULT_RIGHT_OFFSET_BARS,
        // Keep the range the participant chose when the container resizes.
        lockVisibleTimeRangeOnResize: true,
        fixLeftEdge: false,
        fixRightEdge: false,
        tickMarkFormatter: (time: Time) =>
          candleRecordLabel(typeof time === "number" ? time : 0),
      },
      localization: {
        timeFormatter: (time: Time) =>
          candleRecordLabel(typeof time === "number" ? time : 0),
      },
      /*
        TOUCH: horizontal gestures stay the chart's, vertical ones belong to the page.

        A chart on a phone is taller than the viewport once indicator panes are under it, and
        the library's default takes BOTH axes of a touch drag (`vertTouchDrag: true`). The
        result looked like a frozen page: swiping up over the candles panned the price scale
        (which is pinned anyway) and the panes below the fold could not be reached.

        `horzTouchDrag` stays on so panning through history still works with a finger, pinch
        zoom is untouched, and the desktop branch is the library default — this block only
        changes anything when the caller asks for it.
      */
      ...(mobileTouchScroll
        ? {
            handleScroll: {
              mouseWheel: true,
              pressedMouseMove: true,
              horzTouchDrag: true,
              vertTouchDrag: false,
            },
            kineticScroll: { mouse: false, touch: true },
          }
        : {}),
    });
    const series = chart.addCandlestickSeries({
      upColor: "#22C55E",
      downColor: "#EF4444",
      borderUpColor: "#22C55E",
      borderDownColor: "#EF4444",
      wickUpColor: "#22C55E",
      wickDownColor: "#EF4444",
      priceLineVisible: false,
      lastValueVisible: true,
      title: "Simulated OHLC",
    });
    // THE LIVE PRICE, AS ITS OWN SERIES.
    //
    // The candles must stay the historical record: a completed bar is immutable and
    // a forming bar is a deterministic projection of the source record. So the live
    // tradable price is NOT drawn by moving a candle's close -- that would rewrite
    // open/high/low around it and break `low <= min(open, close)` on the left-hand
    // wicks. It is drawn as a separate line on top of the same time axis, in its own
    // colour, with its own scale label, so a participant can see the two numbers at
    // once and tell them apart without having to trust a caption.
    const liveSeries = chart.addLineSeries({
      color: "#38BDF8",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      crosshairMarkerVisible: false,
      title: "Live (tradable)",
    });
    liveSeriesRef.current = liveSeries;
    chartRef.current = chart;
    candleSeriesRef.current = series;
    setChartHandle({ chart, series });
    const observer = new ResizeObserver(() => {
      if (containerRef.current && chartRef.current) {
        const width = containerRef.current.clientWidth;
        const timeScale = chartRef.current.timeScale();
        /*
         * Preserve the visible range across a width change.
         *
         * The chart sets `lockVisibleTimeRangeOnResize: true`, which keeps *bar spacing*
         * and therefore shows more bars when the panel takes 320 px away — the candles
         * appear to slide. The participant asked for a panel, not for the chart to move.
         * So: remember the logical range before applying the width, and put it back after,
         * which keeps the same bars in view at a slightly tighter zoom.
         *
         * `applyingRangeRef` marks this as our own move, so the range-change handler does
         * not read it as the participant panning into history and flip the badge to PAUSED.
         */
        const previous = timeScale.getVisibleLogicalRange();
        chartRef.current.applyOptions({ width });
        if (previous && width > 0) {
          applyingRangeRef.current = true;
          timeScale.setVisibleLogicalRange(previous);
          // Clear on the next frame: the library dispatches its range callback
          // synchronously from the call above, but a deferred one must not be mistaken
          // for a pan either.
          window.requestAnimationFrame(() => {
            applyingRangeRef.current = false;
          });
        }
      }
    });
    observer.observe(containerRef.current);
    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      setChartHandle(null);
      ltpLineRef.current = null;
      liveLineRef.current = null;
      liveSeriesRef.current = null;
      loadedSymbolRef.current = "";
      loadedWindowRef.current = "";
      loadedGenerationRef.current = -1;
      loadedGameRef.current = null;
      lastTimeRef.current = null;
    };
  }, [height]);

  /**
   * Apply a range to the chart, marked as our own move.
   *
   * The flag exists so the range subscription below does not mistake our arithmetic for
   * the participant dragging. It is cleared on the next macrotask, which is when the
   * library reports the range it accepted.
   */
  const applyRange = useCallback((range: LogicalRange) => {
    const chart = chartRef.current;
    if (!chart) return;
    applyingRangeRef.current = true;
    if (applyTimerRef.current !== null) window.clearTimeout(applyTimerRef.current);
    applyTimerRef.current = window.setTimeout(() => {
      applyingRangeRef.current = false;
      applyTimerRef.current = null;
    }, 0);
    chart.timeScale().setVisibleLogicalRange(range);
  }, []);

  /**
   * Reserve right-hand space so a forming candle can reach the edge of the pane.
   *
   * `rightOffset` is how much empty space the time scale keeps past the newest bar. The
   * chart is created with 4, and a 90-bar window would therefore leave the newest candle
   * ~86 bars from the right edge — i.e. nowhere near it, which is why a forming candle used
   * to be invisible unless the chart scrolled.
   *
   * Reserving ~60% of the visible width fixes that without moving anything: changing
   * `rightOffset` changes how much empty space exists to the right of the data, it does not
   * write a visible range. No candle can be displaced by it.
   *
   * The target is always computed from the chart's own configured default, never from the
   * current value, so this is idempotent and it adapts to the window: switching to
   * `LAST 6` (6 visible bars) asks for `max(4, 4) = 4` and the oversized gutter goes away by
   * itself. That is why there is no matching "release" call — there is nothing to unwind.
   */
  const reserveFormingSpace = useCallback((visibleBars: number) => {
    const chart = chartRef.current;
    if (!chart) return;
    const timeScale = chart.timeScale();
    const target = Math.max(DEFAULT_RIGHT_OFFSET_BARS, Math.round(visibleBars * 0.6));
    if (timeScale.options().rightOffset === target) return;
    timeScale.applyOptions({ rightOffset: target });
  }, []);

  /**
   * Follow the tape by one bar.
   *
   * Called only when a candle is appended *and* the participant is watching the right edge.
   * It slides the frozen window by exactly one bar, so the newest candle enters the reserved
   * space and every other candle keeps its pixel position and the zoom is untouched. The
   * width is taken from what is on screen, never reset to `DEFAULT_VISIBLE_BARS`.
   */
  const followAppendedBars = useCallback(
    (appendedBars: number) => {
      const chart = chartRef.current;
      if (!chart || appendedBars <= 0) return;
      const current = chart.timeScale().getVisibleLogicalRange();
      if (!current) return;
      const range = { from: current.from, to: current.to };
      const next = advanceForAppendedBars(range, appendedBars);
      viewportRef.current = { range: next, following: true };
      applyRange(next);
    },
    [applyRange],
  );

  /**
   * Fit the whole series once, on a fresh series.
   *
   * This is the only time the chart places itself, and it is a deliberate "you are looking
   * at a new instrument" fit. From then on the viewport belongs to the participant: no
   * candle, no tick and no reconnect will move it.
   */
  const fitSeries = useCallback(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const current = chart.timeScale().getVisibleLogicalRange();
    if (!current) return;
    viewportRef.current = { range: { from: current.from, to: current.to }, following: true };
  }, []);

  /**
   * Read the participant's viewport intent.
   *
   * A listener, not a controller: it records where the participant is looking and whether
   * that is the newest candle. It never moves the chart, which is why panning, zooming and
   * scrolling are now entirely local and cannot be fought by the data effect.
   */
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return undefined;
    const timeScale = chart.timeScale();
    const onRange = (range: LogicalRange | null) => {
      if (!range || applyingRangeRef.current) return;
      const before = viewportRef.current;
      const next = reduceViewport(
        before,
        { type: "RANGE_CHANGED", range },
        { rightEdge: rightEdgeOf(range) },
      );
      if (next === before) return;
      viewportRef.current = next;
    };
    timeScale.subscribeVisibleLogicalRangeChange(onRange);
    return () => {
      timeScale.unsubscribeVisibleLogicalRangeChange(onRange);
      if (applyTimerRef.current !== null) {
        window.clearTimeout(applyTimerRef.current);
        applyTimerRef.current = null;
      }
    };
  }, []);

  // ------------------------------------------------- incremental chart updates
  useEffect(() => {
    const series = candleSeriesRef.current;
    if (!series) return;

    const visible =
      candleWindow === "1m" ? sorted.slice(-6)
      : candleWindow === "5m" ? sorted.slice(-30)
      : sorted;
    const data = visible.map((p) => ({
      time: p.time as UTCTimestamp,
      open: p.open,
      high: p.high,
      low: p.low,
      close: p.close,
    } satisfies CandlestickData<UTCTimestamp>));

    const symbolChanged = loadedSymbolRef.current !== selectedSymbol;
    const windowChanged = loadedWindowRef.current !== candleWindow;

    // ---------------------------------------------------------------- identity
    //
    // The series may only be reset to a dataset that belongs to the instrument on
    // screen. `loadedSymbolRef` alone was not enough: it says which symbol was last
    // *named*, not which dataset is loaded, so after a switch the effect happily
    // pushed the previous instrument's array under the new name. `datasetIsCurrent`
    // is the real gate: the dataset's game, symbol and window must all match, and it
    // must be loaded.
    const datasetChanged =
      loadedGenerationRef.current !== chartDataset.generation ||
      loadedGameRef.current !== chartDataset.gameId;

    if (!datasetIsCurrent) {
      // Nothing valid to draw. Clear the series immediately rather than leaving the
      // previous instrument's candles behind, and mark the series unloaded so the
      // next valid dataset performs a clean `setData` + one fit. An empty loading
      // state is NEVER treated as "already loaded".
      if (loadedSymbolRef.current !== "" || series.data.length > 0) {
        try {
          series.setData([]);
        } catch {
          // A fake or a disposed series may reject an empty reset; the identity
          // refs below are what actually prevent the stale draw.
        }
      }
      loadedSymbolRef.current = "";
      loadedWindowRef.current = "";
      loadedGenerationRef.current = -1;
      loadedGameRef.current = null;
      lastTimeRef.current = null;
      loadedLengthRef.current = 0;
      // Keep the price-line bookkeeping consistent for the re-enable path.
      if (ltpLineRef.current) {
        series.removePriceLine(ltpLineRef.current);
        ltpLineRef.current = null;
      }
      if (liveLineRef.current) {
        series.removePriceLine(liveLineRef.current);
        liveLineRef.current = null;
      }
      return;
    }

    if (symbolChanged || windowChanged || datasetChanged || loadedSymbolRef.current === "") {
      // A different instrument (or a different window, or a new authoritative
      // snapshot) is a genuinely new series: a clean `setData`, then ONE fit. After
      // this the viewport is the participant's.
      series.setData(data);
      // The overlay belongs to the instrument on screen. Clearing it here -- in the
      // same branch that replaces the candles -- means a line from the previous
      // symbol can never be left hanging over a new instrument's history.
      liveSeriesRef.current?.setData([]);
      liveSeriesRef.current?.update({
        time: (visible.length ? visible[visible.length - 1].time : 0) as UTCTimestamp,
        value: livePriceNow,
      });
      loadedSymbolRef.current = selectedSymbol;
      loadedWindowRef.current = candleWindow;
      loadedGenerationRef.current = chartDataset.generation;
      loadedGameRef.current = chartDataset.gameId;
      lastTimeRef.current = visible.length ? visible[visible.length - 1].time : null;
      loadedLengthRef.current = visible.length;
      viewportRef.current = reduceViewport(
        viewportRef.current,
        { type: symbolChanged ? "SERIES_RESET" : "WINDOW_CHANGED" },
        { rightEdge: 0 },
      );
      // Let the library lay the new series out (it schedules a fit for fresh data), then
      // capture whatever it chose so nothing re-fits it later.
      requestAnimationFrame(() => {
        fitSeries();
        const current = chartRef.current?.timeScale().getVisibleLogicalRange();
        if (current) reserveFormingSpace(Math.max(1, current.to - current.from));
      });
    } else if (visible.length) {
      const previousLast = lastTimeRef.current;
      const previousLength = loadedLengthRef.current;
      // Only the forming candle (or the newly opened one) can change between
      // ticks, so a single `update` call is sufficient — no full redraw.
      const tail = visible.filter((point) => previousLast === null || point.time >= previousLast);
      for (const point of tail) {
        series.update({
          time: point.time as UTCTimestamp,
          open: point.open,
          high: point.high,
          low: point.low,
          close: point.close,
        });
      }
      // Keep the live overlay pinned to the newest bar. Same `update` discipline as
      // the candles: one point, not a redraw, so the two stay in step frame by frame.
      if (visible.length) {
        liveSeriesRef.current?.update({
          time: visible[visible.length - 1].time as UTCTimestamp,
          value: livePriceNow,
        });
      }
      lastTimeRef.current = visible[visible.length - 1].time;
      loadedLengthRef.current = visible.length;

      // ---------------------------------------------------------- viewport
      //
      // THIS IS THE WHOLE FIX. There is no rebuild, no re-anchor and no "scroll to live":
      //
      //   * a bar was appended while the participant is at the right edge
      //       -> slide the window by exactly one bar (same width, same zoom)
      //   * a bar was appended while they are inspecting history, or no bar was appended
      //       -> do nothing at all
      //
      // Nothing here reads `dataLength` to construct a range, which is what used to make
      // the picture jump on every candle.
      const appendedBars = visible.length - previousLength;
      if (appendedBars > 0 && viewportRef.current.following) {
        followAppendedBars(appendedBars);
      }
    }

    // PRICE LINES: disabled for now (see the note on `ltpLineRef`). The LTP line and the
    // simulated LIVE line drew across the candles and their two axis labels overlapped the
    // price scale. `stock.last_traded_price` / `stock.live_price` still flow into the header
    // readouts below, and nothing was removed from the market engine — re-enabling is
    // restoring the two `createPriceLine` blocks that used to live here.
    if (ltpLineRef.current) {
      series.removePriceLine(ltpLineRef.current);
      ltpLineRef.current = null;
    }
    if (liveLineRef.current) {
      series.removePriceLine(liveLineRef.current);
      liveLineRef.current = null;
    }
  }, [
    sorted,
    selectedSymbol,
    candleWindow,
    chartDataset,
    datasetIsCurrent,
    // ``official_mtm_price`` FIRST: it is what the overlay is drawn at and what the
    // header reads out. It was missing from this list, so a revision that moved only
    // the mark -- the common case, since the candles do not change between fills --
    // left the live line and the readout on the previous price until something else
    // happened to re-run the effect.
    livePriceNow,
    stock?.last_traded_price,
    stock?.has_trades,
    stock?.live_price,
    stock?.market_price,
    stock?.reference_price,
  ]);

  // ------------------------------------------------------------------ readouts
  // The header's live readout IS the official mark -- the same field the watchlist
  // row and the account valuation are built from, so the three cannot drift apart by
  // construction rather than by coincidence.
  const marketPrice = livePriceNow;
  // Two numbers, never merged: what the dataset says, and what the tape says.
  //
  // `reference_price` is the historical record's close for this position on the tape
  // (reference plus nothing). The fallback chain ends at the source-of-truth
  // `source_final_ohlc.close` and only then at the live price, because a chart with no
  // reference of its own has nothing historical to compare against -- showing the live
  // number in the "Historical ref" slot would be worse than showing the live number
  // twice, and it is labelled either way.
  const referencePrice = toNum(
    stock?.reference_price ??
      latest?.source_final_ohlc?.close ??
      stock?.market_price,
    marketPrice,
  );
  const lowerPanes = useMemo(
    () =>
      indicatorInstances.filter(
        (instance) =>
          instance.visible &&
          (instance.kind === "VOLUME" ||
            instance.kind === "RSI" ||
            instance.kind === "ADX" ||
            instance.kind === "DMI" ||
            instance.kind === "ATR"),
      ),
    [indicatorInstances],
  );

  const impactPct = toNum(stock?.impact?.impact_pct, 0);
  const replayState = stock?.replay?.state ?? null;
  const candleOpen = toNum(stock?.candle_open ?? latest?.source_final_ohlc?.open, 0);
  const changePct = candleOpen > 0 ? ((marketPrice - candleOpen) / candleOpen) * 100 : 0;
  const poolRemaining = stock?.borrow_pool?.remaining_shares ?? 0;
  const poolTotal = stock?.borrow_pool?.total_pool_shares ?? 1;
  const forming = latest && !latest.is_final ? latest : undefined;
  const formationSec = forming?.formation_elapsed_sec ?? 0;
  const intervalSec = stock?.candle_interval_sec ?? 10;
  const sourceTarget = forming?.source_final_ohlc;
  const inProgressPct = forming
    ? Math.min(100, Math.max(0, (formationSec / intervalSec) * 100))
    : 100;

  return (
    <div className="relative bg-terminal-panel border border-terminal-border rounded flex flex-col overflow-hidden">
      {drawingSurface.toolbar}
      {drawingSurface.selectionBar}
      <div className="px-3 py-2 border-b border-terminal-border flex flex-wrap items-center justify-between gap-3 bg-[#090D15]">
        <div className="flex items-center gap-3 flex-wrap">
          <div>
            <div className="flex items-center gap-2">
              <span className="font-mono font-black text-base text-white">{selectedSymbol}</span>
              <span className="text-[11px] px-1.5 py-0.5 rounded bg-terminal-elevated border border-terminal-border text-terminal-muted">
                {stock?.sector || "EQUITY"}
              </span>
            </div>
            <div className="text-[11px] text-terminal-muted">
              {stock?.company_name} · simulated OHLC
            </div>
            {/*
              THE LEGEND IS THE DISTINCTION, not a decoration.

              Two colours are on the chart at once: the candles (the historical record,
              immutable once a bar completes) and the live line (the price actually
              tradable now). A reader who cannot tell which is which has the exact
              ambiguity this chart was rebuilt to remove, so both are named here in the
              same swatch shape and the same order they are drawn in.
            */}
            <div className="flex items-center gap-3 text-[10px] text-terminal-muted">
              <span className="flex items-center gap-1">
                <span className="inline-block h-2 w-3 rounded-sm bg-terminal-bid" aria-hidden="true" />
                <span className="inline-block h-2 w-3 rounded-sm bg-terminal-ask" aria-hidden="true" />
                Historical OHLC
              </span>
              <span className="flex items-center gap-1">
                <span className="inline-block h-0.5 w-3.5 rounded-sm bg-[#38BDF8]" aria-hidden="true" />
                Live (tradable)
              </span>
            </div>
          </div>
          <div className="h-7 w-px bg-terminal-border" />
          <div className="font-mono">
            <div className="text-[10px] text-terminal-muted uppercase" title="Official mark: the same number the watchlist and your account are valued at">
              Live price
            </div>
            <div className="text-sm font-bold text-white">
              {formatPrice(marketPrice)}
              <span className={`ml-1 text-xs ${changePct > 0.01 ? "text-terminal-bid" : changePct < -0.01 ? "text-terminal-ask" : "text-slate-400"}`}>
                {formatSignedPct(changePct)}
              </span>
            </div>
          </div>
          <div className="font-mono">
            <div className="text-[10px] text-terminal-muted uppercase">Historical ref</div>
            <div className="text-sm font-bold text-slate-300">
              {formatPrice(referencePrice)}
              {Math.abs(impactPct) >= 0.0001 && (
                <span
                  className={`ml-1 text-[10px] ${
                    impactPct > 0 ? "text-terminal-bid" : "text-terminal-ask"
                  }`}
                  title="Participant order-flow impact on top of the replayed reference price"
                >
                  {impactPct > 0 ? "+" : ""}
                  {impactPct.toFixed(3)}% flow
                </span>
              )}
            </div>
          </div>
          <div className="font-mono">
            <div className="text-[10px] text-terminal-muted uppercase">LTP</div>
            <div className="text-sm font-bold text-white">
              {stock?.has_trades && stock.last_traded_price
                ? formatPrice(stock.last_traded_price)
                : <span className="text-terminal-muted">NO TRADE</span>}
            </div>
          </div>
          <div className="font-mono hidden xl:block">
            <div className="text-[10px] text-terminal-muted uppercase">Borrow pool</div>
            <div className="text-xs text-slate-200">{formatQty(poolRemaining)} / {formatQty(poolTotal)} sh</div>
          </div>
        </div>
        <div className="flex items-center gap-2 font-mono text-xs">
          {/* No LIVE/PAUSED badge and no "Return to live" control.
              The badge existed because the viewport could be held while candles still
              arrived; the chart now simply stays where the participant puts it, so there is
              no state to announce and no way to lose the live edge. The prices that used to
              be drawn across the candles (LIVE and LTP) are already read out as labelled
              numbers on the left of this header. */}
          <span className="w-px h-5 bg-terminal-border" />
          {WINDOWS.map((window) => (
            <button
              key={window.id}
              onClick={() => {
                // A different window is a different series on screen, so the data effect
                // treats it as a fresh fit. No viewport bookkeeping is needed here: the
                // effect recognises the change on its own.
                void setCandleWindow(window.id);
              }}
              className={`px-2 py-1 rounded border transition ${
                candleWindow === window.id
                  ? "bg-terminal-orange text-black font-bold border-terminal-orange"
                  : "bg-terminal-elevated text-terminal-muted border-terminal-border hover:text-white"
              }`}
            >
              {window.label}
            </button>
          ))}
        </div>
      </div>

      <div className="px-3 py-1.5 border-b border-terminal-border text-[10px] text-terminal-muted font-mono flex flex-wrap items-center gap-3">
        <span className="inline-flex items-center gap-1"><i className="w-2 h-2 rounded-full bg-green-500" /> Bullish</span>
        <span className="inline-flex items-center gap-1"><i className="w-2 h-2 rounded-full bg-red-500" /> Bearish</span>
        <span>{historicalCount} historical candles · {liveCandles.length} live candles</span>
        <span className="text-terminal-muted/80" title="The viewport never moves on its own; candles form in place">
          VIEW LOCKED BY YOU
        </span>
        <span
          className={
            replayState === "EXHAUSTED" ? "text-amber-300" : "text-terminal-muted"
          }
          title={
            replayState === "EXHAUSTED"
              ? "The dataset has been fully replayed; the price holds at its final close"
              : "Replaying the historical dataset sequentially"
          }
        >
          {replayState === "EXHAUSTED" ? "DATASET COMPLETE" : "REPLAYING"}
        </span>
        <span className="text-slate-300">
          {forming
            ? `FORMING ${formationSec}/${intervalSec}s · ${Math.round(inProgressPct)}%`
            : "LATEST CANDLE FINAL"}
        </span>
        {forming && (
          <span className="flex-1 min-w-[120px] max-w-[220px] h-1 bg-terminal-elevated rounded overflow-hidden">
            <span
              className="block h-full bg-terminal-orange transition-all duration-700"
              style={{ width: `${inProgressPct}%` }}
            />
          </span>
        )}
        {sourceTarget && forming && (
          <span>
            source target O {sourceTarget.open.toFixed(2)} H {sourceTarget.high.toFixed(2)} L{" "}
            {sourceTarget.low.toFixed(2)} C {sourceTarget.close.toFixed(2)}
          </span>
        )}
        <span>1 candle / 10s · provisional updates every 2s · intermediate values are synthetic animation, not intraday source data</span>
        {/*
          Discoverability for the keyboard order workflow.

          The "Keyboard Entry" card in the right-hand column was the only thing on
          screen that told a participant F1/F2 exist. Removing the card removed no
          keyboard handling — but it did remove the signpost, so here it is as a single
          non-interactive line, where the participant is already looking.
        */}
        <span className="ml-auto text-terminal-muted" data-testid="keyboard-shortcut-hint">
          Orders: <kbd className="px-1 rounded border border-terminal-border text-slate-300">F1</kbd> buy /{" "}
          <kbd className="px-1 rounded border border-terminal-border text-slate-300">F2</kbd> sell ·{" "}
          <kbd className="px-1 rounded border border-terminal-border text-slate-300">Esc</kbd> cancel
        </span>
      </div>

      {/* The chart container is untouched: same ref, same height, same class. The
          overlay is a sibling positioned over it, so the canvas is never unmounted,
          re-keyed or re-parented when the drawing UI opens. */}
      <div className="relative w-full" style={{ height }}>
        {/*
          The canvas keeps its FULL width, always.

          This wrapper used to shrink (`md:pr-[320px]`) whenever the drawing panel was
          open, because the panel was docked to the right of the candles. That cost the
          participant almost half the plotting area at the exact moment they needed it
          to place a line. The panel now lives in the terminal's left column, so there
          is nothing to reserve here and the chart is never resized by the drawing UI.
        */}
        <div className="w-full" style={{ height }}>
          <div className="relative w-full" style={{ height }}>
            {/*
              The same touch contract the overlay declares, applied to the element the canvas
              lives in. `touch-action` is resolved on the element under the finger and inherited
              by its descendants, so this is what tells the browser that a VERTICAL drag over
              the candles belongs to the page.

              Why it is needed on top of `handleScroll.vertTouchDrag: false`: the library's
              own `preventDefault` is decided by a 5 px Manhattan threshold using the RAW
              offsets, while its vertical/horizontal classification halves the horizontal one
              (`xOffset * 0.5`). A diagonal drag can therefore be classified horizontal, fall
              through to `processTouchEvent`, and `preventDefault` the touchmove — which
              cancels the page scroll even though vertical dragging is "disabled". Only an
              explicit `touch-action` takes that decision away from the JS entirely.

              The value is `pan-y pinch-zoom`, NOT `pan-y` alone. `pan-y` by itself would hand
              every two-finger gesture to the browser as a (disallowed) pinch and the
              library's zoom would stop working: its pinch handler is its OWN non-passive
              `touchmove` listener that calls `preventDefault` and scales by the finger
              distance — it never asks for native pinch-zoom. `pinch-zoom` keeps two-finger
              gestures deliverable and cancelable, so that handler still runs and still wins.
              Nothing in the value re-enables horizontal *page* scrolling, which is why
              history panning on the chart is untouched.
            */}
            <div
              ref={containerRef}
              className="w-full"
              style={{ height, touchAction: mobileTouchScroll ? MOBILE_CHART_TOUCH_ACTION : undefined }}
              data-testid="chart-canvas-host"
            />
            {/*
              The chart's own state, so "empty" is never ambiguous. Before the fix an
              empty series looked exactly like a loaded one, which is how a switch could
              show the *previous* instrument's history: the chart had no concept of a
              dataset that had not arrived yet.
            */}
            {loadStatus === "LOADING" && (
              <div
                data-testid="chart-loading"
                className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#0B0F17]/85 font-mono pointer-events-none"
              >
                <div className="flex items-center gap-2 text-terminal-muted text-xs">
                  <span className="inline-block w-3 h-3 rounded-full border-2 border-terminal-orange border-t-transparent animate-spin" />
                  Loading {selectedSymbol} · 10s candles
                </div>
                <div className="text-[10px] text-terminal-muted/70">{candleWindowLabel(candleWindow)} window</div>
              </div>
            )}
            {loadStatus === "ERROR" && (
              <div
                data-testid="chart-error"
                className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#0B0F17]/85 font-mono"
              >
                <div className="text-rose-300 text-xs">Chart data unavailable for {selectedSymbol}</div>
                <div className="text-[10px] text-terminal-muted max-w-sm text-center px-4">
                  {chartDataset.error ?? "The exchange did not return this instrument's candles."}
                </div>
                <button
                  type="button"
                  onClick={() => void resyncChartDataset("manual retry")}
                  className="pointer-events-auto mt-1 px-2 py-1 rounded border border-terminal-border bg-terminal-elevated text-[10px] font-bold uppercase tracking-wide text-slate-200 hover:border-slate-500"
                >
                  Retry
                </button>
              </div>
            )}
          </div>
        </div>
        {drawingSurface.overlay}
        {drawingSurface.panel}
      </div>

      {/*
        LOWER PANES — Volume, RSI, ADX, DMI, ATR.

        Each is its own chart instance stacked under the price chart, because the installed
        Lightweight Charts (v4.2.3) has no multi-pane API: `addPane`/`panes()` first appear
        in v5. Their visible range and crosshair are synchronised with the price chart in
        `useIndicatorCharts`, so panning or zooming anywhere moves everything.

        This block is a sibling of the price chart, not a child: adding or removing a pane
        never re-parents or re-creates the candlestick series, so the chart cannot remount
        when an indicator is added.
      */}
      {lowerPanes.length > 0 && (
        <div className="border-t border-terminal-border" data-testid="indicator-lower-panes">
          {lowerPanes.map((instance) => (
            <div key={instance.id} className="relative border-b border-terminal-border/60 last:border-b-0">
              {/* A pane label so a stack of four oscillators is readable at a glance. */}
              <span className="absolute left-2 top-1 z-10 pointer-events-none font-mono text-[9px] uppercase tracking-wider text-terminal-muted">
                {instance.kind}
                {instance.kind === "RSI" || instance.kind === "ADX" || instance.kind === "DMI"
                  ? ` ${instance.config.period}`
                  : instance.kind === "ATR"
                    ? ` ${instance.config.period}`
                    : ""}
                {/* Reference levels, stated on the pane rather than hidden in settings. */}
                {instance.kind === "RSI" && (
                  <span className="ml-2 normal-case text-terminal-muted/70">
                    {instance.config.upperLevel} / 50 / {instance.config.lowerLevel}
                  </span>
                )}
                {instance.kind === "ADX" && (
                  <span className="ml-2 normal-case text-terminal-muted/70">
                    {instance.config.upperLevel} / {instance.config.referenceLevel}
                  </span>
                )}
              </span>
              <div
                ref={registerPane(instance.id)}
                // The horizontal pans stay with the pane's own time scale, so the synced
                // viewport is untouched; a vertical finger drag is left to the page, for the
                // same reason as `vertTouchDrag: false` above.
                className="w-full"
                // Each pane is its own Lightweight Charts instance with its own canvas, so
                // each needs the contract independently: a swipe that begins over a pane must
                // scroll the page exactly like one over the candles.
                style={{ height: paneHeight ?? 110, touchAction: mobileTouchScroll ? MOBILE_CHART_TOUCH_ACTION : undefined }}
                data-testid={`indicator-pane-${instance.kind.toLowerCase()}`}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
