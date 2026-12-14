/**
 * SELL LIMIT emergency restriction — the visible half of a backend rule.
 *
 * The venue can switch SELL LIMIT off while an execution issue is investigated. The
 * BACKEND is what enforces it: a submission is refused with a 4xx code
 * `SELL_LIMIT_TEMPORARILY_DISABLED`, and a SELL LIMIT already resting is held off
 * the dealer path without being cancelled. This file pins the two client-side
 * consequences, because a participant should not have to submit an order to discover
 * the rule:
 *
 *   1. the ticket reads the backend's own read-out (`GET /api/v1/health` ->
 *      `order_restrictions.sell_limit`) and shows the restriction where the side and
 *      price type are chosen;
 *   2. the LIMIT price-type control is disabled for a SELL while it is active, and
 *      the form does not submit a SELL LIMIT even if it is reached by keyboard.
 *
 * A failed probe must leave the ticket fully usable: the backend still refuses the
 * order, and a health check outage must not lock a participant out of BUY MARKET.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetViewport, setViewportWidth, VIEWPORTS } from "./helpers/viewport";

vi.mock("@/components/MarketLineChart", () => ({
  MarketLineChart: () => <div data-testid="market-chart" />,
}));

const previewSell = vi.fn();
const placeOrder = vi.fn();
const orderRestrictions = vi.fn();

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    exchangeApi: {
      ...actual.exchangeApi,
      previewSell: (...args: unknown[]) => previewSell(...args),
      placeOrder: (...args: unknown[]) => placeOrder(...args),
      orderRestrictions: (...args: unknown[]) => orderRestrictions(...args),
    },
  };
});

import { OrderTicket } from "../components/OrderTicket";
import { normalizePortfolio } from "../lib/api";
import { useDrawingUiStore } from "../store/drawingUiStore";
import { useTerminalStore } from "../store/terminalStore";
import type { StockMarketItem } from "../types/exchange";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const GAME = { game_id: "g1", status: "MAIN_TRADING", joined: true, transaction_fee_bps: 0 };

function stock(): StockMarketItem {
  return {
    stock_id: "s1",
    symbol: "RELIANCE",
    company_name: "Reliance Industries",
    sector: "ENERGY",
    opening_price: "1000.00",
    tick_size: "0.0500",
    shortable: true,
    short_position_limit: 500,
    last_traded_price: "1000.00",
    has_trades: true,
    market_price: "1000.00",
    reference_price: "1000.00",
    live_price: "1000.00",
    fundamental_ref_price: "1000.00",
    official_mtm_price: "1000.00",
    candle_open: "1000.00",
    best_bid: "1000.00",
    best_ask: "1000.00",
    borrow_pool: { remaining_shares: 5000, total_pool_shares: 5000 },
    quote_version: 1,
    quote_timestamp: new Date().toISOString(),
  } as unknown as StockMarketItem;
}

function seed() {
  useDrawingUiStore.getState().reset();
  useTerminalStore.setState({
    activeGameId: "g1",
    activeGame: GAME as never,
    clock: { status: "MAIN_TRADING" } as never,
    selectedSymbol: "RELIANCE",
    ticketDraft: { intent: null, limitPrice: "", quantity: "" },
    stocks: [stock()],
    orderBook: null,
    orders: [],
    trades: [],
    portfolio: normalizePortfolio({
      game_participant_id: "seat-1",
      portfolio_version: 3,
      server_timestamp: new Date().toISOString(),
      transaction_fee_bps: "0",
      available_cash: "500000.0000",
      order_reserved_cash: "0",
      short_proceeds_locked: "0",
      short_margin_locked: "0",
      reserved_cash_total: "0",
      unfunded_settlement_debt: "0",
      realized_pnl: "0",
      unrealized_long_pnl: "0",
      unrealized_short_pnl: "0",
      unrealized_pnl_total: "0",
      long_market_value: "0",
      short_buyback_liability: "0",
      short_liability: "0",
      net_worth: "500000.0000",
      starting_net_worth: "500000",
      initial_net_worth: "500000",
      net_pnl: "0",
      total_return_pct: "0",
      long_holdings: [],
      short_positions: [],
    }),
  } as never);
}

beforeEach(() => {
  setViewportWidth(VIEWPORTS.desktop);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  seed();
  previewSell.mockReset();
  placeOrder.mockReset();
  orderRestrictions.mockReset();
  previewSell.mockResolvedValue({
    symbol: "RELIANCE",
    requested_quantity: 0,
    accepted: true,
    resolved_intent: "SELL_LONG",
    side_effect: "SELL_POSITION",
    long_available_quantity: 10,
    long_total_quantity: 10,
    short_open_quantity: 0,
    label: "SELL POSITION",
    minimum_quantity: 1,
    maximum_long_quantity: 10,
    allow_simultaneous_long_short: false,
    reason: "",
    short_limit_per_player: 500,
    borrow_pool_available: 5000,
  });
});

afterEach(() => {
  resetViewport();
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const render = (node: React.ReactNode) => act(() => root.render(node));
const click = (el: Element | null) => {
  expect(el).not.toBeNull();
  act(() => {
    (el as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
};

/** Flush the restriction probe's promise so the ticket has settled. */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function buttonsByText(scope: ParentNode, needle: string): HTMLButtonElement[] {
  return Array.from(scope.querySelectorAll("button")).filter((b) =>
    (b.textContent || "").toUpperCase().includes(needle.toUpperCase()),
  ) as HTMLButtonElement[];
}

