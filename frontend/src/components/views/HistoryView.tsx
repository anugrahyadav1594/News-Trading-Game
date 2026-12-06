"use client";

import React, { useState } from "react";
import { formatINR, formatPrice, formatQty } from "@/lib/format";
import { useStableStocks } from "@/lib/selectors";
import { useTerminalStore } from "@/store/terminalStore";

const ORDER_STATUS_LABEL: Record<string, string> = {
  OPEN: "OPEN",
  PARTIALLY_FILLED: "PARTIALLY FILLED",
  FILLED: "FILLED",
  CANCELLED: "CANCELLED",
  REJECTED: "REJECTED",
  EXPIRED: "EXPIRED",
};

/** Player-facing status text; internal backend values are never shown raw. */
const orderStatusLabel = (status: string) => ORDER_STATUS_LABEL[status] ?? status.replaceAll("_", " ");

export function HistoryView() {
  const orders = useTerminalStore((s) => s.orders);
  const trades = useTerminalStore((s) => s.trades);
  const stocks = useStableStocks();
  const [statusFilter, setStatusFilter] = useState("ALL");
  const filteredOrders = orders.filter((o) => statusFilter === "ALL" || o.status === statusFilter);
  const statusOptions = ["ALL", "OPEN", "PARTIALLY_FILLED", "FILLED", "CANCELLED", "REJECTED", "EXPIRED"];

  return (
    <div className="max-w-7xl mx-auto p-4 space-y-4">
      <section className="bg-terminal-panel border border-terminal-border rounded overflow-hidden">
        <div className="px-4 py-2.5 border-b border-terminal-border bg-[#090D15] flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xs font-bold uppercase tracking-wider text-white">Order Book / Order History ({filteredOrders.length})</h2>
          <div className="flex items-center gap-1 font-mono text-[10px]">
            {statusOptions.map((status) => <button key={status} onClick={() => setStatusFilter(status)}
              className={`px-2 py-1 rounded border ${statusFilter === status ? "bg-terminal-orange text-black font-bold border-terminal-orange" : "bg-terminal-elevated border-terminal-border text-terminal-muted hover:text-white"}`}>
              {orderStatusLabel(status)}
            </button>)}
          </div>
        </div>
        <div className="overflow-x-auto max-h-[360px]">
          <table className="w-full text-left font-mono text-xs min-w-[1200px]">
            <thead className="sticky top-0 bg-[#070A10] text-[10px] uppercase text-terminal-muted"><tr>
              {["Order Time", "Order Type", "Side", "Symbol", "Quantity", "Filled Qty", "Remaining Qty", "Order Price", "Avg. Fill Price", "LTP", "Status"].map((title) => <th key={title} className="px-3 py-2">{title}</th>)}
            </tr></thead>
            <tbody className="divide-y divide-terminal-border/50">
              {filteredOrders.length === 0 ? <tr><td colSpan={11} className="px-4 py-6 text-center text-terminal-muted font-sans">No orders recorded.</td></tr> : filteredOrders.map((order) => {
                const market = stocks.find((item) => item.symbol === order.symbol);
                const ltp = market?.has_trades ? market.last_traded_price : null;
                return <tr key={order.order_id} className="hover:bg-white/[0.02]">
                  <td className="px-3 py-1.5 text-terminal-muted">{new Date(order.submitted_at).toLocaleTimeString("en-IN", { hour12: false })}</td>
                  <td className="px-3 py-1.5">{order.price_type === "MARKET" ? "Market" : "Limit"}</td>
                  <td className={`px-3 py-1.5 font-bold ${order.side === "BUY" ? "text-emerald-300" : "text-rose-300"}`}>{order.side === "BUY" ? "Buy" : "Sell"}</td>
                  <td className="px-3 py-1.5 font-bold text-white">{order.symbol}</td>
                  <td className="px-3 py-1.5 text-right">{formatQty(order.quantity)}</td>
                  <td className="px-3 py-1.5 text-right">{formatQty(order.filled_quantity)}</td>
                  <td className="px-3 py-1.5 text-right">{formatQty(order.remaining_quantity)}</td>
                  <td className="px-3 py-1.5 text-right">{order.limit_price ? formatPrice(order.limit_price) : "—"}</td>
                  <td className="px-3 py-1.5 text-right">{order.avg_fill_price ? formatPrice(order.avg_fill_price) : "—"}</td>
                  <td className="px-3 py-1.5 text-right">{ltp ? formatPrice(ltp) : <span className="text-terminal-muted">NO TRADE</span>}</td>
                  <td className={`px-3 py-1.5 font-bold ${
                    order.status === "FILLED" ? "text-emerald-300"
                    : order.status === "OPEN" ? "text-sky-300"
                    : order.status === "PARTIALLY_FILLED" ? "text-amber-200"
                    : order.status === "REJECTED" ? "text-rose-300"
                    : "text-slate-400"
                  }`}>{orderStatusLabel(order.status)}</td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="bg-terminal-panel border border-terminal-border rounded overflow-hidden">
        <div className="px-4 py-2.5 border-b border-terminal-border bg-[#090D15] flex justify-between items-center">
          <h2 className="text-xs font-bold uppercase tracking-wider text-white">Trade Book ({trades.length})</h2>
        </div>
        <div className="overflow-x-auto max-h-[340px]">
          <table className="w-full text-left font-mono text-xs min-w-[900px]">
            <thead className="sticky top-0 bg-[#070A10] text-[10px] uppercase text-terminal-muted"><tr>
              {["Trade Time", "Symbol", "Side", "Quantity", "Execution Price", "Trade Value", "Order ID"].map((title) => <th key={title} className="px-3 py-2">{title}</th>)}
            </tr></thead>
            <tbody className="divide-y divide-terminal-border/50">
              {trades.length === 0 ? <tr><td colSpan={7} className="px-4 py-6 text-center text-terminal-muted font-sans">No executions yet.</td></tr> : trades.map((trade) => <tr key={trade.trade_id} className="hover:bg-white/[0.02]">
                <td className="px-3 py-1.5 text-terminal-muted">{new Date(trade.executed_at).toLocaleTimeString("en-IN", { hour12: false })}</td>
                <td className="px-3 py-1.5 font-bold text-white">{trade.symbol}</td>
                <td className={`px-3 py-1.5 font-bold ${trade.side === "BUY" ? "text-emerald-300" : "text-rose-300"}`}>{trade.side === "BUY" ? "Buy" : "Sell"}</td>
                <td className="px-3 py-1.5 text-right">{formatQty(trade.quantity)}</td>
                <td className="px-3 py-1.5 text-right">{formatPrice(trade.price)}</td>
                <td className="px-3 py-1.5 text-right">{formatINR(trade.notional)}</td>
                <td className="px-3 py-1.5 text-terminal-muted">{trade.order_id ? trade.order_id.slice(0, 12) : "—"}</td>
              </tr>)}</tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
