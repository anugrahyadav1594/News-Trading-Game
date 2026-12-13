"use client";

/**
 * `MobileHistoryView` — the phone's Orders tab: working orders, then history.
 *
 * WHAT THIS SCREEN HAS TO DO ON A 320 px WIDE PHONE
 * ------------------------------------------------
 * A participant needs two different things from the same list, and they must not have
 * to choose between them:
 *
 *   * **What is working right now, and how do I change it?** That is the Open Orders
 *     section at the top: one compact card per live order with Edit and Cancel, no
 *     hover, 40 px minimum touch targets.
 *   * **What happened?** That is the full order history underneath, with the same
 *     filters the desktop table has.
 *
 * The first screen stays short by putting only symbol, side, limit and status on the
 * card. Everything else the desktop shows -- filled and remaining quantity, average
 * fill price, time in force and its expiry, the time it was created, the server's order
 * id -- is behind a "Details" toggle. Nothing is dropped; it is one tap away, and the
 * tap target is a full-width row rather than a hover.
 *
 * Every status is distinguishable by WORD as well as colour (`OPEN`, `PARTIAL`,
 * `FILLED`, `CANCELLED`, `EXPIRED`), because colour alone is not a status a
 * colour-blind participant can read.
 */

import React, { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { formatINR, formatPrice, formatQty } from "@/lib/format";
import { useStableStocks } from "@/lib/selectors";
import { useTerminalStore } from "@/store/terminalStore";
import type { OrderRecord } from "@/types/exchange";
import {
  MobileOpenOrderManager,
  canCancelOrder,
  isWorkingOrder,
} from "@/components/mobile/MobileOpenOrderManager";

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
  if (status === "REJECTED" || status === "CANCELLED") return "text-rose-300";
  if (status === "EXPIRED") return "text-slate-400";
  return "text-slate-400";
};

/** The badge tone behind a status word, so the states differ at a glance too. */
const statusChip = (status: string) => {
  if (status === "FILLED") return "border-emerald-400/50 bg-emerald-400/10 text-emerald-200";
  if (status === "OPEN") return "border-sky-400/50 bg-sky-400/10 text-sky-200";
  if (status === "PARTIALLY_FILLED") return "border-amber-400/50 bg-amber-400/10 text-amber-200";
  if (status === "CANCELLED" || status === "REJECTED") return "border-rose-400/50 bg-rose-400/10 text-rose-200";
  return "border-terminal-border bg-white/5 text-slate-300";
};

const intentLabel = (order: OrderRecord) => {
  if (order.intent === "SHORT_SELL") return "SHORT";
  if (order.intent === "SELL_LONG") return "LONG";
  if (order.intent === "BUY_TO_COVER") return "COVER";
  return order.intent === "BUY_LONG" ? "LONG" : "";
};

const timeOf = (iso: string | null | undefined) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleTimeString([], { hour12: false });
};

/**
 * The expandable detail rows. Kept as one component so the history list and the open
 * list render identical metadata -- there is one definition of "the details of an
 * order", not two.
 */
