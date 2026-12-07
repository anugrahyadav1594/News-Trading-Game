import { describe, expect, it } from "vitest";
import {
  draftFromSnapshot,
  initialOrderEntry,
  parseLimitPrice,
  parseQuantity,
  promptFor,
  reduceOrderEntry,
  type OrderEntryContext,
  type OrderEntryEvent,
  type OrderEntrySnapshot,
} from "../lib/orderEntryMachine";
import { resolveShortcut, SHORTCUT_BINDINGS } from "../config/keyboardShortcuts";

/** A participant who owns 20 shares, with ₹5,00,000 of buying power. */
const LONG_CTX: OrderEntryContext = {
  longAvailable: 20,
  sellOpensShort: false,
  availableCash: 500000,
  referencePrice: 1000,
  bestBid: 999,
};

/** The same participant, flat: a SELL is now a short sale. */
const FLAT_CTX: OrderEntryContext = { ...LONG_CTX, longAvailable: 0, sellOpensShort: true };

/** Drive the machine with a list of events, returning the final snapshot. */
function run(
  events: OrderEntryEvent[],
  ctx: OrderEntryContext = LONG_CTX,
  start: OrderEntrySnapshot = initialOrderEntry(),
): OrderEntrySnapshot {
  return events.reduce((snap, event) => reduceOrderEntry(snap, event, ctx), start);
}

/** Type a whole number as individual digit events (as the DOM would deliver). */
const digits = (text: string): OrderEntryEvent[] =>
  [...text].map((value) => ({ type: "DIGIT" as const, value }));

const enter: OrderEntryEvent = { type: "SUBMIT" };
const buy: OrderEntryEvent = { type: "BUY" };
const sell: OrderEntryEvent = { type: "SELL" };
const limit: OrderEntryEvent = { type: "LIMIT" };
const market: OrderEntryEvent = { type: "MARKET" };
const esc: OrderEntryEvent = { type: "CANCEL" };

describe("shortcut configuration", () => {
  it("binds exactly the six documented keys", () => {
    const keys = SHORTCUT_BINDINGS.map((b) => b.key);
    expect(keys).toEqual(["F1", "F2", "l", "m", "Enter", "Escape"]);
  });

  it("resolves F1/F2 to BUY/SELL and L/M/Enter/Escape to their actions", () => {
    expect(resolveShortcut("F1")?.action).toBe("BUY");
    expect(resolveShortcut("F2")?.action).toBe("SELL");
    expect(resolveShortcut("l")?.action).toBe("LIMIT");
    expect(resolveShortcut("L")?.action).toBe("LIMIT");
    expect(resolveShortcut("m")?.action).toBe("MARKET");
    expect(resolveShortcut("M")?.action).toBe("MARKET");
    expect(resolveShortcut("Enter")?.action).toBe("SUBMIT");
    expect(resolveShortcut("Escape")?.action).toBe("CANCEL");
  });

  it("ignores unbound keys so typing them is never a trading action", () => {
    for (const key of ["a", "b", "z", "1", "Tab", "Backspace", "F5", " "]) {
      expect(resolveShortcut(key)).toBeNull();
    }
  });
});

describe("input parsing", () => {
  it("accepts positive whole share quantities only", () => {
    expect(parseQuantity("10")).toBe(10);
    expect(parseQuantity("007")).toBe(7);
    for (const bad of ["", "0", "-5", "1.5", "1e3", "abc", "  ", "10.0"]) {
      expect(parseQuantity(bad)).toBeNull();
    }
  });

  it("accepts positive limit prices with at most two decimals", () => {
    expect(parseLimitPrice("1250")).toBe(1250);
    expect(parseLimitPrice("1249.5")).toBe(1249.5);
    expect(parseLimitPrice("1249.55")).toBe(1249.55);
    for (const bad of ["", "0", "-10", "12.345", "abc", "1,250", "."]) {
      expect(parseLimitPrice(bad)).toBeNull();
    }
  });
});

