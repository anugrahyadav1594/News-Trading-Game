"use client";

/**
 * `StockDetailView` — the Stock Profile screen, restored as a fifth destination.
 *
 * WHAT IT IS FOR. The Trading Floor is built for acting on the selected instrument. This
 * screen is for examining one: a larger chart, the full quote readout, the borrow pool and
 * the tradability rules, with the L2 book and ticket beside them so a decision made here
 * can still be acted on here.
 *
 * WHAT IT DELIBERATELY DOES NOT SHOW. The version that existed before this restore
 * carried a "Macro & Sector Factor Sensitivities" matrix driven by
 * `stock.exposure_profile`. That field is **not emitted by the backend** — grepping
 * `backend/` for `exposure_profile` returns nothing — so the matrix rendered a row of
 * ten zeros with a fake beta bar for every instrument. Restoring it would restore a lie,
 * so it is not restored. Every number on this screen is read from a field the server
 * actually sends.
 *
 * It reuses the same components and the same store selection as the floor, so the two
 * screens can never disagree and switching instruments here moves the chart there.
 */

import React from "react";
import { MarketLineChart } from "@/components/MarketLineChart";
import { OrderBookLadder } from "@/components/OrderBookLadder";
import { OrderTicket } from "@/components/OrderTicket";
import { formatPrice, formatQty, formatSignedPct, toNum } from "@/lib/format";
import { useStableStocks } from "@/lib/selectors";
import { useTerminalStore } from "@/store/terminalStore";

export function StockDetailView() {
  const stocks = useStableStocks();
  const selectedSymbol = useTerminalStore((s) => s.selectedSymbol);
  const setSelectedSymbol = useTerminalStore((s) => s.setSelectedSymbol);

  const stock = stocks.find((s) => s.symbol === selectedSymbol);
  const pool = stock?.borrow_pool;
  const poolUsedPct =
    pool && pool.total_pool_shares > 0
      ? ((pool.total_pool_shares - pool.remaining_shares) / pool.total_pool_shares) * 100
      : 0;

  const chg = toNum(stock?.change_pct_from_open, 0);
  // The MARK is the authority, matching the chart header and per-position marks.
  const marketPrice = stock?.official_mtm_price ?? stock?.market_price;

  return (
    <div className="p-3 space-y-3" data-testid="stock-profile">
      {/* Instrument selector. Same store selection as the Market Watch panel: choosing
          here changes the chart on the Trading Floor too, because there is one
          `selectedSymbol`, not one per screen. */}
      <div className="flex flex-wrap items-center gap-2">
        {stocks.map((st) => {
          const active = st.symbol === selectedSymbol;
          return (
            <button
              key={st.symbol}
              type="button"
              onClick={() => void setSelectedSymbol(st.symbol)}
              aria-pressed={active}
              className={`px-3 py-1.5 rounded border font-mono text-xs font-bold transition ${
                active
                  ? "bg-terminal-orange text-black border-terminal-orange"
                  : "bg-terminal-panel border-terminal-border text-slate-300 hover:border-slate-500"
              }`}
            >
              {st.symbol} • {formatPrice(st.official_mtm_price ?? st.market_price)}
            </button>
          );
        })}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-3 items-start">
        {/* 8 of 12: the chart, then the quote / borrow detail under it. */}
        <div className="xl:col-span-8 space-y-3 min-w-0">
          <MarketLineChart height={380} />

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {/* Quote readout — every field the market frame carries for this instrument. */}
            <div className="bg-terminal-panel border border-terminal-border rounded p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold uppercase tracking-wider text-white">
                  Quote &amp; Session ({selectedSymbol})
                </span>
                <span className="text-[10px] font-mono text-terminal-muted">
                  {stock?.sector ?? "—"} · TICK {stock ? Number(stock.tick_size).toFixed(2) : "—"}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 font-mono text-xs">
                <Metric label="MARKET PRICE" value={formatPrice(marketPrice)} />
                <Metric
                  label="CHANGE"
                  value={formatSignedPct(chg)}
                  tone={chg > 0.01 ? "text-terminal-bid" : chg < -0.01 ? "text-terminal-ask" : "text-slate-300"}
                />
                <Metric label="BEST BID" value={stock?.best_bid ? Number(stock.best_bid).toFixed(2) : "—"} />
                <Metric label="BEST ASK" value={stock?.best_ask ? Number(stock.best_ask).toFixed(2) : "—"} />
                <Metric
                  label="LTP"
                  value={stock?.has_trades && stock.last_traded_price ? formatPrice(stock.last_traded_price) : "NO TRADE"}
                />
                <Metric label="OPENING" value={formatPrice(stock?.opening_price)} />
                <Metric label="OFFICIAL MTM MARK" value={formatPrice(stock?.official_mtm_price)} />
                <Metric label="REFERENCE" value={formatPrice(stock?.fundamental_ref_price)} />
              </div>
              <p className="font-mono text-[10px] text-terminal-muted">
                Market price is the replayed tape plus participant impact; LTP exists only after a
                real execution, so &ldquo;NO TRADE&rdquo; is a fact about this instrument, not a
                missing number.
              </p>
            </div>

            {/* Borrow pool + tradability. Real server fields only. */}
            <div className="bg-terminal-panel border border-terminal-border rounded p-3.5 space-y-2">
              <div className="text-xs font-bold uppercase tracking-wider text-white">
                Central Stock-Borrowing Pool ({selectedSymbol})
              </div>
              <div className="grid grid-cols-3 gap-2 font-mono text-xs">
                <div className="bg-[#070A10] p-2 rounded border border-terminal-border">
                  <div className="text-[10px] text-terminal-muted">TOTAL POOL</div>
                  <div className="font-bold text-white">{formatQty(pool?.total_pool_shares ?? 0)}</div>
                </div>
                <div className="bg-[#070A10] p-2 rounded border border-terminal-border">
                  <div className="text-[10px] text-terminal-muted">BORROWED</div>
                  <div className="font-bold text-amber-300">{formatQty(pool?.borrowed_shares ?? 0)}</div>
                </div>
                <div className="bg-[#070A10] p-2 rounded border border-terminal-border">
                  <div className="text-[10px] text-terminal-muted">AVAILABLE</div>
                  <div className="font-bold text-emerald-300">{formatQty(pool?.remaining_shares ?? 0)}</div>
                </div>
              </div>
              <div className="h-2 bg-[#070A10] rounded overflow-hidden border border-terminal-border">
                <div
                  className="h-full bg-terminal-orange transition-all"
                  style={{ width: `${Math.min(100, poolUsedPct)}%` }}
                />
              </div>
              <div className="text-[10px] font-mono text-terminal-muted flex justify-between">
                <span>Pool utilization: {poolUsedPct.toFixed(1)}%</span>
                <span>Player short cap: {formatQty(stock?.short_position_limit ?? 0)} sh</span>
              </div>
              <div className="text-[10px] font-mono">
                <span className="text-terminal-muted">Shortable: </span>
                <span className={stock?.shortable ? "text-emerald-300" : "text-rose-300"}>
                  {stock?.shortable ? "YES" : "NO"}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* 4 of 12: the book and the ticket, same components as the floor. */}
        <div className="xl:col-span-4 space-y-3 min-w-0">
          <OrderBookLadder />
          <OrderTicket />
        </div>
      </div>
    </div>
  );
}

function Metric({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="bg-[#070A10] p-2 rounded border border-terminal-border">
      <div className="text-[10px] text-terminal-muted">{label}</div>
      <div className={`font-bold tabular-nums ${tone ?? "text-white"}`}>{value}</div>
    </div>
  );
}
