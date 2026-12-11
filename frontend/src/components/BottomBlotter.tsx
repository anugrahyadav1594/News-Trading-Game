"use client";

import React, { useMemo, useState } from "react";
import { Check, Edit3, Loader2, Square, Trash2, X } from "lucide-react";
import { exchangeApi } from "@/lib/api";
import {
  formatINR,
  formatPrice,
  formatQty,
  formatSignedINR,
  isSquareOffPermittedInStatus,
  toNum,
} from "@/lib/format";
import { useStableStocks } from "@/lib/selectors";
import { useAccountValuation } from "@/lib/useAccountValuation";
import { SquareOffDialog, type SquareOffTarget } from "@/components/SquareOffDialog";
import type { PositionRow } from "@/lib/accountSync";
import { useTerminalStore } from "@/store/terminalStore";

type BlotterTab = "ORDER_BOOK" | "POSITIONS" | "TRADE_BOOK";

/** Player-facing order statuses only; internal backend strings never leak through. */
const ORDER_STATUS_LABEL: Record<string, string> = {
  OPEN: "OPEN",
  PARTIALLY_FILLED: "PARTIALLY FILLED",
  FILLED: "FILLED",
  CANCELLED: "CANCELLED",
  REJECTED: "REJECTED",
  EXPIRED: "EXPIRED",
};

const statusLabel = (status: string) => ORDER_STATUS_LABEL[status] ?? status.replaceAll("_", " ");

const statusTone = (status: string) => {
  if (status === "FILLED") return "text-emerald-300";
  if (status === "OPEN") return "text-sky-300";
  if (status === "PARTIALLY_FILLED") return "text-amber-200";
  if (status === "REJECTED") return "text-rose-300";
  if (status === "CANCELLED" || status === "EXPIRED") return "text-slate-400";
  return "text-slate-200";
};

