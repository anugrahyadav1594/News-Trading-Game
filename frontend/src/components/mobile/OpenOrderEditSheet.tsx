"use client";

/**
 * `OpenOrderEditSheet` — modify a working order's remaining quantity and price.
 *
 * THE CONTRACT THIS FORM HAS TO HONOUR
 * ------------------------------------
 * The exchange's modify endpoint is a **cancel-and-replace**:
 *
 *     PUT /api/v1/games/{gameId}/orders/{orderId}
 *     body: { quantity: int > 0, limit_price: decimal, client_order_id?: string }
 *
 * The server cancels the old order and places a NEW one whose `quantity` is what
 * the participant types. Two consequences drive this form:
 *
 *   1. **`quantity` is the new *remaining* quantity, not the new total.** The filled
 *      share is already executed and cannot be un-executed. Sending
 *      `filled + remaining` would silently double the order; sending the filled
 *      quantity alone would shrink it to nothing. So the field is seeded with
 *      `remaining_quantity`, is labelled `Remaining quantity`, and the change is
 *      reported back to the participant as "N already filled is kept".
 *
 *   2. **A replace loses queue priority.** It is a new order with a new sequence
 *      number, so anyone who queued behind the old one now has a better position.
 *      That is stated on the sheet before Save, not discovered afterwards.
 *
 * The form never guesses an order's identity: it is told the server's order id and
 * posts to exactly that id, so two orders in the same symbol cannot be confused.
 *
 * VALIDATION mirrors the server exactly -- a positive whole quantity and a price
 * aligned to the instrument's tick -- and the sheet does not dismiss while a save is
 * in flight, so a double tap cannot submit twice.
 */

import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle } from "lucide-react";
import type { OrderRecord } from "@/types/exchange";
import { formatPrice, snapToTick, toNum } from "@/lib/format";
import { MobileSheet } from "@/components/mobile/MobileSheet";

export interface OpenOrderEditSheetProps {
  open: boolean;
  /** The order being edited, or null when the sheet is closed. */
  order: OrderRecord | null;
  onClose: () => void;
  /** Perform the replace. Resolves to an error message, or null on success. */
  onSubmit: (request: { orderId: string; quantity: number; limitPrice: string }) => Promise<string | null>;
  /** Tick size for the instrument, so the price field validates like the server. */
  tickSize?: number;
}

/** `true` when `value` is a positive whole number. */
export function isValidQuantity(value: string): boolean {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return false;
  const n = Number(trimmed);
  return Number.isInteger(n) && n > 0;
}

/** `true` when `value` is a positive, finite, tick-aligned price. */
export function isValidPrice(value: string, tickSize = 0.05): boolean {
  const trimmed = value.trim();
  if (!/^\d+(\.\d{1,4})?$/.test(trimmed)) return false;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) return false;
  if (!(tickSize > 0)) return true;
  // Compare in ticks, with a tolerance far below one tick, so 917.70 is aligned to
  // a 0.05 tick without a floating-point equality test failing on 0.1 + 0.2.
  const ticks = n / tickSize;
  return Math.abs(ticks - Math.round(ticks)) < 1e-6;
}

/** The cash the replacement order will hold while it works. */
export function estimatedReservation(
  quantity: number,
  limitPrice: string,
  side: "BUY" | "SELL",
): number | null {
  if (!Number.isFinite(quantity) || quantity <= 0) return null;
  const price = Number(limitPrice);
  if (!Number.isFinite(price) || price <= 0) return null;
  // Only a BUY reserves cash; a SELL reserves shares. Reporting a rupee figure for a
  // SELL would be a number the participant could not reconcile with their account.
  return side === "BUY" ? quantity * price : null;
}

