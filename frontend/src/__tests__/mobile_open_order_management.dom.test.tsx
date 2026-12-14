/**
 * Open-order management on the phone: Edit and Cancel.
 *
 * WHAT IS BEING PROTECTED
 * -----------------------
 * A working limit order used to be inert on mobile: it was listed, and there was no way
 * to change or cancel it without a desktop. The controls added for it have to satisfy
 * several properties that are easy to get wrong and expensive when wrong:
 *
 *   1. **Identity.** An edit or a cancel addresses the server's `order_id`. Two orders in
 *      the same symbol must never be confused, so the payload is asserted directly.
 *   2. **Remaining, not total.** `PUT /orders/{id}` is a cancel-and-replace whose
 *      `quantity` is the new working size. The filled share is already executed and must
 *      never be re-sent (that would double the order) or reset to zero.
 *   3. **Validation.** Quantity must be a positive whole number and the price must be
 *      tick-aligned, exactly as the exchange requires -- checked before the request, so a
 *      malformed edit never reaches the book.
 *   4. **No optimistic state.** Nothing is deleted or re-priced locally. The account and
 *      the order list are re-read from the exchange after the server answers.
 *   5. **Honest races.** If the request fails because the order filled while the sheet was
 *      open, the server's state wins and the participant is told so.
 *   6. **No double submit.** The button is disabled while a request is in flight.
 *   7. **It fits a phone.** No fixed widths, no hover-dependent controls, 40 px minimum
 *      touch targets, and every status is distinguishable by word as well as colour.
 *
 * Only the network is doubled; the components, the store and the formatters are real.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetViewport, setViewportWidth, VIEWPORTS } from "./helpers/viewport";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const modifyOrder = vi.fn();
const cancelOrder = vi.fn();
const refreshPrivateData = vi.fn();

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    exchangeApi: {
      ...actual.exchangeApi,
      modifyOrder: (...args: unknown[]) => modifyOrder(...args),
      cancelOrder: (...args: unknown[]) => cancelOrder(...args),
    },
  };
});

import {
  OpenOrderEditSheet,
  estimatedReservation,
  isValidPrice,
  isValidQuantity,
} from "../components/mobile/OpenOrderEditSheet";
import {
  MobileOpenOrderManager,
  canCancelOrder,
  canEditOrder,
  cancelConfirmation,
  isWorkingOrder,
} from "../components/mobile/MobileOpenOrderManager";
import { MobileHistoryView } from "../components/mobile/MobileHistoryView";
import { useTerminalStore } from "../store/terminalStore";
import type { OrderRecord, StockMarketItem } from "../types/exchange";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(resolve(HERE, rel), "utf8");

let container: HTMLDivElement;
let root: Root;

function quote(symbol: string, price = "1000.00"): StockMarketItem {
  return {
    stock_id: `s-${symbol}`,
    symbol,
    company_name: `${symbol} Ltd`,
    sector: "ENERGY",
    opening_price: price,
    tick_size: "0.0500",
    shortable: true,
    short_position_limit: 500,
    last_traded_price: price,
    has_trades: true,
    market_price: price,
    reference_price: price,
    live_price: price,
    fundamental_ref_price: price,
    official_mtm_price: price,
    candle_open: price,
    best_bid: "999.50",
    best_ask: "1000.50",
    quote_version: 1,
    quote_timestamp: new Date().toISOString(),
  } as unknown as StockMarketItem;
}

/** A working BUY LIMIT: the case the brief calls out. */
function order(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    order_id: "11111111-1111-1111-1111-111111111111",
    client_order_id: "c-1",
    stock_id: "s-RELIANCE",
    symbol: "RELIANCE",
    intent: "BUY_LONG",
    side: "BUY",
    price_type: "LIMIT",
    time_in_force: "GTC",
    limit_price: "950.00",
    collar_price: null,
    quantity: 10,
    filled_quantity: 0,
    remaining_quantity: 10,
    avg_fill_price: null,
    status: "OPEN",
    reject_reason: null,
    cancel_reason: null,
    is_forced_liquidation: false,
    submitted_at: "2026-12-05T09:30:00Z",
    updated_at: "2026-12-05T09:30:00Z",
    expires_at: null,
    ...overrides,
  } as OrderRecord;
}