export function BottomBlotter() {
  const activeGame = useTerminalStore((s) => s.activeGame);
  const clock = useTerminalStore((s) => s.clock);
  const orders = useTerminalStore((s) => s.orders);
  const portfolio = useTerminalStore((s) => s.portfolio);
  const trades = useTerminalStore((s) => s.trades);
  const stocks = useStableStocks();
  const pushToast = useTerminalStore((s) => s.pushToast);
  const refreshPrivateData = useTerminalStore((s) => s.refreshPrivateData);
  const refreshSymbolData = useTerminalStore((s) => s.refreshSymbolData);
  const setSelectedSymbol = useTerminalStore((s) => s.setSelectedSymbol);
  const [tab, setTab] = useState<BlotterTab>("ORDER_BOOK");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [squareOffTarget, setSquareOffTarget] = useState<SquareOffTarget | null>(null);
  const [squaringOff, setSquaringOff] = useState<string | null>(null);
  const [editingOrderId, setEditingOrderId] = useState<string | null>(null);
  const [editQty, setEditQty] = useState("");
  const [editPx, setEditPx] = useState("");

  const openOrders = orders.filter((o) => o.status === "OPEN" || o.status === "PARTIALLY_FILLED");
  const filteredOrders = orders.filter((o) => statusFilter === "ALL" || o.status === statusFilter);

  /*
   * Unified positions, straight from the live valuation.
   *
   * This table used to be built by hand from `portfolio.long_holdings` and
   * `portfolio.short_positions` — both frozen at the last snapshot — with
   * `last_traded_price` shown as each row's price and `unrealized_pnl` copied
   * unchanged. A position the market had moved in favour of therefore sat still
   * until something forced a REST read, and the "price" column showed a traded price
   * that stops existing for an instrument nobody trades.
   *
   * `useAccountValuation` marks every row from the latest published quote and
   * re-derives its unrealised P&L, on the same tick the rest of the terminal uses.
   */
  const account = useAccountValuation();
  const positions = useMemo(
    () =>
      account.rows.map((row) => ({
        side: row.side,
        positionId: row.positionId,
        symbol: row.symbol,
        quantity: row.quantity,
        average: row.average,
        mark: row.markPrice,
        pnl: row.unrealizedPnl,
        note: row.marginStatus,
        markPrice: row.markPrice,
        live: row.live,
        freshness: row.freshness,
      })),
    [account.rows]
  );

  const cancel = async (orderId: string, symbol: string) => {
    if (!activeGame) return;
    try {
      await exchangeApi.cancelOrder(activeGame.game_id, orderId);
      await refreshPrivateData();
      await refreshSymbolData(symbol);
    } catch (error) {
      pushToast({ tone: "error", title: "Cancel Failed", detail: error instanceof Error ? error.message : "Could not cancel order" });
    }
  };

  const modify = async (orderId: string, symbol: string) => {
    if (!activeGame) return;
    try {
      await exchangeApi.modifyOrder(activeGame.game_id, orderId, {
        new_quantity: Math.trunc(toNum(editQty, 1)),
        new_limit_price: Number(editPx).toFixed(2),
      });
      setEditingOrderId(null);
      await refreshPrivateData();
      await refreshSymbolData(symbol);
    } catch (error) {
      pushToast({ tone: "error", title: "Modify Failed", detail: error instanceof Error ? error.message : "Could not modify order" });
    }
  };

  const tabClass = (name: BlotterTab) =>
    `py-2 px-2.5 text-xs font-semibold border-b-2 transition ${
      tab === name
        ? "border-terminal-orange text-terminal-orange"
        : "border-transparent text-terminal-muted hover:text-white"
    }`;

  const status = clock?.status || activeGame?.status || "LOBBY";
  const squareOffAllowed = isSquareOffPermittedInStatus(status);

  const requestSquareOff = (position: (typeof positions)[number]) => {
    if (!squareOffAllowed || squaringOff) return;
    setSquareOffTarget({
      symbol: position.symbol,
      side: position.side,
      positionId: position.positionId,
      quantity: position.quantity,
      average: String(position.average),
      // The official mark, not a traded price: the confirmation shows the same
      // number the row does, and the server's preview is authoritative anyway.
      indicativePrice: position.markPrice ?? null,
    });
  };

  const settleSquareOff = async (row: PositionRow) => {
    // Keyed by book, not by symbol: a long and a short in the same stock are two
    // rows and the in-flight marker must only spin on the one being closed.
    setSquaringOff(row.positionId ?? `${row.side}-${row.symbol}`);
    try {
      await Promise.all([refreshPrivateData(), refreshSymbolData(row.symbol)]);
    } finally {
      setSquaringOff(null);
    }
  };

  const ltpFor = (symbol: string) => {
    const stock = stocks.find((s) => s.symbol === symbol);
    return stock?.has_trades ? stock.last_traded_price : null;
  };

  return (
    <div className="bg-terminal-panel border border-terminal-border rounded flex flex-col overflow-hidden">
      <div className="px-3 border-b border-terminal-border bg-[#090D15] flex items-center gap-2 overflow-x-auto">
        <button onClick={() => setTab("ORDER_BOOK")} className={tabClass("ORDER_BOOK")}>
          Order Book / Order History ({orders.length})
        </button>
        <button onClick={() => setTab("POSITIONS")} className={tabClass("POSITIONS")}>
          Positions ({positions.length})
        </button>
        <button onClick={() => setTab("TRADE_BOOK")} className={tabClass("TRADE_BOOK")}>
          Trade Book ({trades.length})
        </button>
        {tab === "ORDER_BOOK" && (
          <div className="ml-auto flex items-center gap-1 font-mono text-[10px] py-1">
            {["ALL", "OPEN", "PARTIALLY_FILLED", "FILLED", "CANCELLED", "REJECTED", "EXPIRED"].map((status) => (
              <button
                key={status}
                onClick={() => setStatusFilter(status)}
                className={`px-1.5 py-0.5 rounded border ${
                  statusFilter === status
                    ? "bg-terminal-orange text-black font-bold border-terminal-orange"
                    : "bg-terminal-elevated border-terminal-border text-terminal-muted hover:text-white"
                }`}
              >
                {statusLabel(status)}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="overflow-x-auto max-h-[280px]">
        {tab === "ORDER_BOOK" && (
          <table className="w-full text-left font-mono text-xs min-w-[1080px]">
            <thead className="sticky top-0 bg-[#070A10] text-[10px] uppercase text-terminal-muted">
              <tr>
                {["Order Time", "Order Type", "Side", "Symbol", "Quantity", "Filled Qty", "Remaining Qty",
                  "Order Price", "Avg. Fill Price", "LTP", "Status", "Actions"].map((heading) => (
                  <th key={heading} className="px-3 py-1.5 whitespace-nowrap">{heading}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-terminal-border/50">
              {filteredOrders.length === 0 ? (
                <tr><td colSpan={12} className="px-3 py-6 text-center text-terminal-muted">No orders in the book.</td></tr>
              ) : filteredOrders.map((order) => {
                const editing = editingOrderId === order.order_id;
                const isOpen = order.status === "OPEN" || order.status === "PARTIALLY_FILLED";
                const ltp = ltpFor(order.symbol);
                return (
                  <tr key={order.order_id} className="hover:bg-white/[0.02]">
                    <td className="px-3 py-1.5 text-terminal-muted whitespace-nowrap">
                      {new Date(order.submitted_at).toLocaleTimeString("en-IN", { hour12: false })}
                    </td>
                    <td className="px-3 py-1.5">{order.price_type === "MARKET" ? "Market" : "Limit"}</td>
                    <td className={`px-3 py-1.5 font-bold ${order.side === "BUY" ? "text-emerald-300" : "text-rose-300"}`}>
                      {order.side === "BUY" ? "Buy" : "Sell"}
                    </td>
                    <td className="px-3 py-1.5 font-bold text-white">{order.symbol}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">
                      {editing ? (
                        <input aria-label="Order quantity" type="number" min={order.filled_quantity + 1}
                          value={editQty} onChange={(e) => setEditQty(e.target.value)}
                          className="w-16 bg-black border border-terminal-orange px-1" />
                      ) : formatQty(order.quantity)}
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{formatQty(order.filled_quantity)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{formatQty(order.remaining_quantity)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">
                      {editing ? (
                        <input aria-label="Limit price" type="number" step="0.05" value={editPx}
                          onChange={(e) => setEditPx(e.target.value)}
                          className="w-20 bg-black border border-terminal-orange px-1" />
                      ) : order.limit_price ? formatPrice(order.limit_price) : "—"}
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums">
                      {order.avg_fill_price ? formatPrice(order.avg_fill_price) : "—"}
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums">
                      {ltp ? formatPrice(ltp) : <span className="text-terminal-muted">NO TRADE</span>}
                    </td>
                    <td className={`px-3 py-1.5 font-bold ${statusTone(order.status)}`}>{statusLabel(order.status)}</td>
                    <td className="px-3 py-1.5 text-right">
                      {!isOpen ? <span className="text-terminal-muted">—</span> : editing ? (
                        <>
                          <button onClick={() => void modify(order.order_id, order.symbol)} className="p-1 text-emerald-300" title="Save"><Check className="w-3 h-3" /></button>
                          <button onClick={() => setEditingOrderId(null)} className="p-1" title="Discard"><X className="w-3 h-3" /></button>
                        </>
                      ) : (
                        <>
                          <button onClick={() => { setEditingOrderId(order.order_id); setEditPx(Number(order.limit_price || 1000).toFixed(2)); setEditQty(String(order.quantity)); }} className="p-1 text-slate-300" title="Modify"><Edit3 className="w-3 h-3" /></button>
                          <button onClick={() => void cancel(order.order_id, order.symbol)} className="p-1 text-rose-400" title="Cancel"><Trash2 className="w-3 h-3" /></button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        {tab === "POSITIONS" && (
          <table className="w-full text-left font-mono text-xs min-w-[720px]">
            <thead className="sticky top-0 bg-[#070A10] text-[10px] uppercase text-terminal-muted">
              <tr>
                {["Side", "Symbol", "Net Qty", "Avg. Price", "Mark", "P&L (MTM)", "Margin", "Actions"].map((heading) => (
                  <th
                    key={heading}
                    className={`px-3 py-1.5 ${heading === "Actions" ? "text-right sticky right-0 bg-[#070A10]" : ""}`}
                  >
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-terminal-border/50">
              {positions.length === 0 && (
                <tr><td colSpan={8} className="px-3 py-6 text-center text-terminal-muted">No open positions.</td></tr>
              )}
              {positions.map((position) => {
                const pnl = toNum(position.pnl, 0);
                return (
                  <tr key={`${position.side}-${position.symbol}`}
                    onClick={() => void setSelectedSymbol(position.symbol)}
                    className="hover:bg-white/[0.02] cursor-pointer">
                    <td className={`px-3 py-1.5 font-bold ${position.side === "LONG" ? "text-emerald-300" : "text-rose-300"}`}>
                      {position.side}
                    </td>
                    <td className="px-3 py-1.5 text-white font-bold">{position.symbol}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">
                      {position.side === "SHORT" ? "-" : ""}{formatQty(position.quantity)}
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{formatPrice(position.average)}</td>
                    <td
                      className="px-3 py-1.5 text-right tabular-nums"
                      title={
                        position.markPrice != null
                          ? "Official MTM mark, re-valued on every published quote"
                          : "No quote yet for this instrument"
                      }
                    >
                      {position.markPrice != null ? (
                        formatPrice(position.markPrice)
                      ) : (
                        <span className="text-terminal-muted">NO QUOTE</span>
                      )}
                    </td>
                    <td className={`px-3 py-1.5 text-right font-bold tabular-nums ${pnl >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
                      {formatSignedINR(pnl)}
                    </td>
                    <td className="px-3 py-1.5 text-amber-300 text-[10px]">{position.note || "—"}</td>
                    <td className="px-3 py-1.5 text-right sticky right-0 bg-terminal-panel">
                      {squaringOff === (position.positionId ?? `${position.side}-${position.symbol}`) ? (
                        <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded border border-terminal-border bg-terminal-elevated text-[10px] font-bold text-terminal-muted">
                          <Loader2 className="w-3 h-3 animate-spin" /> PROCESSING
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            requestSquareOff(position);
                          }}
                          disabled={!squareOffAllowed || squaringOff !== null}
                          title={
                            squareOffAllowed
                              ? `Close the entire ${position.side} ${position.symbol} position at market`
                              : `Positions can be squared off during trading or the settlement window (now: ${status})`
                          }
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-rose-500/50 bg-rose-500/10 text-[10px] font-bold uppercase tracking-wide text-rose-300 hover:bg-rose-500/20 hover:border-rose-400 disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <Square className="w-3 h-3" /> Square Off
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        {tab === "TRADE_BOOK" && (
          <table className="w-full text-left font-mono text-xs min-w-[780px]">
            <thead className="sticky top-0 bg-[#070A10] text-[10px] uppercase text-terminal-muted">
              <tr>
                {["Trade Time", "Symbol", "Side", "Quantity", "Execution Price", "Trade Value", "Order ID"].map((heading) => (
                  <th key={heading} className="px-3 py-1.5">{heading}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-terminal-border/50">
              {trades.length === 0 ? (
                <tr><td colSpan={7} className="px-3 py-6 text-center text-terminal-muted">No executions yet.</td></tr>
              ) : trades.slice(0, 40).map((trade) => (
                <tr key={trade.trade_id} className="hover:bg-white/[0.02]">
                  <td className="px-3 py-1.5 text-terminal-muted whitespace-nowrap">
                    {new Date(trade.executed_at).toLocaleTimeString("en-IN", { hour12: false })}
                  </td>
                  <td className="px-3 py-1.5 font-bold text-white">{trade.symbol}</td>
                  <td className={`px-3 py-1.5 font-bold ${trade.side === "BUY" ? "text-emerald-300" : "text-rose-300"}`}>
                    {trade.side === "BUY" ? "Buy" : "Sell"}
                    {trade.remark === "SQUARE OFF" ? (
                      <span className="block text-[9px] font-normal uppercase tracking-wide text-amber-300/80">
                        square off
                      </span>
                    ) : trade.intent === "BUY_TO_COVER" || trade.intent === "SELL_LONG" ? (
                      <span className="block text-[9px] font-normal uppercase tracking-wide text-terminal-muted">
                        close
                      </span>
                    ) : null}
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{formatQty(trade.quantity)}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{formatPrice(trade.price)}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{formatINR(trade.notional)}</td>
                  <td className="px-3 py-1.5 text-terminal-muted">{trade.order_id ? trade.order_id.slice(0, 12) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {squareOffTarget && activeGame && (
        <SquareOffDialog
          target={squareOffTarget}
          gameId={activeGame.game_id}
          onClose={() => setSquareOffTarget(null)}
          onSettled={settleSquareOff}
        />
      )}
    </div>
  );
}
