"use client";

/**
 * `MobileOpenOrderManager` — the Edit / Cancel controls for one working order.
 *
 * ONE REQUEST PATH, NO LOCAL STATE
 * --------------------------------
 * Nothing here changes the store directly. Both actions go to the exchange and then
 * ask the store to re-read the authoritative account and order list
 * (`refreshPrivateData`), which is the same call the terminal makes after any order
 * event. So:
 *
 *   * cash is never released optimistically -- the reservation figure only moves when
 *     the server says it has;
 *   * an order is never deleted locally -- it stays on screen until the server
 *     reports it CANCELLED;
 *   * if the order filled while the sheet was open, the server's response wins and
 *     the participant is told exactly that, instead of the UI silently reverting.
 *
 * The order is addressed by the server's `order_id` -- never by symbol, side, price or
 * position in the list -- so two orders in the same instrument cannot be confused.
 */

import React, { useState } from "react";
import { Pencil, X } from "lucide-react";
import type { OrderRecord } from "@/types/exchange";
import { exchangeApi } from "@/lib/api";
import { useTerminalStore } from "@/store/terminalStore";
import { OpenOrderEditSheet } from "@/components/mobile/OpenOrderEditSheet";
import { MobileSheet } from "@/components/mobile/MobileSheet";
import { formatPrice } from "@/lib/format";

/** An order may be changed or cancelled only while the exchange still holds it. */
export function isWorkingOrder(order: OrderRecord): boolean {
  return order.status === "OPEN" || order.status === "PARTIALLY_FILLED";
}

/**
 * The action labels for one order.
 *
 * Edit is offered only for a working **LIMIT** order. The exchange's modify endpoint
 * is defined in terms of a limit price, so a MARKET order has nothing to edit; sending
 * one would either be rejected or silently turn it into a limit order.
 */
export function canEditOrder(order: OrderRecord): boolean {
  return isWorkingOrder(order) && order.price_type === "LIMIT" && order.remaining_quantity > 0;
}

export function canCancelOrder(order: OrderRecord): boolean {
  return isWorkingOrder(order);
}

/** The confirmation shown before a cancel, which differs once part of it has filled. */
export function cancelConfirmation(order: OrderRecord): { title: string; detail: string; confirm: string } {
  const partiallyFilled = order.filled_quantity > 0 || order.status === "PARTIALLY_FILLED";
  return {
    title: partiallyFilled ? "Cancel the rest of this order?" : "Cancel this order?",
    detail: partiallyFilled
      ? `${order.filled_quantity} of ${order.quantity} ${order.symbol} shares have already been filled and stay filled. Only the unfilled ${order.remaining_quantity} will be cancelled and its reservation released.`
      : `This cancels ${order.remaining_quantity} ${order.symbol} ${order.side} at ${
          order.limit_price ? `₹${formatPrice(order.limit_price)}` : "market"
        } and releases its reservation.`,
    confirm: partiallyFilled ? "Cancel remainder" : "Cancel order",
  };
}

export interface MobileOpenOrderManagerProps {
  order: OrderRecord;
  /** Called after a successful change so the parent can collapse its details. */
  onChanged?: () => void;
}

