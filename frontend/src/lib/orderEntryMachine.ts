/**
 * Sequential, keyboard-driven order-entry state machine.
 *
 * Pure and framework-free on purpose: the whole workflow (F1 → L → 10 → ENTER →
 * 1250 → ENTER) is decided here and unit-tested here, while the React component
 * only renders state and forwards keystrokes. That keeps "Enter must not advance
 * on invalid input", "Escape must not submit" and "a repeated Enter must not
 * double-submit" verifiable without a DOM.
 *
 * States
 * ------
 * IDLE → (F1|F2) → ORDER_TYPE → QUANTITY → [LIMIT_PRICE] → VALIDATION → SUBMITTING → COMPLETED
 * any state → (ESC) → IDLE
 *
 * MARKET skips LIMIT_PRICE entirely.
 */

export type Side = "BUY" | "SELL";
export type PriceType = "LIMIT" | "MARKET";

export type OrderEntryState =
  | "IDLE"
  | "ORDER_TYPE"
  | "QUANTITY"
  | "LIMIT_PRICE"
  | "VALIDATION"
  | "SUBMITTING"
  | "COMPLETED";

export interface OrderEntryDraft {
  side: Side;
  priceType: PriceType;
  quantity: number;
  limitPrice: number | null;
}

export interface OrderEntryContext {
  /** Server-side view of the sellable long position, in shares. */
  longAvailable: number;
  /** True when the server says this SELL would open a short position. */
  sellOpensShort: boolean;
  /** Cash available for the buy pre-trade check. */
  availableCash: number;
  /** Price used for the cash estimate (best ask / live price). */
  referencePrice: number;
  /** Best bid, used to sanity-check a sell limit. */
  bestBid?: number;
}

export interface OrderEntrySnapshot {
  state: OrderEntryState;
  side: Side | null;
  priceType: PriceType | null;
  quantityInput: string;
  priceInput: string;
  quantity: number | null;
  limitPrice: number | null;
  error: string | null;
  /** Stable per-workflow id so the submit guard can tell attempts apart. */
  attemptId: number;
}

export type OrderEntryEvent =
  | { type: "BUY" }
  | { type: "SELL" }
  | { type: "LIMIT" }
  | { type: "MARKET" }
  | { type: "DIGIT"; value: string }
  | { type: "BACKSPACE" }
  | { type: "SUBMIT" }
  | { type: "CANCEL" }
  | { type: "SUBMITTED" }
  | { type: "FAILED"; message: string }
  | { type: "RESET" };

export function initialOrderEntry(): OrderEntrySnapshot {
  return {
    state: "IDLE",
    side: null,
    priceType: null,
    quantityInput: "",
    priceInput: "",
    quantity: null,
    limitPrice: null,
    error: null,
    attemptId: 0,
  };
}

