"use client";

import React from "react";
import { ShieldCheck } from "lucide-react";
import { formatINR, formatPrice, formatQty, formatSignedINR, toNum } from "@/lib/format";
import { useTerminalStore } from "@/store/terminalStore";

export function PortfolioView() {
  const portfolio = useTerminalStore((s) => s.portfolio);
  const setSelectedSymbol = useTerminalStore((s) => s.setSelectedSymbol);
  const setActiveTab = useTerminalStore((s) => s.setActiveTab);

  if (!portfolio) return <div className="max-w-4xl mx-auto p-8 text-center text-sm text-terminal-muted">Join a game to view your account and positions.</div>;

  const netWorth = toNum(portfolio.net_worth);
  const unrealized = toNum(portfolio.unrealized_long_pnl) + toNum(portfolio.unrealized_short_pnl);
  const invested = portfolio.long_holdings.reduce((sum, h) => sum + toNum(h.avg_entry_price) * h.total_quantity, 0)
    + portfolio.short_positions.reduce((sum, p) => sum + toNum(p.avg_short_price) * p.borrowed_quantity, 0);
  const blocked = toNum(portfolio.order_reserved_cash) + toNum(portfolio.short_proceeds_locked) + toNum(portfolio.short_margin_locked);
  const positions = [
    ...portfolio.long_holdings.filter((h) => h.total_quantity > 0).map((h) => ({
      side: "LONG" as const, symbol: h.symbol, quantity: h.total_quantity,
      average: h.avg_entry_price, ltp: h.has_trades ? h.last_traded_price : null,
      pnl: h.unrealized_pnl, marginStatus: "",
    })),
    ...portfolio.short_positions.filter((p) => p.borrowed_quantity > 0).map((p) => ({
      side: "SHORT" as const, symbol: p.symbol, quantity: p.borrowed_quantity,
      average: p.avg_short_price, ltp: p.has_trades ? p.last_traded_price : null,
      pnl: p.unrealized_pnl, marginStatus: p.margin_status === "HEALTHY" ? "" : p.margin_status.replaceAll("_", " "),
    })),
  ].sort((a, b) => a.symbol.localeCompare(b.symbol) || a.side.localeCompare(b.side));

  const summaries = [
    ["Available Balance", formatINR(portfolio.available_cash)],
    ["Blocked Funds", formatINR(blocked)],
    ["Invested Value", formatINR(invested)],
    ["Holdings Value", formatINR(portfolio.long_market_value)],
    ["Realized P&L", formatSignedINR(portfolio.realized_pnl)],
    ["Unrealized P&L", formatSignedINR(unrealized)],
    ["Total P&L", formatSignedINR(portfolio.net_worth && portfolio.starting_net_worth ? netWorth - toNum(portfolio.starting_net_worth) : 0)],
    ["Total Portfolio Value", formatINR(netWorth)],
  ];

  return <div className="max-w-7xl mx-auto p-4 space-y-4">
    <section className="bg-terminal-panel border border-terminal-border rounded-lg p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2"><ShieldCheck className="w-4 h-4 text-terminal-orange" />
          <h2 className="text-xs font-bold uppercase tracking-wider text-white">Account Summary</h2></div>
        <span className="font-mono text-[10px] text-terminal-muted">Short borrow, collateral and margin remain subject to game limits.</span>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-2 font-mono text-xs">
        {summaries.map(([label, value]) => <div key={label} className={`bg-[#070A10] border rounded p-2.5 ${label === "Total Portfolio Value" ? "border-terminal-orange" : "border-terminal-border"}`}>
          <div className="text-[10px] text-terminal-muted">{label}</div><div className="font-bold text-white mt-0.5 tabular-nums">{value}</div>
        </div>)}
      </div>
      {(portfolio.short_positions.some((p) => p.borrowed_quantity > 0)) && <div className="text-[10px] text-amber-200">
        Short collateral: {formatINR(portfolio.short_proceeds_locked)} proceeds + {formatINR(portfolio.short_margin_locked)} margin • available borrow is finite and margin monitored.
      </div>}
    </section>

    <section className="bg-terminal-panel border border-terminal-border rounded overflow-hidden">
      <div className="px-4 py-2.5 border-b border-terminal-border bg-[#090D15] flex justify-between items-center">
        <h2 className="text-xs font-bold uppercase tracking-wider text-white">Positions ({positions.length})</h2>
        <span className="text-[10px] text-terminal-muted">P&amp;L uses the authoritative simulated mark; LTP appears only after an actual execution.</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left font-mono text-xs min-w-[800px]">
          <thead className="bg-[#070A10] text-[10px] uppercase text-terminal-muted"><tr>
            {["Side", "Symbol", "Net Qty", "Avg. Price", "LTP", "P&L"].map((title) => <th key={title} className="px-4 py-2">{title}</th>)}
          </tr></thead>
          <tbody className="divide-y divide-terminal-border/50">
            {positions.length === 0 ? <tr><td colSpan={6} className="px-4 py-6 text-center text-terminal-muted">No open positions.</td></tr> : positions.map((p) => {
              const pnl = toNum(p.pnl);
              return <tr key={`${p.side}-${p.symbol}`} onClick={() => { setSelectedSymbol(p.symbol); setActiveTab("TERMINAL"); }} className="hover:bg-white/[0.02] cursor-pointer">
                <td className={`px-4 py-2 font-bold ${p.side === "LONG" ? "text-emerald-300" : "text-rose-300"}`}>{p.side}{p.marginStatus && <span className="ml-2 text-[9px] text-amber-300">{p.marginStatus}</span>}</td>
                <td className="px-4 py-2 font-bold text-white">{p.symbol}</td>
                <td className="px-4 py-2 tabular-nums">{formatQty(p.quantity)}</td>
                <td className="px-4 py-2 tabular-nums">{formatPrice(p.average)}</td>
                <td className="px-4 py-2 tabular-nums">{p.ltp ? formatPrice(p.ltp) : <span className="text-terminal-muted">NO TRADE</span>}</td>
                <td className={`px-4 py-2 font-bold tabular-nums ${pnl >= 0 ? "text-emerald-300" : "text-rose-300"}`}>{formatSignedINR(pnl)}</td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
    </section>
  </div>;
}