export function OpenOrderEditSheet({
  open,
  order,
  onClose,
  onSubmit,
  tickSize = 0.05,
}: OpenOrderEditSheetProps) {
  const [quantity, setQuantity] = useState("");
  const [limitPrice, setLimitPrice] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Re-seed from the order on every open. The order's own numbers are the only
  // starting point; nothing is remembered from a previously edited order.
  useEffect(() => {
    if (!open || !order) return;
    setQuantity(String(order.remaining_quantity));
    // Seed the field with a plain 2-dp number, not the display format: the symbol and
    // thousands separators belong on screen, never inside an editable value.
    setLimitPrice(
      order.limit_price != null && Number.isFinite(Number(order.limit_price))
        ? Number(order.limit_price).toFixed(2)
        : "",
    );
    setSubmitting(false);
    setError(null);
  }, [open, order?.order_id, order?.remaining_quantity, order?.limit_price]);

  const filled = order?.filled_quantity ?? 0;
  const quantityValid = isValidQuantity(quantity);
  const priceValid = isValidPrice(limitPrice, tickSize);
  const quantityInt = quantityValid ? Number(quantity.trim()) : 0;
  const reservation = useMemo(
    () => (order ? estimatedReservation(quantityInt, limitPrice, order.side) : null),
    [order, quantityInt, limitPrice],
  );

  const canSubmit = Boolean(order) && quantityValid && priceValid && !submitting;
  const unchanged =
    Boolean(order) &&
    quantityInt === order?.remaining_quantity &&
    Math.abs(toNum(limitPrice, 0) - toNum(order?.limit_price, 0)) < 1e-9;

  const handleSave = async () => {
    if (!order || !canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const message = await onSubmit({
        orderId: order.order_id,
        quantity: quantityInt,
        limitPrice: snapToTick(Number(limitPrice.trim()), tickSize).toFixed(2),
      });
      if (message) setError(message);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The exchange rejected the change.");
    } finally {
      setSubmitting(false);
    }
  };

  if (!order) return null;

  return (
    <MobileSheet
      open={open}
      // A save in flight must not be dismissable: the server may already have
      // cancelled the old order, and closing the sheet would hide that.
      onClose={() => {
        if (!submitting) onClose();
      }}
      title={`Edit ${order.side === "BUY" ? "BUY" : "SELL"} order`}
      meta={order.symbol}
      testId="mobile-order-edit-sheet"
    >
      <div className="p-3 space-y-3 font-mono text-[12px]">
        <dl className="grid grid-cols-2 gap-x-3 gap-y-1 rounded border border-terminal-border bg-[#080B12] px-2 py-2 text-[11px]">
          <dt className="text-terminal-muted">Order</dt>
          <dd className="text-right text-slate-200 truncate" title={order.order_id}>
            {order.order_id.slice(0, 8)}
          </dd>
          <dt className="text-terminal-muted">Filled (kept)</dt>
          <dd className="text-right text-slate-200" data-testid="edit-filled-quantity">
            {filled}
          </dd>
          <dt className="text-terminal-muted">Current remaining</dt>
          <dd className="text-right text-slate-200" data-testid="edit-current-remaining">
            {order.remaining_quantity}
          </dd>
          <dt className="text-terminal-muted">Current limit</dt>
          <dd className="text-right text-slate-200">{formatPrice(order.limit_price)}</dd>
          <dt className="text-terminal-muted">Time in force</dt>
          <dd className="text-right text-slate-200">{order.time_in_force}</dd>
        </dl>

        <label className="block">
          <span className="block text-[10px] uppercase tracking-wide text-terminal-muted">
            Remaining quantity
          </span>
          <input
            type="number"
            inputMode="numeric"
            min={1}
            step={1}
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
            aria-invalid={!quantityValid}
            aria-label="Remaining quantity"
            data-testid="edit-quantity"
            className={`mt-1 w-full min-h-[44px] rounded border bg-[#080B12] px-2 text-[14px] text-white ${
              quantityValid ? "border-terminal-border" : "border-rose-400"
            }`}
          />
          <span className="mt-1 block text-[10px] text-terminal-muted">
            This replaces the unfilled remainder. {filled > 0 ? `${filled} already filled is kept.` : "Nothing has filled yet."}
          </span>
        </label>

        <label className="block">
          <span className="block text-[10px] uppercase tracking-wide text-terminal-muted">
            Limit price (₹) · tick {formatPrice(tickSize)}
          </span>
          <input
            type="text"
            inputMode="decimal"
            value={limitPrice}
            onChange={(event) => setLimitPrice(event.target.value)}
            aria-invalid={!priceValid}
            aria-label="Limit price"
            data-testid="edit-limit-price"
            className={`mt-1 w-full min-h-[44px] rounded border bg-[#080B12] px-2 text-[14px] text-white ${
              priceValid ? "border-terminal-border" : "border-rose-400"
            }`}
          />
          {!priceValid && (
            <span className="mt-1 block text-[10px] text-rose-300" data-testid="edit-price-error">
              Enter a positive price that is a multiple of {formatPrice(tickSize)}.
            </span>
          )}
          {!quantityValid && (
            <span className="mt-1 block text-[10px] text-rose-300" data-testid="edit-quantity-error">
              Enter a positive whole number of shares.
            </span>
          )}
        </label>

        {reservation !== null && (
          <p className="rounded border border-terminal-border bg-[#080B12] px-2 py-1.5 text-[11px] text-terminal-muted">
            Estimated cash reserved{" "}
            <span className="text-white" data-testid="edit-estimated-reservation">
              ₹{reservation.toLocaleString("en-IN", { maximumFractionDigits: 2 })}
            </span>{" "}
            while the replacement works.
          </p>
        )}

        <p className="flex gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-200">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            Changing an order cancels it and places a new one, so it goes to the back of
            the queue at its price. If it fills while you are editing, the exchange&apos;s
            result wins and this order can no longer be changed.
          </span>
        </p>

        {error && (
          <p role="alert" data-testid="edit-error" className="rounded border border-rose-500/50 bg-rose-500/10 px-2 py-1.5 text-[11px] text-rose-200">
            {error}
          </p>
        )}

        <div className="flex gap-2 pb-1">
          <button
            type="button"
            onClick={() => {
              if (!submitting) onClose();
            }}
            disabled={submitting}
            className="flex-1 min-h-[44px] rounded border border-terminal-border text-[12px] font-bold uppercase text-terminal-muted disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={!canSubmit || unchanged}
            data-testid="edit-save"
            className="flex-1 min-h-[44px] rounded bg-terminal-orange text-[12px] font-bold uppercase text-black disabled:opacity-50"
          >
            {submitting ? "Saving…" : "Save changes"}
          </button>
        </div>
      </div>
    </MobileSheet>
  );
}
