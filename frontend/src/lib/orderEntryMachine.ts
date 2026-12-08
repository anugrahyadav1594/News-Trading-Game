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
 * any state except SUBMITTING/COMPLETED → (ESC) → IDLE
 * COMPLETED → (ESC / RESET) → IDLE
 *
 * MARKET skips LIMIT_PRICE entirely.
 *
 * VALIDATION is the review step: the draft is complete and validated, and the
 * next Enter commits it. It is shown as STEP 4 "REVIEW / SUBMIT" and is what the
 * overlay holds open until the backend answers.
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

/** What the backend actually answered. Only ever set from a real response. */
export interface OrderEntryResult {
  /** The intent the server resolved (BUY_LONG / SELL_LONG / SHORT_SELL). */
  intent: string;
  /** FILLED / OPEN / PARTIALLY_FILLED / REJECTED ... straight from the server. */
  status: string;
  symbol: string;
  quantity: number;
  filledQuantity: number;
  /** Formatted average fill price, or null when nothing has filled. */
  averagePrice: string | null;
  /** The server's explanation of a unified SELL, when it sent one. */
  sellResolution: string | null;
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
  /** The confirmed order, present only in COMPLETED. */
  result?: OrderEntryResult | null;
  /**
   * The reference price at the moment the draft was priced. Frozen here so the
   * money shown on the review screen is the money that was validated, even if a
   * tick lands between review and submit.
   */
  referencePrice: number | null;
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
  | { type: "SUBMITTED"; result?: OrderEntryResult | null }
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
    result: null,
    referencePrice: null,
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
  // While a POST is in flight the order may already be booked, so Escape is a
  // no-op: the overlay must not claim a cancellation the exchange never saw.
  if (snapshot.state === "SUBMITTING") return snapshot;
  // Otherwise Escape returns to IDLE from every state and never submits. That
  // includes COMPLETED, where it is how the participant dismisses the result.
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
  if (event.type === "RESET") {
    // Never reset out from under an in-flight POST: the answer would land on a
    // discarded workflow and the participant would not see what the exchange did.
    if (snapshot.state === "SUBMITTING") return snapshot;
    return initialOrderEntry();
  }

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
        attemptId: snapshot.attemptId + 1,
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
        const withQty = step(snapshot, {
          state: "VALIDATION",
          quantity,
          limitPrice: null,
          referencePrice: ctx.referencePrice || null,
        });
        const problem = validateQuantities(withQty, ctx);
        return problem ? step(snapshot, { error: problem }) : step(withQty, {});
      }

      if (snapshot.state === "LIMIT_PRICE") {
        const limitPrice = parseLimitPrice(snapshot.priceInput);
        if (limitPrice === null) {
          return step(snapshot, { error: "Enter a valid limit price (e.g. 1250 or 1249.50)." });
        }
        const withPrice = step(snapshot, {
          state: "VALIDATION",
          limitPrice,
          referencePrice: ctx.referencePrice || null,
        });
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
      // Only a real server response can produce this state, so the overlay can
      // never show "submitted" before the exchange has actually accepted it.
      return {
        ...initialOrderEntry(),
        state: "COMPLETED",
        side: snapshot.side,
        priceType: snapshot.priceType,
        quantity: snapshot.quantity,
        limitPrice: snapshot.limitPrice,
        attemptId: snapshot.attemptId + 1,
        result: event.result ?? null,
        referencePrice: snapshot.referencePrice,
      };

    case "FAILED":
      // Keep the draft so the participant can correct it, back at VALIDATION.
      return step(snapshot, { state: "VALIDATION", error: event.message });

    default:
      return snapshot;
  }
}

/**
 * Map a raw keystroke to an order-entry event, or null when the key is not part
 * of the overlay's own vocabulary.
 *
 * F1/F2/L/M/Enter/Escape are handled by the shared shortcut table; this covers
 * only the characters that table does not bind — digits, one decimal point and
 * Backspace — and only in the two steps that accept typed input. Returning null
 * for everything else is what keeps an unrelated key (or a letter that belongs
 * to the application) from being swallowed while the overlay is up.
 */
