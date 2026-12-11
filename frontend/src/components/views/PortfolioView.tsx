"use client";

import React, { useMemo, useState } from "react";
import { Loader2, RadioTower, ShieldCheck, Square, TriangleAlert } from "lucide-react";
import { SquareOffDialog, type SquareOffTarget } from "@/components/SquareOffDialog";
import type { PositionRow, QuoteFreshness } from "@/lib/accountSync";
import { useAccountValuation } from "@/lib/useAccountValuation";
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
import type { StockMarketItem } from "@/types/exchange";

/**
 * The positions table shows **two** P&L numbers per row, and that is the point.
 *
 * ``MTM P&L`` is what the position is worth at the official mark: it answers "has
 * the price moved in my favour?".
 *
 * ``Close estimate`` is what a square off would actually put in the bank right
 * now, at the executable side of the quote (bid for a long, ask for a short) and
 * net of the estimated fee: it answers "what do I get if I press the button?".
 *
 * A green MTM with a red close estimate is a normal, honest state -- the spread --
 * and the participant is told so instead of being shown only the flattering
 * number. The row's cash figures come from the server snapshot; only the marks are
 * re-derived locally from the latest quote.
 */
export function PortfolioView() {
  const portfolio = useTerminalStore((s) => s.portfolio);
  const accountFreshness = useTerminalStore((s) => s.accountFreshness);
  const stocks = useStableStocks();
  const setSelectedSymbol = useTerminalStore((s) => s.setSelectedSymbol);
  const setActiveTab = useTerminalStore((s) => s.setActiveTab);
  const activeGame = useTerminalStore((s) => s.activeGame);
  const clock = useTerminalStore((s) => s.clock);
  const refreshPrivateData = useTerminalStore((s) => s.refreshPrivateData);
  const refreshSymbolData = useTerminalStore((s) => s.refreshSymbolData);
  const [target, setTarget] = useState<SquareOffTarget | null>(null);
  const [squaringOff, setSquaringOff] = useState<string | null>(null);

  /*
   * Rows AND totals from one derivation.
   *
   * These used to come from two functions: the rows re-derived their marks from the
   * live quote while `accountTotals` copied `unrealized_pnl_total`, `long_market_value`
   * and `net_worth` out of the snapshot. The rows therefore moved on a tick and the
   * summary band did not — the same account showing two different P&Ls on one screen.
   * `useAccountValuation` computes both from the same marks.
   */
  const { rows, totals, liveRows } = useAccountValuation();

  if (!portfolio) {
    return (
      <div className="max-w-4xl mx-auto p-8 text-center text-sm text-terminal-muted">
        Join a tournament to view your account summary and positions.
      </div>
    );
  }

  const status = clock?.status || activeGame?.status || "LOBBY";
  const squareOffAllowed = isSquareOffPermittedInStatus(status);

  const summaries: Array<[string, string, string]> = [
    ["Available Balance", formatINR(totals.availableCash), "Uncommitted cash"],
    ["Blocked Funds", formatINR(totals.blocked), "Working orders + short collateral"],
    ["Invested Value", formatINR(totals.invested), "Cost basis of open positions"],
    ["Holdings Value", formatINR(totals.longMarketValue), "Long stocks at the official mark"],
    ["Realized P&L", formatSignedINR(totals.realizedPnl), "Closed trades, net of fees"],
    [
      "MTM P&L",
      formatSignedINR(totals.unrealizedPnl),
      "Open positions at the official mark, re-valued on every published quote",
    ],
    [
      "Close Estimate (net)",
      formatSignedINR(totals.executablePnl),
      "If every open position were closed now at the executable side, after fees",
    ],
    ["Total Portfolio Value", formatINR(totals.netWorth), "Cash + positions at the official mark"],
  ];

  const hasShorts = rows.some((position) => position.side === "SHORT");
  const shortNote = stocks
    .filter((stock) => stock.borrow_pool)
    .map((stock) => ({ symbol: stock.symbol, remaining: stock.borrow_pool?.remaining_shares ?? 0 }))
    .filter((item) => item.remaining < 0);

  return (
    <div className="max-w-7xl mx-auto p-4 space-y-4">
      <section className="bg-terminal-panel border border-terminal-border rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-terminal-orange" />
            <h2 className="text-xs font-bold uppercase tracking-wider text-white">Account Summary</h2>
          </div>
          <FreshnessBadge
            freshness={accountFreshness.quotes}
            version={accountFreshness.portfolioVersion}
            serverTimestamp={accountFreshness.serverTimestamp}
          />
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-2 font-mono text-xs">
          {summaries.map(([label, value, hint]) => (
            <div
              key={label}
              className={`bg-[#070A10] border rounded p-2.5 ${
                label === "Total Portfolio Value"
                  ? "border-terminal-orange"
                  : label === "Close Estimate (net)"
                    ? "border-sky-500/40"
                    : "border-terminal-border"
              }`}
              title={hint}
            >
              <div className="text-[10px] text-terminal-muted">{label}</div>
              <div className="font-bold text-white mt-0.5 tabular-nums">{value}</div>
            </div>
          ))}
        </div>
        <p className="font-mono text-[10px] text-terminal-muted">
          <strong className="text-slate-300">MTM P&amp;L</strong> values every open position at the
          official mark. <strong className="text-slate-300">Close Estimate</strong> is what a square
          off would realise right now — a long sells at the bid, a short buys back at the ask, and
          fees are deducted. They differ by the spread; that difference is real, not an error.{" "}
          <span data-testid="valuation-live-note">
            Marks are re-valued on every market frame ({liveRows}/{rows.length} rows priced from a
            live quote); cash and realised P&amp;L only move on an actual execution.
          </span>
        </p>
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
        <div className="px-4 py-2.5 border-b border-terminal-border bg-[#090D15] flex justify-between items-center flex-wrap gap-1">
          <h2 className="text-xs font-bold uppercase tracking-wider text-white">
            Positions ({rows.length})
          </h2>
          <span className="text-[10px] text-terminal-muted">
            Quantity, cost and cash are server-authoritative. Mark and close estimate are re-derived
            from the latest quote.
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left font-mono text-xs min-w-[1120px]">
            <thead className="bg-[#070A10] text-[10px] uppercase text-terminal-muted">
              <tr>
                {[
                  "Side",
                  "Symbol",
                  "Qty",
                  "Avg. Entry",
                  "Mark",
                  "Close Price",
                  "Value",
                  "MTM P&L",
                  "Close Estimate",
                  "Quote",
                  "Actions",
                ].map((title) => (
                  <th
                    key={title}
                    className={`px-3 py-2 ${title === "Actions" ? "text-right" : ""}`}
                    title={
                      title === "Mark"
                        ? "Official MTM mark used for valuation"
                        : title === "Close Price"
                          ? "Executable side of the quote: bid for a long, ask for a short"
                          : title === "MTM P&L"
                            ? "Worth on paper, at the official mark"
                            : title === "Close Estimate"
                              ? "Realised if closed now, at the executable price, after fees"
                              : undefined
                    }
                  >
                    {title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-terminal-border/50">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={11} className="px-4 py-6 text-center text-terminal-muted">
                    No open positions.
                  </td>
                </tr>
              ) : (
                rows.map((position) => {
                  const mtm = position.unrealizedPnl == null ? null : toNum(position.unrealizedPnl);
                  const executable =
                    position.estimatedNetClosePnl == null ? null : toNum(position.estimatedNetClosePnl);
                  const rowKey = position.positionId ?? `${position.side}-${position.symbol}`;
                  const busy = squaringOff === rowKey;
                  return (
                    <tr
                      key={rowKey}
                      onClick={() => {
                        void setSelectedSymbol(position.symbol);
                        setActiveTab("TERMINAL");
                      }}
                      className="hover:bg-white/[0.02] cursor-pointer"
                    >
                      <td className={`px-3 py-2 font-bold ${position.side === "LONG" ? "text-emerald-300" : "text-rose-300"}`}>
                        {position.side}
                        {position.marginStatus && (
                          <span className="ml-2 text-[9px] text-amber-300">{position.marginStatus}</span>
                        )}
                      </td>
                      <td className="px-3 py-2 font-bold text-white">{position.symbol}</td>
                      <td className="px-3 py-2 tabular-nums">
                        {position.side === "SHORT" ? "-" : ""}{formatQty(position.quantity)}
                      </td>
                      <td className="px-3 py-2 tabular-nums">{formatPrice(position.average)}</td>
                      <td className="px-3 py-2 tabular-nums">
                        {position.markPrice != null ? (
                          formatPrice(position.markPrice)
                        ) : (
                          <span className="text-terminal-muted">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {position.executablePrice != null ? (
                          formatPrice(position.executablePrice)
                        ) : (
                          <span className="text-terminal-muted">NO QUOTE</span>
                        )}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {position.marketValue != null ? formatINR(position.marketValue) : "—"}
                      </td>
                      <td
                        className={`px-3 py-2 font-bold tabular-nums ${
                          mtm == null ? "text-terminal-muted" : mtm >= 0 ? "text-emerald-300" : "text-rose-300"
                        }`}
                        title={
                          position.markPrice != null
                            ? `(${formatPrice(position.markPrice)} − ${formatPrice(position.average)}) × ${formatQty(position.quantity)}`
                            : "No mark available"
                        }
                      >
                        {mtm == null ? "—" : formatSignedINR(mtm)}
                      </td>
                      <td
                        className={`px-3 py-2 font-bold tabular-nums ${
                          executable == null
                            ? "text-terminal-muted"
                            : executable >= 0
                              ? "text-emerald-300"
                              : "text-rose-300"
                        }`}
                        title={
                          position.executablePrice != null
                            ? `Close ${formatQty(position.quantity)} @ ${formatPrice(position.executablePrice)}${
                                position.estimatedCloseFee != null
                                  ? ` less ${formatINR(position.estimatedCloseFee)} estimated fee`
                                  : ""
                              }`
                            : "No executable quote available"
                        }
                      >
                        {executable == null ? "—" : formatSignedINR(executable)}
                      </td>
                      <td className="px-3 py-2">
                        <QuoteDot freshness={position.freshness} />
                      </td>
                      <td className="px-3 py-2 text-right">
                        {busy ? (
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
                                average: position.average,
                                indicativePrice: position.executablePrice,
                              });
                            }}
                            disabled={!squareOffAllowed || squaringOff !== null}
                            title={
                              squareOffAllowed
                                ? `Close the entire ${position.side} ${position.symbol} position at market (est. ${position.executablePnl ? formatSignedINR(position.executablePnl) : "—"})`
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
          onSettled={async (row: PositionRow) => {
            setSquaringOff(row.positionId ?? `${row.side}-${row.symbol}`);
            try {
              // The server's snapshot is authoritative; ask for it once, then let
              // the socket frame (if it arrives first) win by version.
              await Promise.all([refreshPrivateData(), refreshSymbolData(row.symbol)]);
            } finally {
              setSquaringOff(null);
            }
          }}
        />
      )}
    </div>
  );
}

function QuoteDot({ freshness }: { freshness: QuoteFreshness }) {
  const title =
    freshness.status === "LIVE"
      ? `Quote fresh (${(freshness.ageMs ?? 0) / 1000}s old)`
      : freshness.status === "STALE"
        ? `Quote stale (${((freshness.ageMs ?? 0) / 1000).toFixed(1)}s old) — values may have moved`
        : "No quote received for this instrument";
  const tone =
    freshness.status === "LIVE"
      ? "bg-emerald-400"
      : freshness.status === "STALE"
        ? "bg-amber-400"
        : "bg-slate-600";
  return (
    <span
      className={`inline-block w-2 h-2 rounded-full ${tone}`}
      title={title}
      aria-label={title}
      role="img"
    />
  );
}

function FreshnessBadge({
  freshness,
  version,
  serverTimestamp,
}: {
  freshness: QuoteFreshness;
  version: number;
  serverTimestamp: string | null;
}) {
  const stale = freshness.status === "STALE";
  const noQuote = freshness.status === "NO_QUOTE";
  const stamp = serverTimestamp ? new Date(serverTimestamp) : null;
  return (
    <span
      className={`inline-flex items-center gap-1.5 font-mono text-[10px] ${
        stale || noQuote ? "text-amber-300" : "text-emerald-300"
      }`}
      title={
        stamp
          ? `Account version ${version}, computed ${stamp.toLocaleTimeString()}`
          : `Account version ${version}`
      }
    >
      {stale || noQuote ? <TriangleAlert className="w-3 h-3" /> : <RadioTower className="w-3 h-3" />}
      {noQuote
        ? "NO QUOTE"
        : stale
          ? `QUOTES STALE (${(((freshness.ageMs ?? 0) / 1000) | 0)}s)`
          : "QUOTES LIVE"}
      <span className="text-terminal-muted">· v{version}</span>
    </span>
  );
}