/** Quantity must be a positive whole number: fractional shares are unsupported. */
export function parseQuantity(raw: string): number | null {
  if (!/^[0-9]+$/.test(raw.trim())) return null;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

/** Limit price must be a positive number, at most two decimals (paise). */
export function parseLimitPrice(raw: string): number | null {
  const text = raw.trim();
  if (!/^[0-9]+(\.[0-9]{1,2})?$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100) / 100;
}

function step(snapshot: OrderEntrySnapshot, patch: Partial<OrderEntrySnapshot>): OrderEntrySnapshot {
  return { ...snapshot, error: null, ...patch };
}

function cancel(snapshot: OrderEntrySnapshot): OrderEntrySnapshot {
  // Escape always returns to IDLE and never submits, from any state.
  return { ...initialOrderEntry(), attemptId: snapshot.attemptId + 1 };
}

function validateQuantities(
  snapshot: OrderEntrySnapshot,
  ctx: OrderEntryContext,
): string | null {
  if (snapshot.quantity === null) return "Enter a share quantity (positive whole number).";
  if (snapshot.side === "SELL" && !ctx.sellOpensShort) {
    // Long sale: never more than the position. The server enforces this too; the
    // local check exists to explain it immediately, not to authorise it.
    if (snapshot.quantity > ctx.longAvailable) {
      return `You can sell at most ${ctx.longAvailable} share(s) from your long position. Sell those first, then SELL again to open a short.`;
    }
  }
  if (snapshot.side === "BUY") {
    const price =
      snapshot.priceType === "LIMIT" ? (snapshot.limitPrice ?? 0) : ctx.referencePrice;
    const cost = snapshot.quantity * price;
    if (cost > ctx.availableCash) {
      return `Not enough buying power: ${snapshot.quantity} × ₹${price.toFixed(2)} exceeds available cash.`;
    }
  }
  return null;
}

/**
 * Advance the workflow one keystroke.
 *
 * `SUBMIT` from VALIDATION returns the draft for the caller to POST; the caller
 * then sends `SUBMITTED` or `FAILED`. Re-entering SUBMIT while SUBMITTING is
 * ignored, which is what makes a held-down Enter harmless.
 */
export function reduceOrderEntry(
  snapshot: OrderEntrySnapshot,
  event: OrderEntryEvent,
  ctx: OrderEntryContext,
): OrderEntrySnapshot {
  if (event.type === "CANCEL") return cancel(snapshot);
  if (event.type === "RESET") return initialOrderEntry();

  switch (event.type) {
    case "BUY":
    case "SELL": {
      const side: Side = event.type;
      // F1/F2 start a fresh workflow from anywhere except an in-flight submit.
      if (snapshot.state === "SUBMITTING") return snapshot;
      return step(snapshot, {
        state: "ORDER_TYPE",
        side,
        priceType: null,
        quantityInput: "",
        priceInput: "",
        quantity: null,
        limitPrice: null,
        attemptId: snapshot.attemptId + (snapshot.state === "IDLE" ? 0 : 0),
      });
    }

    case "LIMIT":
    case "MARKET": {
      // L/M only choose the order type, and only at the order-type step.
      if (snapshot.state !== "ORDER_TYPE") return snapshot;
      return step(snapshot, {
        state: "QUANTITY",
        priceType: event.type,
        quantityInput: "",
        priceInput: "",
      });
    }

    case "DIGIT": {
      if (snapshot.state === "QUANTITY") {
        // Shares are whole numbers: a decimal point is not a valid character in
        // the quantity field, so it is dropped rather than stored and rejected
        // later. (Prices accept it; quantities never do.)
        const digit = event.value.replace(/[^0-9]/g, "");
        if (!digit) return snapshot;
        const next = (snapshot.quantityInput + digit).slice(0, 9);
        return step(snapshot, { quantityInput: next, quantity: null });
      }
      if (snapshot.state === "LIMIT_PRICE") {
        // Prices accept digits and a single decimal point; anything else is not
        // a character the price field should ever hold.
        if (event.value === "." && snapshot.priceInput.includes(".")) return snapshot;
        const char = event.value.replace(/[^0-9.]/g, "");
        if (!char) return snapshot;
        const next = (snapshot.priceInput + char).slice(0, 12);
        return step(snapshot, { priceInput: next, limitPrice: null });
      }
      return snapshot;
    }

    case "BACKSPACE": {
      if (snapshot.state === "QUANTITY") {
        return step(snapshot, {
          quantityInput: snapshot.quantityInput.slice(0, -1),
          quantity: null,
        });
      }
      if (snapshot.state === "LIMIT_PRICE") {
        return step(snapshot, {
          priceInput: snapshot.priceInput.slice(0, -1),
          limitPrice: null,
        });
      }
      return snapshot;
    }

    case "SUBMIT": {
      // A repeated Enter while submitting must not start a second order.
      if (snapshot.state === "SUBMITTING" || snapshot.state === "COMPLETED") {
        return snapshot;
      }

      if (snapshot.state === "QUANTITY") {
        const quantity = parseQuantity(snapshot.quantityInput);
        if (quantity === null) {
          // Empty or invalid input never advances.
          return step(snapshot, { error: "Enter a share quantity (positive whole number)." });
        }
        if (snapshot.priceType === "LIMIT") {
          return step(snapshot, { state: "LIMIT_PRICE", quantity, priceInput: "" });
        }
        const withQty = step(snapshot, { state: "VALIDATION", quantity, limitPrice: null });
        const problem = validateQuantities(withQty, ctx);
        return problem ? step(snapshot, { error: problem }) : step(withQty, {});
      }

      if (snapshot.state === "LIMIT_PRICE") {
        const limitPrice = parseLimitPrice(snapshot.priceInput);
        if (limitPrice === null) {
          return step(snapshot, { error: "Enter a valid limit price (e.g. 1250 or 1249.50)." });
        }
        const withPrice = step(snapshot, { state: "VALIDATION", limitPrice });
        const problem = validateQuantities(withPrice, ctx);
        return problem ? step(snapshot, { error: problem }) : step(withPrice, {});
      }

      if (snapshot.state === "VALIDATION") {
        // Second Enter on a valid draft commits it.
        const problem = validateQuantities(snapshot, ctx);
        if (problem) return step(snapshot, { error: problem });
        return step(snapshot, { state: "SUBMITTING" });
      }

      return snapshot;
    }

    case "SUBMITTED":
      return {
        ...initialOrderEntry(),
        state: "COMPLETED",
        attemptId: snapshot.attemptId + 1,
      };

    case "FAILED":
      // Keep the draft so the participant can correct it, back at VALIDATION.
      return step(snapshot, { state: "VALIDATION", error: event.message });

    default:
      return snapshot;
  }
}

/** The draft to POST, or null when the machine is not in a submittable state. */
export function draftFromSnapshot(snapshot: OrderEntrySnapshot): OrderEntryDraft | null {
  if (snapshot.state !== "SUBMITTING") return null;
  if (!snapshot.side || !snapshot.priceType || snapshot.quantity === null) return null;
  if (snapshot.priceType === "LIMIT" && snapshot.limitPrice === null) return null;
  return {
    side: snapshot.side,
    priceType: snapshot.priceType,
    quantity: snapshot.quantity,
    limitPrice: snapshot.priceType === "LIMIT" ? snapshot.limitPrice : null,
  };
}

/** Contextual instruction line for the prompt block. */
export function promptFor(snapshot: OrderEntrySnapshot): {
  title: string;
  body: string;
  hint: string;
} {
  const side = snapshot.side ?? "BUY";
  switch (snapshot.state) {
    case "ORDER_TYPE":
      return {
        title: `${side} ORDER`,
        body: "Choose the order type:",
        hint: "L = limit · M = market · ESC to cancel",
      };
    case "QUANTITY":
      return {
        title: `${side} ${snapshot.priceType ?? ""} ORDER`.replace(/\s+/g, " ").trim(),
        body: "Enter share quantity:",
        hint: "ENTER to continue · ESC to cancel",
      };
    case "LIMIT_PRICE":
      return {
        title: `${side} LIMIT ORDER`,
        body: `Quantity: ${snapshot.quantity ?? 0} shares\n\nEnter limit price:`,
        hint: "ENTER to submit · ESC to cancel",
      };
    case "VALIDATION":
      return {
        title: `${side} ${snapshot.priceType ?? ""} ORDER`.replace(/\s+/g, " ").trim(),
        body: `Quantity: ${snapshot.quantity ?? 0} shares${
          snapshot.limitPrice !== null ? `\nLimit: ₹${snapshot.limitPrice.toFixed(2)}` : "\nMarket order"
        }`,
        hint: "ENTER to submit · ESC to cancel",
      };
    case "SUBMITTING":
      return { title: `${side} ORDER`, body: "Submitting…", hint: "Please wait" };
    case "COMPLETED":
      return { title: `${side} ORDER`, body: "Order sent.", hint: "F1 = BUY · F2 = SELL" };
    default:
      return {
        title: "KEYBOARD ORDER ENTRY",
        body: "Press F1 to buy or F2 to sell.",
        hint: "F1 = BUY · F2 = SELL",
      };
  }
}