export function overlayKeyEvent(
  key: string,
  state: OrderEntryState,
): OrderEntryEvent | null {
  if (key === "Backspace") {
    if (state === "QUANTITY" || state === "LIMIT_PRICE") return { type: "BACKSPACE" };
    return null;
  }
  if (key === ".") {
    // Shares are whole numbers; the decimal point only exists in a price.
    return state === "LIMIT_PRICE" ? { type: "DIGIT", value: "." } : null;
  }
  if (!/^[0-9]$/.test(key)) return null;
  if (state !== "QUANTITY" && state !== "LIMIT_PRICE") return null;
  return { type: "DIGIT", value: key };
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

/**
 * The numbered step the workflow is on.
 *
 * Market orders skip the limit-price step entirely, so the total, the number of
 * the current step and the labels are all derived from the chosen order type --
 * a market order must never be told it is on "STEP 3 of 4 — ENTER LIMIT PRICE".
 */
export interface OrderEntryStep {
  /** 1-based index of the current step. 0 while the workflow is not open. */
  index: number;
  /** How many steps this workflow has in total (3 market, 4 limit). */
  total: number;
  /** Short label, e.g. "SELECT ORDER TYPE". */
  label: string;
  /** False while the workflow is closed or already finished. */
  active: boolean;
}

const STEP_LABELS = {
  ORDER_TYPE: "SELECT ORDER TYPE",
  QUANTITY: "ENTER QUANTITY",
  LIMIT_PRICE: "ENTER LIMIT PRICE",
  REVIEW: "REVIEW / SUBMIT",
} as const;

export function orderEntryStep(snapshot: OrderEntrySnapshot): OrderEntryStep {
  const isLimit = snapshot.priceType === "LIMIT";
  const total = isLimit ? 4 : 3;

  switch (snapshot.state) {
    case "ORDER_TYPE":
      return { index: 1, total: 3, label: STEP_LABELS.ORDER_TYPE, active: true };
    case "QUANTITY":
      return { index: 2, total, label: STEP_LABELS.QUANTITY, active: true };
    case "LIMIT_PRICE":
      return { index: 3, total: 4, label: STEP_LABELS.LIMIT_PRICE, active: true };
    case "VALIDATION":
      return { index: total, total, label: STEP_LABELS.REVIEW, active: true };
    case "SUBMITTING":
    case "COMPLETED":
      return { index: total, total, label: STEP_LABELS.REVIEW, active: false };
    default:
      return { index: 0, total: 0, label: "", active: false };
  }
}

/** Ordered list of step labels for the indicator, adapted to the order type. */
export function orderEntryStepLabels(snapshot: OrderEntrySnapshot): string[] {
  if (!snapshot.side) return [];
  if (snapshot.priceType === "MARKET") {
    return [STEP_LABELS.ORDER_TYPE, STEP_LABELS.QUANTITY, STEP_LABELS.REVIEW];
  }
  return [
    STEP_LABELS.ORDER_TYPE,
    STEP_LABELS.QUANTITY,
    STEP_LABELS.LIMIT_PRICE,
    STEP_LABELS.REVIEW,
  ];
}

/**
 * The single line telling the participant what to do next.
 *
 * This is the only place the "press X" copy lives, so the overlay, the corner
 * panel and the tests cannot drift apart.
 */
export function nextActionFor(snapshot: OrderEntrySnapshot): string {
  switch (snapshot.state) {
    case "ORDER_TYPE":
      return "Press L for Limit or M for Market";
    case "QUANTITY":
      return "Type the number of shares, then press Enter";
    case "LIMIT_PRICE":
      return "Type the limit price, then press Enter";
    case "VALIDATION":
      return "Press Enter to submit";
    case "SUBMITTING":
      return "Sending to the exchange…";
    case "COMPLETED":
      return "Press Escape to close";
    default:
      return "Press F1 to buy or F2 to sell";
  }
}

/**
 * Contextual instruction line for the prompt block.
 *
 * `sideLabel` lets the caller pass the *server-resolved* wording ("SELL
 * POSITION" / "SHORT SELL"), because only the server knows what a SELL means for
 * this position. Without it the local guess is used.
 */
export function promptFor(
  snapshot: OrderEntrySnapshot,
  sideLabel?: string,
): {
  title: string;
  body: string;
  hint: string;
} {
  const side = snapshot.side ?? "BUY";
  const label = sideLabel ?? side;
  switch (snapshot.state) {
    case "ORDER_TYPE":
      return {
        title: `${side} ORDER`,
        body: side === "BUY" ? "How would you like to buy?" : "How would you like to sell?",
        hint: "L = Limit · M = Market · ESC to cancel",
      };
    case "QUANTITY":
      return {
        title: `${label} · ${snapshot.priceType ?? ""}`.replace(/\s+·\s+$/, ""),
        body: "Enter number of shares",
        hint: "ENTER to continue · ESC to cancel",
      };
    case "LIMIT_PRICE":
      return {
        title: `${label} LIMIT ORDER`,
        body: "Enter limit price",
        hint: "ENTER to continue · ESC to cancel",
      };
    case "VALIDATION":
      return {
        title: `${label} ${snapshot.priceType ?? ""} ORDER`.replace(/\s+/g, " ").trim(),
        body: `Quantity: ${snapshot.quantity ?? 0} shares${
          snapshot.limitPrice !== null
            ? ` · Limit: ₹${snapshot.limitPrice.toFixed(2)}`
            : " · Market order"
        }`,
        hint: "ENTER to submit · ESC to cancel",
      };
    case "SUBMITTING":
      return { title: `${label} ORDER`, body: "Submitting…", hint: "Please wait" };
    case "COMPLETED": {
      const r = snapshot.result;
      if (!r) {
        return { title: `${label} ORDER`, body: "Order sent.", hint: "ESC to close" };
      }
      const verb =
        r.intent === "SHORT_SELL" ? "SHORT SELL" : r.intent === "SELL_LONG" ? "SELL" : "BUY";
      const filled =
        r.filledQuantity > 0
          ? `${r.filledQuantity} filled${r.averagePrice ? ` @ ₹${r.averagePrice}` : ""}`
          : "nothing filled";
      return {
        title: `${verb} ${r.status}`,
        body: `${r.quantity} ${r.symbol} — ${filled}`,
        hint: "ESC to close · F1/F2 for another order",
      };
    }
    default:
      return {
        title: "KEYBOARD ORDER ENTRY",
        body: "Press F1 to buy or F2 to sell.",
        hint: "F1 = BUY · F2 = SELL",
      };
  }
}