function OrderDetails({ order, ltp }: { order: OrderRecord; ltp: string | null }) {
  return (
    <dl
      className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 border-t border-terminal-border pt-1 font-mono text-[10px]"
      data-testid={`order-details-${order.order_id}`}
    >
      <dt className="text-terminal-muted">Original qty</dt>
      <dd className="text-right text-slate-200" data-testid="detail-original-qty">
        {formatQty(order.quantity)}
      </dd>
      <dt className="text-terminal-muted">Filled</dt>
      <dd className="text-right text-slate-200" data-testid="detail-filled-qty">
        {formatQty(order.filled_quantity)}
      </dd>
      <dt className="text-terminal-muted">Remaining</dt>
      <dd className="text-right text-slate-200" data-testid="detail-remaining-qty">
        {formatQty(order.remaining_quantity)}
      </dd>
      <dt className="text-terminal-muted">Avg fill</dt>
      <dd className="text-right text-slate-200" data-testid="detail-avg-fill">
        {order.avg_fill_price ? formatPrice(order.avg_fill_price) : "—"}
      </dd>
      <dt className="text-terminal-muted">Time in force</dt>
      <dd className="text-right text-slate-200" data-testid="detail-tif">
        {order.time_in_force}
        {order.expires_at ? ` · ${timeOf(order.expires_at)}` : ""}
      </dd>
      <dt className="text-terminal-muted">Created</dt>
      <dd className="text-right text-slate-200" data-testid="detail-created">
        {timeOf(order.submitted_at)}
      </dd>
      <dt className="text-terminal-muted">LTP</dt>
      <dd className="text-right text-slate-200">{ltp ? formatPrice(ltp) : "—"}</dd>
      <dt className="text-terminal-muted">Order id</dt>
      <dd className="text-right text-slate-400 truncate" title={order.order_id}>
        {order.order_id.slice(0, 8)}
      </dd>
      {order.cancel_reason && (
        <>
          <dt className="text-terminal-muted">Reason</dt>
          <dd className="text-right text-slate-300">
            {String(order.cancel_reason).replaceAll("_", " ").toLowerCase()}
          </dd>
        </>
      )}
    </dl>
  );
}

/** The indented type: symbol, side, side-intent, limit and status -- one line each. */
function OrderHeadline({ order, expanded }: { order: OrderRecord; expanded?: boolean }) {
  const intent = intentLabel(order);
  return (
    <div className="flex items-center justify-between gap-2 min-w-0">
      <span className="flex items-center gap-1.5 min-w-0 font-mono text-[12px]">
        {expanded !== undefined &&
          (expanded ? (
            <ChevronDown className="w-3.5 h-3.5 shrink-0 text-terminal-muted" aria-hidden="true" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 shrink-0 text-terminal-muted" aria-hidden="true" />
          ))}
        <span className={`font-bold shrink-0 ${order.side === "BUY" ? "text-emerald-300" : "text-rose-300"}`}>
          {order.side === "BUY" ? "BUY" : "SELL"}
        </span>
        <span className="font-bold text-white truncate">{order.symbol}</span>
        {intent && (
          <span className="shrink-0 rounded border border-terminal-border px-1 text-[9px] text-terminal-muted">
            {intent}
          </span>
        )}
      </span>
      <span className="flex items-center gap-1.5 shrink-0">
        <span className="font-mono text-[11px] text-slate-200 tabular-nums">
          {order.limit_price ? formatPrice(order.limit_price) : "MKT"}
        </span>
        <span
          className={`rounded border px-1 py-[1px] font-mono text-[9px] font-bold ${statusChip(order.status)}`}
          data-testid={`order-status-${order.order_id}`}
        >
          {statusLabel(order.status)}
        </span>
      </span>
    </div>
  );
}

/** One working order: headline, quantity line, actions, and details on demand. */
function OpenOrderCard({ order }: { order: OrderRecord }) {
  const stocks = useStableStocks();
  const [expanded, setExpanded] = useState(false);
  const [changed, setChanged] = useState(false);
  const ltp = (() => {
    const stock = stocks.find((s) => s.symbol === order.symbol);
    return stock?.has_trades ? stock.last_traded_price : null;
  })();

  return (
    <li
      className="rounded border border-terminal-border bg-terminal-panel px-2 py-1.5"
      data-testid={`open-order-${order.order_id}`}
    >
      <OrderHeadline order={order} expanded={expanded} />
      <div className="mt-0.5 flex justify-between gap-2 font-mono text-[10px] text-terminal-muted">
        <span>
          {formatQty(order.filled_quantity)}/{formatQty(order.quantity)} filled
          {order.avg_fill_price ? (
            <>
              {" · avg "}
              <span className="text-slate-200">{formatPrice(order.avg_fill_price)}</span>
            </>
          ) : null}
        </span>
        <span>{order.time_in_force}</span>
      </div>

      <MobileOpenOrderManager order={order} onChanged={() => setChanged(true)} />

      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        data-testid={`order-details-toggle-${order.order_id}`}
        className="mt-1 w-full min-h-[40px] flex items-center justify-center gap-1 rounded text-[10px] font-bold uppercase text-terminal-muted"
      >
        {expanded ? <ChevronDown className="w-3 h-3" aria-hidden="true" /> : <ChevronRight className="w-3 h-3" aria-hidden="true" />}
        {expanded ? "Hide details" : "Details"}
      </button>
      {expanded && <OrderDetails order={order} ltp={ltp} />}
      {changed && (
        <p className="mt-1 text-[10px] text-terminal-muted" data-testid="order-changed-note">
          Refreshed from the exchange.
        </p>
      )}
    </li>
  );
}

