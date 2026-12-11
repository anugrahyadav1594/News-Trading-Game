"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ColorType, CrosshairMode, type IChartApi, type IPriceLine, type ISeriesApi,
  type CandlestickData, type Time, type UTCTimestamp, createChart } from "lightweight-charts";
import { candleRecordLabel, formatPrice, formatQty, formatSignedPct, toNum } from "@/lib/format";
import { useStableStocks } from "@/lib/selectors";
import { useTerminalStore } from "@/store/terminalStore";
import {
  DEFAULT_RIGHT_OFFSET_BARS,
  DEFAULT_VISIBLE_BARS,
  isAtLiveEdge,
  liveRange,
  rangeWidth,
  reduceViewport,
  sameRange,
  viewportActionFor,
  type LogicalRange,
  type ViewportState,
} from "@/lib/chartViewport";
import type { CandleBar, CandleWindow } from "@/types/exchange";
import { useDrawingSurface } from "@/components/chart/drawings/DrawingSurface";

interface Props { height?: number }

/**
 * Chart coordinate origin. Candle times are synthetic "record ordinals"
 * (10 s apart), never calendar timestamps, because the workbook's Date column is
 * a source sequence label rather than a real date.
 */


const WINDOWS: Array<{ id: CandleWindow; label: string }> = [
  { id: "candles", label: "10s CANDLES" },
  { id: "1m", label: "LAST 6" },
  { id: "5m", label: "LAST 30" },
  { id: "session", label: "FULL SESSION" },
];

const recordLabel = candleRecordLabel;

