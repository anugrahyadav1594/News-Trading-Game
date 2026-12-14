/**
 * The phone layout's contract.
 *
 * The four-screen brief asks for a Trading Floor that works on a phone, and it is easy to
 * satisfy that on paper while breaking it in three specific ways. These tests pin the
 * three, against the real components:
 *
 *   1. ONE instrument selection. The chip rail and the desktop watchlist must write and
 *      read the same `selectedSymbol`. A local `useState` in the mobile view would look
 *      correct in isolation and desynchronise the moment the phone rotates or the
 *      desktop tab is used, so the rail is asserted to follow the store, not the reverse.
 *
 *   2. ONE submit path. BUY/SELL on the phone opens the existing `OrderTicket`; the mobile
 *      view must not grow a second order form, a second `placeOrder`, or a second set of
 *      numbers. The assertion is structural as well as rendered: one `<form>`, inside the
 *      sheet, and no exchange call in the layout file at all.
 *
 *   3. NOTHING off-screen at 320 px. A horizontal scroller is acceptable for a rail of
 *      chips; a 1080 px order table on a 320 px screen is not. Every fixed width declared
 *      in the mobile components is asserted to fit the narrowest phone, and every region
 *      that is legitimately wider is asserted to be an explicit `overflow-x-auto` rail.
 *
 * jsdom has no layout engine, so the width assertions are on the declared classes rather
 * than on `offsetWidth` (which is always 0 here). That is the honest limit of this file:
 * it pins the layout's *intent*; the pixels are a browser's business.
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
 * The chart is the one component that cannot run in jsdom (it needs a canvas and a real
 * `lightweight-charts` instance). It is replaced by a stub that records the height it was
 * asked for, so the test can still assert that the *layout* gives it a full-width slot at
 * the height the mobile brief specifies — and that it is rendered exactly once.
 */
vi.mock("@/components/MarketLineChart", () => ({
  MarketLineChart: ({ height }: { height?: number }) => (
    <div data-testid="market-chart" data-height={height} />
  ),
}));

import { MobileTradeView } from "../components/mobile/MobileTradeView";
import { MobileAccountView } from "../components/mobile/MobileAccountView";
import { MobileHistoryView } from "../components/mobile/MobileHistoryView";
import { MobileTabBar } from "../components/MobileTabBar";
import { normalizePortfolio } from "../lib/api";
import { useTerminalStore } from "../store/terminalStore";
import { useDrawingUiStore } from "../store/drawingUiStore";
import type { StockMarketItem } from "../types/exchange";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "..");

const MOBILE_FILES = [
  "components/mobile/MobileTradeView.tsx",
  "components/mobile/MobileAccountView.tsx",
  "components/mobile/MobileHistoryView.tsx",
  "components/mobile/MobileSheet.tsx",
  "components/MobileTabBar.tsx",
];

const read = (rel: string) => readFileSync(resolve(SRC, rel), "utf8");

const SYMBOLS = ["RELIANCE", "TCS", "INFY", "HDFCBANK", "ITC"];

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
    best_bid: price,
    best_ask: price,
    candle_open: price,
    quote_version: 1,
    quote_timestamp: new Date().toISOString(),
  } as unknown as StockMarketItem;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // A sheet only behaves modally on a phone; declare the viewport being tested.
  setViewportWidth(VIEWPORTS.phone);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useDrawingUiStore.getState().reset();
  useTerminalStore.setState({
    // No active game id on purpose: `setSelectedSymbol` then performs only its
    // synchronous, fully observable part (selection + ticket draft) and the test needs
    // no network double to prove that the chip wrote the shared selection.
    activeGameId: null,
    activeGame: { game_id: "g1", status: "MAIN_TRADING", joined: true, transaction_fee_bps: 0 } as never,
    clock: { status: "MAIN_TRADING" } as never,
    selectedSymbol: "RELIANCE",
    stocks: SYMBOLS.map((s, i) => quote(s, `${1000 + i * 100}.00`)),
    orderBook: null,
    portfolio: normalizePortfolio({
      game_participant_id: "seat-1",
      portfolio_version: 1,
      transaction_fee_bps: "0",
      available_cash: "500000",
      realized_pnl: "0",
      unrealized_long_pnl: "0",
      unrealized_short_pnl: "0",
      long_market_value: "0",
      short_buyback_liability: "0",
      net_worth: "500000",
      starting_net_worth: "500000",
      long_holdings: [],
      short_positions: [],
    }),
    orders: [],
    trades: [],
  } as never);
});

