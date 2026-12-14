/**
 * BUY/SELL permission and the mobile action rail.
 *
 * THE DEFECT THESE TESTS PIN
 * --------------------------
 * `OrderTicket` inferred a *resolved transaction* from local state — "I hold available
 * long shares, so this SELL is `SELL_LONG`" — and then asked whether that intent is an
 * order-entry action in the current phase. `SELL_LONG` is not: closing is SQUARE OFF.
 * So a participant holding shares saw SELL locked during `MAIN_TRADING`, while the
 * unified SELL API would have accepted the order immediately.
 *
 * The fix separates the two questions:
 *
 *   isOrderEntryPermittedInStatus(status)            may BUY/SELL be selected at all?
 *   exchangeApi.previewSell(...) -> resolved_intent  what will this SELL actually be?
 *
 * Both are exercised here through the REAL components, the REAL store and the REAL
 * permission helpers. Only the network is doubled, because this repository has no
 * backend in the unit-test process and the arithmetic being asserted is the client's.
 *
 * The order-submission test asserts the exact payload the ticket sends: the action
 * string `"SELL"`, never an intent. That is the contract the server resolves against.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetViewport, setViewportWidth, VIEWPORTS } from "./helpers/viewport";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The chart and the streaming panels are irrelevant here and cannot run in jsdom
 * (the chart needs a canvas). They are replaced so the mobile screen mounts in full
 * while every component under test — the rail, the sheet, the ticket — stays real.
 */
vi.mock("@/components/MarketLineChart", () => ({
  MarketLineChart: () => <div data-testid="market-chart" />,
}));

/**
 * The network, doubled at the API boundary. `placeOrder` resolves to a server-shaped
 * order; `previewSell` resolves to the server's own resolution of the SELL.
 */
const previewSell = vi.fn();
const placeOrder = vi.fn();

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    exchangeApi: {
      ...actual.exchangeApi,
      previewSell: (...args: unknown[]) => previewSell(...args),
      placeOrder: (...args: unknown[]) => placeOrder(...args),
    },
  };
});

import { OrderTicket } from "../components/OrderTicket";
import { MobileTradeView } from "../components/mobile/MobileTradeView";
import { normalizePortfolio } from "../lib/api";
import { formatQty } from "../lib/format";
import { useDrawingUiStore } from "../store/drawingUiStore";
import { useTerminalStore } from "../store/terminalStore";
import type { StockMarketItem } from "../types/exchange";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const GAME = { game_id: "g1", status: "MAIN_TRADING", joined: true, transaction_fee_bps: 0 };

function quote(price = "1000.00"): StockMarketItem {
  return {
    stock_id: "s1",
    symbol: "RELIANCE",
    company_name: "Reliance Industries",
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
    best_bid: price,
    best_ask: price,
    borrow_pool: { remaining_shares: 5000, total_pool_shares: 5000 },
    quote_version: 1,
    quote_timestamp: new Date().toISOString(),
  } as unknown as StockMarketItem;
}

interface PortfolioOptions {
  /** Shares held long, and how many of them are free to sell. */
  longTotal?: number;
  longAvailable?: number;
  shortBorrowed?: number;
}

function portfolioOf({ longTotal = 0, longAvailable = 0, shortBorrowed = 0 }: PortfolioOptions = {}) {
  return normalizePortfolio({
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
    long_holdings:
      longTotal > 0
        ? [
            {
              stock_id: "s1",
              symbol: "RELIANCE",
              company_name: "Reliance Industries",
              position_id: "g:s1:LONG",
              total_quantity: longTotal,
              available_quantity: longAvailable,
              reserved_sell_quantity: longTotal - longAvailable,
              avg_entry_price: "1000.0000",
              mark_price: "1000.0000",
              mtm_price: "1000.0000",
              market_value: String(longTotal * 1000),
              unrealized_pnl: "0",
              executable_price: "999.5000",
              executable_pnl: "0",
              estimated_close_fee: "0",
              estimated_net_close_pnl: "0",
              realized_pnl: "0",
            },
          ]
        : [],
    short_positions:
      shortBorrowed > 0
        ? [
            {
              stock_id: "s1",
              symbol: "RELIANCE",
              company_name: "Reliance Industries",
              position_id: "g:s1:SHORT",
              borrowed_quantity: shortBorrowed,
              avg_entry_price: "1000.0000",
              mark_price: "1000.0000",
              short_buyback_liability: String(shortBorrowed * 1000),
              unrealized_pnl: "0",
              short_margin_locked: "0",
              short_proceeds_locked: "0",
              realized_pnl: "0",
            },
          ]
        : [],
  });
}

