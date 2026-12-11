"use client";

/**
 * `MobileAccountView` — Account Summary on a phone.
 *
 * The desktop summary is an eight-cell metric band plus an eleven-column positions
 * table. Both are the wrong shape for 360 px: the band wraps into a wall of numbers and
 * the table needs a horizontal scrollbar to reach the P&L column, which is the one column
 * people came for.
 *
 * So the same numbers are regrouped into the three questions an account summary answers —
 *
 *   Balance      available cash, blocked funds
 *   Performance  realised, unrealised (MTM), total P&L
 *   Portfolio    invested, holdings value, net worth
 *
 * — and each position becomes a card that shows its own P&L at the top right, with the
 * figures that justify it underneath. Every value comes from the same
 * `useAccountValuation` derivation as the desktop: one source, no second opinion.
 *
 * What is deliberately NOT re-implemented: squaring off (it stays on the desktop table
 * and in Order Entry), the freshness logic, the valuation maths.
 */

import React from "react";
import { ArrowRight, RadioTower, ShieldCheck, TriangleAlert } from "lucide-react";
import { formatINR, formatPrice, formatQty, formatSignedINR, toNum } from "@/lib/format";
import { useAccountValuation } from "@/lib/useAccountValuation";
import { useTerminalStore } from "@/store/terminalStore";

