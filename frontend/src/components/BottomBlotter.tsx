"use client";

import React, { useState } from "react";
import { Check, Edit3, Loader2, Square, Trash2, X } from "lucide-react";
import { SquareOffDialog, type SquareOffTarget } from "@/components/SquareOffDialog";
import { exchangeApi } from "@/lib/api";
import type { PositionRow } from "@/lib/accountSync";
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
import { useTerminalStore } from "@/store/terminalStore";

/**
 * `BottomBlotter` — the Trading Floor's docked workspace, directly under the chart.
 *
 * THREE TABS, ONE SCREEN. Switching a tab swaps the table inside this panel; it does not
 * navigate, and it does not remount the chart, because the chart is a sibling of this
 * component in the centre column rather than a child of it. Tab state is local to the
 * panel for exactly that reason — it is presentation, not a destination.
 *
 *   1. **Order Book / Order History** — every order the seat has placed, filterable by
 *      status, with Modify/Cancel on the ones that are still working.
 *   2. **Positions** — the open books, marked live, with the Square Off action.
 *   3. **Trade Book** — executions only: real fills from `trades`, never a status
 *      derivation. An order that filled in three pieces appears three times.
 *
 * WHERE THE NUMBERS COME FROM. Nothing here is computed twice:
 *
 *   * orders  — `orders` in the store, fed by the private-data REST read and the socket.
 *   * positions — `useAccountValuation`, the same derivation Account Summary uses, so a
 *     mark moves both surfaces on the same frame and neither can hold a stale copy.
 *   * trades  — `trades` in the store, which the store fills from the execution feed.
 *
 * Positions and the Trade Book were removed from this panel in an earlier round on the
 * argument that Account Summary and Order History already own them. That was true, and
 * it was still the wrong call for a trading floor: cancelling a working order, checking
 * what is open, and confirming what just filled are three glances a participant makes
 * constantly, and sending two of them to another screen costs a navigation each time.
 */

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