export function MobileOpenOrderManager({ order, onChanged }: MobileOpenOrderManagerProps) {
  const activeGameId = useTerminalStore((s) => s.activeGameId);
  const refreshPrivateData = useTerminalStore((s) => s.refreshPrivateData);
  const pushToast = useTerminalStore((s) => s.pushToast);

  const [editing, setEditing] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  if (!canEditOrder(order) && !canCancelOrder(order)) return null;

  const submitEdit = async (request: {
    orderId: string;
    quantity: number;
    limitPrice: string;
  }): Promise<string | null> => {
    if (!activeGameId) return "No active game.";
    try {
      const result = await exchangeApi.modifyOrder(activeGameId, request.orderId, {
        new_quantity: request.quantity,
        new_limit_price: request.limitPrice,
      });
      // Re-read the authoritative account AND the order list. The replacement has a
      // new id, and the old one is now CANCELLED (reason REPLACED_BY_MODIFY); both
      // facts come from the server, never from this component.
      await refreshPrivateData();
      const replacement = result.replacement_order;
      pushToast({
        tone: "info",
        title: "Order changed",
        detail: `${order.symbol} replaced with ${replacement.quantity} @ ${
          replacement.limit_price ? `₹${formatPrice(replacement.limit_price)}` : "market"
        }. ${order.filled_quantity > 0 ? `${order.filled_quantity} filled share(s) kept.` : ""}`.trim(),
      });
      setEditing(false);
      onChanged?.();
      return null;
    } catch (cause) {
      // The order may have filled while the sheet was open. The server's answer is
      // the truth; say so rather than pretending the edit happened.
      await refreshPrivateData();
      const message =
        cause instanceof Error && cause.message
          ? cause.message
          : "The exchange rejected the change.";
      return `${message} Your order has been refreshed from the exchange.`;
    }
  };

  const confirmCancel = async () => {
    if (!activeGameId || cancelling) return;
    setCancelling(true);
    setCancelError(null);
    try {
      await exchangeApi.cancelOrder(activeGameId, order.order_id);
      await refreshPrivateData();
      pushToast({
        tone: "warning",
        title: "Order cancelled",
        detail: `${order.symbol} ${order.side} — the unfilled ${order.remaining_quantity} share(s) were released.`,
      });
      setConfirmingCancel(false);
      onChanged?.();
    } catch (cause) {
      await refreshPrivateData();
      setCancelError(
        cause instanceof Error && cause.message
          ? cause.message
          : "The exchange rejected the cancellation.",
      );
    } finally {
      setCancelling(false);
    }
  };

  return (
    <div className="mt-1.5 flex gap-1.5">
      {canEditOrder(order) && (
        <button
          type="button"
          onClick={() => setEditing(true)}
          data-testid={`order-edit-${order.order_id}`}
          className="flex-1 min-h-[40px] flex items-center justify-center gap-1 rounded border border-terminal-border text-[11px] font-bold uppercase text-slate-200"
        >
          <Pencil className="w-3.5 h-3.5" aria-hidden="true" /> Edit
        </button>
      )}
      {canCancelOrder(order) && (
        <button
          type="button"
          onClick={() => setConfirmingCancel(true)}
          data-testid={`order-cancel-${order.order_id}`}
          className="flex-1 min-h-[40px] flex items-center justify-center gap-1 rounded border border-rose-500/50 text-[11px] font-bold uppercase text-rose-300"
        >
          <X className="w-3.5 h-3.5" aria-hidden="true" /> Cancel
        </button>
      )}

      <OpenOrderEditSheet
        open={editing}
        order={order}
        onClose={() => setEditing(false)}
        onSubmit={submitEdit}
      />

      <MobileSheet
        open={confirmingCancel}
        onClose={() => {
          if (!cancelling) setConfirmingCancel(false);
        }}
        title={cancelConfirmation(order).title}
        meta={order.symbol}
        testId="mobile-order-cancel-sheet"
      >
        <div className="p-3 space-y-3">
          <p className="text-[12px] text-terminal-muted leading-relaxed">
            {cancelConfirmation(order).detail}
          </p>
          {cancelError && (
            <p role="alert" data-testid="cancel-error" className="rounded border border-rose-500/50 bg-rose-500/10 px-2 py-1.5 text-[11px] text-rose-200">
              {cancelError}
            </p>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setConfirmingCancel(false)}
              disabled={cancelling}
              className="flex-1 min-h-[44px] rounded border border-terminal-border text-[12px] font-bold uppercase text-terminal-muted disabled:opacity-50"
            >
              Keep order
            </button>
            <button
              type="button"
              onClick={confirmCancel}
              disabled={cancelling}
              data-testid="confirm-cancel"
              className="flex-1 min-h-[44px] rounded bg-rose-500 text-[12px] font-bold uppercase text-white disabled:opacity-50"
            >
              {cancelling ? "Cancelling…" : cancelConfirmation(order).confirm}
            </button>
          </div>
        </div>
      </MobileSheet>
    </div>
  );
}
