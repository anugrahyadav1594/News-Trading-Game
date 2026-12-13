"use client";

/**
 * `MobileAccountView` — Account Summary on a phone, and the place positions are closed.
 *
 * WHAT THIS SCREEN EXISTS TO ANSWER
 * ---------------------------------
 *   1. How much capital is available?      (the overview band)
 *   2. How is the account performing?      (the performance band)
 *   3. Which positions can I close now?    (the position cards, each with Square Off)
 *
 * Then: get back to trading with the released capital. That is the whole page.
 *
 * WHY SQUARE OFF LIVES HERE
 * -------------------------
 * It used to live only in the desktop positions table, so a participant on a phone had
 * no way to close anything: capital and short collateral stayed locked until they found
 * a desktop. The Account tab is where positions already are, so the button belongs on
 * the position card.
 *
 * The dialog is the EXISTING `SquareOffDialog`, unchanged. It owns the server-side
 * preview, the long-versus-short resolution, the fees and net-close estimate, the
 * confirmation, the market execution, the receipt, and the identity validation that
 * refuses to close a different book than the row it was opened from. Nothing about
 * closing is re-implemented here: this file chooses a target and re-renders.
 *
 * POSITION IDENTITY
 * -----------------
 * A stock can carry a long AND a short at the same time. Every card is keyed and
 * targeted by `positionId` (`<game>:<stock>:<SIDE>`), with `side` and `symbol` passed
 * alongside it, so the dialog names the exact book. Nothing here infers the side from
 * the symbol.
 *
 * WHAT IS *NOT* RE-IMPLEMENTED: the valuation (`useAccountValuation`), the refresh and
 * reconciliation (`refreshPrivateData` / `refreshSymbolData`, which let the portfolio
 * version and the socket decide what is newest), and squaring off itself.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, Loader2, RadioTower, Square, TriangleAlert, Wallet } from "lucide-react";
import { formatINR, formatPrice, formatQty, formatSignedINR, isSquareOffPermittedInStatus, toNum } from "@/lib/format";
import { useAccountValuation } from "@/lib/useAccountValuation";
import { useTerminalStore } from "@/store/terminalStore";
import { SquareOffDialog, type SquareOffTarget } from "@/components/SquareOffDialog";
import type { AccountPositionRow } from "@/lib/accountValuation";
import type { PositionRow } from "@/lib/accountSync";

/** Tone for a signed money value. Shared by every number on the page. */
function pnlTone(value: number): string {
  return value > 0 ? "text-emerald-300" : value < 0 ? "text-rose-300" : "text-slate-300";
}