/** One historical order: the same headline, expandable, no actions. */
function HistoryOrderCard({ order }: { order: OrderRecord }) {
  const stocks = useStableStocks();
  const [expanded, setExpanded] = useState(false);
  const ltp = (() => {
    const stock = stocks.find((s) => s.symbol === order.symbol);
    return stock?.has_trades ? stock.last_traded_price : null;
  })();

  return (
    <li
      className="rounded border border-terminal-border bg-terminal-panel px-2 py-1.5"
      data-testid={`history-order-${order.order_id}`}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="w-full text-left min-h-[32px]"
      >
        <OrderHeadline order={order} expanded={expanded} />
        <div className="mt-0.5 flex justify-between gap-2 font-mono text-[10px] text-terminal-muted">
          <span>
            Qty <span className="text-slate-200">{formatQty(order.quantity)}</span> · filled{" "}
            <span className="text-slate-200">{formatQty(order.filled_quantity)}</span>
          </span>
          <span className="text-right">
            {timeOf(order.submitted_at)}
            {order.avg_fill_price ? ` · avg ${formatPrice(order.avg_fill_price)}` : ""}
          </span>
        </div>
      </button>
      {expanded && <OrderDetails order={order} ltp={ltp} />}
    </li>
  );
}

export function MobileHistoryView() {
  const orders = useTerminalStore((s) => s.orders);
  const trades = useTerminalStore((s) => s.trades);
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [tab, setTab] = useState<"ORDERS" | "TRADES">("ORDERS");

  const statusOptions = ["ALL", "OPEN", "PARTIALLY_FILLED", "FILLED", "CANCELLED", "REJECTED", "EXPIRED"];
  const workingOrders = orders.filter(isWorkingOrder);
  const filteredOrders = orders.filter((o) => statusFilter === "ALL" || o.status === statusFilter);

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
          {/* ---- working orders: the only section with actions ---------------- */}
          <section data-testid="mobile-open-orders" aria-label="Open orders">
            <h2 className="flex items-center justify-between px-0.5 pb-1 text-[10px] font-bold uppercase tracking-wide text-terminal-muted">
              <span>Open Orders</span>
              <span className="font-mono">{workingOrders.length}</span>
            </h2>
            {workingOrders.length === 0 ? (
              <p className="rounded border border-terminal-border bg-terminal-panel px-3 py-3 text-center text-[11px] text-terminal-muted">
                No working orders.
              </p>
            ) : (
              <ul className="space-y-1">
                {workingOrders.map((order) => (
                  <OpenOrderCard key={order.order_id} order={order} />
                ))}
              </ul>
            )}
          </section>

          {/* ---- full history ------------------------------------------------- */}
          <section aria-label="Order history">
            <div className="flex gap-1 overflow-x-auto pb-0.5 pt-1" role="tablist" aria-label="Order status filter">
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
              <p className="mt-1 rounded border border-terminal-border bg-terminal-panel px-3 py-4 text-center text-[11px] text-terminal-muted">
                No orders recorded.
              </p>
            ) : (
              <ul className="mt-1 space-y-1">
                {filteredOrders.map((order) => (
                  <HistoryOrderCard key={order.order_id} order={order} />
                ))}
              </ul>
            )}
          </section>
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
                    <span>{timeOf(trade.executed_at)}</span>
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