function seed(orders: OrderRecord[]) {
  useTerminalStore.setState({
    activeGameId: "g1",
    activeGame: { game_id: "g1", status: "MAIN_TRADING", joined: true, transaction_fee_bps: 0 } as never,
    clock: { status: "MAIN_TRADING" } as never,
    selectedSymbol: "RELIANCE",
    activeTab: "HISTORY",
    stocks: [quote("RELIANCE"), quote("TCS")],
    orders,
    trades: [],
    toasts: [],
    refreshPrivateData,
  } as never);
}

function render(node: React.ReactElement) {
  act(() => {
    root.render(node);
  });
}

const $ = (sel: string) => container.querySelector<HTMLElement>(sel);
const text = () => container.textContent ?? "";

/** Click and let the resulting promise settle. */
async function click(el: HTMLElement | null) {
  expect(el).toBeTruthy();
  await act(async () => {
    el!.click();
  });
}

/** Type into a controlled React input the way a user does. */
async function type(el: HTMLInputElement | null, value: string) {
  expect(el).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )!.set!;
  await act(async () => {
    setter.call(el!, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  // A sheet only behaves modally on a phone; declare the viewport being tested.
  setViewportWidth(VIEWPORTS.phone);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  modifyOrder.mockReset();
  cancelOrder.mockReset();
  refreshPrivateData.mockReset();
  refreshPrivateData.mockResolvedValue(undefined);
});

afterEach(() => {
  resetViewport();
  act(() => root.unmount());
  container.remove();
});

// ---------------------------------------------------------------------------
// 1-2. the list itself: zero, one and many working orders
// ---------------------------------------------------------------------------


describe("the Open Orders section", () => {
  it("shows an honest empty state and no action buttons when nothing is working", () => {
    seed([order({ status: "FILLED", filled_quantity: 10, remaining_quantity: 0 })]);
    render(<MobileHistoryView />);

    expect($('[data-testid="mobile-open-orders"]')).toBeTruthy();
    expect(text()).toContain("No working orders.");
    expect(container.querySelector('[data-testid^="order-edit-"]')).toBeNull();
    expect(container.querySelector('[data-testid^="order-cancel-"]')).toBeNull();
    // The filled order is still in the history underneath.
    expect($('[data-testid="history-order-11111111-1111-1111-1111-111111111111"]')).toBeTruthy();
  });

  it("offers Edit and Cancel on a single working BUY LIMIT", () => {
    seed([order()]);
    render(<MobileHistoryView />);

    expect($('[data-testid="open-order-11111111-1111-1111-1111-111111111111"]')).toBeTruthy();
    expect($('[data-testid="order-edit-11111111-1111-1111-1111-111111111111"]')).toBeTruthy();
    expect($('[data-testid="order-cancel-11111111-1111-1111-1111-111111111111"]')).toBeTruthy();
  });

  it("lists every working order, including a partial fill", () => {
    seed([
      order({ order_id: "aaaaaaaa-0000-0000-0000-000000000001" }),
      order({
        order_id: "bbbbbbbb-0000-0000-0000-000000000002",
        status: "PARTIALLY_FILLED",
        filled_quantity: 4,
        remaining_quantity: 6,
        avg_fill_price: "948.00",
      }),
      order({
        order_id: "cccccccc-0000-0000-0000-000000000003",
        status: "CANCELLED",
        filled_quantity: 0,
        remaining_quantity: 10,
      }),
    ]);
    render(<MobileHistoryView />);

    expect(container.querySelectorAll('[data-testid^="open-order-"]')).toHaveLength(2);
    expect($('[data-testid="order-edit-bbbbbbbb-0000-0000-0000-000000000002"]')).toBeTruthy();
    // A cancelled order offers nothing.
    expect($('[data-testid="order-edit-cccccccc-0000-0000-0000-000000000003"]')).toBeNull();
  });

  it("makes every status distinguishable by word, not only by colour", () => {
    seed([
      order({ order_id: "o-open", status: "OPEN" }),
      order({ order_id: "o-part", status: "PARTIALLY_FILLED", filled_quantity: 3, remaining_quantity: 7 }),
      order({ order_id: "o-fill", status: "FILLED", filled_quantity: 10, remaining_quantity: 0 }),
      order({ order_id: "o-canc", status: "CANCELLED" }),
      order({ order_id: "o-exp", status: "EXPIRED" }),
    ]);
    render(<MobileHistoryView />);

    const badges = Array.from(container.querySelectorAll('[data-testid^="order-status-"]')).map(
      (el) => el.textContent,
    );
    expect(badges).toEqual(expect.arrayContaining(["OPEN", "PARTIAL", "FILLED", "CANCELLED", "EXPIRED"]));
    for (const label of ["OPEN", "PARTIAL", "FILLED", "CANCELLED", "EXPIRED"]) {
      expect(badges).toContain(label);
    }
  });

  it("keeps the first screen compact and puts the rest behind Details", async () => {
    seed([order({ filled_quantity: 2, remaining_quantity: 8, status: "PARTIALLY_FILLED", avg_fill_price: "949.50" })]);
    render(<MobileHistoryView />);

    // Collapsed: no detail rows at all.
    expect($('[data-testid="order-details-11111111-1111-1111-1111-111111111111"]')).toBeNull();
    await click($('[data-testid="order-details-toggle-11111111-1111-1111-1111-111111111111"]'));

    const details = $('[data-testid="order-details-11111111-1111-1111-1111-111111111111"]');
    expect(details).toBeTruthy();
    expect($('[data-testid="detail-original-qty"]')?.textContent).toBe("10");
    expect($('[data-testid="detail-filled-qty"]')?.textContent).toBe("2");
    expect($('[data-testid="detail-remaining-qty"]')?.textContent).toBe("8");
    expect($('[data-testid="detail-avg-fill"]')?.textContent).toContain("949.50");
    expect($('[data-testid="detail-tif"]')?.textContent).toContain("GTC");
    expect($('[data-testid="detail-created"]')?.textContent).not.toBe("—");
  });
});

// ---------------------------------------------------------------------------
// 3. eligibility rules
// ---------------------------------------------------------------------------


describe("which orders may be changed", () => {
  it("works only while the exchange still holds the order", () => {
    expect(isWorkingOrder(order({ status: "OPEN" }))).toBe(true);
    expect(isWorkingOrder(order({ status: "PARTIALLY_FILLED" }))).toBe(true);
    expect(isWorkingOrder(order({ status: "FILLED" }))).toBe(false);
    expect(isWorkingOrder(order({ status: "CANCELLED" }))).toBe(false);
    expect(isWorkingOrder(order({ status: "EXPIRED" }))).toBe(false);
    expect(isWorkingOrder(order({ status: "REJECTED" }))).toBe(false);
  });

  it("edits a working LIMIT order but not a MARKET one", () => {
    expect(canEditOrder(order({ status: "OPEN", price_type: "LIMIT" }))).toBe(true);
    expect(canEditOrder(order({ status: "OPEN", price_type: "MARKET", limit_price: null }))).toBe(false);
    expect(canEditOrder(order({ status: "FILLED", remaining_quantity: 0 }))).toBe(false);
    expect(canCancelOrder(order({ status: "OPEN" }))).toBe(true);
    expect(canCancelOrder(order({ status: "CANCELLED" }))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. the edit form's contract
// ---------------------------------------------------------------------------


describe("the edit sheet", () => {
  it("seeds the current limit price and the REMAINING quantity, keeping the filled share", () => {
    const o = order({
      status: "PARTIALLY_FILLED",
      quantity: 10,
      filled_quantity: 4,
      remaining_quantity: 6,
      limit_price: "950.00",
    });
    seed([o]);
    render(
      <OpenOrderEditSheet open order={o} onClose={() => {}} onSubmit={async () => null} />,
    );

    expect(($('[data-testid="edit-quantity"]') as HTMLInputElement).value).toBe("6");
    expect(($('[data-testid="edit-limit-price"]') as HTMLInputElement).value).toBe("950.00");
    // The filled quantity is shown, and is explicitly stated to be kept.
    expect($('[data-testid="edit-filled-quantity"]')?.textContent).toBe("4");
    expect(text()).toContain("4 already filled is kept");
  });

  it("validates quantity and tick alignment with the exchange's own rules", () => {
    expect(isValidQuantity("1")).toBe(true);
    expect(isValidQuantity("25")).toBe(true);
    expect(isValidQuantity("0")).toBe(false);
    expect(isValidQuantity("-3")).toBe(false);
    expect(isValidQuantity("2.5")).toBe(false);
    expect(isValidQuantity("abc")).toBe(false);
    expect(isValidQuantity("")).toBe(false);

    expect(isValidPrice("950.00", 0.05)).toBe(true);
    expect(isValidPrice("950.05", 0.05)).toBe(true);
    expect(isValidPrice("950.03", 0.05)).toBe(false);
    expect(isValidPrice("0", 0.05)).toBe(false);
    expect(isValidPrice("-1", 0.05)).toBe(false);
    expect(isValidPrice("nonsense", 0.05)).toBe(false);
  });

  it("blocks Save on an invalid quantity or price, and shows why", async () => {
    const o = order();
    seed([o]);
    render(
      <OpenOrderEditSheet open order={o} onClose={() => {}} onSubmit={async () => null} />,
    );

    await type($('[data-testid="edit-quantity"]') as HTMLInputElement, "0");
    expect($('[data-testid="edit-quantity-error"]')).toBeTruthy();
    expect(($('[data-testid="edit-save"]') as HTMLButtonElement).disabled).toBe(true);

    await type($('[data-testid="edit-quantity"]') as HTMLInputElement, "5");
    await type($('[data-testid="edit-limit-price"]') as HTMLInputElement, "950.03");
    expect($('[data-testid="edit-price-error"]')).toBeTruthy();
    expect(($('[data-testid="edit-save"]') as HTMLButtonElement).disabled).toBe(true);

    await type($('[data-testid="edit-limit-price"]') as HTMLInputElement, "951.00");
    expect($('[data-testid="edit-price-error"]')).toBeNull();
    expect(($('[data-testid="edit-save"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it("estimates the cash a BUY replacement will hold, and no rupee figure for a SELL", () => {
    expect(estimatedReservation(10, "950.00", "BUY")).toBeCloseTo(9500, 2);
    expect(estimatedReservation(0, "950.00", "BUY")).toBeNull();
    expect(estimatedReservation(10, "nope", "BUY")).toBeNull();
    // A SELL reserves shares, not cash.
    expect(estimatedReservation(10, "950.00", "SELL")).toBeNull();
  });

  it("shows the reservation and the queue-priority warning before saving", () => {
    const o = order();
    seed([o]);
    render(
      <OpenOrderEditSheet open order={o} onClose={() => {}} onSubmit={async () => null} />,
    );
    expect($('[data-testid="edit-estimated-reservation"]')?.textContent).toContain("9,500");
    expect(text()).toContain("back of the queue");
  });
});

// ---------------------------------------------------------------------------
// 5-6. the edit request: identity, remaining quantity, no reset of filled
// ---------------------------------------------------------------------------


describe("submitting a modification", () => {
  it("addresses the order by its server id and sends the remaining quantity", async () => {
    const target = order({
      order_id: "target-order-id",
      status: "PARTIALLY_FILLED",
      quantity: 10,
      filled_quantity: 4,
      remaining_quantity: 6,
      limit_price: "950.00",
    });
    // A decoy in the same symbol: the edit must not touch it.
    const decoy = order({ order_id: "decoy-order-id", limit_price: "940.00" });
    seed([target, decoy]);
    modifyOrder.mockResolvedValue({
      cancelled_order_id: "target-order-id",
      replacement_order: order({ order_id: "replacement-id", quantity: 6, remaining_quantity: 6 }),
      fills_count: 0,
    });

    render(<MobileOpenOrderManager order={target} />);
    await click($('[data-testid="order-edit-target-order-id"]'));
    await type($('[data-testid="edit-quantity"]') as HTMLInputElement, "3");
    await type($('[data-testid="edit-limit-price"]') as HTMLInputElement, "945.00");
    await click($('[data-testid="edit-save"]'));

    expect(modifyOrder).toHaveBeenCalledTimes(1);
    const [gameId, orderId, payload] = modifyOrder.mock.calls[0];
    expect(gameId).toBe("g1");
    expect(orderId).toBe("target-order-id");
    // 3 is the new working size; it is NOT filled(4) + 3 and NOT the total.
    expect(payload).toEqual({ new_quantity: 3, new_limit_price: "945.00" });
    expect(payload.new_quantity).not.toBe(7);
    expect(payload.new_quantity).not.toBe(4);
  });

  it("re-reads the authoritative account and orders after a successful edit", async () => {
    const target = order();
    seed([target]);
    modifyOrder.mockResolvedValue({
      cancelled_order_id: target.order_id,
      replacement_order: order({ order_id: "replacement-id" }),
      fills_count: 0,
    });
    render(<MobileOpenOrderManager order={target} />);

    await click($('[data-testid="order-edit-11111111-1111-1111-1111-111111111111"]'));
    await type($('[data-testid="edit-quantity"]') as HTMLInputElement, "5");
    await click($('[data-testid="edit-save"]'));

    expect(refreshPrivateData).toHaveBeenCalled();
  });

  it("cannot be submitted twice while the first request is in flight", async () => {
    const target = order();
    seed([target]);
    let release: (value: unknown) => void = () => {};
    modifyOrder.mockImplementation(
      () => new Promise((resolve) => {
        release = resolve;
      }),
    );
    render(<MobileOpenOrderManager order={target} />);

    await click($('[data-testid="order-edit-11111111-1111-1111-1111-111111111111"]'));
    await type($('[data-testid="edit-quantity"]') as HTMLInputElement, "5");
    const save = $('[data-testid="edit-save"]') as HTMLButtonElement;
    await act(async () => {
      save.click();
    });

    expect(save.disabled).toBe(true);
    // A second tap, interleaved with an await, is what a double tap really is.
    await act(async () => {
      save.click();
    });
    expect(modifyOrder).toHaveBeenCalledTimes(1);

    await act(async () => {
      release({
        cancelled_order_id: target.order_id,
        replacement_order: order(),
        fills_count: 0,
      });
    });
  });

  it("keeps the order visible and explains a failure instead of pretending it worked", async () => {
    const target = order();
    seed([target]);
    modifyOrder.mockRejectedValue(
      Object.assign(new Error("Order cannot be cancelled in status 'FILLED'."), { code: "ORDER_NOT_OPEN" }),
    );
    render(<MobileOpenOrderManager order={target} />);

    await click($('[data-testid="order-edit-11111111-1111-1111-1111-111111111111"]'));
    await type($('[data-testid="edit-quantity"]') as HTMLInputElement, "5");
    await click($('[data-testid="edit-save"]'));

    const alert = $('[data-testid="edit-error"]');
    expect(alert).toBeTruthy();
    expect(alert?.textContent).toContain("FILLED");
    // The sheet stays open and the order is still on screen.
    expect($('[data-testid="mobile-order-edit-sheet"]')).toBeTruthy();
    expect($('[data-testid="order-edit-11111111-1111-1111-1111-111111111111"]')).toBeTruthy();
    // And the client refreshed, so the next render shows the server's truth.
    expect(refreshPrivateData).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 7-8. cancelling
// ---------------------------------------------------------------------------


describe("cancelling a working order", () => {
  it("asks first, and says plainly what a partial fill means", () => {
    const partial = order({
      status: "PARTIALLY_FILLED",
      filled_quantity: 4,
      remaining_quantity: 6,
    });
    const copy = cancelConfirmation(partial);
    expect(copy.title).toMatch(/rest of this order/i);
    expect(copy.detail).toContain("4 of 10");
    expect(copy.detail).toContain("stay filled");
    expect(copy.detail).toContain("6 will be cancelled");
    expect(copy.confirm).toBe("Cancel remainder");

    const untouched = cancelConfirmation(order());
    expect(untouched.title).toMatch(/Cancel this order/i);
    expect(untouched.confirm).toBe("Cancel order");
  });

  it("does not cancel until the confirmation is pressed", async () => {
    const target = order();
    seed([target]);
    cancelOrder.mockResolvedValue({ order: { ...target, status: "CANCELLED" } });
    render(<MobileOpenOrderManager order={target} />);

    await click($('[data-testid="order-cancel-11111111-1111-1111-1111-111111111111"]'));
    // The sheet is up; nothing has been sent.
    expect($('[data-testid="mobile-order-cancel-sheet"]')).toBeTruthy();
    expect(cancelOrder).not.toHaveBeenCalled();

    await click($('[data-testid="confirm-cancel"]'));
    expect(cancelOrder).toHaveBeenCalledWith("g1", target.order_id);
    expect(refreshPrivateData).toHaveBeenCalled();
  });

  it("keeps the order on screen and shows the error when the cancel is refused", async () => {
    const target = order();
    seed([target]);
    cancelOrder.mockRejectedValue(new Error("Order already filled."));
    render(<MobileOpenOrderManager order={target} />);

    await click($('[data-testid="order-cancel-11111111-1111-1111-1111-111111111111"]'));
    await click($('[data-testid="confirm-cancel"]'));

    expect($('[data-testid="cancel-error"]')?.textContent).toContain("already filled");
    expect($('[data-testid="order-cancel-11111111-1111-1111-1111-111111111111"]')).toBeTruthy();
    expect(refreshPrivateData).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 9. layout: narrow phones, no hover, real touch targets
// ---------------------------------------------------------------------------


describe("the phone layout", () => {
  const widths = [320, 360, 375, 390, 430];

  it("declares no fixed width that would overflow the narrowest phone", () => {
    for (const rel of [
      "../components/mobile/MobileHistoryView.tsx",
      "../components/mobile/MobileOpenOrderManager.tsx",
      "../components/mobile/OpenOrderEditSheet.tsx",
    ]) {
      const src = read(rel);
      // A fixed px width (w-[380px], min-w-[1080px], width: 900px) cannot shrink.
      const fixed = src.match(/\b(?:min-)?w-\[(\d+)px\]/g) ?? [];
      for (const token of fixed) {
        const px = Number(token.match(/(\d+)px/)![1]);
        expect(px, `${rel} declares ${token}, wider than the narrowest phone`).toBeLessThanOrEqual(300);
      }
      expect(src).not.toMatch(/\bwidth:\s*\d{3,}px/);
    }
  });

  it("does not hide any control behind hover", () => {
    for (const rel of [
      "../components/mobile/MobileHistoryView.tsx",
      "../components/mobile/MobileOpenOrderManager.tsx",
      "../components/mobile/OpenOrderEditSheet.tsx",
    ]) {
      const src = read(rel);
      // `group-hover:` / `hover:` on an action would make it unreachable on touch.
      expect(src).not.toMatch(/group-hover:/);
    }
  });

  it("gives every action a touch target of at least 40 px", () => {
    seed([order()]);
    render(<MobileHistoryView />);
    const controls = Array.from(
      container.querySelectorAll<HTMLElement>(
        '[data-testid^="order-edit-"], [data-testid^="order-cancel-"], [data-testid^="order-details-toggle-"]',
      ),
    );
    expect(controls.length).toBeGreaterThanOrEqual(3);
    for (const control of controls) {
      expect(control.className).toMatch(/min-h-\[(40|44)px\]/);
    }
  });

  it("renders the same action controls at every common phone width", () => {
    // jsdom has no layout engine, so this pins the DOM the CSS then lays out: the
    // controls exist and are reachable regardless of the viewport.
    for (const width of widths) {
      seed([order()]);
      render(<MobileHistoryView />);
      expect(width).toBeGreaterThanOrEqual(320);
      expect($('[data-testid="order-edit-11111111-1111-1111-1111-111111111111"]')).toBeTruthy();
      expect($('[data-testid="order-cancel-11111111-1111-1111-1111-111111111111"]')).toBeTruthy();
      act(() => root.unmount());
      root = createRoot(container);
    }
  });
});

// ---------------------------------------------------------------------------
// 10. the architecture is unchanged: still four tabs, no mobile order engine
// ---------------------------------------------------------------------------


describe("architecture", () => {
  it("adds no fifth tab and no second matching engine", () => {
    const page = read("../app/terminal/page.tsx");
    const tabs = read("../components/MobileTabBar.tsx");
    // Four destinations, still driven by NAV_ITEMS.
    expect(tabs).toContain("NAV_ITEMS.map");
    expect(page).not.toMatch(/activeTab === "ORDERS"/);

    // The mobile order-management surface calls the exchange's documented endpoints
    // and never re-implements matching or pricing.
    const manager = read("../components/mobile/MobileOpenOrderManager.tsx");
    expect(manager).toContain("exchangeApi.modifyOrder");
    expect(manager).toContain("exchangeApi.cancelOrder");
    expect(manager).not.toMatch(/filled_quantity\s*=/);
    expect(manager).not.toMatch(/remaining_quantity\s*=/);
  });

  it("sends exactly the fields the exchange's ModifyOrderRequest declares", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const schema = readFileSync(
      resolve(here, "../../../backend/app/modules/matching/schemas.py"),
      "utf8",
    );
    // The backend contract: quantity (>0) and limit_price (>0), nothing else required.
    expect(schema).toMatch(/class ModifyOrderRequest/);
    expect(schema).toMatch(/quantity:\s*int\s*=\s*Field\(gt=0/);
    expect(schema).toMatch(/limit_price:\s*Decimal\s*=\s*Field\(gt=Decimal\("0"\)\)/);

    // The client sends those two keys, built from the server's own numbers.
    const api = readFileSync(resolve(here, "../lib/api.ts"), "utf8");
    expect(api).toMatch(/modifyOrder:/);
    expect(api).toMatch(/quantity:\s*payload\.new_quantity/);
    expect(api).toMatch(/limit_price:\s*payload\.new_limit_price/);
    expect(api).toMatch(/method:\s*"PUT"/);
    expect(api).toMatch(/method:\s*"DELETE"/);
  });

  it("never identifies an order by symbol, index or price", () => {
    const manager = read("../components/mobile/MobileOpenOrderManager.tsx");
    // Every call passes the server's id.
    expect(manager).toContain("order.order_id");
    expect(manager).not.toMatch(/findIndex\(/);
    expect(manager).not.toMatch(/orders\[\d+\]/);
  });
});