export function MarketLineChart({ height = 320 }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const ltpLineRef = useRef<IPriceLine | null>(null);
  /** Live simulated price (reference + participant impact), drawn as an overlay. */
  const liveLineRef = useRef<IPriceLine | null>(null);
  const loadedSymbolRef = useRef<string>("");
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
  const viewportRef = useRef<ViewportState>({ mode: "LIVE", pinnedRange: null });
  const [viewMode, setViewMode] = useState<"LIVE" | "PAUSED">("LIVE");
  const applyingRangeRef = useRef(false);
  const applyTimerRef = useRef<number | null>(null);
  const wasPausedRef = useRef(false);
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
  });

  const selectedSymbol = useTerminalStore((s) => s.selectedSymbol);
  const stocks = useStableStocks();
  const points = useTerminalStore((s) => s.candles);
  const candleWindow = useTerminalStore((s) => s.candleWindow);
  const setCandleWindow = useTerminalStore((s) => s.setCandleWindow);

  const stock = stocks.find((s) => s.symbol === selectedSymbol);

  const sorted = useMemo(
    () =>
      [...points]
        .filter((p) => Number.isFinite(p.time) && [p.open, p.high, p.low, p.close].every(Number.isFinite))
        .sort((a, b) => a.time - b.time)
        .filter((p, index, arr) => index === 0 || p.time > arr[index - 1].time),
    [points]
  );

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
      loadedSymbolRef.current = "";
      lastTimeRef.current = null;
    };
  }, [height]);

  const viewportCtx = useCallback(
    () => ({ dataLength: loadedLengthRef.current, rightOffsetBars: DEFAULT_RIGHT_OFFSET_BARS }),
    [],
  );

  /**
   * Apply one viewport instruction to the chart.
   *
   * Everything that can move the picture goes through here, so "did we move the
   * viewport by accident?" has exactly one answer to audit: the action came from
   * `viewportActionFor`, which returns `NONE` while paused.
   */
  const applyViewport = useCallback(
    (action: ReturnType<typeof viewportActionFor>, dataLength: number) => {
      const chart = chartRef.current;
      if (!chart) return;
      const timeScale = chart.timeScale();
      // Mark our own mutations so the range subscription does not read them as a
      // participant pan (which would flip LIVE -> PAUSED on every auto-follow).
      const markProgrammatic = () => {
        applyingRangeRef.current = true;
        if (applyTimerRef.current !== null) window.clearTimeout(applyTimerRef.current);
        // The library reports the new range asynchronously; clear the flag after
        // the event loop turn in which it fires.
        applyTimerRef.current = window.setTimeout(() => {
          applyingRangeRef.current = false;
          applyTimerRef.current = null;
        }, 0);
      };

      if (action.kind === "SCROLL_TO_LIVE") {
        markProgrammatic();
        // Anchor the viewport on the newest data, keeping a right gutter so the
        // last candle and its price label stay clear of the edge.
        const range = liveRange(
          { dataLength, rightOffsetBars: DEFAULT_RIGHT_OFFSET_BARS },
          Math.min(DEFAULT_VISIBLE_BARS, Math.max(12, dataLength)),
        );
        timeScale.setVisibleLogicalRange(range);
        return;
      }
      if (action.kind === "APPLY_RANGE") {
        markProgrammatic();
        timeScale.setVisibleLogicalRange(action.range);
        if (action.animate) {
          // Ease into place. The library has no animated range setter, so the
          // "smooth" feel comes from one short CSS-independent step: apply the
          // target once and let the crosshair settle. Deliberately not a rAF loop
          // (that would fight the participant's own drags).
        }
      }
    },
    [],
  );

  /** RETURN TO LIVE: re-enable following and slide back to the newest bar. */
  const returnToLive = useCallback(() => {
    const before = viewportRef.current;
    viewportRef.current = reduceViewport(before, { type: "RETURN_TO_LIVE" }, viewportCtx());
    setViewMode("LIVE");
    wasPausedRef.current = false;
    const width = rangeWidth(before.pinnedRange) || DEFAULT_VISIBLE_BARS;
    applyViewport(
      viewportActionFor(viewportRef.current, "RETURN_TO_LIVE", viewportCtx(), width),
      loadedLengthRef.current,
    );
  }, [applyViewport, viewportCtx]);

  /**
   * Read the participant's viewport intent.
   *
   * This is the ONLY input that can switch the chart into historical inspection.
   * It is registered once, on the chart instance, and it ignores the ranges we set
   * ourselves — otherwise "return to live" would immediately look like a pan.
   */
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return undefined;
    const timeScale = chart.timeScale();
    const onRange = (range: LogicalRange | null) => {
      if (!range || applyingRangeRef.current) return;
      const ctx = { dataLength: loadedLengthRef.current, rightOffsetBars: DEFAULT_RIGHT_OFFSET_BARS };
      const before = viewportRef.current;
      const next = reduceViewport(before, { type: "RANGE_CHANGED", range }, ctx);
      if (next === before) return;
      viewportRef.current = next;
      if (next.mode !== before.mode) {
        setViewMode(next.mode);
        if (next.mode === "PAUSED" && next.pinnedRange) {
          wasPausedRef.current = true;
        }
      }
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
    if (symbolChanged) {
      // A different instrument needs a clean slate; otherwise never reload the
      // whole series on a tick.
      series.setData(data);
      loadedSymbolRef.current = selectedSymbol;
      lastTimeRef.current = visible.length ? visible[visible.length - 1].time : null;
      loadedLengthRef.current = visible.length;
      // A new series is a new look: discard any pinned history range from the
      // previous instrument and follow the new one.
      viewportRef.current = reduceViewport(viewportRef.current, { type: "SERIES_RESET" }, {
        dataLength: visible.length,
      });
      setViewMode(viewportRef.current.mode);
      applyViewport({ kind: "SCROLL_TO_LIVE" }, visible.length);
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
      lastTimeRef.current = visible[visible.length - 1].time;
      loadedLengthRef.current = visible.length;

      // ---- viewport, decided in one place -------------------------------
      // New bars extend the series in the data model either way; whether the
      // picture moves is the participant's decision, not the tick's.
      const appendedBars = visible.length > previousLength;
      const ctx = { dataLength: visible.length, rightOffsetBars: DEFAULT_RIGHT_OFFSET_BARS };
      if (appendedBars) {
        // A bar was appended: follow it, unless the participant is inspecting
        // history, in which case this is a no-op and the picture stays put.
        applyViewport(
          viewportActionFor(
            viewportRef.current,
            "DATA_APPENDED",
            ctx,
            rangeWidth(viewportRef.current.pinnedRange),
          ),
          visible.length,
        );
      } else if (viewportRef.current.mode === "LIVE") {
        // Nothing new, still following: keep the edge in view if the window
        // shrank or the chart was just created.
        const current = chartRef.current?.timeScale().getVisibleLogicalRange();
        if (current && !isAtLiveEdge(current as LogicalRange, ctx)) {
          applyViewport(
            viewportActionFor(viewportRef.current, "PINNED_DRIFT", ctx, rangeWidth(current as LogicalRange)),
            visible.length,
          );
        }
      }
    }

    // A price line labelled LTP is drawn ONLY when a trade actually happened.
    // It is created once per symbol and then moved with `applyOptions`; recreating
    // the line on every tick destroyed and rebuilt a chart primitive each second.
    const ltpPrice = stock?.has_trades && stock.last_traded_price
      ? toNum(stock.last_traded_price)
      : null;
    if (ltpPrice === null) {
      if (ltpLineRef.current) {
        series.removePriceLine(ltpLineRef.current);
        ltpLineRef.current = null;
      }
    } else if (ltpLineRef.current) {
      ltpLineRef.current.applyOptions({ price: ltpPrice });
    } else {
      ltpLineRef.current = series.createPriceLine({
        price: ltpPrice,
        color: "#FF6B00",
        lineWidth: 1,
        lineStyle: 2,
        // A price line (rather than the series' own last-value label) so the LTP
        // and LIVE overlays can coexist: the axis reserves `rightOffset` bars of
        // gutter for the newest bar, which keeps these labels off the candles.
        axisLabelVisible: true,
        title: "LTP",
      });
    }
    // ------------------------------------------------------------------
    // Live simulated price overlay.
    //
    // The candles above are the IMMUTABLE historical record. This line is the
    // live price: the same reference plus whatever bounded impact the
    // participants' own executed flow has added. Keeping them visually separate
    // is the point -- a participant can see how far their own trading has pushed
    // the tape away from the data.
    // ------------------------------------------------------------------
    const livePrice = toNum(stock?.live_price ?? stock?.market_price, 0);
    if (livePrice <= 0) {
      if (liveLineRef.current) {
        series.removePriceLine(liveLineRef.current);
        liveLineRef.current = null;
      }
    } else if (liveLineRef.current) {
      liveLineRef.current.applyOptions({ price: livePrice });
    } else {
      liveLineRef.current = series.createPriceLine({
        price: livePrice,
        color: "#38BDF8",
        lineWidth: 1,
        lineStyle: 0,
        axisLabelVisible: true,
        title: "LIVE",
      });
    }
  }, [
    sorted,
    selectedSymbol,
    candleWindow,
    stock?.last_traded_price,
    stock?.has_trades,
    stock?.live_price,
    stock?.market_price,
  ]);

  // ------------------------------------------------------------------ readouts
  const marketPrice = toNum(stock?.market_price ?? stock?.official_mtm_price, 0);
  // Two numbers, never merged: what the dataset says, and what the tape says.
  const referencePrice = toNum(stock?.reference_price ?? stock?.market_price, marketPrice);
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
          </div>
          <div className="h-7 w-px bg-terminal-border" />
          <div className="font-mono">
            <div className="text-[10px] text-terminal-muted uppercase">Live price</div>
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
          {/* Live-follow state and the way back to it. The badge answers "why is
              the chart not moving?"; the button is the explicit re-entry the brief
              requires (reaching the right edge by dragging does not resume). */}
          <span
            role="status"
            aria-live="polite"
            title={
              viewMode === "LIVE"
                ? "Following the newest candle"
                : "Viewport held while you inspect history; new candles keep arriving"
            }
            className={`inline-flex items-center gap-1 px-1.5 py-1 rounded border text-[10px] font-bold uppercase tracking-wide ${
              viewMode === "LIVE"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                : "border-amber-500/40 bg-amber-500/10 text-amber-300"
            }`}
          >
            <i
              className={`w-1.5 h-1.5 rounded-full ${
                viewMode === "LIVE" ? "bg-emerald-400" : "bg-amber-400"
              }`}
            />
            {viewMode === "LIVE" ? "LIVE" : "PAUSED"}
          </span>
          {viewMode === "PAUSED" && (
            <button
              type="button"
              onClick={returnToLive}
              className="px-2 py-1 rounded border border-terminal-orange bg-terminal-orange/15 text-[10px] font-black uppercase tracking-wide text-terminal-orange hover:bg-terminal-orange/25 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-terminal-orange"
            >
              Return to live
            </button>
          )}
          <span className="w-px h-5 bg-terminal-border" />
          {WINDOWS.map((window) => (
            <button
              key={window.id}
              onClick={() => {
                // A different window is a different series on screen, so it
                // starts following the live edge again.
                viewportRef.current = reduceViewport(
                  viewportRef.current,
                  { type: "WINDOW_CHANGED" },
                  viewportCtx(),
                );
                setViewMode("LIVE");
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
        {viewMode === "PAUSED" && (
          <span className="text-amber-300/90">
            PAUSED — viewport held while you inspect history; candles are still arriving
          </span>
        )}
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
      </div>

      {/* The chart container is untouched: same ref, same height, same class. The
          overlay and the panel are siblings positioned over it, so the canvas is never
          unmounted, re-keyed or re-parented when the drawing UI opens. */}
      <div className="relative w-full" style={{ height }}>
        {/* The chart yields the panel's width on desktop rather than being covered by it.
            The container change is a *resize*, which the init effect's ResizeObserver
            already handles via `applyOptions({ width })`; the effect itself does not
            re-run, so candles, the provisional candle and the viewport all survive. */}
        <div
          className={drawingSurface.panelOpen ? "w-full md:pr-[320px]" : "w-full"}
          style={{ height }}
        >
          <div ref={containerRef} className="w-full" style={{ height }} />
        </div>
        {drawingSurface.overlay}
        {drawingSurface.panel}
      </div>
    </div>
  );
}
