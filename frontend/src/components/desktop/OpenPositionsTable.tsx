"use client";

import React, { useState } from "react";
import { Loader2, Square } from "lucide-react";
import { SquareOffDialog, type SquareOffTarget } from "@/components/SquareOffDialog";
import type { PositionRow } from "@/lib/accountSync";
import { useAccountValuation } from "@/lib/useAccountValuation";
import {
  formatPrice,
  formatQty,
  formatSignedINR,
  isSquareOffPermittedInStatus,
  toNum,
} from "@/lib/format";
import { useTerminalStore } from "@/store/terminalStore";

/**
 * `OpenPositionsTable` — the Trading Floor's own Open Positions table (desktop only).
 *
 * DESKTOP-ONLY BY CONSTRUCTION. It lives under `components/desktop/`, is mounted only
 * inside the `hidden lg:grid` Trading Floor, and is imported by nothing on the narrow
 * layout. The narrow screens keep their own position surface (`MobileAccountView`), which
 * this file does not touch or share.
 *
 * What it is NOT: a second source of truth. Rows and totals come from
 * `useAccountValuation`, the same derivation the Account Summary screen uses, so the two
 * surfaces cannot disagree — quantity, cost and cash are server-authoritative, and the
 * mark is re-derived from the latest published quote on every market frame.
 *
 * It shows the tight set of columns a trader needs while working the floor: side,
 * instrument, net quantity, average, mark, live MTM P&L, and the close action. The longer
 * column set (executable close price, value, estimated net close, quote freshness) stays
 * on Account Summary, which is the screen for examining a book rather than watching it.
 */
export function OpenPositionsTable() {
  const activeGame = useTerminalStore((s) => s.activeGame);
  const clock = useTerminalStore((s) => s.clock);
  const portfolio = useTerminalStore((s) => s.portfolio);
  const setSelectedSymbol = useTerminalStore((s) => s.setSelectedSymbol);
  const refreshPrivateData = useTerminalStore((s) => s.refreshPrivateData);
  const refreshSymbolData = useTerminalStore((s) => s.refreshSymbolData);
  const [target, setTarget] = useState<SquareOffTarget | null>(null);
  const [squaringOff, setSquaringOff] = useState<string | null>(null);

  // One derivation for the rows, shared with Account Summary.
  const { rows, liveRows } = useAccountValuation();

  const status = clock?.status || activeGame?.status || "LOBBY";
  const squareOffAllowed = isSquareOffPermittedInStatus(status);

  return (
    <div className="bg-terminal-panel border border-terminal-border rounded flex flex-col overflow-hidden">
      <div className="px-3 py-1.5 border-b border-terminal-border bg-[#090D15] flex items-center gap-2 overflow-x-auto">
        <span className="text-[11px] font-bold uppercase tracking-wider text-white whitespace-nowrap">
          Open Positions <span className="text-terminal-muted">({rows.length})</span>
        </span>
        <span className="text-[10px] font-mono text-terminal-muted whitespace-nowrap">
          · {liveRows}/{rows.length} priced live
        </span>
        <span className="ml-auto text-[10px] font-mono text-terminal-muted whitespace-nowrap">
          Click a row to chart it
        </span>
      </div>

      <div className="overflow-x-auto max-h-[220px]">
        <table
          aria-label="Open Positions"
          className="w-full text-left font-mono text-xs min-w-[620px]"
        >
          <thead className="sticky top-0 bg-[#070A10] text-[10px] uppercase text-terminal-muted">
            <tr>
              {["Side", "Symbol", "Net Qty", "Avg. Price", "Mark", "P&L (MTM)", "Actions"].map((heading) => (
                <th
                  key={heading}
                  className={`px-3 py-1.5 whitespace-nowrap ${
                    heading === "Actions" ? "text-right" : ""
                  }`}
                  title={
                    heading === "Mark"
                      ? "Official MTM mark, re-valued on every published quote"
                      : heading === "P&L (MTM)"
                        ? "Worth on paper at the official mark — not a realised figure"
                        : undefined
                  }
                >
                  {heading}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-terminal-border/50">
            {rows.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-3 py-6 text-center text-terminal-muted">
                  {portfolio ? "No open positions." : "Join a tournament to see your positions."}
                </td>
              </tr>
            ) : (
              rows.map((position) => {
                const mtm = position.unrealizedPnl == null ? null : toNum(position.unrealizedPnl);
                const rowKey = position.positionId ?? `${position.side}-${position.symbol}`;
                const busy = squaringOff === rowKey;
                return (
                  <tr
                    key={rowKey}
                    onClick={() => void setSelectedSymbol(position.symbol)}
                    className="hover:bg-white/[0.02] cursor-pointer"
                    title={`Chart ${position.symbol}`}
                  >
                    <td
                      className={`px-3 py-1.5 font-bold ${
                        position.side === "LONG" ? "text-emerald-300" : "text-rose-300"
                      }`}
                    >
                      {position.side}
                      {position.marginStatus && (
                        <span className="ml-1.5 text-[9px] text-amber-300">{position.marginStatus}</span>
                      )}
                    </td>
                    <td className="px-3 py-1.5 font-bold text-white">{position.symbol}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">
                      {position.side === "SHORT" ? "-" : ""}
                      {formatQty(position.quantity)}
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{formatPrice(position.average)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">
                      {position.markPrice != null ? (
                        formatPrice(position.markPrice)
                      ) : (
                        <span className="text-terminal-muted">NO QUOTE</span>
                      )}
                    </td>
                    <td
                      className={`px-3 py-1.5 text-right font-bold tabular-nums ${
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
                    <td className="px-3 py-1.5 text-right">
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
                              ? `Close the entire ${position.side} ${position.symbol} position at market`
                              : `Squaring off is available while trading or in the settlement window (now: ${status})`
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

      {target && activeGame && (
        <SquareOffDialog
          target={target}
          gameId={activeGame.game_id}
          onClose={() => setTarget(null)}
          onSettled={async (row: PositionRow) => {
            // The server snapshot is authoritative: ask once, then let whichever
            // arrives first (REST or socket frame) win by version.
            setSquaringOff(row.positionId ?? `${row.side}-${row.symbol}`);
            try {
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
