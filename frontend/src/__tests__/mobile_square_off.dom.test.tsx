/**
 * Square Off from the mobile Account tab.
 *
 * WHAT IS BEING PROTECTED
 * -----------------------
 * Mobile had no way to close a position at all: capital and short collateral stayed
 * locked until the participant found a desktop. The fix puts the button on the position
 * card but reuses the existing `SquareOffDialog`, so every property that dialog already
 * guarantees has to keep holding through the mobile entry point:
 *
 *   * the exact book is named (`positionId` + `side` + `symbol`), never inferred from the
 *     symbol alone — a stock can carry a long AND a short at once;
 *   * the server's preview is requested and shown before anything is sent;
 *   * nothing executes without an explicit confirmation;
 *   * a second submission cannot start while one is processing;
 *   * the account list only changes when an authoritative snapshot says it has;
 *   * the phase rule is `isSquareOffPermittedInStatus`, not a mobile opinion.
 *
 * Only the network is doubled. Every component, the valuation, the store and the
 * permission helper are real.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const previewSquareOff = vi.fn();
const squareOff = vi.fn();

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    exchangeApi: {
      ...actual.exchangeApi,
      previewSquareOff: (...args: unknown[]) => previewSquareOff(...args),
      squareOff: (...args: unknown[]) => squareOff(...args),
    },
  };
});

import { MobileAccountView } from "../components/mobile/MobileAccountView";
import { normalizePortfolio } from "../lib/api";
import { formatQty, formatSignedINR } from "../lib/format";
import { useTerminalStore } from "../store/terminalStore";
import type { StockMarketItem } from "../types/exchange";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

interface Positions {
  long?: { symbol: string; qty: number; avg?: string; id?: string };
  short?: { symbol: string; qty: number; avg?: string; id?: string };
}

function portfolioOf({ long, short }: Positions = {}) {
  return normalizePortfolio({
    game_participant_id: "seat-1",
    portfolio_version: 5,
    server_timestamp: new Date().toISOString(),
    transaction_fee_bps: "10",
    available_cash: "400000.0000",
    order_reserved_cash: "0",
    short_proceeds_locked: short ? "50000" : "0",
    short_margin_locked: short ? "25000" : "0",
    reserved_cash_total: "0",
    unfunded_settlement_debt: "0",
    realized_pnl: "0",
    unrealized_long_pnl: "1000",
    unrealized_short_pnl: "0",
    unrealized_pnl_total: "1000",
    long_market_value: long ? String(long.qty * 1000) : "0",
    short_buyback_liability: short ? String(short.qty * 1000) : "0",
    short_liability: short ? String(short.qty * 1000) : "0",
    net_worth: "500000",
    starting_net_worth: "500000",
    initial_net_worth: "500000",
    net_pnl: "0",
    total_return_pct: "0",
    long_holdings: long
      ? [
          {
            stock_id: `s-${long.symbol}`,
            symbol: long.symbol,
            company_name: `${long.symbol} Ltd`,
            position_id: long.id ?? `g1:s-${long.symbol}:LONG`,
            total_quantity: long.qty,
            available_quantity: long.qty,
            reserved_sell_quantity: 0,
            avg_entry_price: long.avg ?? "950.0000",
            mark_price: "1000.0000",
            mtm_price: "1000.0000",
            market_value: String(long.qty * 1000),
            unrealized_pnl: String(long.qty * 50),
            executable_price: "999.5000",
            executable_pnl: String(long.qty * 49.5),
            estimated_close_fee: "1.0000",
            estimated_net_close_pnl: String(long.qty * 49.5 - 1),
            realized_pnl: "0",
          },
        ]
      : [],
    short_positions: short
      ? [
          {
            stock_id: `s-${short.symbol}`,
            symbol: short.symbol,
            company_name: `${short.symbol} Ltd`,
            position_id: short.id ?? `g1:s-${short.symbol}:SHORT`,
            borrowed_quantity: short.qty,
            avg_short_price: short.avg ?? "1050.0000",
            mark_price: "1000.0000",
            short_liability: String(short.qty * 1000),
            unrealized_pnl: String(short.qty * 50),
            executable_price: "1000.5000",
            executable_pnl: String(short.qty * 49.5),
            estimated_close_fee: "1.0000",
            estimated_net_close_pnl: String(short.qty * 49.5 - 1),
            realized_pnl: "0",
          },
        ]
      : [],
  });
}

function seed({
  status = "MAIN_TRADING",
  positions = {},
}: { status?: string; positions?: Positions } = {}) {
  useTerminalStore.setState({
    activeGameId: "g1",
    activeGame: { game_id: "g1", status, joined: true, transaction_fee_bps: 10 } as never,
    clock: { status } as never,
    selectedSymbol: "RELIANCE",
    activeTab: "PORTFOLIO",
    stocks: [quote("RELIANCE"), quote("TCS"), quote("INFY")],
    orders: [],
    trades: [],
    portfolio: portfolioOf(positions),
    accountFreshness: {
      portfolioVersion: 5,
      serverTimestamp: new Date().toISOString(),
      appliedAt: Date.now(),
      source: "SOCKET",
      quotes: { status: "LIVE", ageMs: 120 },
    },
  } as never);
}

const PREVIEW_LONG = {
  symbol: "RELIANCE",
  side: "LONG" as const,
  quantity: 100,
  closing_side: "SELL" as const,
  intent: "SELL_LONG" as const,
  estimated_price: "999.5000",
  estimated_proceeds: "99950.0000",
  best_bid: "999.5000",
  best_ask: "1000.5000",
  spread: "1.0000",
  unrealized_pnl: "5000.0000",
  executable_pnl: "4950.0000",
  estimated_close_fee: "99.9500",
  estimated_net_close_pnl: "4850.0500",
  mark_price: "1000.0000",
};

const PREVIEW_SHORT = {
  ...PREVIEW_LONG,
  side: "SHORT" as const,
  closing_side: "BUY" as const,
  intent: "BUY_TO_COVER" as const,
  estimated_price: "1000.5000",
  unrealized_pnl: "5000.0000",
};

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  previewSquareOff.mockReset();
  squareOff.mockReset();
  previewSquareOff.mockResolvedValue(PREVIEW_LONG);
  squareOff.mockResolvedValue({
    symbol: "RELIANCE",
    side: "LONG",
    closing_side: "SELL",
    intent: "SELL_LONG",
    status: "FILLED",
    remark: "squared off",
    requested_quantity: 100,
    filled_quantity: 100,
    remaining_quantity: 0,
    average_price: "999.5000",
    filled_notional: "99950.0000",
    realized_pnl: "4850.0500",
    net_position_quantity: 0,
    fully_closed: true,
    // `warnings` is declared required by the type but omitted here on purpose: a
    // payload without it must not crash the receipt.
  });
  seed();
});

afterEach(() => {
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

const dialog = () => container.querySelector('[role="dialog"]') as HTMLElement | null;
const text = () => container.textContent ?? "";
const confirmButton = () =>
  Array.from(container.querySelectorAll("button")).find((b) =>
    /Confirm Square Off/i.test(b.textContent ?? ""),
  ) ?? null;

// ---------------------------------------------------------------------------
// The button exists, on both sides, and is independently addressable
// ---------------------------------------------------------------------------
describe("every open position carries its own Square Off", () => {
  it("shows Square Off on a LONG position card", () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    render(<MobileAccountView />);
    const button = byTestId("square-off-LONG-RELIANCE")!;
    expect(button).not.toBeNull();
    expect(button.textContent).toContain("Square Off");
    expect(button.getAttribute("aria-label")).toContain("LONG");
    expect(button.getAttribute("aria-label")).toContain("RELIANCE");
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows Square Off on a SHORT position card", () => {
    seed({ positions: { short: { symbol: "TCS", qty: 50 } } });
    render(<MobileAccountView />);
    const button = byTestId("square-off-SHORT-TCS")!;
    expect(button).not.toBeNull();
    expect(button.getAttribute("aria-label")).toContain("SHORT");
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });

  it("offers a separate button for a long AND a short in the same symbol", () => {
    // The case that a symbol-keyed implementation gets wrong.
    seed({
      positions: {
        long: { symbol: "RELIANCE", qty: 100, id: "g1:s-RELIANCE:LONG" },
        short: { symbol: "RELIANCE", qty: 40, id: "g1:s-RELIANCE:SHORT" },
      },
    });
    render(<MobileAccountView />);
    const long = byTestId("square-off-LONG-RELIANCE")!;
    const short = byTestId("square-off-SHORT-RELIANCE")!;
    expect(long).not.toBeNull();
    expect(short).not.toBeNull();
    expect(long).not.toBe(short);
    // Both cards are present and separately labelled.
    expect(byTestId("mobile-position-LONG-RELIANCE")).not.toBeNull();
    expect(byTestId("mobile-position-SHORT-RELIANCE")).not.toBeNull();
  });

  it("passes the exact positionId of the card that was tapped", async () => {
    seed({
      positions: {
        long: { symbol: "RELIANCE", qty: 100, id: "g1:s-RELIANCE:LONG" },
        short: { symbol: "RELIANCE", qty: 40, id: "g1:s-RELIANCE:SHORT" },
      },
    });
    render(<MobileAccountView />);
    click(byTestId("square-off-SHORT-RELIANCE"));
    await act(async () => {
      await Promise.resolve();
    });

    // The preview request names the SHORT book, not the long, and not the symbol alone.
    expect(previewSquareOff).toHaveBeenCalledTimes(1);
    const [gameId, symbol, options] = previewSquareOff.mock.calls[0] as [
      string,
      string,
      { positionSide: string; positionId: string },
    ];
    expect(gameId).toBe("g1");
    expect(symbol).toBe("RELIANCE");
    expect(options.positionSide).toBe("SHORT");
    expect(options.positionId).toBe("g1:s-RELIANCE:SHORT");
  });

  it("opens the existing SquareOffDialog with the correct side and quantity", async () => {
    seed({ positions: { short: { symbol: "TCS", qty: 50 } } });
    previewSquareOff.mockResolvedValue({ ...PREVIEW_SHORT, symbol: "TCS", quantity: 50 });
    render(<MobileAccountView />);
    click(byTestId("square-off-SHORT-TCS"));
    await act(async () => {
      await Promise.resolve();
    });

    const panel = dialog()!;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("Square Off Position?");
    // The dialog explains it will buy back borrowed shares, and names the book.
    expect(panel.textContent).toMatch(/buy back the borrowed shares/i);
    expect(panel.textContent).toContain("TCS");
    expect(panel.textContent).toContain("SHORT");
    expect(panel.textContent).toContain(formatQty(50));
  });

  it("requires an explicit confirmation before anything is submitted", async () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    render(<MobileAccountView />);
    click(byTestId("square-off-LONG-RELIANCE"));
    await act(async () => {
      await Promise.resolve();
    });
    // Opening the dialog must not send an order.
    expect(squareOff).not.toHaveBeenCalled();
    expect(confirmButton()).not.toBeNull();

    await act(async () => {
      (confirmButton() as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(squareOff).toHaveBeenCalledTimes(1);
    const [, symbol, options] = squareOff.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(symbol).toBe("RELIANCE");
    expect(options.positionSide).toBe("LONG");
    expect(options.expectedSide).toBe("LONG");
  });

  it("prevents a duplicate submission while one is processing", async () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    // Never resolves: the first submission stays in flight for the assertion.
    squareOff.mockImplementation(() => new Promise(() => undefined));
    render(<MobileAccountView />);
    click(byTestId("square-off-LONG-RELIANCE"));
    await act(async () => {
      await Promise.resolve();
    });

    const confirm = confirmButton() as HTMLButtonElement;
    act(() => {
      confirm.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      confirm.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      confirm.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(squareOff).toHaveBeenCalledTimes(1);
    expect((confirmButton() as HTMLButtonElement | null)?.disabled ?? true).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Refresh and reconciliation
// ---------------------------------------------------------------------------
describe("the position list follows the authoritative snapshot", () => {
  it("refreshes the account and the symbol after a successful close", async () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    const refreshPrivate = vi.spyOn(useTerminalStore.getState(), "refreshPrivateData");
    const refreshSymbol = vi.spyOn(useTerminalStore.getState(), "refreshSymbolData");
    // Install the spies on the store so the component's selectors see them.
    useTerminalStore.setState({ refreshPrivateData: refreshPrivate, refreshSymbolData: refreshSymbol } as never);

    render(<MobileAccountView />);
    click(byTestId("square-off-LONG-RELIANCE"));
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      (confirmButton() as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(refreshPrivate).toHaveBeenCalled();
    expect(refreshSymbol).toHaveBeenCalledWith("RELIANCE");
  });

  it("keeps the position visible when the close is rejected", async () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    squareOff.mockRejectedValue(new Error("No executable bid for RELIANCE"));
    render(<MobileAccountView />);
    click(byTestId("square-off-LONG-RELIANCE"));
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      (confirmButton() as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    // Still there, with its own Square Off, and the exchange's reason in a toast.
    expect(byTestId("mobile-position-LONG-RELIANCE")).not.toBeNull();
    expect(byTestId("square-off-LONG-RELIANCE")).not.toBeNull();
    const toasts = useTerminalStore.getState().toasts;
    expect(toasts.some((t) => /RELIANCE/.test(t.detail ?? ""))).toBe(true);
  });

  it("treats a timeout as unknown and refreshes the authoritative account", async () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    squareOff.mockRejectedValue(new TypeError("network timeout"));
    const refreshPrivate = vi.fn().mockResolvedValue(undefined);
    const refreshSymbol = vi.fn().mockResolvedValue(undefined);
    useTerminalStore.setState({ refreshPrivateData: refreshPrivate, refreshSymbolData: refreshSymbol } as never);
    render(<MobileAccountView />);
    click(byTestId("square-off-LONG-RELIANCE"));
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      (confirmButton() as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(refreshPrivate).toHaveBeenCalled();
    expect(useTerminalStore.getState().toasts.some((t) =>
      /outcome unknown/i.test(t.title) && /may have completed/i.test(t.detail ?? "")
    )).toBe(true);
  });

  it("shows a partial close's remaining quantity from the snapshot, not a local guess", async () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    squareOff.mockResolvedValue({
      symbol: "RELIANCE",
      side: "LONG",
      closing_side: "SELL",
      intent: "SELL_LONG",
      status: "PARTIALLY_FILLED",
      remark: "partial",
      requested_quantity: 100,
      filled_quantity: 60,
      remaining_quantity: 40,
      average_price: "999.5000",
      filled_notional: "59970.0000",
      realized_pnl: "2970.0000",
      net_position_quantity: 40,
      fully_closed: false,
      long_position_quantity_after: 40,
    });
    render(<MobileAccountView />);
    click(byTestId("square-off-LONG-RELIANCE"));
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      (confirmButton() as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    // The receipt says "partially closed" and the row is still on screen: the list is
    // only changed by the next snapshot, which this test does not deliver.
    expect(text()).toMatch(/partially closed/i);
    expect(byTestId("mobile-position-LONG-RELIANCE")).not.toBeNull();
  });

  it("drops a fully closed position only once the snapshot says it is gone", async () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    render(<MobileAccountView />);
    click(byTestId("square-off-LONG-RELIANCE"));
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      (confirmButton() as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    // Executed, but no authoritative snapshot yet => still listed.
    expect(byTestId("mobile-position-LONG-RELIANCE")).not.toBeNull();

    // The server's snapshot now reports the book as flat.
    await act(async () => {
      useTerminalStore.setState({ portfolio: portfolioOf({}), portfolioVersion: 9 } as never);
      await Promise.resolve();
    });
    expect(byTestId("mobile-position-LONG-RELIANCE")).toBeNull();
    expect(byTestId("mobile-account-empty")).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Phase permissions
// ---------------------------------------------------------------------------
describe("the phase rule is the exchange's, not mobile's", () => {
  it("enables Square Off in MAIN_TRADING", () => {
    seed({ status: "MAIN_TRADING", positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    render(<MobileAccountView />);
    expect((byTestId("square-off-LONG-RELIANCE") as HTMLButtonElement).disabled).toBe(false);
  });

  it("enables Square Off in SHORT_SETTLEMENT, where order entry is closed", () => {
    seed({ status: "SHORT_SETTLEMENT", positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    render(<MobileAccountView />);
    expect((byTestId("square-off-LONG-RELIANCE") as HTMLButtonElement).disabled).toBe(false);
  });

  it.each(["PAUSED", "COMPLETED", "LOBBY", "CONFIGURED"])(
    "disables Square Off in %s and explains why",
    (status) => {
      seed({ status, positions: { long: { symbol: "RELIANCE", qty: 100 } } });
      render(<MobileAccountView />);
      const button = byTestId("square-off-LONG-RELIANCE") as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      // A disabled control with no explanation reads as a broken app.
      expect(byTestId("mobile-square-off-phase")).not.toBeNull();
    },
  );

  it("does not open the dialog when the phase forbids it", async () => {
    seed({ status: "COMPLETED", positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    render(<MobileAccountView />);
    click(byTestId("square-off-LONG-RELIANCE"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(dialog()).toBeNull();
    expect(previewSquareOff).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Interaction: two separate controls, no nested-click conflict
// ---------------------------------------------------------------------------
describe("Square Off and View in Trade are independent controls", () => {
  it("tapping Square Off does not navigate away from Account", async () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    render(<MobileAccountView />);
    click(byTestId("square-off-LONG-RELIANCE"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(useTerminalStore.getState().activeTab).toBe("PORTFOLIO");
    // And the dialog is up, which is what the tap was for.
    expect(dialog()).not.toBeNull();
  });

  it("View in Trade selects the right symbol and returns to the Trading Floor", () => {
    seed({
      positions: {
        long: { symbol: "RELIANCE", qty: 100 },
        short: { symbol: "TCS", qty: 40 },
      },
    });
    render(<MobileAccountView />);
    click(byTestId("view-in-trade-SHORT-TCS"));
    expect(useTerminalStore.getState().selectedSymbol).toBe("TCS");
    expect(useTerminalStore.getState().activeTab).toBe("TERMINAL");
  });

  it("keeps a way back to the Trading Floor from the Account tab", () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    render(<MobileAccountView />);
    const back = byTestId("mobile-account-back-to-trade")!;
    expect(back.textContent).toMatch(/Trading Floor/);
    click(back);
    expect(useTerminalStore.getState().activeTab).toBe("TERMINAL");
  });

  it("shows a useful empty state when there is nothing to close", () => {
    seed({ positions: {} });
    render(<MobileAccountView />);
    expect(byTestId("mobile-account-empty")).not.toBeNull();
    expect(text()).toMatch(/No open positions/);
    expect(text()).toMatch(/fully available/i);
  });
});

// ---------------------------------------------------------------------------
// The card's information section
// ---------------------------------------------------------------------------
describe("the position card reports what the close would realise", () => {
  it("shows side, symbol, quantity, P&L, average, mark, value and close estimate", () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    render(<MobileAccountView />);
    const card = byTestId("mobile-position-LONG-RELIANCE")!;
    const body = card.textContent ?? "";
    expect(body).toContain("LONG");
    expect(body).toContain("RELIANCE");
    expect(body).toContain(formatQty(100));
    expect(body).toContain(formatSignedINR(5000)); // MTM: (1000 − 950) × 100
    for (const label of ["Avg", "MTM", "Value", "Close est."]) {
      expect(body).toContain(label);
    }
  });

  it("re-derives the close estimate from the current replay price", () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    render(<MobileAccountView />);
    const card = byTestId("mobile-position-LONG-RELIANCE")!;
    // Replay: 100 × (1000 − 950), less a 100 fee = 4900
    expect(card.textContent).toContain(formatSignedINR(4900));
  });
});

// ---------------------------------------------------------------------------
// Responsive behaviour at the widths the brief names
// ---------------------------------------------------------------------------
describe("the Account tab fits the phone widths the brief names", () => {
  it.each([320, 360, 375, 390, 430])(
    "keeps the %i px layout free of unintended horizontal overflow",
    (width) => {
      Object.defineProperty(document.documentElement, "clientWidth", {
        configurable: true,
        get: () => width,
      });
      seed({
        positions: {
          long: { symbol: "RELIANCE", qty: 100 },
          short: { symbol: "TATAMOTORS", qty: 25 },
        },
      });
      render(<MobileAccountView />);

      // No fixed width wider than the narrowest phone, anywhere in the rendered tree.
      for (const el of Array.from(container.querySelectorAll<HTMLElement>("[class]"))) {
        // `className` is an SVGAnimatedString on SVG nodes; only elements carry a string.
        const cls = typeof el.className === "string" ? el.className : "";
        const widths = [...cls.matchAll(/\b(?:min-)?w-\[(\d+)px\]/g)].map((m) => Number(m[1]));
        for (const declared of widths) expect(declared).toBeLessThanOrEqual(320);
        // A fixed `w-screen` or a huge min-width would force the page to scroll.
        expect(cls).not.toContain("w-screen");
        expect(cls).not.toContain("min-w-[1080px]");
      }

      // The overview is a two-column grid, never a horizontal rail.
      const overview = byTestId("mobile-account-overview")!;
      expect(overview.className).toContain("grid-cols-2");
      expect(overview.className).not.toContain("overflow-x-auto");

      // Two actions per card share one row; neither is off-screen at 320.
      for (const side of ["LONG", "SHORT"]) {
        const symbol = side === "LONG" ? "RELIANCE" : "TATAMOTORS";
        const button = byTestId(`square-off-${side}-${symbol}`)!;
        expect(button.className).toMatch(/min-h-\[44px\]/);
        expect(button.className).toContain("uppercase");
        // It is a grid child, so it can shrink rather than push the card wider.
        expect(button.parentElement?.className).toContain("grid-cols-2");
      }
    },
  );

  it("keeps the final position card clear of the fixed bottom navigation", () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    render(<MobileAccountView />);
    // The page reserves the bar's height; the tab content must not sit under it.
    const page = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../app/terminal/page.tsx"),
      "utf8",
    );
    expect(page).toContain("pb-[calc(56px+env(safe-area-inset-bottom))]");
  });

  it("anchors the confirm dialog to the bottom on a phone and lets it scroll", async () => {
    seed({ positions: { long: { symbol: "RELIANCE", qty: 100 } } });
    render(<MobileAccountView />);
    click(byTestId("square-off-LONG-RELIANCE"));
    await act(async () => {
      await Promise.resolve();
    });

    const overlay = dialog()!;
    // Bottom-anchored below `sm`, centred above it; the overlay itself scrolls when the
    // visible viewport shrinks (keyboard up), and the panel is capped to the dynamic
    // viewport height so neither the title nor the footer can be clipped away.
    expect(overlay.className).toContain("items-end");
    expect(overlay.className).toContain("overflow-y-auto");
    const panel = overlay.firstElementChild as HTMLElement;
    expect(panel.className).toContain("max-h-[92dvh]");

    // Both controls are reachable and large enough to tap.
    const cancel = Array.from(overlay.querySelectorAll("button")).find((b) =>
      /^Cancel$/i.test(b.textContent ?? ""),
    )!;
    expect(cancel.className).toMatch(/max-lg:min-h-\[44px\]/);
    expect(confirmButton()!.className).toMatch(/max-lg:min-h-\[44px\]/);
    // ...and the body is its own scroll area, so the footer never moves.
    expect(overlay.querySelector(".overflow-y-auto.overscroll-contain")).not.toBeNull();
  });
});
