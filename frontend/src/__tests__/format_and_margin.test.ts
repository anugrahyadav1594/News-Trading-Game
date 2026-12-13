import { describe, expect, it } from "vitest";
import {
  computeNetWorthFromBuckets,
  formatCountdown,
  formatINR,
  isIntentPermittedInStatus,
  isOrderEntryPermittedInStatus,
  resolvedSellIntent,
  isSquareOffPermittedInStatus,
  snapToTick,
} from "../lib/format";

describe("MTT Frontend Financial Formatting & Phase Invariants", () => {
  it("formats starting allocation in Indian Rupee numbering (₹10,00,000.00)", () => {
    const formatted = formatINR(1000000);
    expect(formatted).toContain("10,00,000.00");
  });

  it("snaps arbitrary prices to ₹0.05 tick increments", () => {
    expect(snapToTick(1000.024, 0.05)).toBe(1000.0);
    expect(snapToTick(1000.026, 0.05)).toBe(1000.05);
    expect(snapToTick(1012.78, 0.05)).toBe(1012.8);
  });

  it("enforces zero double-counting in 4-bucket short-sale net worth math", () => {
    // Player starts with ₹5,00,000 cash + ₹5,00,000 longs = ₹10,00,000.
    // Player short sells 50 shares @ ₹1,000 -> ₹25,000 margin locked from avail cash, ₹50,000 proceeds locked, ₹50,000 liability.
    const nwAtEntry = computeNetWorthFromBuckets({
      availableCash: 475000,
      orderReservedCash: 0,
      shortProceedsLocked: 50000,
      shortMarginLocked: 25000,
      longMarketValue: 500000,
      shortBuybackLiability: 50000,
      unfundedSettlementDebt: 0,
    });
    expect(nwAtEntry).toBe(1000000);

    // If shorted stock rises to ₹1,100 -> liability = ₹55,000 -> Net Worth = ₹9,95,000
    const nwAfterAdverseMove = computeNetWorthFromBuckets({
      availableCash: 475000,
      orderReservedCash: 0,
      shortProceedsLocked: 50000,
      shortMarginLocked: 25000,
      longMarketValue: 500000,
      shortBuybackLiability: 55000,
      unfundedSettlementDebt: 0,
    });
    expect(nwAfterAdverseMove).toBe(995000);
  });

  it("permits the two order-entry actions in MAIN_TRADING and nowhere else", () => {
    // The order-entry gate: one answer for BUY and SELL together, because the ticket
    // offers exactly those two actions and the exchange resolves a SELL's meaning.
    expect(isOrderEntryPermittedInStatus("MAIN_TRADING")).toBe(true);
    for (const status of ["SHORT_SETTLEMENT", "PAUSED", "COMPLETED", "LOBBY", "CONFIGURED"]) {
      expect(isOrderEntryPermittedInStatus(status), status).toBe(false);
    }
    // Missing or stale status must never enable trading.
    expect(isOrderEntryPermittedInStatus(null)).toBe(false);
    expect(isOrderEntryPermittedInStatus(undefined)).toBe(false);
    expect(isOrderEntryPermittedInStatus("")).toBe(false);
    expect(isOrderEntryPermittedInStatus("main_trading")).toBe(false);

    expect(formatCountdown(2700)).toBe("45:00");
    expect(formatCountdown(300)).toBe("05:00");
  });

  it("reads resolved intents the way the backend phase machine does", () => {
    // MAIN_TRADING accepts every resolved transaction, including the long sale that
    // the ticket used to treat as an unavailable order-entry intent.
    for (const intent of ["BUY_LONG", "SELL_LONG", "SHORT_SELL", "BUY_TO_COVER"]) {
      expect(isIntentPermittedInStatus("MAIN_TRADING", intent), intent).toBe(true);
    }
    // Phase B is close-only: reducing a long or covering a short, never opening.
    expect(isIntentPermittedInStatus("SHORT_SETTLEMENT", "SELL_LONG")).toBe(true);
    expect(isIntentPermittedInStatus("SHORT_SETTLEMENT", "BUY_TO_COVER")).toBe(true);
    expect(isIntentPermittedInStatus("SHORT_SETTLEMENT", "BUY_LONG")).toBe(false);
    expect(isIntentPermittedInStatus("SHORT_SETTLEMENT", "SHORT_SELL")).toBe(false);

    for (const status of ["COMPLETED", "PAUSED", "LOBBY"]) {
      expect(isIntentPermittedInStatus(status, "SELL_LONG"), status).toBe(false);
      expect(isIntentPermittedInStatus(status, "BUY_LONG"), status).toBe(false);
    }
  });

  it("resolves a SELL from the server's preview, never from a local guess", () => {
    expect(resolvedSellIntent({ resolved_intent: "SELL_LONG" })).toBe("SELL_LONG");
    expect(resolvedSellIntent({ resolved_intent: "SHORT_SELL" })).toBe("SHORT_SELL");
    // Older payloads without `resolved_intent` still resolve from the side effect.
    expect(resolvedSellIntent({ resolved_intent: null, side_effect: "SELL_POSITION" })).toBe(
      "SELL_LONG",
    );
    expect(resolvedSellIntent({ resolved_intent: null, side_effect: "SHORT_SELL" })).toBe(
      "SHORT_SELL",
    );
    // No preview, or a rejected one: unresolved, so the ticket shows no resolution.
    expect(resolvedSellIntent(null)).toBeNull();
    expect(resolvedSellIntent({ resolved_intent: null, side_effect: null })).toBeNull();
  });

  it("allows square off while trading and during the close-only settlement window", () => {
    expect(isSquareOffPermittedInStatus("MAIN_TRADING")).toBe(true);
    expect(isSquareOffPermittedInStatus("SHORT_SETTLEMENT")).toBe(true);
    expect(isSquareOffPermittedInStatus("LOBBY")).toBe(false);
    expect(isSquareOffPermittedInStatus("PAUSED")).toBe(false);
    expect(isSquareOffPermittedInStatus("COMPLETED")).toBe(false);
  });
});
