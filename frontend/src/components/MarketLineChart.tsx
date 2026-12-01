"use client";

import React, { useEffect, useRef } from "react";
import {
  ColorType,
  CrosshairMode,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type LineData,
  type UTCTimestamp,
  createChart,
} from "lightweight-charts";
import { formatPrice, formatQty, formatSignedPct, toNum } from "@/lib/format";
import { useTerminalStore } from "@/store/terminalStore";

interface Props { height?: number }

export function MarketLineChart({ height = 320 }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const historySeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const liveSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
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
      timeScale: { borderColor: "#1C2536", timeVisible: true, secondsVisible: false },
    });
    const historyLine = chart.addLineSeries({
      color: "#65758B",
      lineWidth: 1,
      lineStyle: 2,
      title: "Simulated pre-session history",
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: true,
    });
    const liveLine = chart.addLineSeries({
      color: "#45C7F4",
      lineWidth: 2,
      title: "Live simulated reference",
      priceLineVisible: false,
      lastValueVisible: true,
      crosshairMarkerVisible: true,
    });
    chartRef.current = chart;
    historySeriesRef.current = historyLine;
    liveSeriesRef.current = liveLine;

    const onResize = () => {
      if (containerRef.current && chartRef.current) {
        chartRef.current.applyOptions({ width: containerRef.current.clientWidth });
      }
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(containerRef.current);
    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      historySeriesRef.current = null;
      liveSeriesRef.current = null;
      lastTradeLineRef.current = null;
      loadedKeyRef.current = "";
      lastTimeRef.current = null;
    };
  }, [height]);

  useEffect(() => {
    const historySeries = historySeriesRef.current;
    const liveSeries = liveSeriesRef.current;
    if (!historySeries || !liveSeries) return;
    const key = `${selectedSymbol}:${window}`;
    const sorted = [...points]
      .filter((p) => Number.isFinite(p.time) && Number.isFinite(p.ref_price ?? p.close))
      .sort((a, b) => a.time - b.time)
      .filter((p, i, arr) => i === 0 || p.time > arr[i - 1].time);
    const toLinePoint = (p: (typeof sorted)[number]) => ({
      time: p.time as UTCTimestamp,
      value: Number(p.ref_price ?? p.close),
    } satisfies LineData<UTCTimestamp>);
    const history = sorted.filter((p) => p.is_pre_session).map(toLinePoint);
    const live = sorted.filter((p) => !p.is_pre_session).map(toLinePoint);

    if (loadedKeyRef.current !== key) {
      historySeries.setData(history);
      liveSeries.setData(live);
      loadedKeyRef.current = key;
      lastTimeRef.current = sorted.length ? sorted[sorted.length - 1].time : null;
      if (window === "session") chartRef.current?.timeScale().fitContent();
    } else if (sorted.length) {
      // Preserve the chart series and update only the existing current point or new points.
      const lastTime = lastTimeRef.current;
      for (const point of sorted) {
        if (lastTime === null || point.time >= lastTime) {
          const target = point.is_pre_session ? historySeries : liveSeries;
          target.update(toLinePoint(point));
        }
      }
      lastTimeRef.current = sorted[sorted.length - 1].time;
      chartRef.current?.timeScale().scrollToRealTime();
    }

    const historyMarkers = sorted.filter((p) => p.is_pre_session).flatMap((p) => (p.event_markers || []).map(() => ({
      time: p.time as UTCTimestamp, position: "aboveBar" as const, color: "#FFB020",
      shape: "circle" as const, text: "NEWS",
    })));
    const liveMarkers = sorted.filter((p) => !p.is_pre_session).flatMap((p) => (p.event_markers || []).map(() => ({
      time: p.time as UTCTimestamp, position: "aboveBar" as const, color: "#FFB020",
      shape: "circle" as const, text: "NEWS",
    })));
    historySeries.setMarkers(historyMarkers);
    liveSeries.setMarkers(liveMarkers);

    if (lastTradeLineRef.current) {
      liveSeries.removePriceLine(lastTradeLineRef.current);
      lastTradeLineRef.current = null;
    }
    if (stock?.last_traded_price) {
      lastTradeLineRef.current = liveSeries.createPriceLine({
        price: toNum(stock.last_traded_price),
        color: "#FF6B00",
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: true,
        title: "Last P2P trade",
      });
    }
  }, [points, selectedSymbol, window, stock?.last_traded_price]);

  const changePct = toNum(stock?.change_pct_from_open, 0);
  const poolRemaining = stock?.borrow_pool?.remaining_shares ?? 0;
  const poolTotal = stock?.borrow_pool?.total_pool_shares ?? 1;
  const currentRef = stock?.fundamental_ref_price;

  return (
    <div className="bg-terminal-panel border border-terminal-border rounded flex flex-col overflow-hidden">
      <div className="px-3 py-2 border-b border-terminal-border flex flex-wrap items-center justify-between gap-3 bg-[#090D15]">
        <div className="flex items-center gap-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="font-mono font-black text-base text-white">{selectedSymbol}</span>
              <span className="text-[11px] px-1.5 py-0.5 rounded bg-terminal-elevated border border-terminal-border text-terminal-muted">
                {stock?.sector || "EQUITY"}
              </span>
            </div>
            <div className="text-[11px] text-terminal-muted">{stock?.company_name} · simulated reference series</div>
          </div>
          <div className="h-7 w-px bg-terminal-border" />
          <div className="font-mono">
            <div className="text-[10px] text-terminal-orange uppercase">Reference price</div>
            <div className="text-sm font-bold text-sky-300 tabular-nums">{formatPrice(currentRef)}</div>
          </div>
          <div className="font-mono">
            <div className="text-[10px] text-terminal-muted uppercase">Last traded (P2P)</div>
            <div className="text-sm font-bold text-white tabular-nums">
              {stock?.last_traded_price ? formatPrice(stock.last_traded_price) : "NO PRINT"}
              <span className={`ml-1 text-xs ${changePct > 0.01 ? "text-terminal-bid" : changePct < -0.01 ? "text-terminal-ask" : "text-slate-400"}`}>
                {formatSignedPct(changePct)}
              </span>
            </div>
          </div>
          <div className="font-mono hidden xl:block">
            <div className="text-[10px] text-terminal-muted uppercase">Borrow pool</div>
            <div className="text-xs text-slate-200 tabular-nums">{formatQty(poolRemaining)} / {formatQty(poolTotal)} sh</div>
          </div>
        </div>
        <div className="flex items-center gap-1 font-mono text-xs">
          {(["1m", "5m", "session"] as const).map((period) => (
            <button key={period} onClick={() => void setWindow(period)}
              className={`px-2 py-1 rounded border transition ${window === period
                ? "bg-terminal-orange text-black font-bold border-terminal-orange"
                : "bg-terminal-elevated text-terminal-muted border-terminal-border hover:text-white"}`}>
              {period === "session" ? "FULL SESSION" : period.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
      <div className="px-3 py-1 border-b border-terminal-border text-[10px] text-terminal-muted font-mono flex flex-wrap items-center gap-3">
        <span className="inline-flex items-center gap-1"><i className="inline-block w-3 border-t border-dashed border-slate-400" /> Simulated pre-session history</span>
        <span className="inline-flex items-center gap-1"><i className="inline-block w-3 h-0.5 bg-sky-300" /> Live simulated reference (not a trade)</span>
        <span className="inline-flex items-center gap-1"><i className="inline-block w-3 border-t border-dashed border-terminal-orange" /> Last P2P trade</span>
        <span className="inline-flex items-center gap-1"><i className="inline-block w-2 h-2 rounded-full bg-amber-400" /> News event</span>
      </div>
      <div ref={containerRef} className="w-full" style={{ height }} />
    </div>
  );
}
