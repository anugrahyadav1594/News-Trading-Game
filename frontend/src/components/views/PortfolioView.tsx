"use client";

import React, { useMemo, useState } from "react";
import { Loader2, ShieldCheck, Square } from "lucide-react";
import { SquareOffDialog, type SquareOffTarget } from "@/components/SquareOffDialog";
import {
  formatINR,
  formatPrice,
  formatQty,
  formatSignedINR,
  isSquareOffPermittedInStatus,
  toNum,
} from "@/lib/format";
import { useStableStocks } from "@/lib/selectors";
import { useTerminalStore } from "@/store/terminalStore";

export function PortfolioView() {
  const portfolio = useTerminalStore((s) => s.portfolio);
  const stocks = useStableStocks();
  const setSelectedSymbol = useTerminalStore((s) => s.setSelectedSymbol);
  const setActiveTab = useTerminalStore((s) => s.setActiveTab);
  const activeGame = useTerminalStore((s) => s.activeGame);
  const clock = useTerminalStore((s) => s.clock);
  const refreshPrivateData = useTerminalStore((s) => s.refreshPrivateData);
  const refreshSymbolData = useTerminalStore((s) => s.refreshSymbolData);
  const [target, setTarget] = useState<SquareOffTarget | null>(null);
  const [squaringOff, setSquaringOff] = useState<string | null>(null);

  const positions = useMemo(() => {
    if (!portfolio) return [];
    const longs = (portfolio.long_holdings || [])
      .filter((h) => h.total_quantity > 0)
      .map((h) => ({
        side: "LONG" as const,
        // Carried through to the square-off request. Older holdings have no stored
        // id (the backend synthesises it), but when the server did send one we must
        // forward it rather than dropping it and making the symbol do the work.
        positionId: h.position_id ?? null,
        symbol: h.symbol,
        companyName: h.company_name,
        quantity: h.total_quantity,
        average: h.avg_entry_price,
        marketValue: h.market_value,
        ltp: h.has_trades ? h.last_traded_price : null,
        pnl: h.unrealized_pnl,
        marginStatus: "",
      }));
    const shorts = (portfolio.short_positions || [])
      .filter((p) => p.borrowed_quantity > 0)
      .map((p) => ({
        side: "SHORT" as const,
        positionId: p.position_id ?? null,
        symbol: p.symbol,
        companyName: p.company_name,
        quantity: p.borrowed_quantity,
        average: p.avg_short_price,
        marketValue: p.short_liability ?? "0",
        ltp: p.has_trades ? p.last_traded_price : null,
        pnl: p.unrealized_pnl,
        marginStatus: p.margin_status === "HEALTHY" ? "" : p.margin_status.replaceAll("_", " "),
      }));
    return [...longs, ...shorts].sort(
      (a, b) => a.symbol.localeCompare(b.symbol) || a.side.localeCompare(b.side)
    );
  }, [portfolio]);

  if (!portfolio) {
    return (
      <div className="max-w-4xl mx-auto p-8 text-center text-sm text-terminal-muted">
        Join a tournament to view your account summary and positions.
      </div>
    );
  }

  const available = toNum(portfolio.available_cash);
  // Funds committed to working orders and short collateral are blocked, not spent.
  const blocked =
    toNum(portfolio.order_reserved_cash) +
    toNum(portfolio.short_proceeds_locked) +
    toNum(portfolio.short_margin_locked);
  const invested = positions.reduce(
    (sum, position) => sum + toNum(position.average) * position.quantity,
    0
  );
  const holdingsValue = toNum(portfolio.long_market_value);
  const realized = toNum(portfolio.realized_pnl);
  const unrealized =
    toNum(portfolio.unrealized_long_pnl) + toNum(portfolio.unrealized_short_pnl);
  const totalPnl = realized + unrealized;
  const totalPortfolioValue = toNum(portfolio.net_worth);

  const summaries: Array<[string, string, string]> = [
    ["Available Balance", formatINR(available), "Uncommitted cash"],
    ["Blocked Funds", formatINR(blocked), "Working orders + short collateral"],
    ["Invested Value", formatINR(invested), "Cost basis of open positions"],
    ["Holdings Value", formatINR(holdingsValue), "Long stocks at market price"],
    ["Realized P&L", formatSignedINR(realized), "Closed trades"],
    ["Unrealized P&L", formatSignedINR(unrealized), "Open positions at market price"],
    ["Total P&L", formatSignedINR(totalPnl), "Realized + unrealized"],
    ["Total Portfolio Value", formatINR(totalPortfolioValue), "Cash + positions"],
  ];

  const status = clock?.status || activeGame?.status || "LOBBY";
  const squareOffAllowed = isSquareOffPermittedInStatus(status);

  const hasShorts = positions.some((position) => position.side === "SHORT");
  const shortNote = stocks
    .filter((stock) => stock.borrow_pool)
    .map((stock) => ({ symbol: stock.symbol, remaining: stock.borrow_pool?.remaining_shares ?? 0 }))
    .filter((item) => item.remaining < 0);

  return (
    <div className="max-w-7xl mx-auto p-4 space-y-4">
      <section className="bg-terminal-panel border border-terminal-border rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-terminal-orange" />
            <h2 className="text-xs font-bold uppercase tracking-wider text-white">Account Summary</h2>
          </div>
          <span className="font-mono text-[10px] text-terminal-muted">
            Valuations use the live market price; LTP is shown only after a real execution.
          </span>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-2 font-mono text-xs">
          {summaries.map(([label, value, hint]) => (
            <div
              key={label}
              className={`bg-[#070A10] border rounded p-2.5 ${
                label === "Total Portfolio Value" ? "border-terminal-orange" : "border-terminal-border"
              }`}
              title={hint}
            >
              <div className="text-[10px] text-terminal-muted">{label}</div>
              <div className="font-bold text-white mt-0.5 tabular-nums">{value}</div>
            </div>
          ))}
        </div>
        {toNum(portfolio.unfunded_settlement_debt) > 0 && (
          <div className="text-[10px] text-rose-300">
            Unfunded settlement obligation: {formatINR(portfolio.unfunded_settlement_debt)}
          </div>
        )}
        {hasShorts && (
          <div className="text-[10px] text-amber-200 space-y-0.5">
            <div>
              Short positions are collateralised: {formatINR(portfolio.short_proceeds_locked)} sale proceeds
              {" "}+ {formatINR(portfolio.short_margin_locked)} margin are held as blocked funds.
            </div>
            <div>
              Short buyback liability: {formatINR(portfolio.short_liability ?? portfolio.short_buyback_liability)} · borrow supply is finite and
              monitored against maintenance margin.
            </div>
            {shortNote.length > 0 && (
              <div>Borrow pool exhausted for {shortNote.map((item) => item.symbol).join(", ")}.</div>
            )}
          </div>
        )}
      </section>

      <section className="bg-terminal-panel border border-terminal-border rounded overflow-hidden">
        <div className="px-4 py-2.5 border-b border-terminal-border bg-[#090D15] flex justify-between items-center">
          <h2 className="text-xs font-bold uppercase tracking-wider text-white">
            Positions ({positions.length})
          </h2>
          <span className="text-[10px] text-terminal-muted">
            Long and short exposures in one table. P&amp;L is marked at the live market price.
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left font-mono text-xs min-w-[860px]">
            <thead className="bg-[#070A10] text-[10px] uppercase text-terminal-muted">
              <tr>
                {["Side", "Symbol", "Net Qty", "Avg. Price", "LTP", "Market Value", "P&L", "Actions"].map((title) => (
                  <th
                    key={title}
                    className={`px-4 py-2 ${title === "Actions" ? "text-right" : ""}`}
                  >
                    {title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-terminal-border/50">
              {positions.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-6 text-center text-terminal-muted">
                    No open positions.
                  </td>
                </tr>
              ) : (
                positions.map((position) => {
                  const pnl = toNum(position.pnl);
                  return (
                    <tr
                      key={`${position.side}-${position.symbol}`}
                      onClick={() => { void setSelectedSymbol(position.symbol); setActiveTab("TERMINAL"); }}
                      className="hover:bg-white/[0.02] cursor-pointer"
                    >
                      <td className={`px-4 py-2 font-bold ${position.side === "LONG" ? "text-emerald-300" : "text-rose-300"}`}>
                        {position.side}
                        {position.marginStatus && (
                          <span className="ml-2 text-[9px] text-amber-300">{position.marginStatus}</span>
                        )}
                      </td>
                      <td className="px-4 py-2 font-bold text-white">{position.symbol}</td>
                      <td className="px-4 py-2 tabular-nums">
                        {position.side === "SHORT" ? "-" : ""}{formatQty(position.quantity)}
                      </td>
                      <td className="px-4 py-2 tabular-nums">{formatPrice(position.average)}</td>
                      <td className="px-4 py-2 tabular-nums">
                        {position.ltp ? formatPrice(position.ltp) : <span className="text-terminal-muted">NO TRADE</span>}
                      </td>
                      <td className="px-4 py-2 tabular-nums">{formatINR(position.marketValue)}</td>
                      <td className={`px-4 py-2 font-bold tabular-nums ${pnl >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
                        {formatSignedINR(pnl)}
                      </td>
                      <td className="px-4 py-2 text-right">
                        {squaringOff === position.symbol ? (
                          <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded border border-terminal-border bg-terminal-elevated text-[10px] font-bold text-terminal-muted">
                            <Loader2 className="w-3 h-3 animate-spin" /> PROCESSING
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (!squareOffAllowed || squaringOff) return;
                              setTarget({
                                symbol: position.symbol,
                                side: position.side,
                                positionId: position.positionId,
                                quantity: position.quantity,
                                average: String(position.average),
                                indicativePrice: position.ltp ?? null,
                              });
                            }}
                            disabled={!squareOffAllowed || squaringOff !== null}
                            title={
                              squareOffAllowed
                                ? `Close the entire ${position.side} ${position.symbol} position at market`
                                : "Squaring off is available while trading or in the settlement window"
                            }
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-rose-500/50 bg-rose-500/10 text-[10px] font-bold uppercase tracking-wide text-rose-300 hover:bg-rose-500/20 hover:border-rose-400 disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            <Square className="w-3 h-3" /> Square Off
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {target && activeGame && (
        <SquareOffDialog
          target={target}
          gameId={activeGame.game_id}
          onClose={() => setTarget(null)}
          onSettled={async (symbol) => {
            setSquaringOff(symbol);
            try {
              await Promise.all([refreshPrivateData(), refreshSymbolData(symbol)]);
            } finally {
              setSquaringOff(null);
            }
          }}
        />
      )}
    </div>
  );
}