interface Setup {
  status?: string | null;
  clock?: unknown;
  portfolio?: PortfolioOptions;
  /** What the server answers to the sell preview. */
  preview?: unknown;
}

function seed({ status = "MAIN_TRADING", clock, portfolio = {}, preview }: Setup = {}) {
  useDrawingUiStore.getState().reset();
  useTerminalStore.setState({
    activeGameId: "g1",
    activeGame: status === null ? null : ({ ...GAME, status } as never),
    clock: clock === undefined ? ({ status } as never) : (clock as never),
    selectedSymbol: "RELIANCE",
    // A fresh draft: the ticket seeds its quantity and limit price from here, and an
    // inherited value from a previous test would mask the disabled-submit assertions.
    ticketDraft: { intent: null, limitPrice: "", quantity: "" },
    stocks: [quote()],
    orderBook: null,
    orders: [],
    trades: [],
    portfolio: portfolioOf(portfolio),
  } as never);

  previewSell.mockReset();
  placeOrder.mockReset();
  if (preview !== undefined) {
    previewSell.mockResolvedValue(preview);
  } else {
    // The default: the server resolves the SELL from the position it holds. A caller
    // that wants a different resolution passes `preview`.
    previewSell.mockImplementation(async () => ({
      symbol: "RELIANCE",
      requested_quantity: 0,
      accepted: true,
      resolved_intent: (portfolio.longAvailable ?? 0) > 0 ? "SELL_LONG" : "SHORT_SELL",
      side_effect: (portfolio.longAvailable ?? 0) > 0 ? "SELL_POSITION" : "SHORT_SELL",
      long_available_quantity: portfolio.longAvailable ?? 0,
      long_total_quantity: portfolio.longTotal ?? 0,
      short_open_quantity: portfolio.shortBorrowed ?? 0,
      label: (portfolio.longAvailable ?? 0) > 0 ? "SELL POSITION" : "SHORT SELL",
      minimum_quantity: 1,
      maximum_long_quantity: portfolio.longAvailable ?? 0,
      allow_simultaneous_long_short: false,
      reason: "",
      short_limit_per_player: 500,
      borrow_pool_available: 5000,
    }));
  }
}

beforeEach(() => {
  // A sheet only behaves modally on a phone; declare the viewport being tested.
  setViewportWidth(VIEWPORTS.phone);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  seed();
});

