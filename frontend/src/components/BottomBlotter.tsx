"use client";

import React, { useState } from "react";
import { Check, Edit3, Trash2, X } from "lucide-react";
import { exchangeApi } from "@/lib/api";
import { formatINR, formatPrice, formatQty, toNum } from "@/lib/format";
import { useStableStocks } from "@/lib/selectors";
import { useTerminalStore } from "@/store/terminalStore";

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

/**
 * `BottomBlotter` — the Trading Floor's active order management.
 *
 * It shows the order book and the Modify/Cancel actions for working orders, and nothing
 * else. Positions live in Account Summary (with their live MTM P&L, margin state and
 * square-off action); historical orders and executions live in Order History. The tabs
 * that duplicated those two destinations are gone.
 */
export function BottomBlotter() {
  const activeGame = useTerminalStore((s) => s.activeGame);
  const orders = useTerminalStore((s) => s.orders);
  const stocks = useStableStocks();
  const pushToast = useTerminalStore((s) => s.pushToast);
  const refreshPrivateData = useTerminalStore((s) => s.refreshPrivateData);
  const refreshSymbolData = useTerminalStore((s) => s.refreshSymbolData);
  const setSelectedSymbol = useTerminalStore((s) => s.setSelectedSymbol);
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [editingOrderId, setEditingOrderId] = useState<string | null>(null);
  const [editQty, setEditQty] = useState("");
  const [editPx, setEditPx] = useState("");

  const openOrders = orders.filter((o) => o.status === "OPEN" || o.status === "PARTIALLY_FILLED");
  const filteredOrders = orders.filter((o) => statusFilter === "ALL" || o.status === statusFilter);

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

  const ltpFor = (symbol: string) => {
    const stock = stocks.find((s) => s.symbol === symbol);
    return stock?.has_trades ? stock.last_traded_price : null;
  };

  return (
    <div className="bg-terminal-panel border border-terminal-border rounded flex flex-col overflow-hidden">
      {/*
        ONE table: the working order book and its Modify/Cancel actions.

        The Positions and Trade Book tabs that used to live here are gone from the Trading
        Floor. Positions belong to Account Summary, which is where the same rows carry
        their live MTM P&L, margin state and square-off action; executions belong to Order
        History, which is the historical record. Keeping a second copy here meant two
        tables showing the same rows with different columns, and a participant who could
        not tell which one was authoritative.
      */}
      <div className="px-3 py-1.5 border-b border-terminal-border bg-[#090D15] flex items-center gap-2 overflow-x-auto">
        <span className="text-[11px] font-bold uppercase tracking-wider text-white whitespace-nowrap">
          Open Orders <span className="text-terminal-muted">({openOrders.length})</span>
        </span>
        <span className="text-[10px] font-mono text-terminal-muted whitespace-nowrap">
          · {orders.length} placed
        </span>
        <div className="ml-auto flex items-center gap-1 font-mono text-[10px]">
          {["ALL", "OPEN", "PARTIALLY_FILLED", "FILLED", "CANCELLED", "REJECTED", "EXPIRED"].map((status) => (
            <button
              key={status}
              onClick={() => setStatusFilter(status)}
              className={`px-1.5 py-0.5 rounded border whitespace-nowrap ${
                statusFilter === status
                  ? "bg-terminal-orange text-black font-bold border-terminal-orange"
                  : "bg-terminal-elevated border-terminal-border text-terminal-muted hover:text-white"
              }`}
            >
              {statusLabel(status)}
            </button>
          ))}
        </div>
      </div>

      <div className="overflow-x-auto max-h-[280px]">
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
      </div>
    </div>
  );
}
