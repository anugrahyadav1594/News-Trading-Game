"use client";

import React, { useEffect, useRef } from "react";
import { ColorType, CrosshairMode, type IChartApi, type IPriceLine, type ISeriesApi,
  type CandlestickData, type Time, type UTCTimestamp, createChart } from "lightweight-charts";
import { formatPrice, formatQty, formatSignedPct, toNum } from "@/lib/format";
import { useTerminalStore } from "@/store/terminalStore";

interface Props { height?: number }
const RECORD_EPOCH = 946684800;

export function MarketLineChart({ height = 320 }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const lastTradeLineRef = useRef<IPriceLine | null>(null);
  const loadedKeyRef = useRef("");
  const lastTimeRef = useRef<number | null>(null);
  const selectedSymbol = useTerminalStore((s) => s.selectedSymbol);
  const stocks = useTerminalStore((s) => s.stocks);
  const points = useTerminalStore((s) => s.candles);
  const window = useTerminalStore((s) => s.candleWindow);
  const setWindow = useTerminalStore((s) => s.setCandleWindow);
  const stock = stocks.find((s) => s.symbol === selectedSymbol);

  useEffect(() => {
    if (!containerRef.current) return;
    const chart = createChart(containerRef.current, {
      width: containerRef.current.clientWidth, height,
      layout: { background: { type: ColorType.Solid, color: "#0B0F17" }, textColor: "#8A99B0", fontFamily: "JetBrains Mono, monospace", fontSize: 11 },
      grid: { vertLines: { color: "#151D2B" }, horzLines: { color: "#151D2B" } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: "#1C2536", scaleMargins: { top: 0.12, bottom: 0.12 } },
      timeScale: { borderColor: "#1C2536", timeVisible: false, secondsVisible: false,
        tickMarkFormatter: (time: Time) => {
          const stamp = typeof time === "number" ? time : RECORD_EPOCH;
          return `REC ${Math.max(1, Math.floor((stamp - RECORD_EPOCH) / 10) + 1)}`;
        } },
    });
    const series = chart.addCandlestickSeries({
      upColor: "#22C55E", downColor: "#EF4444", borderUpColor: "#22C55E", borderDownColor: "#EF4444",
      wickUpColor: "#22C55E", wickDownColor: "#EF4444", priceLineVisible: false,
      lastValueVisible: true, title: "Simulated OHLC",
    });
    chartRef.current = chart;
    candleSeriesRef.current = series;
    const observer = new ResizeObserver(() => {
      if (containerRef.current && chartRef.current) chartRef.current.applyOptions({ width: containerRef.current.clientWidth });
    });
    observer.observe(containerRef.current);
    return () => {
      observer.disconnect(); chart.remove(); chartRef.current = null; candleSeriesRef.current = null;
      lastTradeLineRef.current = null; loadedKeyRef.current = ""; lastTimeRef.current = null;
    };
  }, [height]);

  useEffect(() => {
    const series = candleSeriesRef.current;
    if (!series) return;
    const sorted = [...points].filter((p) => Number.isFinite(p.time) && [p.open, p.high, p.low, p.close].every(Number.isFinite))
      .sort((a, b) => a.time - b.time).filter((p, i, arr) => i === 0 || p.time > arr[i - 1].time);
    const visible = window === "1m" ? sorted.slice(-6) : window === "5m" ? sorted.slice(-30) : sorted;
    const data = visible.map((p) => ({ time: p.time as UTCTimestamp, open: p.open, high: p.high, low: p.low, close: p.close } satisfies CandlestickData<UTCTimestamp>));
    const key = `${selectedSymbol}:${window}`;
    if (loadedKeyRef.current !== key) {
      series.setData(data); loadedKeyRef.current = key;
      lastTimeRef.current = visible.length ? visible[visible.length - 1].time : null;
      if (window === "session") chartRef.current?.timeScale().fitContent();
    } else if (visible.length) {
      const lastTime = lastTimeRef.current;
      for (const point of visible) {
        if (lastTime === null || point.time >= lastTime) {
          series.update({ time: point.time as UTCTimestamp, open: point.open, high: point.high, low: point.low, close: point.close });
        }
      }
      lastTimeRef.current = visible[visible.length - 1].time;
      chartRef.current?.timeScale().scrollToRealTime();
    }
    if (lastTradeLineRef.current) { series.removePriceLine(lastTradeLineRef.current); lastTradeLineRef.current = null; }
    if (stock?.has_trades && stock.last_traded_price) {
      lastTradeLineRef.current = series.createPriceLine({ price: toNum(stock.last_traded_price), color: "#FF6B00",
        lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "LTP" });
    }
  }, [points, selectedSymbol, window, stock?.last_traded_price, stock?.has_trades]);

  const changePct = toNum(stock?.change_pct_from_open, 0);
  const poolRemaining = stock?.borrow_pool?.remaining_shares ?? 0;
  const poolTotal = stock?.borrow_pool?.total_pool_shares ?? 1;
  const latest = [...points].sort((a, b) => a.time - b.time).at(-1);
  const formation = latest && !latest.is_final ? Math.max(0, latest.formation_elapsed_sec ?? 0) : 10;

  return <div className="bg-terminal-panel border border-terminal-border rounded flex flex-col overflow-hidden">
    <div className="px-3 py-2 border-b border-terminal-border flex flex-wrap items-center justify-between gap-3 bg-[#090D15]">
      <div className="flex items-center gap-3">
        <div><div className="flex items-center gap-2"><span className="font-mono font-black text-base text-white">{selectedSymbol}</span><span className="text-[11px] px-1.5 py-0.5 rounded bg-terminal-elevated border border-terminal-border text-terminal-muted">{stock?.sector || "EQUITY"}</span></div><div className="text-[11px] text-terminal-muted">{stock?.company_name} · fictional simulated OHLC</div></div>
        <div className="h-7 w-px bg-terminal-border" />
        <div className="font-mono"><div className="text-[10px] text-terminal-orange uppercase">Simulated reference</div><div className="text-sm font-bold text-sky-300">{formatPrice(stock?.fundamental_ref_price)}</div></div>
        <div className="font-mono"><div className="text-[10px] text-terminal-muted uppercase">Last traded price</div><div className="text-sm font-bold text-white">{stock?.has_trades && stock.last_traded_price ? formatPrice(stock.last_traded_price) : "NO TRADE"}<span className={`ml-1 text-xs ${changePct > 0.01 ? "text-terminal-bid" : changePct < -0.01 ? "text-terminal-ask" : "text-slate-400"}`}>{formatSignedPct(changePct)}</span></div></div>
        <div className="font-mono hidden xl:block"><div className="text-[10px] text-terminal-muted uppercase">Borrow pool</div><div className="text-xs text-slate-200">{formatQty(poolRemaining)} / {formatQty(poolTotal)} sh</div></div>
      </div>
      <div className="flex items-center gap-1 font-mono text-xs">{(["1m", "5m", "session"] as const).map((period) => <button key={period} onClick={() => void setWindow(period)} className={`px-2 py-1 rounded border transition ${window === period ? "bg-terminal-orange text-black font-bold border-terminal-orange" : "bg-terminal-elevated text-terminal-muted border-terminal-border hover:text-white"}`}>{period === "session" ? "FULL SESSION" : period.toUpperCase()}</button>)}</div>
    </div>
    <div className="px-3 py-1 border-b border-terminal-border text-[10px] text-terminal-muted font-mono flex flex-wrap items-center gap-3">
      <span className="inline-flex items-center gap-1"><i className="w-2 h-2 rounded-full bg-green-500"/> Bullish</span>
      <span className="inline-flex items-center gap-1"><i className="w-2 h-2 rounded-full bg-red-500"/> Bearish</span>
      <span>OHLC candle forms over 10 seconds; provisional updates every 2 seconds. Animation is synthetic, not intraday source data.</span>
      <span className="text-terminal-orange">{latest && !latest.is_final ? `CANDLE FORMING ${formation}/10s` : "LATEST CANDLE FINAL"}</span>
      <span>Source sequence shown as record numbers; no calendar dates inferred.</span>
    </div>
    <div ref={containerRef} className="w-full" style={{ height }} />
  </div>;
}