const STATUS_FILTERS = ["ALL", "OPEN", "PARTIALLY_FILLED", "FILLED", "CANCELLED", "REJECTED", "EXPIRED"];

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
  const [editingOrderId, setEditingOrderId] = useState<string | null>(null);
  const [editQty, setEditQty] = useState("");
  const [editPx, setEditPx] = useState("");
  const [squareOffTarget, setSquareOffTarget] = useState<SquareOffTarget | null>(null);
  const [squaringOff, setSquaringOff] = useState<string | null>(null);

  const openOrders = orders.filter((o) => o.status === "OPEN" || o.status === "PARTIALLY_FILLED");
  const filteredOrders = orders.filter((o) => statusFilter === "ALL" || o.status === statusFilter);

  /*
   * Positions come from the live valuation, never from the snapshot's frozen fields.
   *
   * Building this table by hand from `portfolio.long_holdings` used to mean a row sat
   * still until something forced a REST read, and its "price" was a last-traded value
   * that stops existing for an instrument nobody trades.
   */
  const account = useAccountValuation();
  const positions = account.rows;

  const status = clock?.status || activeGame?.status || "LOBBY";
  const squareOffAllowed = isSquareOffPermittedInStatus(status);

  const cancel = async (orderId: string, symbol: string) => {
    if (!activeGame) return;
    try {
      await exchangeApi.cancelOrder(activeGame.game_id, orderId);
      await refreshPrivateData();
      await refreshSymbolData(symbol);
    } catch (error) {
      pushToast({
        tone: "error",
        title: "Cancel Failed",
        detail: error instanceof Error ? error.message : "Could not cancel order",
      });
    }
  };

  const modify = async (orderId: string, symbol: string) => {
    if (!activeGame) return;
    try {
      // The edit re-sends the whole working order, so the quantity is the FULL restated
      // size, and the price is snapped to the instrument's tick before it leaves.
      const stock = stocks.find((s) => s.symbol === symbol);
      const tick = toNum(stock?.tick_size, 0.05);
      const rawPx = Number(editPx);
      const snapped = tick > 0 ? Math.round(rawPx / tick) * tick : rawPx;
      await exchangeApi.modifyOrder(activeGame.game_id, orderId, {
        new_quantity: Math.trunc(toNum(editQty, 1)),
        new_limit_price: snapped.toFixed(2),
      });
      setEditingOrderId(null);
      await refreshPrivateData();
      await refreshSymbolData(symbol);
    } catch (error) {
      pushToast({
        tone: "error",
        title: "Modify Failed",
        detail: error instanceof Error ? error.message : "Could not modify order",
      });
    }
  };

  const ltpFor = (symbol: string) => {
    const stock = stocks.find((s) => s.symbol === symbol);
    return stock?.has_trades ? stock.last_traded_price : null;
  };

  const startEdit = (orderId: string, limitPrice: string | null, quantity: number) => {
    setEditingOrderId(orderId);
    setEditPx(Number(limitPrice || 0).toFixed(2));
    setEditQty(String(quantity));
  };

  const requestSquareOff = (position: (typeof positions)[number]) => {
    if (!squareOffAllowed || squaringOff) return;
    setSquareOffTarget({
      symbol: position.symbol,
      side: position.side,
      positionId: position.positionId,
      quantity: position.quantity,
      average: String(position.average),
      // The official mark, not a traded price: the confirmation shows the same number the
      // row does, and the server's preview is authoritative anyway.
      indicativePrice: position.markPrice ?? null,
    });
  };

  const settleSquareOff = async (row: PositionRow) => {
    // Keyed by book, not by symbol: a long and a short in the same stock are two rows and
    // the in-flight marker must only spin on the one being closed.
    setSquaringOff(row.positionId ?? `${row.side}-${row.symbol}`);
    try {
      await Promise.all([refreshPrivateData(), refreshSymbolData(row.symbol)]);
    } finally {
      setSquaringOff(null);
    }
  };

  const tabClass = (name: BlotterTab) =>
    `py-2 px-2.5 text-xs font-semibold border-b-2 whitespace-nowrap transition ${
      tab === name
        ? "border-terminal-orange text-terminal-orange"
        : "border-transparent text-terminal-muted hover:text-white"
    }`;

  return (
    <div className="bg-terminal-panel border border-terminal-border rounded flex flex-col overflow-hidden">
      {/* Tab strip. The status filters belong to the first tab only, so they appear only
          while it is the active one — exactly the behaviour the old floor had. */}
      <div className="px-3 border-b border-terminal-border bg-[#090D15] flex items-center gap-2 overflow-x-auto">
        <div role="tablist" aria-label="Trading floor workspace" className="flex items-center gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "ORDER_BOOK"}
            onClick={() => setTab("ORDER_BOOK")}
            className={tabClass("ORDER_BOOK")}
          >
            Order Book / Order History ({orders.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "POSITIONS"}
            onClick={() => setTab("POSITIONS")}
            className={tabClass("POSITIONS")}
          >
            Positions ({positions.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "TRADE_BOOK"}
            onClick={() => setTab("TRADE_BOOK")}
            className={tabClass("TRADE_BOOK")}
          >
            Trade Book ({trades.length})
          </button>
        </div>

        {tab === "ORDER_BOOK" && (
          <div className="ml-auto flex items-center gap-1 font-mono text-[10px] py-1">
            {STATUS_FILTERS.map((filter) => (
              <button
                key={filter}
                type="button"
                onClick={() => setStatusFilter(filter)}
                aria-pressed={statusFilter === filter}
                className={`px-1.5 py-0.5 rounded border whitespace-nowrap ${
                  statusFilter === filter
                    ? "bg-terminal-orange text-black font-bold border-terminal-orange"
                    : "bg-terminal-elevated border-terminal-border text-terminal-muted hover:text-white"
                }`}
              >
                {statusLabel(filter)}
              </button>
            ))}
          </div>
        )}
      </div>

      {/*
        The table's height adapts to the WINDOW height, not the window width.

        A restored header stacks two bands (~70 px) above the floor, so on a 1366×768
        laptop the visible page is ~660 px. A fixed 280 px dock underneath a 355 px chart
        then pushes the workspace off screen entirely. `clamp()` keeps the proportions the
        old floor had — the dock sits roughly under the chart, not in another scroll — by
        giving up the last ~90 px of row space on a short screen and restoring the full
        280 px on a tall one. It is CSS, not a measurement, so it also survives a browser
        zoom or a window drag.
      */}
      <div className="overflow-x-auto max-h-[clamp(190px,32vh,280px)]">
        {tab === "ORDER_BOOK" && (
          <table
            aria-label="Order Book / Order History"
            className="w-full text-left font-mono text-xs min-w-[1080px]"
          >
            <thead className="sticky top-0 bg-[#070A10] text-[10px] uppercase text-terminal-muted">
              <tr>
                {[
                  "Order Time",
                  "Order Type",
                  "Side",
                  "Symbol",
                  "Quantity",
                  "Filled Qty",
                  "Remaining Qty",
                  "Order Price",
                  "Avg. Fill Price",
                  "LTP",
                  "Status",
                  "Actions",
                ].map((heading) => (
                  <th key={heading} className="px-3 py-1.5 whitespace-nowrap">
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-terminal-border/50">
              {filteredOrders.length === 0 ? (
                <tr>
                  <td colSpan={12} className="px-3 py-6 text-center text-terminal-muted">
                    No orders in the book.
                  </td>
                </tr>
              ) : (
                filteredOrders.map((order) => {
                  const editing = editingOrderId === order.order_id;
                  const isOpen = order.status === "OPEN" || order.status === "PARTIALLY_FILLED";
                  const ltp = ltpFor(order.symbol);
                  // Only a LIMIT order has a price to re-state; a market order carries no
                  // limit and the API has nothing to replace, so Edit is offered for
                  // LIMIT orders that are still working and nothing else.
                  const canEdit = isOpen && order.price_type === "LIMIT";
                  return (
                    <tr key={order.order_id} className="hover:bg-white/[0.02]">
                      <td className="px-3 py-1.5 text-terminal-muted whitespace-nowrap">
                        {new Date(order.submitted_at).toLocaleTimeString("en-IN", { hour12: false })}
                      </td>
                      <td className="px-3 py-1.5">
                        {order.price_type === "MARKET" ? "Market" : "Limit"}
                      </td>
                      <td
                        className={`px-3 py-1.5 font-bold ${
                          order.side === "BUY" ? "text-emerald-300" : "text-rose-300"
                        }`}
                      >
                        {order.side === "BUY" ? "Buy" : "Sell"}
                      </td>
                      <td className="px-3 py-1.5 font-bold text-white">{order.symbol}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {editing ? (
                          <input
                            aria-label="Order quantity"
                            type="number"
                            min={order.filled_quantity + 1}
                            value={editQty}
                            onChange={(e) => setEditQty(e.target.value)}
                            className="w-16 bg-black border border-terminal-orange px-1"
                          />
                        ) : (
                          formatQty(order.quantity)
                        )}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {formatQty(order.filled_quantity)}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {formatQty(order.remaining_quantity)}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {editing ? (
                          <input
                            aria-label="Limit price"
                            type="number"
                            step="0.05"
                            value={editPx}
                            onChange={(e) => setEditPx(e.target.value)}
                            className="w-20 bg-black border border-terminal-orange px-1"
                          />
                        ) : order.limit_price ? (
                          formatPrice(order.limit_price)
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {order.avg_fill_price ? formatPrice(order.avg_fill_price) : "—"}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {ltp ? formatPrice(ltp) : <span className="text-terminal-muted">NO TRADE</span>}
                      </td>
                      <td className={`px-3 py-1.5 font-bold ${statusTone(order.status)}`}>
                        {statusLabel(order.status)}
                      </td>
                      <td className="px-3 py-1.5 text-right whitespace-nowrap">
                        {!isOpen ? (
                          <span className="text-terminal-muted">—</span>
                        ) : editing ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void modify(order.order_id, order.symbol)}
                              className="p-1 text-emerald-300"
                              title="Save"
                              aria-label="Save modification"
                            >
                              <Check className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingOrderId(null)}
                              className="p-1"
                              title="Discard"
                              aria-label="Discard modification"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </>
                        ) : (
                          <>
                            {canEdit && (
                              <button
                                type="button"
                                onClick={() =>
                                  startEdit(order.order_id, order.limit_price, order.remaining_quantity)
                                }
                                className="p-1 text-slate-300"
                                title="Modify this limit price / quantity"
                                aria-label={`Modify ${order.symbol} order`}
                              >
                                <Edit3 className="w-3 h-3" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void cancel(order.order_id, order.symbol)}
                              className="p-1 text-rose-400"
                              title="Cancel this order"
                              aria-label={`Cancel ${order.symbol} order`}
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        )}

        {tab === "POSITIONS" && (
          <table aria-label="Positions" className="w-full text-left font-mono text-xs min-w-[820px]">
            <thead className="sticky top-0 bg-[#070A10] text-[10px] uppercase text-terminal-muted">
              <tr>
                {["Side", "Symbol", "Net Qty", "Avg. Price", "Mark", "P&L (MTM)", "Margin", "Actions"].map(
                  (heading) => (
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
                  ),
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-terminal-border/50">
              {positions.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-3 py-6 text-center text-terminal-muted">
                    {portfolio ? "No open positions." : "Join a tournament to see your positions."}
                  </td>
                </tr>
              )}
              {positions.map((position) => {
                const pnl = position.unrealizedPnl == null ? null : toNum(position.unrealizedPnl);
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
                    </td>
                    <td className="px-3 py-1.5 text-white font-bold">{position.symbol}</td>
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
                        pnl == null ? "text-terminal-muted" : pnl >= 0 ? "text-emerald-300" : "text-rose-300"
                      }`}
                    >
                      {pnl == null ? "—" : formatSignedINR(pnl)}
                    </td>
                    <td className="px-3 py-1.5 text-amber-300 text-[10px]">{position.marginStatus || "—"}</td>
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
                            requestSquareOff(position);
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
              })}
            </tbody>
          </table>
        )}

        {tab === "TRADE_BOOK" && (
          <table aria-label="Trade Book" className="w-full text-left font-mono text-xs min-w-[780px]">
            <thead className="sticky top-0 bg-[#070A10] text-[10px] uppercase text-terminal-muted">
              <tr>
                {["Trade Time", "Symbol", "Side", "Quantity", "Execution Price", "Trade Value", "Order ID"].map(
                  (heading) => (
                    <th key={heading} className="px-3 py-1.5 whitespace-nowrap">
                      {heading}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-terminal-border/50">
              {trades.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-6 text-center text-terminal-muted">
                    No executions yet.
                  </td>
                </tr>
              ) : (
                // Executions are shown newest-first, capped so the docked panel stays a
                // panel. These are real fills; nothing is derived from an order's status.
                [...trades]
                  .sort((a, b) => Date.parse(b.executed_at) - Date.parse(a.executed_at))
                  .slice(0, 50)
                  .map((trade) => (
                    <tr key={trade.trade_id} className="hover:bg-white/[0.02]">
                      <td className="px-3 py-1.5 text-terminal-muted whitespace-nowrap">
                        {new Date(trade.executed_at).toLocaleTimeString("en-IN", { hour12: false })}
                      </td>
                      <td className="px-3 py-1.5 font-bold text-white">{trade.symbol}</td>
                      <td
                        className={`px-3 py-1.5 font-bold ${
                          trade.side === "BUY" ? "text-emerald-300" : "text-rose-300"
                        }`}
                      >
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
                      <td className="px-3 py-1.5 text-terminal-muted">
                        {trade.order_id ? trade.order_id.slice(0, 12) : "—"}
                      </td>
                    </tr>
                  ))
              )}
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
