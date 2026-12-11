"use client";

/**
 * `MobileHistoryView` — Order History on a phone.
 *
 * Same data, same store, same filters as the desktop `HistoryView`; a different shape.
 * The desktop renders two wide tables (11 columns of orders, 7 of trades) that need
 * horizontal scrolling on a phone — and horizontal scrolling on a financial table is how
 * the P&L or the status column ends up permanently off-screen.
 *
 * Here the filters stay a single scrollable row and each record becomes a compact block:
 * symbol and side on the left, quantity and price on the right, status or notional
 * underneath. Nothing is dropped: every column the desktop shows is present.
 */

import React, { useState } from "react";
import { formatINR, formatPrice, formatQty } from "@/lib/format";
import { useStableStocks } from "@/lib/selectors";
import { useTerminalStore } from "@/store/terminalStore";

const ORDER_STATUS_LABEL: Record<string, string> = {
  OPEN: "OPEN",
  PARTIALLY_FILLED: "PARTIAL",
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
  return "text-slate-400";
};

export function MobileHistoryView() {
  const orders = useTerminalStore((s) => s.orders);
  const trades = useTerminalStore((s) => s.trades);
  const stocks = useStableStocks();
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [tab, setTab] = useState<"ORDERS" | "TRADES">("ORDERS");

  const statusOptions = ["ALL", "OPEN", "PARTIALLY_FILLED", "FILLED", "CANCELLED", "REJECTED", "EXPIRED"];
  const filteredOrders = orders.filter((o) => statusFilter === "ALL" || o.status === statusFilter);
  const ltpFor = (symbol: string) => {
    const stock = stocks.find((s) => s.symbol === symbol);
    return stock?.has_trades ? stock.last_traded_price : null;
  };

  return (
    <div className="lg:hidden p-2 space-y-2" data-testid="mobile-history">
      <div className="grid grid-cols-2 gap-1 rounded border border-terminal-border bg-[#080B12] p-1">
        {(["ORDERS", "TRADES"] as const).map((value) => (
          <button
            key={value}
            type="button"
            onClick={() => setTab(value)}
            aria-pressed={tab === value}
            className={`min-h-[36px] rounded text-[11px] font-bold uppercase tracking-wide ${
              tab === value ? "bg-terminal-orange text-black" : "text-terminal-muted"
            }`}
          >
            {value === "ORDERS" ? `Orders (${filteredOrders.length})` : `Trade Book (${trades.length})`}
          </button>
        ))}
      </div>

      {tab === "ORDERS" && (
        <>
          <div className="flex gap-1 overflow-x-auto pb-0.5" role="tablist" aria-label="Order status filter">
            {statusOptions.map((status) => (
              <button
                key={status}
                role="tab"
                aria-selected={statusFilter === status}
                onClick={() => setStatusFilter(status)}
                className={`shrink-0 min-h-[32px] px-2 rounded border text-[10px] font-bold uppercase ${
                  statusFilter === status
                    ? "bg-terminal-orange text-black border-terminal-orange"
                    : "border-terminal-border text-terminal-muted"
                }`}
              >
                {statusLabel(status)}
              </button>
            ))}
          </div>

          {filteredOrders.length === 0 ? (
            <p className="rounded border border-terminal-border bg-terminal-panel px-3 py-4 text-center text-[11px] text-terminal-muted">
              No orders recorded.
            </p>
          ) : (
            <ul className="space-y-1">
              {filteredOrders.map((order) => {
                const ltp = ltpFor(order.symbol);
                return (
                  <li
                    key={order.order_id}
                    className="rounded border border-terminal-border bg-terminal-panel px-2 py-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 min-w-0 font-mono text-[11px]">
                        <span
                          className={`font-bold ${
                            order.side === "BUY" ? "text-emerald-300" : "text-rose-300"
                          }`}
                        >
                          {order.side === "BUY" ? "Buy" : "Sell"}
                        </span>
                        <span className="font-bold text-white truncate">{order.symbol}</span>
                        <span className="text-[9px] text-terminal-muted">
                          {order.price_type === "MARKET" ? "MKT" : "LMT"}
                        </span>
                      </span>
                      <span className={`font-mono text-[10px] font-bold ${statusTone(order.status)}`}>
                        {statusLabel(order.status)}
                      </span>
                    </div>
                    <div className="mt-0.5 grid grid-cols-2 gap-x-3 font-mono text-[10px] text-terminal-muted">
                      <span>
                        Qty <span className="text-slate-200">{formatQty(order.quantity)}</span> · filled{" "}
                        <span className="text-slate-200">{formatQty(order.filled_quantity)}</span>
                      </span>
                      <span className="text-right">
                        {order.limit_price ? formatPrice(order.limit_price) : "MARKET"} ·{" "}
                        {order.avg_fill_price ? formatPrice(order.avg_fill_price) : "—"}
                      </span>
                      <span>
                        {new Date(order.submitted_at).toLocaleTimeString([], { hour12: false })}
                      </span>
                      <span className="text-right">LTP {ltp ? formatPrice(ltp) : "—"}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}

      {tab === "TRADES" && (
        <>
          {trades.length === 0 ? (
            <p className="rounded border border-terminal-border bg-terminal-panel px-3 py-4 text-center text-[11px] text-terminal-muted">
              No executions yet.
            </p>
          ) : (
            <ul className="space-y-1">
              {trades.map((trade) => (
                <li
                  key={trade.trade_id}
                  className="rounded border border-terminal-border bg-terminal-panel px-2 py-1.5"
                >
                  <div className="flex items-center justify-between gap-2 font-mono text-[11px]">
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`font-bold ${
                          trade.side === "BUY" ? "text-emerald-300" : "text-rose-300"
                        }`}
                      >
                        {trade.side === "BUY" ? "Buy" : "Sell"}
                      </span>
                      <span className="font-bold text-white truncate">{trade.symbol}</span>
                      <span className="text-terminal-muted">{formatQty(trade.quantity)}</span>
                    </span>
                    <span className="text-slate-200 tabular-nums">{formatPrice(trade.price)}</span>
                  </div>
                  <div className="mt-0.5 flex justify-between font-mono text-[10px] text-terminal-muted">
                    <span>{new Date(trade.executed_at).toLocaleTimeString([], { hour12: false })}</span>
                    <span>
                      {formatINR(trade.notional)}
                      {trade.order_id ? ` · ${trade.order_id.slice(0, 8)}` : ""}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
