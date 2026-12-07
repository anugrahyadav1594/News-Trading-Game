"use client";

import React, { useEffect, useMemo, useRef } from "react";
import { ColorType, CrosshairMode, type IChartApi, type IPriceLine, type ISeriesApi,
  type CandlestickData, type Time, type UTCTimestamp, createChart } from "lightweight-charts";
import { candleRecordLabel, formatPrice, formatQty, formatSignedPct, toNum } from "@/lib/format";
import { useStableStocks } from "@/lib/selectors";
import { useTerminalStore } from "@/store/terminalStore";
import type { CandleBar, CandleWindow } from "@/types/exchange";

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
      rightPriceScale: { borderColor: "#1C2536", scaleMargins: { top: 0.12, bottom: 0.12 } },
      timeScale: {
        borderColor: "#1C2536",
        timeVisible: false,
        secondsVisible: false,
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
    const observer = new ResizeObserver(() => {
      if (containerRef.current && chartRef.current) {
        chartRef.current.applyOptions({ width: containerRef.current.clientWidth });
      }
    });
    observer.observe(containerRef.current);
    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      ltpLineRef.current = null;
      liveLineRef.current = null;
      loadedSymbolRef.current = "";
      lastTimeRef.current = null;
    };
  }, [height]);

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
      chartRef.current?.timeScale().fitContent();
    } else if (visible.length) {
      const previousLast = lastTimeRef.current;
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
      if (candleWindow === "candles" || candleWindow === "session") {
        chartRef.current?.timeScale().scrollToRealTime();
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
    <div className="bg-terminal-panel border border-terminal-border rounded flex flex-col overflow-hidden">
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
        <div className="flex items-center gap-1 font-mono text-xs">
          {WINDOWS.map((window) => (
            <button
              key={window.id}
              onClick={() => void setCandleWindow(window.id)}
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

      <div ref={containerRef} className="w-full" style={{ height }} />
    </div>
  );
}