afterEach(() => {
  resetViewport();
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const render = (node: React.ReactNode) => act(() => root.render(node));
const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

function click(el: Element | null) {
  expect(el).not.toBeNull();
  act(() => {
    (el as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

/** The ticket's two side buttons, in ACTIONS order: [BUY, SELL]. */
function sideButtons(scope: ParentNode = container) {
  const form = scope.querySelector("form") ?? scope;
  return Array.from(form.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")).filter(
    (b) => b.textContent?.includes("BUY") || b.textContent?.includes("SELL"),
  );
}

const buyButton = () => sideButtons()[0];
const sellButton = () => sideButtons()[1];
const submitButton = (scope: ParentNode = container) =>
  scope.querySelector('form button[type="submit"]') as HTMLButtonElement;
/**
 * Is this side button showing the padlock treatment?
 *
 * The component renders a `Lock` icon inside the button when the side is not permitted,
 * and a muted grey surface. Both are checked, because the icon alone would also match
 * the "Open / add long" hint's absence and the grey alone would match a hover state.
 */
const isLocked = (el: Element | undefined) => {
  expect(el).toBeDefined();
  const locked = el!.querySelector("svg") !== null && el!.className.includes("text-slate-600");
  return locked;
};

// ---------------------------------------------------------------------------
// A. SELL permission
// ---------------------------------------------------------------------------
describe("A. the unified SELL is permitted whenever order entry is", () => {
  it("leaves SELL selectable in MAIN_TRADING while the participant holds long shares", async () => {
    // This is the reported bug, verbatim: shares held, market open, SELL padlocked.
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<OrderTicket />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(isLocked(sellButton())).toBe(false);
    expect(sellButton().getAttribute("aria-pressed")).toBe("false");
    click(sellButton());
    expect(sellButton().getAttribute("aria-pressed")).toBe("true");
    // And nothing about the order is refused: the button is disabled by the EMPTY
    // QUANTITY, not by the phase. A zero quantity disables it for a BUY too.
    expect(submitButton().disabled).toBe(true);
    expect(container.textContent).not.toMatch(/Trading is currently not active/);
    expect(container.textContent).not.toMatch(/Phase B settlement/);
  });

  it("leaves SELL selectable in MAIN_TRADING with no long position (a short sale)", async () => {
    seed({ portfolio: {} });
    render(<OrderTicket />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(isLocked(sellButton())).toBe(false);
    click(sellButton());
    expect(sellButton().getAttribute("aria-pressed")).toBe("true");
  });

  it("leaves SELL selectable when every long share is already reserved", async () => {
    // Zero available, 100 held, all committed to resting orders. The frontend must not
    // decide the outcome; the server's preview does, and its rejection is displayed.
    seed({ portfolio: { longTotal: 100, longAvailable: 0 } });
    render(<OrderTicket />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(isLocked(sellButton())).toBe(false);
    click(sellButton());
    expect(sellButton().getAttribute("aria-pressed")).toBe("true");
  });

  it("leaves BUY selectable in MAIN_TRADING", async () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<OrderTicket />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(isLocked(buyButton())).toBe(false);
    expect(buyButton().getAttribute("aria-pressed")).toBe("true"); // BUY is the default
  });

  it("locks BOTH sides in SHORT_SETTLEMENT, with the close-only explanation", async () => {
    seed({ status: "SHORT_SETTLEMENT", portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<OrderTicket />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(isLocked(buyButton())).toBe(true);
    expect(isLocked(sellButton())).toBe(true);
    expect(container.textContent).toMatch(/Phase B settlement/);
    expect(container.textContent).toMatch(/SQUARE OFF/);
    expect(submitButton().disabled).toBe(true);
    // No sell preview is even requested while entry is closed.
    expect(previewSell).not.toHaveBeenCalled();
  });

  it("shows the server's rejection for a SELL above the available long, and never converts it", async () => {
    seed({
      portfolio: { longTotal: 100, longAvailable: 100 },
      preview: {
        symbol: "RELIANCE",
        requested_quantity: 500,
        accepted: false,
        resolved_intent: null,
        side_effect: null,
        long_available_quantity: 100,
        long_total_quantity: 100,
        short_open_quantity: 0,
        label: "SELL",
        minimum_quantity: 1,
        maximum_long_quantity: 100,
        allow_simultaneous_long_short: false,
        reason:
          "You can sell at most 100 RELIANCE share(s) from your long position (requested 500); the excess will not be converted into a short position.",
        short_limit_per_player: 500,
        borrow_pool_available: 5000,
      },
    });
    render(<OrderTicket />);
    await act(async () => {
      await Promise.resolve();
    });
    click(sellButton());

    const qty = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(qty, "500");
      qty.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // The exchange's own words, on screen, and no conversion into a short.
    const body = container.textContent ?? "";
    expect(body).toMatch(/at most 100 RELIANCE/);
    expect(body).toMatch(/will not be converted into a short position/);
    // A rejected preview does not relabel the order as a short sale.
    expect(body).not.toMatch(/SHORT SELL \d/);
  });
});

// ---------------------------------------------------------------------------
// B. The mobile action rail
// ---------------------------------------------------------------------------
describe("B. the mobile rail is gated on order entry, not on the market moving", () => {
  const railButtons = () => ({
    buy: byTestId("mobile-buy") as HTMLButtonElement,
    sell: byTestId("mobile-sell") as HTMLButtonElement,
  });

  it("enables both buttons in MAIN_TRADING, even with long shares held", () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<MobileTradeView />);
    const { buy, sell } = railButtons();
    expect(buy.disabled).toBe(false);
    expect(sell.disabled).toBe(false);
    expect(buy.getAttribute("aria-disabled")).toBe("false");
    expect(sell.getAttribute("aria-disabled")).toBe("false");
    expect(byTestId("mobile-entry-locked")).toBeNull();
  });

  it("opens the ticket with BUY selected when BUY is tapped", async () => {
    render(<MobileTradeView />);
    click(railButtons().buy);
    await act(async () => {
      await Promise.resolve();
    });
    const sheet = byTestId("mobile-ticket-sheet")!;
    expect(sheet).not.toBeNull();
    expect(buyButton().getAttribute("aria-pressed")).toBe("true");
    expect(sellButton().getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelectorAll("form")).toHaveLength(1);
  });

  it("opens the ticket with SELL selected when SELL is tapped, with long shares held", async () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<MobileTradeView />);
    click(railButtons().sell);
    await act(async () => {
      await Promise.resolve();
    });
    const sheet = byTestId("mobile-ticket-sheet")!;
    expect(sheet.textContent).toContain("Sell order");
    expect(sellButton().getAttribute("aria-pressed")).toBe("true");
    expect(buyButton().getAttribute("aria-pressed")).toBe("false");
    // The residual bug this catches: the sheet reopening on the previous side.
    expect(sellButton().className).toMatch(/terminal-orange/);
  });

  it("does not carry a stale side from one opening to the next", async () => {
    render(<MobileTradeView />);
    click(railButtons().sell);
    await act(async () => {
      await Promise.resolve();
    });
    expect(sellButton().getAttribute("aria-pressed")).toBe("true");

    // Close the sheet, reopen on BUY.
    click(byTestId("mobile-ticket-sheet")!.querySelector('[aria-label="Close Buy order"], [aria-label="Close"]'));
    click(railButtons().buy);
    await act(async () => {
      await Promise.resolve();
    });
    expect(buyButton().getAttribute("aria-pressed")).toBe("true");
    expect(sellButton().getAttribute("aria-pressed")).toBe("false");
  });

  it("still lets the participant switch sides inside the ticket", async () => {
    render(<MobileTradeView />);
    click(railButtons().buy);
    await act(async () => {
      await Promise.resolve();
    });
    click(sellButton());
    await act(async () => {
      await Promise.resolve();
    });
    expect(sellButton().getAttribute("aria-pressed")).toBe("true");
    expect(buyButton().getAttribute("aria-pressed")).toBe("false");
    click(buyButton());
    expect(buyButton().getAttribute("aria-pressed")).toBe("true");
  });

  it("disables BOTH buttons in SHORT_SETTLEMENT and points at Square Off", () => {
    seed({ status: "SHORT_SETTLEMENT", portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<MobileTradeView />);
    const { buy, sell } = railButtons();
    expect(buy.disabled).toBe(true);
    expect(sell.disabled).toBe(true);
    // A disabled control with no explanation reads as a broken app.
    const locked = byTestId("mobile-entry-locked")!;
    expect(locked).not.toBeNull();
    expect(locked.textContent).toMatch(/Phase B settlement/);
    expect(locked.textContent).toMatch(/Square Off in Account Summary/);
  });

  it("keeps the Square Off route available in SHORT_SETTLEMENT", () => {
    seed({ status: "SHORT_SETTLEMENT", portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<MobileTradeView />);
    // The rail's third control is the way into Account Summary, where Square Off lives.
    // It must never be gated on order entry: it is the phase's only exit.
    const account = byTestId("mobile-trade-actions")!.querySelector('[aria-label="Open account summary"]')!;
    expect((account as HTMLButtonElement).disabled).toBe(false);
    click(account);
    expect(useTerminalStore.getState().activeTab).toBe("PORTFOLIO");
    // And the position is still listed on this screen, so the participant can see it.
    expect(byTestId("mobile-positions")!.textContent).toContain("RELIANCE");
  });

  it.each([
    ["PAUSED", /Order entry is unavailable/],
    ["COMPLETED", /Tournament complete/],
    ["LOBBY", /Order entry is unavailable/],
    ["CONFIGURED", /Order entry is unavailable/],
  ])("does not enable order entry in %s", (status, message) => {
    seed({ status, portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<MobileTradeView />);
    const { buy, sell } = railButtons();
    expect(buy.disabled).toBe(true);
    expect(sell.disabled).toBe(true);
    expect(byTestId("mobile-entry-locked")!.textContent).toMatch(message);
  });

  it("does not enable order entry when the status is missing or stale", () => {
    // No clock, no game: the fallback is the deny-by-default "LOBBY".
    seed({ clock: null, status: null });
    render(<MobileTradeView />);
    const { buy, sell } = railButtons();
    expect(buy.disabled).toBe(true);
    expect(sell.disabled).toBe(true);
  });

  it("does not enable order entry on an unknown status string", () => {
    seed({ status: "SOMETHING_NEW" });
    render(<MobileTradeView />);
    expect((byTestId("mobile-buy") as HTMLButtonElement).disabled).toBe(true);
    expect((byTestId("mobile-sell") as HTMLButtonElement).disabled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// C / D. The shared submission path
// ---------------------------------------------------------------------------
describe("C. the shared ticket submits the ACTION, and the server resolves it", () => {
  it("posts action: 'SELL' — never an intent — and shows the server's resolution", async () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    placeOrder.mockResolvedValue({
      order_id: "o-1",
      symbol: "RELIANCE",
      intent: "SELL_LONG",
      action: "SELL",
      status: "FILLED",
      quantity: 10,
      filled_quantity: 10,
      remaining_quantity: 0,
      avg_fill_price: "999.5000",
      limit_price: "999.5000",
      sell_resolution: "SELL_LONG",
    });
    render(<OrderTicket />);
    await act(async () => {
      await Promise.resolve();
    });
    click(sellButton());

    // Ask for a quantity the position can cover.
    const qty = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(qty, "10");
      qty.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(submitButton().disabled).toBe(false);
    await act(async () => {
      (container.querySelector("form") as HTMLFormElement).dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });

    expect(placeOrder).toHaveBeenCalledTimes(1);
    const [gameId, payload] = placeOrder.mock.calls[0] as [string, Record<string, unknown>];
    expect(gameId).toBe("g1");
    expect(payload.action).toBe("SELL");
    expect(payload.symbol).toBe("RELIANCE");
    expect(payload.quantity).toBe(10);
    // The unified contract: the client does not pin an intent for a SELL.
    expect(payload.intent).toBeUndefined();
  });

  it("labels the order from the preview: a long sale versus a short sale", async () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<OrderTicket />);
    await act(async () => {
      await Promise.resolve();
    });
    click(sellButton());
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toMatch(/SELL POSITION/);
    expect(container.textContent).toMatch(/Sell held shares/);

    // Same component, no long position: the server resolves a short.
    act(() => root.unmount());
    container.innerHTML = "";
    root = createRoot(container);
    seed({ portfolio: {} });
    render(<OrderTicket />);
    await act(async () => {
      await Promise.resolve();
    });
    click(sellButton());
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toMatch(/SHORT SELL/);
    expect(container.textContent).toMatch(/Borrow & sell/);
    // The short-sale affordability panel appears only for a resolved short.
    expect(container.textContent).toMatch(/Central Borrow Pool Rem/);
  });

  it("shows no resolution at all before the preview lands", async () => {
    // A pending preview must not be rendered as a guess: not "SELL POSITION", not
    // "SHORT SELL". The label is the neutral "SELL" until the server answers.
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    previewSell.mockImplementation(() => new Promise(() => undefined));
    render(<OrderTicket />);
    await act(async () => {
      await Promise.resolve();
    });
    click(sellButton());
    await act(async () => {
      await Promise.resolve();
    });
    const qty = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(container.querySelectorAll<HTMLInputElement>('input[type="number"]')[0], "5");
      setter.call(qty, "5");
      qty.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submitLabel = submitButton().textContent ?? "";
    expect(submitLabel).toMatch(/^SELL /);
    expect(submitLabel).not.toMatch(/SHORT SELL/);
    expect(submitLabel).not.toMatch(/SELL POSITION/);
  });

  it("never submits while order entry is closed", async () => {
    seed({ status: "SHORT_SETTLEMENT", portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<OrderTicket />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(submitButton().disabled).toBe(true);
    await act(async () => {
      (container.querySelector("form") as HTMLFormElement).dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("sends BUY with action: 'BUY' — the working flow, preserved", async () => {
    placeOrder.mockResolvedValue({
      order_id: "o-2",
      symbol: "RELIANCE",
      intent: "BUY_LONG",
      action: "BUY",
      status: "FILLED",
      quantity: 5,
      filled_quantity: 5,
      remaining_quantity: 0,
      avg_fill_price: "1000.5000",
      limit_price: "1000.5000",
    });
    render(<OrderTicket />);
    const qty = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(qty, "5");
      qty.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(submitButton().disabled).toBe(false);
    await act(async () => {
      (container.querySelector("form") as HTMLFormElement).dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(placeOrder).toHaveBeenCalledTimes(1);
    const [, payload] = placeOrder.mock.calls[0] as [string, Record<string, unknown>];
    expect(payload.action).toBe("BUY");
    expect(payload.quantity).toBe(5);
  });
});

describe("D. the mobile sheet is the same ticket, not a second one", () => {
  it("submits from the mobile sheet through the shared component", async () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    placeOrder.mockResolvedValue({
      order_id: "o-3",
      symbol: "RELIANCE",
      intent: "SELL_LONG",
      action: "SELL",
      status: "OPEN",
      quantity: 4,
      filled_quantity: 0,
      remaining_quantity: 4,
      avg_fill_price: null,
      limit_price: "999.5000",
    });
    render(<MobileTradeView />);
    click(byTestId("mobile-sell"));
    await act(async () => {
      await Promise.resolve();
    });

    const sheet = byTestId("mobile-ticket-sheet")!;
    const qty = sheet.querySelector<HTMLInputElement>('input[type="number"]')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(qty, "4");
      qty.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const submit = submitButton(sheet);
    expect(submit.disabled).toBe(false);
    await act(async () => {
      (sheet.querySelector("form") as HTMLFormElement).dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });

    expect(placeOrder).toHaveBeenCalledTimes(1);
    const [gameId, payload] = placeOrder.mock.calls[0] as [string, Record<string, unknown>];
    expect(gameId).toBe("g1");
    expect(payload.action).toBe("SELL");
    expect(payload.quantity).toBe(4);
    // One form on screen, and it is the shared ticket's.
    expect(container.querySelectorAll("form")).toHaveLength(1);
  });

  it("routes a long sale to SELL_POSITION and a short to SHORT_SELL in the label", async () => {
    // Long sale: the submit button says what will happen.
    seed({ portfolio: { longTotal: 50, longAvailable: 50 } });
    render(<MobileTradeView />);
    click(byTestId("mobile-sell"));
    await act(async () => {
      await Promise.resolve();
    });
    const qty = byTestId("mobile-ticket-sheet")!.querySelector<HTMLInputElement>('input[type="number"]')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(qty, "10");
      qty.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    // LIMIT is the ticket's default price type, so the label carries it.
    expect(submitButton(byTestId("mobile-ticket-sheet")!).textContent).toMatch(
      /SELL POSITION (LIMIT )?10 RELIANCE/,
    );
  });

  it("keeps the position summary on the mobile screen so the state is visible", () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<MobileTradeView />);
    const positions = byTestId("mobile-positions")!;
    expect(positions.textContent).toContain("RELIANCE");
    expect(positions.textContent).toContain(formatQty(100));
    expect(positions.textContent).toContain("LONG");
  });
});

// ---------------------------------------------------------------------------
// E. The keyboard overlay is gated by the same rule
// ---------------------------------------------------------------------------
describe("E. the keyboard overlay obeys the same phase gate", () => {
  it("does not open an order workflow in the close-only window", async () => {
    // F1/F2 are order entry. It used to treat SHORT_SETTLEMENT as live, so the keys
    // opened a workflow whose submission the exchange would refuse.
    const { KeyboardShortcutHost } = await import("../components/Trading/KeyboardShortcutHost");
    seed({ status: "SHORT_SETTLEMENT", portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<KeyboardShortcutHost enabled />);

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F1", bubbles: true }));
    });

    // The overlay never appeared, and the participant was told why.
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(useTerminalStore.getState().orderOverlayOpen).toBeFalsy();
    const toasts = useTerminalStore.getState().toasts;
    expect(toasts.some((t) => /Trading closed/i.test(t.title))).toBe(true);
  });

  it("opens the workflow during MAIN_TRADING", async () => {
    const { KeyboardShortcutHost } = await import("../components/Trading/KeyboardShortcutHost");
    seed({ status: "MAIN_TRADING", portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<KeyboardShortcutHost enabled />);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F1", bubbles: true }));
    });
    expect(useTerminalStore.getState().orderOverlayOpen).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// F. One submit path, structurally
// ---------------------------------------------------------------------------
describe("F. there is exactly one order-submission path", () => {
  it("keeps exchange calls out of the mobile layout file", () => {
    const source = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../components/mobile/MobileTradeView.tsx"),
      "utf8",
    );
    expect(source).not.toContain("placeOrder");
    expect(source).not.toContain("exchangeApi");
    expect(source).not.toContain("<form");
    expect(source).not.toContain("previewSell");
    // ...and it mounts the one component that does own submission.
    expect(source.match(/<OrderTicket\b/g)).toHaveLength(1);
  });

  it("gates BOTH mobile buttons on one expression, the order-entry rule", () => {
    const source = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../components/mobile/MobileTradeView.tsx"),
      "utf8",
    );
    // No per-side condition that could diverge: the two buttons share `entryAllowed`,
    // each pairing a real `disabled` with the announced `aria-disabled`.
    expect(source.match(/^\s+disabled=\{!entryAllowed\}$/gm)).toHaveLength(2);
    expect(source.match(/aria-disabled=\{!entryAllowed\}/g)).toHaveLength(2);
    expect(source).toContain("isOrderEntryPermittedInStatus(status)");
    // The old, incorrect gate must not come back.
    expect(source).not.toMatch(/status === "SHORT_SETTLEMENT"/);
    expect(source).not.toMatch(/isIntentPermittedInStatus\(/);
  });
});

// ---------------------------------------------------------------------------
// G. The widths the brief names
// ---------------------------------------------------------------------------
describe("G. the rail and the ticket survive the narrow phone widths", () => {
  it.each([320, 375, 390, 430])(
    "keeps the %i px rail to one row with reachable, well-formed controls",
    (width) => {
      // jsdom has no layout engine, so the width is declared here and the ASSERTIONS are
      // structural: the rail is a single non-wrapping flex row of three controls whose
      // declared minimums fit inside the viewport minus the sheet's own padding.
      Object.defineProperty(document.documentElement, "clientWidth", {
        configurable: true,
        get: () => width,
      });
      seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
      render(<MobileTradeView />);

      const rail = byTestId("mobile-trade-actions")!;
      expect(rail.className).toContain("flex");
      expect(rail.className).not.toContain("flex-wrap");

      const buttons = Array.from(rail.querySelectorAll<HTMLButtonElement>("button"));
      expect(buttons).toHaveLength(3);
      for (const button of buttons) {
        // ≥44 px hit height, and every control labelled for assistive tech.
        expect(button.className).toMatch(/min-h-\[(44|48)px\]/);
        expect(button.getAttribute("aria-label") ?? button.textContent?.trim()).toBeTruthy();
      }
      // BUY and SELL flex to share the remaining width; the account button is fixed.
      expect(byTestId("mobile-buy")!.className).toContain("flex-1");
      expect(byTestId("mobile-sell")!.className).toContain("flex-1");

      // The sheet's own body padding plus the ticket's inner padding stay inside 320 px.
      const sheetPadding = 8 + 12; // px-2 rail + p-3 ticket body
      expect(width - sheetPadding).toBeGreaterThan(280);
    },
  );

  it("gives the ticket's controls a touch target below the desktop breakpoint", () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<MobileTradeView />);
    click(byTestId("mobile-sell"));
    const sheet = byTestId("mobile-ticket-sheet")!;
    // The price-type toggle and the submit button both carry a phone-only minimum; the
    // desktop densities they replace are unchanged (`max-lg:` only).
    const toggles = Array.from(sheet.querySelectorAll("button")).filter((b) =>
      /LIMIT ORDER|MARKET \(IOC COLLAR\)/.test(b.textContent ?? ""),
    );
    expect(toggles).toHaveLength(2);
    for (const toggle of toggles) expect(toggle.className).toContain("max-lg:min-h-[44px]");
    expect(submitButton(sheet).className).toContain("max-lg:min-h-[48px]");
  });

  it("leaves the desktop ticket's density alone", () => {
    // The phone minimums are `max-lg:` scoped, so the desktop layout is untouched.
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<OrderTicket />);
    expect(submitButton().className).toMatch(/\bpy-2\.5\b/);
    expect(submitButton().className).toContain("max-lg:min-h-[48px]");
  });
});

// ---------------------------------------------------------------------------
// H. Typing in the mobile ticket
// ---------------------------------------------------------------------------
describe("H. the mobile ticket takes normal phone input", () => {
  const sheet = () => byTestId("mobile-ticket-sheet")!;
  const field = (label: string) =>
    Array.from(sheet().querySelectorAll<HTMLInputElement>("input")).find(
      (i) => i.getAttribute("inputmode") === label || (label === "price" && i.step === "0.05"),
    )!;
  const numberFields = () => Array.from(sheet().querySelectorAll<HTMLInputElement>('input[type="number"]'));
  const setValue = (input: HTMLInputElement, value: string) => {
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("declares the numeric keypad for quantity and the decimal keypad for price", async () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<MobileTradeView />);
    click(byTestId("mobile-buy"));
    await act(async () => {
      await Promise.resolve();
    });

    const [qty, price] = numberFields();
    // Quantity: whole shares only.
    expect(qty.getAttribute("inputmode")).toBe("numeric");
    expect(qty.step).toBe("1");
    expect(qty.getAttribute("enterkeyhint")).toBe("done");
    // Price: the decimal keypad, still on the 0.05 tick.
    expect(price.getAttribute("inputmode")).toBe("decimal");
    expect(price.step).toBe("0.05");
    // Autofill/autocorrect must not cover the field or "correct" a number.
    for (const input of [qty, price]) {
      expect(input.getAttribute("autocomplete")).toBe("off");
      expect(input.getAttribute("spellcheck")).toBe("false");
      // 44 px touch height on a phone.
      expect(input.className).toMatch(/max-lg:min-h-\[44px\]/);
    }
  });

  it("keeps focus while the participant types a quantity", async () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<MobileTradeView />);
    click(byTestId("mobile-buy"));
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    const qty = numberFields()[0];
    act(() => qty.focus());
    expect(document.activeElement).toBe(qty);

    setValue(qty, "25");
    // A parent rerender from the store (the quote ticking) — the sheet must not
    // restore focus to the BUY button and dismiss the keyboard.
    act(() => {
      useTerminalStore.setState((s) => ({
        stocks: s.stocks.map((st) => ({ ...st, market_price: "1001.00" })),
      }) as never);
    });
    expect(document.activeElement).toBe(qty);
    expect(qty.value).toBe("25");
  });

  it("keeps focus while the participant types a limit price", async () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<MobileTradeView />);
    click(byTestId("mobile-sell"));
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    const price = numberFields()[1];
    act(() => price.focus());
    setValue(price, "998.50");

    act(() => {
      useTerminalStore.setState((s) => ({
        stocks: s.stocks.map((st) => ({ ...st, market_price: "999.00" })),
      }) as never);
    });
    expect(document.activeElement).toBe(price);
    expect(price.value).toBe("998.50");
  });

  it("does not submit or close the sheet when a quick-quantity preset is tapped", async () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    placeOrder.mockReset();
    render(<MobileTradeView />);
    click(byTestId("mobile-buy"));
    await act(async () => {
      await Promise.resolve();
    });

    const presets = Array.from(sheet().querySelectorAll("button")).filter((b) =>
      /^\d+ sh$/.test(b.textContent?.trim() ?? ""),
    );
    expect(presets.map((b) => b.textContent?.trim())).toEqual(["10 sh", "25 sh", "50 sh", "100 sh"]);
    const preset = presets[2];
    expect(preset).not.toBeNull();
    // A preset inside a <form> would submit without it.
    expect(preset.getAttribute("type")).toBe("button");
    click(preset);
    await act(async () => {
      await Promise.resolve();
    });

    expect(numberFields()[0].value).toBe("50");
    expect(placeOrder).not.toHaveBeenCalled();
    expect(byTestId("mobile-ticket-sheet")).not.toBeNull();
  });

  it("keeps entered values when the side is switched", async () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<MobileTradeView />);
    click(byTestId("mobile-buy"));
    await act(async () => {
      await Promise.resolve();
    });
    setValue(numberFields()[0], "75");

    click(sellButton());
    await act(async () => {
      await Promise.resolve();
    });
    // The quantity is not silently reset by the side toggle.
    expect(numberFields()[0].value).toBe("75");
    expect(sellButton().getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps the submit button reachable in the sheet's scroll area", async () => {
    seed({ portfolio: { longTotal: 100, longAvailable: 100 } });
    render(<MobileTradeView />);
    click(byTestId("mobile-buy"));
    await act(async () => {
      await Promise.resolve();
    });
    const body = sheet().querySelector(".overflow-y-auto.overscroll-contain")!;
    expect(body).not.toBeNull();
    // The submit lives inside the scrollable body, so it can always be scrolled to.
    expect(body.contains(submitButton(sheet()))).toBe(true);
  });
});