describe("SELL LIMIT emergency restriction in the order ticket", () => {
  it("shows the backend's restriction and disables LIMIT for a SELL", async () => {
    orderRestrictions.mockResolvedValue({
      sellLimitDisabled: true,
      detail: "SELL LIMIT orders are temporarily disabled while an execution issue is investigated.",
    });
    render(<OrderTicket />);
    await settle();

    // Choose SELL: the notice appears in the ticket, not only after a rejection.
    const ticket = container.querySelector("form") ?? container;
    click(buttonsByText(ticket, "SELL")[0]);
    await settle();

    expect(container.textContent).toContain("SELL LIMIT orders are temporarily disabled");

    // LIMIT is disabled for a SELL; MARKET is still selectable, and BUY is untouched.
    const limitBtn = buttonsByText(ticket, "LIMIT ORDER")[0];
    const marketBtn = buttonsByText(ticket, "MARKET")[0];
    expect(limitBtn.disabled).toBe(true);
    expect(marketBtn.disabled).toBe(false);

    click(buttonsByText(ticket, "BUY")[0]);
    await settle();
    expect(buttonsByText(ticket, "LIMIT ORDER")[0].disabled).toBe(false);
  });

  it("does not submit a SELL LIMIT while the restriction is active", async () => {
    orderRestrictions.mockResolvedValue({
      sellLimitDisabled: true,
      detail: "SELL LIMIT orders are temporarily disabled.",
    });
    render(<OrderTicket />);
    await settle();

    const ticket = container.querySelector("form") ?? container;
    click(buttonsByText(ticket, "SELL")[0]);
    await settle();

    // Fill the quantity and force a submit (the keyboard path the disabled button
    // does not stop) and confirm the order is never sent.
    const qtyInput = container.querySelector('input[inputmode="numeric"]') as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setValue.call(qtyInput, "1");
      qtyInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    act(() => {
      (ticket as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await settle();

    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("leaves the ticket usable when the restriction probe fails", async () => {
    orderRestrictions.mockRejectedValue(new Error("health endpoint down"));
    render(<OrderTicket />);
    await settle();

    const ticket = container.querySelector("form") ?? container;
    click(buttonsByText(ticket, "SELL")[0]);
    await settle();
    // The backend still enforces the rule; the client must not invent a lockout.
    expect(buttonsByText(ticket, "LIMIT ORDER")[0].disabled).toBe(false);
  });

  it("reads the restriction from the backend read-out, not a local constant", async () => {
    orderRestrictions.mockResolvedValue({ sellLimitDisabled: false, detail: "SELL LIMIT orders are available." });
    render(<OrderTicket />);
    await settle();

    const ticket = container.querySelector("form") ?? container;
    click(buttonsByText(ticket, "SELL")[0]);
    await settle();
    expect(buttonsByText(ticket, "LIMIT ORDER")[0].disabled).toBe(false);
    expect(container.textContent).not.toContain("SELL LIMIT orders are temporarily disabled");
  });
});