export function MobileAccountView() {
  const portfolio = useTerminalStore((s) => s.portfolio);
  const accountFreshness = useTerminalStore((s) => s.accountFreshness);
  const setSelectedSymbol = useTerminalStore((s) => s.setSelectedSymbol);
  const setActiveTab = useTerminalStore((s) => s.setActiveTab);
  const { rows, totals, liveRows } = useAccountValuation();

  if (!portfolio) {
    return (
      <div className="md:hidden p-6 text-center text-xs text-terminal-muted">
        Join a tournament from the Lobby to see your account.
      </div>
    );
  }

  const live = accountFreshness.quotes.status === "LIVE";

  const group = (
    title: string,
    items: Array<{ label: string; value: string; tone?: string; hint?: string }>,
  ) => (
    <section className="rounded border border-terminal-border bg-terminal-panel overflow-hidden">
      <h2 className="px-3 py-1.5 text-[10px] font-bold uppercase tracking-widest text-terminal-muted border-b border-terminal-border bg-[#090D15]">
        {title}
      </h2>
      <dl className="divide-y divide-terminal-border/60">
        {items.map((item) => (
          <div key={item.label} className="flex items-baseline justify-between gap-2 px-3 py-1.5">
            <dt className="text-[11px] text-terminal-muted" title={item.hint}>
              {item.label}
            </dt>
            <dd className={`font-mono text-[12px] font-semibold tabular-nums ${item.tone ?? "text-white"}`}>
              {item.value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );

  return (
    <div className="md:hidden p-2 space-y-2" data-testid="mobile-account">
      <div className="flex items-center justify-between px-1">
        <h1 className="text-xs font-bold uppercase tracking-wider text-white">Account Summary</h1>
        <span
          className={`inline-flex items-center gap-1 font-mono text-[10px] ${
            live ? "text-emerald-300" : "text-amber-300"
          }`}
          title={`Account version ${accountFreshness.portfolioVersion} · ${liveRows}/${rows.length} rows at a live quote`}
        >
          {live ? <RadioTower className="w-3 h-3" /> : <TriangleAlert className="w-3 h-3" />}
          {live ? "LIVE" : "STALE"}
        </span>
      </div>

      {group("Balance", [
        { label: "Available Balance", value: formatINR(totals.availableCash), hint: "Uncommitted cash" },
        {
          label: "Blocked Funds",
          value: formatINR(totals.blocked),
          hint: "Working orders + short collateral",
        },
      ])}

      {group("Performance", [
        {
          label: "Realized P&L",
          value: formatSignedINR(totals.realizedPnl),
          tone: totals.realizedPnl >= 0 ? "text-emerald-300" : "text-rose-300",
          hint: "Closed trades, net of fees — moves only on an execution",
        },
        {
          label: "Unrealized P&L (MTM)",
          value: formatSignedINR(totals.unrealizedPnl),
          tone: totals.unrealizedPnl >= 0 ? "text-emerald-300" : "text-rose-300",
          hint: "Open positions at the official mark, re-valued on every quote",
        },
        {
          label: "Total P&L",
          value: formatSignedINR(totals.netPnl),
          tone: totals.netPnl >= 0 ? "text-emerald-300" : "text-rose-300",
          hint: "Net worth minus starting net worth",
        },
      ])}

      {group("Portfolio", [
        { label: "Invested Value", value: formatINR(totals.invested), hint: "Cost basis of open positions" },
        {
          label: "Holdings Value",
          value: formatINR(totals.longMarketValue),
          hint: "Long stocks at the official mark",
        },
        { label: "Net Worth", value: formatINR(totals.netWorth), tone: "text-terminal-orange" },
      ])}

      {toNum(portfolio.short_margin_locked) + toNum(portfolio.short_proceeds_locked) > 0 && (
        <section className="rounded border border-terminal-border bg-terminal-panel px-3 py-2">
          <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-widest text-amber-300">
            <ShieldCheck className="w-3 h-3" /> Short collateral
          </div>
          <div className="mt-1 space-y-0.5 font-mono text-[11px] text-terminal-muted">
            <div className="flex justify-between">
              <span>Sale proceeds locked</span>
              <span className="text-slate-200">{formatINR(portfolio.short_proceeds_locked)}</span>
            </div>
            <div className="flex justify-between">
              <span>Margin locked</span>
              <span className="text-slate-200">{formatINR(portfolio.short_margin_locked)}</span>
            </div>
            <div className="flex justify-between">
              <span>Buyback liability</span>
              <span className="text-slate-200">
                {formatINR(portfolio.short_liability ?? portfolio.short_buyback_liability)}
              </span>
            </div>
          </div>
        </section>
      )}

      <section className="space-y-1.5" data-testid="mobile-account-positions">
        <h2 className="px-1 text-[10px] font-bold uppercase tracking-widest text-terminal-muted">
          Positions ({rows.length})
        </h2>
        {rows.length === 0 ? (
          <p className="rounded border border-terminal-border bg-terminal-panel px-3 py-3 text-center text-[11px] text-terminal-muted">
            No open positions.
          </p>
        ) : (
          rows.map((position) => {
            const pnl = toNum(position.unrealizedPnl, 0);
            return (
              <article
                key={position.positionId ?? `${position.side}-${position.symbol}`}
                className="rounded border border-terminal-border bg-terminal-panel p-2"
                onClick={() => {
                  void setSelectedSymbol(position.symbol);
                  setActiveTab("TERMINAL");
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`text-[9px] font-black px-1 rounded ${
                        position.side === "LONG"
                          ? "bg-emerald-500/15 text-emerald-300"
                          : "bg-rose-500/15 text-rose-300"
                      }`}
                    >
                      {position.side}
                    </span>
                    <span className="font-mono text-xs font-bold text-white truncate">
                      {position.symbol}
                    </span>
                    <span className="font-mono text-[10px] text-terminal-muted">
                      {position.side === "SHORT" ? "-" : ""}
                      {formatQty(position.quantity)}
                    </span>
                  </div>
                  <span
                    className={`font-mono text-xs font-bold tabular-nums ${
                      pnl >= 0 ? "text-emerald-300" : "text-rose-300"
                    }`}
                  >
                    {formatSignedINR(pnl)}
                  </span>
                </div>
                <dl className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono text-[10px]">
                  <div className="flex justify-between">
                    <dt className="text-terminal-muted">Avg</dt>
                    <dd className="text-slate-200">{formatPrice(position.average)}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-terminal-muted">MTM</dt>
                    <dd className="text-slate-200">
                      {position.markPrice != null ? (
                        formatPrice(position.markPrice)
                      ) : (
                        <span className="text-amber-300">no quote</span>
                      )}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-terminal-muted">Value</dt>
                    <dd className="text-slate-200">
                      {position.marketValue != null ? formatINR(position.marketValue) : "—"}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-terminal-muted">Close est.</dt>
                    <dd
                      className={
                        position.estimatedNetClosePnl == null
                          ? "text-terminal-muted"
                          : toNum(position.estimatedNetClosePnl) >= 0
                            ? "text-emerald-300"
                            : "text-rose-300"
                      }
                    >
                      {position.estimatedNetClosePnl != null
                        ? formatSignedINR(position.estimatedNetClosePnl)
                        : "—"}
                    </dd>
                  </div>
                </dl>
                {position.marginStatus && (
                  <div className="mt-1 text-[10px] font-bold uppercase tracking-wide text-amber-300">
                    {position.marginStatus}
                  </div>
                )}
              </article>
            );
          })
        )}
      </section>

      <button
        type="button"
        onClick={() => setActiveTab("TERMINAL")}
        className="w-full min-h-[44px] rounded border border-terminal-border text-[11px] font-semibold text-terminal-orange flex items-center justify-center gap-1"
      >
        Back to trading <ArrowRight className="w-3 h-3" />
      </button>
    </div>
  );
}