describe("BUY workflow", () => {
  it("F1 → L → 10 → ENTER → 1250 → ENTER produces a limit buy", () => {
    const snap = run([
      buy,
      limit,
      ...digits("10"),
      enter,
      ...digits("1250"),
      enter,
      enter,
    ]);
    expect(snap.state).toBe("SUBMITTING");
    expect(draftFromSnapshot(snap)).toEqual({
      side: "BUY",
      priceType: "LIMIT",
      quantity: 10,
      limitPrice: 1250,
    });
  });

  it("F1 → M → 10 → ENTER executes a market buy without asking for a price", () => {
    const snap = run([buy, market, ...digits("10"), enter]);
    // A market order goes straight to VALIDATION; there is no price step.
    expect(snap.state).toBe("VALIDATION");
    expect(snap.limitPrice).toBeNull();
    expect(run([enter], LONG_CTX, snap).state).toBe("SUBMITTING");
    expect(draftFromSnapshot(run([enter], LONG_CTX, snap))).toEqual({
      side: "BUY",
      priceType: "MARKET",
      quantity: 10,
      limitPrice: null,
    });
  });

  it("never reaches the limit-price state for a market order", () => {
    const snap = run([buy, market, ...digits("5"), enter]);
    expect(snap.state).not.toBe("LIMIT_PRICE");
  });

  it("refuses to advance on an empty quantity", () => {
    const snap = run([buy, limit, enter]);
    expect(snap.state).toBe("QUANTITY");
    expect(snap.error).toMatch(/quantity/i);
  });

  it("never lets a fractional quantity through", () => {
    // The '.' is not a digit: the machine drops it and keeps "1" + "5" = "15".
    const typed = run([
      buy,
      limit,
      ...digits("1"),
      { type: "DIGIT", value: "." },
      ...digits("5"),
    ]);
    expect(typed.quantityInput).toBe("15");
    const advanced = run([enter], LONG_CTX, typed);
    expect(advanced.state).toBe("LIMIT_PRICE");
    expect(advanced.quantity).toBe(15);

    // A value that is not a whole number can never advance, even if it somehow
    // reached the input (pasted, or a future UI change).
    const poisoned: OrderEntrySnapshot = {
      ...run([buy, limit]),
      quantityInput: "1.5",
    };
    const blocked = reduceOrderEntry(poisoned, enter, LONG_CTX);
    expect(blocked.state).toBe("QUANTITY");
    expect(blocked.error).toMatch(/quantity/i);
  });

  it("rejects a buy that exceeds buying power", () => {
    const snap = run([buy, market, ...digits("1000"), enter], {
      ...LONG_CTX,
      availableCash: 100, // 1000 × 1000 >> 100
    });
    expect(snap.state).toBe("QUANTITY");
    expect(snap.error).toMatch(/buying power/i);
  });

  it("rejects an empty or zero limit price at the price step", () => {
    const typed = run([buy, limit, ...digits("10"), enter]);
    const empty = run([enter], LONG_CTX, typed);
    expect(empty.state).toBe("LIMIT_PRICE");
    expect(empty.error).toMatch(/limit price/i);

    const zero = run([enter], LONG_CTX, { ...typed, priceInput: "0" });
    expect(zero.state).toBe("LIMIT_PRICE");
    expect(zero.error).toMatch(/limit price/i);
  });
});

describe("SELL workflow", () => {
  it("F2 → L → 10 → ENTER → 1250 → ENTER produces a limit sell", () => {
    const snap = run([sell, limit, ...digits("10"), enter, ...digits("1250"), enter, enter]);
    expect(snap.state).toBe("SUBMITTING");
    expect(draftFromSnapshot(snap)).toEqual({
      side: "SELL",
      priceType: "LIMIT",
      quantity: 10,
      limitPrice: 1250,
    });
  });

  it("F2 → M → 10 → ENTER produces a market sell", () => {
    const snap = run([sell, market, ...digits("10"), enter, enter]);
    expect(draftFromSnapshot(snap)).toEqual({
      side: "SELL",
      priceType: "MARKET",
      quantity: 10,
      limitPrice: null,
    });
  });

  it("caps a long sale at the available position", () => {
    const snap = run([sell, market, ...digits("25"), enter], LONG_CTX);
    expect(snap.state).toBe("QUANTITY");
    expect(snap.error).toMatch(/at most 20/);
  });

  it("allows any quantity once the position is flat (that is a short sale)", () => {
    const snap = run([sell, market, ...digits("25"), enter, enter], FLAT_CTX);
    expect(snap.state).toBe("SUBMITTING");
    expect(draftFromSnapshot(snap)).toEqual({
      side: "SELL",
      priceType: "MARKET",
      quantity: 25,
      limitPrice: null,
    });
  });
});