export function MobileAccountView() {
  const portfolio = useTerminalStore((s) => s.portfolio);
  const activeGame = useTerminalStore((s) => s.activeGame);
  const clock = useTerminalStore((s) => s.clock);
  const accountFreshness = useTerminalStore((s) => s.accountFreshness);
  const setSelectedSymbol = useTerminalStore((s) => s.setSelectedSymbol);
  const setActiveTab = useTerminalStore((s) => s.setActiveTab);
  const refreshPrivateData = useTerminalStore((s) => s.refreshPrivateData);
  const refreshSymbolData = useTerminalStore((s) => s.refreshSymbolData);

  const { rows, totals, liveRows } = useAccountValuation();

  /** The exact book being closed, or null. */
  const [target, setTarget] = useState<SquareOffTarget | null>(null);
  /** The `positionId` currently mid-close, so its card can say so and no second one starts. */
  const [busy, setBusy] = useState<string | null>(null);
  /** Guards a double-tap on the same button before React has re-rendered `busy`. */
  const busyRef = useRef<string | null>(null);

  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  const status = clock?.status || activeGame?.status || "LOBBY";
  // The exchange's own phase rule. The mobile screen must not invent a second one.
  const squareOffAllowed = isSquareOffPermittedInStatus(status);

  /**
   * After a close: ask for the authoritative snapshot and the affected symbol once.
   *
   * Which one wins is not decided here — `refreshPrivateData` installs only a snapshot
   * that is newer by portfolio version, and the socket frame follows the same rule. A
   * closed book therefore leaves the list when the SERVER says it is gone, and a partial
   * close shows the server's remaining quantity. Nothing is removed locally.
   */
  const onSettled = useCallback(
    async (row: PositionRow) => {
      setBusy(row.positionId ?? `${row.side}-${row.symbol}`);
      try {
        await refreshPrivateData();
        await refreshSymbolData(row.symbol);
      } finally {
        setBusy(null);
      }
    },
    [refreshPrivateData, refreshSymbolData],
  );

  const openSquareOff = useCallback(
    (position: AccountPositionRow) => {
      // One close at a time: a second tap while the first is executing would submit a
      // second market order for a book that may already be flat.
      if (busyRef.current !== null || !squareOffAllowed) return;
      setTarget({
        symbol: position.symbol,
        side: position.side,
        positionId: position.positionId,
        quantity: position.quantity,
        average: position.average,
        indicativePrice: position.executablePrice,
      });
    },
    [squareOffAllowed],
  );

  const viewInTrade = useCallback(
    (symbol: string) => {
      void setSelectedSymbol(symbol);
      setActiveTab("TERMINAL");
    },
    [setSelectedSymbol, setActiveTab],
  );

  if (!portfolio) {
    return (
      <div className="lg:hidden p-6 text-center text-xs text-terminal-muted">
        Join a tournament from the Lobby to see your account.
      </div>
    );
  }

  const live = accountFreshness.quotes.status === "LIVE";
  const noPositions = rows.length === 0;

  /** A compact metric tile: the value is the only thing at full size. */
  const metric = (label: string, value: string, hint: string, tone = "text-white") => (
    <div
      key={label}
      className="rounded border border-terminal-border bg-terminal-panel px-2 py-1.5 min-w-0"
      title={hint}
    >
      <div className="text-[9px] uppercase tracking-wider text-terminal-muted leading-tight">{label}</div>
      <div className={`font-mono text-[12px] font-bold tabular-nums truncate ${tone}`}>{value}</div>
    </div>
  );

  /** A labelled figure inside a band: label left, value right. */
  const line = (label: string, value: string, hint?: string, tone = "text-slate-200") => (
    <div key={label} className="flex items-baseline justify-between gap-2 px-3 py-1">
      <dt className="text-[11px] text-terminal-muted min-w-0 truncate" title={hint}>
        {label}
      </dt>
      <dd className={`font-mono text-[12px] font-semibold tabular-nums shrink-0 ${tone}`}>{value}</dd>
    </div>
  );

  const band = (title: string, children: React.ReactNode) => (
    <section className="rounded border border-terminal-border bg-terminal-panel overflow-hidden">
      <h2 className="px-3 py-1.5 text-[10px] font-bold uppercase tracking-widest text-terminal-muted border-b border-terminal-border bg-[#090D15]">
        {title}
      </h2>
      <dl className="divide-y divide-terminal-border/60">{children}</dl>
    </section>
  );

  return (
    <div className="lg:hidden p-2 space-y-2" data-testid="mobile-account">
      {/* ---- header ------------------------------------------------------- */}
      <div className="flex items-center justify-between px-1 gap-2">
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

      {/* ---- A. overview -------------------------------------------------- */}
      {/*
        Four tiles in two rows. Fixed 2-column grid, never a horizontal scroller: these
        are the numbers a participant checks between trades, and swiping to read one is
        the failure this replaces.
      */}
      <div className="grid grid-cols-2 gap-1.5" data-testid="mobile-account-overview">
        {metric(
          "Available Balance",
          formatINR(totals.availableCash),
          "Uncommitted cash, available for new orders",
        )}
        {metric(
          "Blocked Funds",
          formatINR(totals.blocked),
          "Working orders + short collateral",
          "text-amber-200",
        )}
        {metric(
          "Net Worth",
          formatINR(totals.netWorth),
          "Cash + long holdings − short liability, at the official mark",
          "text-terminal-orange",
        )}
        {metric(
          "Total P&L",
          formatSignedINR(totals.netPnl),
          "Net worth minus starting net worth",
          pnlTone(totals.netPnl),
        )}
      </div>

      {/* ---- B. performance ----------------------------------------------- */}
      {band(
        "Performance",
        <>
          {line(
            "Realized P&L",
            formatSignedINR(totals.realizedPnl),
            "Closed trades, net of fees — moves only on an execution",
            pnlTone(totals.realizedPnl),
          )}
          {line(
            "Unrealized P&L (MTM)",
            formatSignedINR(totals.unrealizedPnl),
            "Open positions at the official mark, re-valued on every quote",
            pnlTone(totals.unrealizedPnl),
          )}
          {line(
            "Close Estimate (net)",
            formatSignedINR(totals.executablePnl),
            "If every open position were closed now at the executable side, after fees",
            pnlTone(totals.executablePnl),
          )}
          {line(
            "Holdings Value",
            formatINR(totals.longMarketValue),
            "Long stocks at the official mark",
          )}
        </>,
      )}

      {/* ---- C. positions ------------------------------------------------- */}
      <section className="space-y-1.5" data-testid="mobile-account-positions">
        <div className="flex items-center justify-between px-1">
          <h2 className="text-[10px] font-bold uppercase tracking-widest text-terminal-muted">
            Open Positions ({rows.length})
          </h2>
          {!squareOffAllowed && !noPositions && (
            <span className="text-[10px] font-mono text-amber-300" data-testid="mobile-square-off-phase">
              {status === "COMPLETED" ? "Tournament complete" : "Square off unavailable"}
            </span>
          )}
        </div>

        {noPositions ? (
          /*
           * An empty state that says what to do next, not an empty container. This is
           * also what a participant sees immediately after their last close.
           */
          <div
            className="rounded border border-terminal-border bg-terminal-panel px-3 py-5 text-center space-y-1"
            data-testid="mobile-account-empty"
          >
            <p className="text-[11px] font-semibold text-white">No open positions</p>
            <p className="text-[10px] text-terminal-muted">
              Your capital is fully available. Open a position from the Trading Floor.
            </p>
          </div>
        ) : (
          rows.map((position) => {
            const pnl = toNum(position.unrealizedPnl, 0);
            const key = position.positionId ?? `${position.side}-${position.symbol}`;
            const closing = busy === key;
            const isLong = position.side === "LONG";
            return (
              /*
               * The card is NOT clickable. It used to be, and adding a button inside a
               * clickable container is how a square-off becomes a navigation. The two
               * actions are separate, explicitly labelled controls.
               */
              <article
                key={key}
                data-testid={`mobile-position-${position.side}-${position.symbol}`}
                className="rounded border border-terminal-border bg-terminal-panel overflow-hidden"
              >
                {/* Top row: side, symbol, quantity, P&L */}
                <div className="flex items-center justify-between gap-2 px-2 pt-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      data-testid="position-side"
                      className={`text-[9px] font-black px-1 rounded shrink-0 ${
                        isLong
                          ? "bg-emerald-500/15 text-emerald-300"
                          : "bg-rose-500/15 text-rose-300"
                      }`}
                    >
                      {position.side}
                    </span>
                    <span className="font-mono text-xs font-bold text-white truncate">
                      {position.symbol}
                    </span>
                    <span className="font-mono text-[10px] text-terminal-muted shrink-0">
                      {isLong ? "" : "-"}
                      {formatQty(position.quantity)}
                    </span>
                  </div>
                  <span
                    className={`font-mono text-xs font-bold tabular-nums shrink-0 ${pnlTone(pnl)}`}
                    title="Unrealised P&L at the official mark"
                  >
                    {formatSignedINR(pnl)}
                  </span>
                </div>

                {/* Information section: two columns, four figures. */}
                <dl className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 px-2 font-mono text-[10px]">
                  <div className="flex justify-between gap-1">
                    <dt className="text-terminal-muted">Avg</dt>
                    <dd className="text-slate-200 truncate">{formatPrice(position.average)}</dd>
                  </div>
                  <div className="flex justify-between gap-1">
                    <dt className="text-terminal-muted">MTM</dt>
                    <dd className="text-slate-200 truncate">
                      {position.markPrice != null ? (
                        formatPrice(position.markPrice)
                      ) : (
                        <span className="text-amber-300">no quote</span>
                      )}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-1">
                    <dt className="text-terminal-muted">Value</dt>
                    <dd className="text-slate-200 truncate">
                      {position.marketValue != null ? formatINR(position.marketValue) : "—"}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-1">
                    <dt className="text-terminal-muted">Close est.</dt>
                    <dd
                      className={
                        position.estimatedNetClosePnl == null
                          ? "text-terminal-muted"
                          : pnlTone(toNum(position.estimatedNetClosePnl))
                      }
                      title="Signed rupees a square off would put in the bank at the executable side, after the estimated fee"
                    >
                      {position.estimatedNetClosePnl != null
                        ? formatSignedINR(toNum(position.estimatedNetClosePnl))
                        : "—"}
                    </dd>
                  </div>
                </dl>

                {position.marginStatus && (
                  <div className="px-2 pt-0.5 text-[9px] font-bold uppercase tracking-wide text-amber-300">
                    {position.marginStatus}
                  </div>
                )}

                {/* Action section: two independent, labelled controls. */}
                <div className="mt-1.5 grid grid-cols-2 gap-1.5 px-2 pb-2">
                  <button
                    type="button"
                    onClick={() => void viewInTrade(position.symbol)}
                    aria-label={`View ${position.side} ${position.symbol} in Trade`}
                    data-testid={`view-in-trade-${position.side}-${position.symbol}`}
                    className="min-h-[44px] rounded border border-terminal-border text-[11px] font-semibold text-terminal-muted flex items-center justify-center gap-1 active:text-white"
                  >
                    <Wallet className="w-3.5 h-3.5" /> View in Trade
                  </button>
                  <button
                    type="button"
                    onClick={() => openSquareOff(position)}
                    disabled={!squareOffAllowed || busy !== null}
                    aria-label={`Square off ${position.side} ${formatQty(position.quantity)} ${position.symbol}`}
                    data-testid={`square-off-${position.side}-${position.symbol}`}
                    title={
                      squareOffAllowed
                        ? `Close the entire ${position.side} ${position.symbol} position at market`
                        : "Squaring off is available while trading and during the short-settlement window"
                    }
                    className="min-h-[44px] rounded border border-rose-500/50 bg-rose-500/10 text-[11px] font-bold uppercase tracking-wide text-rose-300 flex items-center justify-center gap-1 active:bg-rose-500/25 disabled:opacity-40"
                  >
                    {closing ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" /> Closing…
                      </>
                    ) : (
                      <>
                        <Square className="w-3.5 h-3.5" /> Square Off
                      </>
                    )}
                  </button>
                </div>
              </article>
            );
          })
        )}
      </section>

      {/* ---- D. trading continuation -------------------------------------- */}
      <button
        type="button"
        onClick={() => setActiveTab("TERMINAL")}
        data-testid="mobile-account-back-to-trade"
        className="w-full min-h-[44px] rounded border border-terminal-border text-[11px] font-semibold text-terminal-orange flex items-center justify-center gap-1"
      >
        Back to Trading Floor <ArrowRight className="w-3.5 h-3.5" />
      </button>

      {/*
        The EXISTING dialog. It is mounted only while a target is chosen; it fetches its
        own preview, performs the execution and shows the receipt. `onSettled` refreshes
        the account and the symbol, and the reconciliation rules decide what lands.
      */}
      {target && activeGame && (
        <SquareOffDialog
          target={target}
          gameId={activeGame.game_id}
          onClose={() => setTarget(null)}
          onSettled={onSettled}
        />
      )}
    </div>
  );
}