afterEach(() => {
  resetViewport();
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const render = (node: React.ReactNode) => act(() => root.render(node));
const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`);
const text = () => container.textContent ?? "";
const click = (el: Element | null) => {
  expect(el).not.toBeNull();
  act(() => {
    (el as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

describe("one instrument selection, shared with the desktop", () => {
  it("renders a chip per instrument and marks the shared selection", () => {
    render(<MobileTradeView />);
    const chips = Array.from(container.querySelectorAll('[role="tab"]'));
    expect(chips.map((c) => c.textContent?.split("Ltd")[0].trim().slice(0, 12))).toHaveLength(SYMBOLS.length);
    expect(chips.filter((c) => c.getAttribute("aria-selected") === "true")).toHaveLength(1);
    expect(chips[0].getAttribute("aria-selected")).toBe("true"); // RELIANCE
  });

  it("writes the selection to the store, not to local state", () => {
    render(<MobileTradeView />);
    click(container.querySelectorAll('[role="tab"]')[1]); // TCS
    expect(useTerminalStore.getState().selectedSymbol).toBe("TCS");
    expect(text()).toContain("TCS");
  });

  it("follows the store when something else changes the instrument", () => {
    render(<MobileTradeView />);
    act(() => {
      useTerminalStore.setState({ selectedSymbol: "INFY" });
    });
    // A second selection state would still be showing TCS here.
    expect(byTestId("mobile-stock-selector")?.textContent).toContain("INFY");
    const chips = Array.from(container.querySelectorAll('[role="tab"]'));
    expect(chips.find((c) => c.getAttribute("aria-selected") === "true")?.textContent).toContain("INFY");
    expect(text()).toContain("INFY");
  });

  it("keeps the mobile view free of a competing selection variable", () => {
    const source = read("components/mobile/MobileTradeView.tsx");
    expect(source).not.toMatch(/useState<[^>]*>\s*\(\s*["']RELIANCE/);
    expect(source).not.toMatch(/const\s*\[\s*symbol\s*,\s*setSymbol\s*\]/);
    expect(source).toContain("s.selectedSymbol");
  });
});

describe("one submit path: the existing OrderTicket, in a sheet", () => {
  it("shows no order form until BUY or SELL is pressed", () => {
    render(<MobileTradeView />);
    expect(container.querySelectorAll("form")).toHaveLength(0);
    expect(byTestId("mobile-ticket-sheet")).toBeNull();
  });

  it("opens exactly one form, inside the sheet, seeded with the tapped side", () => {
    render(<MobileTradeView />);
    const rail = byTestId("mobile-trade-actions")!;
    const [buy, sell] = Array.from(rail.querySelectorAll("button"));
    click(sell);
    expect(container.querySelectorAll("form")).toHaveLength(1);
    const sheet = byTestId("mobile-ticket-sheet");
    expect(sheet).not.toBeNull();
    expect(sheet!.querySelectorAll("form")).toHaveLength(1);
    // SELL preselected: the sheet's side toggle reflects the button that opened it.
    const sideButtons = Array.from(sheet!.querySelectorAll('button[aria-pressed]'));
    expect(sideButtons.find((b) => b.textContent?.includes("SELL"))?.getAttribute("aria-pressed")).toBe(
      "true",
    );

    click(sheet!.querySelectorAll("button")[0]);
    click(buy);
    const reopened = byTestId("mobile-ticket-sheet")!;
    const sides = Array.from(reopened.querySelectorAll('button[aria-pressed]'));
    expect(sides.find((b) => b.textContent?.includes("BUY"))?.getAttribute("aria-pressed")).toBe("true");
    // Still one form: pressing the rail twice must not stack tickets.
    expect(container.querySelectorAll("form")).toHaveLength(1);
  });

  it("has no order-submitting code of its own", () => {
    for (const file of ["components/mobile/MobileTradeView.tsx", "components/mobile/MobileAccountView.tsx"]) {
      const source = read(file);
      expect(source, file).not.toContain("placeOrder");
      expect(source, file).not.toContain("exchangeApi");
      expect(source, file).not.toContain("<form");
      expect(source, file).not.toContain("previewSquareOff");
    }
    // ...and it mounts the component that does own submission, exactly once.
    const trade = read("components/mobile/MobileTradeView.tsx");
    expect(trade.match(/<OrderTicket\b/g)).toHaveLength(1);
  });
});

describe("panels are sheets, so the chart keeps the full width", () => {
  it("gives the chart the whole column at the mobile brief's height", () => {
    render(<MobileTradeView />);
    const charts = container.querySelectorAll('[data-testid="market-chart"]');
    expect(charts).toHaveLength(1);
    expect(charts[0].getAttribute("data-height")).toBe("300");
    // The chart's parent is a plain block, not a grid cell sharing width with a panel.
    const parentClass = charts[0].parentElement?.className ?? "";
    expect(parentClass).not.toMatch(/\b(grid-cols-[23]|flex-row|w-\[)/);
  });

  it("mounts the order book and the drawing tools only when asked", () => {
    render(<MobileTradeView />);
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    click(byTestId("mobile-open-book"));
    const bookSheet = byTestId("mobile-book-sheet");
    expect(bookSheet).not.toBeNull();
    expect(bookSheet!.querySelector('[role="dialog"]')).not.toBeNull();
    expect(bookSheet!.textContent).toContain("Order Book");

    click(bookSheet!.querySelector('[aria-label="Close"]'));
    expect(byTestId("mobile-book-sheet")).toBeNull();

    // The chart's own Draw button drives the same flag as the desktop sidebar.
    act(() => useDrawingUiStore.getState().openPanel(true));
    expect(byTestId("mobile-drawings-sheet")).not.toBeNull();
    act(() => useDrawingUiStore.getState().openPanel(false));
    expect(byTestId("mobile-drawings-sheet")).toBeNull();
  });

  it("closes a sheet on Escape without disturbing the store behind it", () => {
    render(<MobileTradeView />);
    click(byTestId("mobile-open-book"));
    expect(byTestId("mobile-book-sheet")).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(byTestId("mobile-book-sheet")).toBeNull();
    expect(useTerminalStore.getState().selectedSymbol).toBe("RELIANCE");
  });
});

describe("nothing renders off-screen at 320 px", () => {
  it("declares no fixed width wider than the narrowest phone", () => {
    for (const file of MOBILE_FILES) {
      const source = read(file);
      const widths = [...source.matchAll(/\b(?:min-)?w-\[(\d+)px\]/g)].map((m) => Number(m[1]));
      expect(widths, `${file} → ${widths.join(", ")}`).toEqual(widths.filter((w) => w <= 320));
      // A viewport-relative width is fine; a huge one is not.
      expect(source, file).not.toMatch(/\bw-screen\b/);
    }
  });

  it("makes every region that is legitimately wider an explicit scroller", () => {
    const trade = read("components/mobile/MobileTradeView.tsx");
    // The chip rail is five chips of min-width 92 px: 460 px of content in a 320 px
    // viewport, which is only acceptable because the rail scrolls.
    expect(trade).toContain('overflow-x-auto');
    expect(trade).toMatch(/min-w-\[92px\][\s\S]{0,400}role="tab"|role="tab"[\s\S]{0,400}min-w-\[92px\]/);

    const history = read("components/mobile/MobileHistoryView.tsx");
    expect(history).toContain("overflow-x-auto");
    // No desktop table sneaks into a mobile view: those carry min-w-[1080px].
    expect(history).not.toContain("<table");
    expect(trade).not.toContain("<table");
  });

  it("never renders the desktop order table on a phone", () => {
    render(<MobileHistoryView />);
    expect(container.querySelector("table")).toBeNull();
    expect(byTestId("mobile-history")).not.toBeNull();
  });

  it("reserves exactly the bottom bar's height so the last row is reachable", () => {
    render(<MobileTabBar />);
    const bar = byTestId("mobile-tab-bar")!;
    expect(bar.className).toContain("lg:hidden");
    expect(bar.className).toContain("fixed");
    // The page's bottom padding must match the bar (56 px) plus the safe area, or the
    // BUY/SELL rail and the final position card sit underneath it.
    const page = read("app/terminal/page.tsx");
    expect(page).toContain("pb-[calc(56px+env(safe-area-inset-bottom))]");
    expect(bar.textContent).toContain("Trade");
  });
});

describe("the mobile screens exist as real, separate screens", () => {
  it("renders Account Summary as grouped rows, not a table", () => {
    render(<MobileAccountView />);
    expect(byTestId("mobile-account")).not.toBeNull();
    expect(container.querySelector("table")).toBeNull();
    const body = text();
    for (const group of ["Available Balance", "Blocked Funds", "Performance", "Net Worth"]) {
      expect(body).toContain(group);
    }
  });

  it("is hidden at desktop widths by each mobile screen, so nothing renders twice", () => {
    for (const file of MOBILE_FILES.slice(0, 3)) {
      expect(read(file), file).toContain("lg:hidden");
    }
    // The desktop counterparts declare the complementary rule in the page.
    const page = read("app/terminal/page.tsx");
    expect(page).toContain("hidden lg:grid");
    expect(page).toContain("hidden lg:block");
  });

  it("has NO breakpoint at which neither layout is on screen", () => {
    // The regression this pins: the mobile screens hid at `md` while the desktop grid
    // only appeared at `lg`, so a 768-1023 px window (an iPad in portrait, a half-screen
    // desktop window) rendered an empty Trading Floor — nav, status bar, and blank space.
    // Both sides must switch at the SAME breakpoint, and it must be `lg`.
    const page = read("app/terminal/page.tsx");
    for (const file of MOBILE_FILES.slice(0, 3)) {
      expect(read(file), file).not.toMatch(/\bmd:hidden\b/);
    }
    expect(page).not.toMatch(/\bmd:pb-0\b/);
    expect(page).toMatch(/hidden lg:grid/);
    // One breakpoint, stated once: the page's own comment explains why it is `lg`.
    expect(page).toContain("THE BREAKPOINT IS `lg` ON BOTH SIDES");
  });
});