describe("state-machine safety", () => {
  it("Escape cancels from every state and never submits", () => {
    const states: OrderEntryEvent[][] = [
      [buy],
      [buy, limit],
      [buy, limit, ...digits("10")],
      [buy, limit, ...digits("10"), enter],
      [buy, limit, ...digits("10"), enter, ...digits("1250")],
    ];
    for (const events of states) {
      const snap = run([...events, esc]);
      expect(snap.state).toBe("IDLE");
      expect(draftFromSnapshot(snap)).toBeNull();
      expect(snap.side).toBeNull();
    }
  });

  it("a cancelled workflow does not submit on a later Enter", () => {
    const cancelled = run([buy, market, ...digits("10"), enter, esc]);
    const after = run([enter], LONG_CTX, cancelled);
    expect(after.state).toBe("IDLE");
    expect(draftFromSnapshot(after)).toBeNull();
  });

  it("repeated Enter cannot double-submit", () => {
    const validated = run([buy, market, ...digits("10"), enter]);
    const submitting = run([enter], LONG_CTX, validated);
    expect(submitting.state).toBe("SUBMITTING");
    // Three more Enters (a held key) are ignored.
    const spam = run([enter, enter, enter], LONG_CTX, submitting);
    expect(spam.state).toBe("SUBMITTING");
    expect(draftFromSnapshot(spam)?.quantity).toBe(10);
    // And once completed, Enter does nothing until a new workflow starts.
    const completed = run([{ type: "SUBMITTED" }], LONG_CTX, submitting);
    expect(completed.state).toBe("COMPLETED");
    expect(draftFromSnapshot(run([enter], LONG_CTX, completed))).toBeNull();
  });

  it("L and M only choose the order type at the order-type step", () => {
    const idle = run([limit]);
    expect(idle.state).toBe("IDLE");

    const atQuantity = run([limit], LONG_CTX, run([buy, limit]));
    expect(atQuantity.state).toBe("QUANTITY");
    // Switching the type after the quantity step has begun is ignored.
    expect(run([market], LONG_CTX, atQuantity).priceType).toBe("LIMIT");
  });

  it("F1/F2 restart the workflow while one is in progress", () => {
    const inProgress = run([buy, limit, ...digits("10"), enter]);
    expect(inProgress.state).toBe("LIMIT_PRICE");
    const restarted = run([sell], LONG_CTX, inProgress);
    expect(restarted.state).toBe("ORDER_TYPE");
    expect(restarted.side).toBe("SELL");
    expect(restarted.quantityInput).toBe("");
  });

  it("F1/F2 are ignored while a submit is in flight", () => {
    const submitting = run([buy, market, ...digits("10"), enter, enter]);
    expect(submitting.state).toBe("SUBMITTING");
    expect(run([buy], LONG_CTX, submitting).state).toBe("SUBMITTING");
  });

  it("digits are only accepted while typing a quantity or a price", () => {
    expect(run([...digits("5")]).quantityInput).toBe("");
    expect(run([buy, ...digits("5")]).quantityInput).toBe("");
    expect(run([buy, limit, ...digits("5")]).quantityInput).toBe("5");
  });

  it("backspace edits the current field", () => {
    const typed = run([buy, limit, ...digits("123")]);
    expect(typed.quantityInput).toBe("123");
    expect(run([{ type: "BACKSPACE" }], LONG_CTX, typed).quantityInput).toBe("12");
  });

  it("a failed submission keeps the draft so it can be corrected", () => {
    const submitting = run([buy, market, ...digits("10"), enter, enter]);
    const failed = run([{ type: "FAILED", message: "Insufficient cash" }], LONG_CTX, submitting);
    expect(failed.state).toBe("VALIDATION");
    expect(failed.error).toBe("Insufficient cash");
    expect(failed.quantity).toBe(10);
    expect(draftFromSnapshot(failed)).toBeNull(); // nothing can POST until re-confirmed
  });
});

describe("prompts", () => {
  it("mirrors the brief's wording for each step", () => {
    expect(promptFor(run([buy])).body).toBe("Choose the order type:");
    expect(promptFor(run([buy, market])).body).toBe("Enter share quantity:");
    expect(promptFor(run([buy, limit, ...digits("10"), enter])).body).toContain(
      "Quantity: 10 shares",
    );
    expect(promptFor(run([buy, limit, ...digits("10"), enter])).body).toContain(
      "Enter limit price:",
    );
    expect(promptFor(initialOrderEntry()).hint).toContain("F1");
  });
});
