"use client";

import React, { useState } from "react";
import { Check, Edit3, Trash2, X } from "lucide-react";
import { exchangeApi } from "@/lib/api";
import { formatINR, formatPrice, formatQty, formatSignedINR, toNum } from "@/lib/format";
import { useTerminalStore } from "@/store/terminalStore";

export function BottomBlotter() {
  const activeGame = useTerminalStore((s) => s.activeGame);
  const orders = useTerminalStore((s) => s.orders);
  const portfolio = useTerminalStore((s) => s.portfolio);
  const trades = useTerminalStore((s) => s.trades);
  const pushToast = useTerminalStore((s) => s.pushToast);
  const refreshPrivateData = useTerminalStore((s) => s.refreshPrivateData);
  const refreshSymbolData = useTerminalStore((s) => s.refreshSymbolData);
  const setSelectedSymbol = useTerminalStore((s) => s.setSelectedSymbol);
  const setTicketFromBook = useTerminalStore((s) => s.setTicketFromBook);
  const [tab, setTab] = useState<"OPEN_ORDERS" | "POSITIONS" | "TRADES">("OPEN_ORDERS");
  const [editingOrderId, setEditingOrderId] = useState<string | null>(null);
  const [editQty, setEditQty] = useState("");
  const [editPx, setEditPx] = useState("");
  const openOrders = orders.filter((o) => o.status === "OPEN" || o.status === "PARTIALLY_FILLED");
  const activeShorts = (portfolio?.short_positions || []).filter((p) => p.borrowed_quantity > 0);
  const activeLongs = (portfolio?.long_holdings || []).filter((p) => p.total_quantity > 0);

  const cancel = async (orderId: string, symbol: string) => {
    if (!activeGame) return;
    try { await exchangeApi.cancelOrder(activeGame.game_id, orderId); await refreshPrivateData(); await refreshSymbolData(symbol); }
    catch (error) { pushToast({ tone: "error", title: "Cancel Failed", detail: error instanceof Error ? error.message : "Could not cancel order" }); }
  };
  const modify = async (orderId: string, symbol: string) => {
    if (!activeGame) return;
    try {
      await exchangeApi.modifyOrder(activeGame.game_id, orderId, { new_quantity: Math.trunc(toNum(editQty, 1)), new_limit_price: Number(editPx).toFixed(2) });
      setEditingOrderId(null); await refreshPrivateData(); await refreshSymbolData(symbol);
    } catch (error) { pushToast({ tone: "error", title: "Modify Failed", detail: error instanceof Error ? error.message : "Could not modify order" }); }
  };
  const tabClass = (name: string) => `py-2 px-2.5 text-xs font-semibold border-b-2 transition ${tab === name ? "border-terminal-orange text-terminal-orange" : "border-transparent text-terminal-muted hover:text-white"}`;

  return <div className="bg-terminal-panel border border-terminal-border rounded flex flex-col overflow-hidden">
    <div className="px-3 border-b border-terminal-border bg-[#090D15] flex items-center gap-2 overflow-x-auto">
      <button onClick={() => setTab("OPEN_ORDERS")} className={tabClass("OPEN_ORDERS")}>Open Orders ({openOrders.length})</button>
      <button onClick={() => setTab("POSITIONS")} className={tabClass("POSITIONS")}>Positions ({activeLongs.length + activeShorts.length})</button>
      <button onClick={() => setTab("TRADES")} className={tabClass("TRADES")}>Trade Book ({trades.length})</button>
    </div>
    <div className="overflow-x-auto max-h-[250px]">
      {tab === "OPEN_ORDERS" && <table className="w-full text-left font-mono text-xs min-w-[700px]">
        <thead className="bg-[#070A10] text-[10px] uppercase text-terminal-muted"><tr>{["Order Type", "Side", "Symbol", "Quantity", "Filled Qty", "Remaining Qty", "Order Price", "Status", "Actions"].map((h) => <th key={h} className="px-3 py-1.5">{h}</th>)}</tr></thead>
        <tbody className="divide-y divide-terminal-border/50">{openOrders.length === 0 ? <tr><td colSpan={9} className="px-3 py-6 text-center text-terminal-muted">No open orders.</td></tr> : openOrders.map((order) => {
          const editing = editingOrderId === order.order_id;
          return <tr key={order.order_id} className="hover:bg-white/[0.02]">
            <td className="px-3 py-1.5">{order.price_type === "MARKET" ? "Market" : "Limit"}</td>
            <td className={`px-3 py-1.5 font-bold ${order.side === "BUY" ? "text-emerald-300" : "text-rose-300"}`}>{order.side === "BUY" ? "Buy" : "Sell"}</td>
            <td className="px-3 py-1.5 font-bold text-white">{order.symbol}</td>
            <td className="px-3 py-1.5 text-right">{editing ? <input aria-label="Order quantity" type="number" min={order.filled_quantity + 1} value={editQty} onChange={(e) => setEditQty(e.target.value)} className="w-16 bg-black border border-terminal-orange px-1" /> : formatQty(order.quantity)}</td>
            <td className="px-3 py-1.5 text-right">{formatQty(order.filled_quantity)}</td><td className="px-3 py-1.5 text-right">{formatQty(order.remaining_quantity)}</td>
            <td className="px-3 py-1.5 text-right">{editing ? <input aria-label="Limit price" type="number" step="0.05" value={editPx} onChange={(e) => setEditPx(e.target.value)} className="w-20 bg-black border border-terminal-orange px-1" /> : order.limit_price ? formatPrice(order.limit_price) : "—"}</td>
            <td className="px-3 py-1.5 text-amber-200">{order.status === "PARTIALLY_FILLED" ? "PARTIALLY FILLED" : order.status}</td>
            <td className="px-3 py-1.5 text-right">{editing ? <><button onClick={() => void modify(order.order_id, order.symbol)} className="p-1 text-emerald-300" title="Save"><Check className="w-3 h-3" /></button><button onClick={() => setEditingOrderId(null)} className="p-1"><X className="w-3 h-3" /></button></> : <><button onClick={() => { setEditingOrderId(order.order_id); setEditPx(Number(order.limit_price || 1000).toFixed(2)); setEditQty(String(order.quantity)); }} className="p-1 text-slate-300" title="Modify"><Edit3 className="w-3 h-3" /></button><button onClick={() => void cancel(order.order_id, order.symbol)} className="p-1 text-rose-400" title="Cancel"><Trash2 className="w-3 h-3" /></button></>}</td>
          </tr>;
        })}</tbody>
      </table>}
      {tab === "POSITIONS" && <table className="w-full text-left font-mono text-xs min-w-[720px]">
        <thead className="bg-[#070A10] text-[10px] uppercase text-terminal-muted"><tr>{["Side", "Symbol", "Net Qty", "Avg. Price", "LTP", "P&L", "Short Risk"].map((h) => <th key={h} className="px-3 py-1.5">{h}</th>)}</tr></thead>
        <tbody className="divide-y divide-terminal-border/50">
          {[...activeLongs.map((p) => ({ side: "LONG", symbol: p.symbol, quantity: p.total_quantity, avg: p.avg_entry_price, ltp: p.has_trades ? p.last_traded_price : null, pnl: p.unrealized_pnl, risk: "" })), ...activeShorts.map((p) => ({ side: "SHORT", symbol: p.symbol, quantity: p.borrowed_quantity, avg: p.avg_short_price, ltp: p.has_trades ? p.last_traded_price : null, pnl: p.unrealized_pnl, risk: p.margin_status === "HEALTHY" ? "" : p.margin_status.replaceAll("_", " ") }))].map((position) => <tr key={`${position.side}-${position.symbol}`} onClick={() => setSelectedSymbol(position.symbol)} className="hover:bg-white/[0.02] cursor-pointer">
            <td className={`px-3 py-1.5 font-bold ${position.side === "LONG" ? "text-emerald-300" : "text-rose-300"}`}>{position.side}</td><td className="px-3 py-1.5 text-white font-bold">{position.symbol}</td><td className="px-3 py-1.5 text-right">{formatQty(position.quantity)}</td><td className="px-3 py-1.5 text-right">{formatPrice(position.avg)}</td><td className="px-3 py-1.5 text-right">{position.ltp ? formatPrice(position.ltp) : <span className="text-terminal-muted">NO TRADE</span>}</td><td className="px-3 py-1.5 text-right">{formatSignedINR(position.pnl)}</td><td className="px-3 py-1.5 text-amber-300">{position.risk || "—"}</td>
          </tr>)}
          {activeLongs.length + activeShorts.length === 0 && <tr><td colSpan={7} className="px-3 py-6 text-center text-terminal-muted">No open positions.</td></tr>}
        </tbody>
      </table>}
      {tab === "TRADES" && <table className="w-full text-left font-mono text-xs min-w-[780px]">
        <thead className="bg-[#070A10] text-[10px] uppercase text-terminal-muted"><tr>{["Trade Time", "Symbol", "Side", "Quantity", "Execution Price", "Trade Value", "Order ID"].map((h) => <th key={h} className="px-3 py-1.5">{h}</th>)}</tr></thead>
        <tbody className="divide-y divide-terminal-border/50">{trades.length === 0 ? <tr><td colSpan={7} className="px-3 py-6 text-center text-terminal-muted">No executions yet.</td></tr> : trades.slice(0, 25).map((trade) => <tr key={trade.trade_id} className="hover:bg-white/[0.02]">
          <td className="px-3 py-1.5 text-terminal-muted">{new Date(trade.executed_at).toLocaleTimeString("en-IN", { hour12: false })}</td><td className="px-3 py-1.5 font-bold text-white">{trade.symbol}</td><td className="px-3 py-1.5">{trade.side === "BUY" ? "Buy" : "Sell"}</td><td className="px-3 py-1.5 text-right">{formatQty(trade.quantity)}</td><td className="px-3 py-1.5 text-right">{formatPrice(trade.price)}</td><td className="px-3 py-1.5 text-right">{formatINR(trade.notional)}</td><td className="px-3 py-1.5">{trade.order_id ? trade.order_id.slice(0, 12) : "—"}</td>
        </tr>)}</tbody>
      </table>}
    </div>
  </div>;
}
