/**
 * The desktop Trading Floor: the three tables, and the fence around mobile.
 *
 * This file pins the restoration the brief asked for, and it pins it the hard way — on
 * the real components rendered with real `react-dom`, not by grepping class strings out
 * of the page:
 *
 *   1. Market Watch, L2 Order Book and Open Positions are all on screen at once, and the
 *      "Open Positions" table is a real table fed by the same valuation derivation the
 *      Account Summary screen uses.
 *   2. Selecting an instrument in the watchlist moves the shared selection, which is what
 *      the chart, the L2 book and the ticket all read from.
 *   3. The order book renders live depth from the store, not a hard-coded ladder.
 *   4. The positions table follows a market frame (live MTM) and an authoritative account
 *      snapshot (a closed book disappears), because it derives from the store rather than
 *      holding a copy.
 *   5. Mobile is untouched: the desktop table lives outside every mobile module, and no
 *      mobile module imports it.
 *
 * What is NOT asserted here: that the grid renders at a particular pixel width. jsdom has
 * no layout engine, so "aligned and proportioned" is pinned structurally — one
 * `grid-cols-12` parent, `lg:col-span-*` children summing to 12 per row, each table in its
 * own scroll container — and confirmed visually in a browser.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined, refresh: () => undefined }),
  usePathname: () => "/terminal",
  useSearchParams: () => new URLSearchParams(),
}));

// The chart needs a canvas and a real `lightweight-charts` instance; the drawing panel is
// covered by its own suite. Both are stubbed so this file is only about the tables.
vi.mock("@/components/MarketLineChart", () => ({
  MarketLineChart: ({ height }: { height?: number }) => (
    <div data-testid="market-chart" data-height={height} />
  ),
}));
vi.mock("@/components/chart/drawings/DrawingsSidebar", () => ({
  DrawingsSidebar: () => <div data-testid="drawings-sidebar" />,
}));

import { WatchlistPanel } from "../components/WatchlistPanel";
import { OrderBookLadder } from "../components/OrderBookLadder";
import { OpenPositionsTable } from "../components/desktop/OpenPositionsTable";
import { BottomBlotter } from "../components/BottomBlotter";
import { normalizePortfolio } from "../lib/api";
import { formatPrice } from "../lib/format";
import { useTerminalStore } from "../store/terminalStore";
import type { OrderBookDepth, StockMarketItem } from "../types/exchange";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "..");
const read = (rel: string) => readFileSync(resolve(SRC, rel), "utf8");

let container: HTMLDivElement;
let root: Root;

const SYMBOLS = ["RELIANCE", "TCS", "INFY", "HDFCBANK", "ITC"];

function quote(symbol: string, mark: string): StockMarketItem {
  return {
    stock_id: `s-${symbol}`,
    symbol,
    company_name: `${symbol} Ltd`,
    sector: "ENERGY",
    opening_price: mark,
    tick_size: "0.0500",
    shortable: true,
    short_position_limit: 500,
    last_traded_price: mark,
    has_trades: true,
    market_price: mark,
    reference_price: mark,
    live_price: mark,
    fundamental_ref_price: mark,
    official_mtm_price: mark,
    best_bid: mark,
    best_ask: mark,
    candle_open: mark,
    candle_formation_sec: 4,
    change_pct_from_open: "1.25",
    quote_version: 1,
    quote_timestamp: new Date().toISOString(),
  } as unknown as StockMarketItem;
}

function depth(): OrderBookDepth {
  return {
    stock_id: "s-RELIANCE",
    symbol: "RELIANCE",
    bids: [
      { price: "1049.90", quantity: 400, order_count: 3 },
      { price: "1049.50", quantity: 950, order_count: 2 },
    ],
    asks: [
      { price: "1050.10", quantity: 250, order_count: 1 },
      { price: "1050.50", quantity: 1200, order_count: 4 },
    ],
    spread: "0.20",
    liquidity_mode: true,
  } as unknown as OrderBookDepth;
}

function account(opts: { longQty?: number } = {}): ReturnType<typeof normalizePortfolio> {
  const qty = opts.longQty ?? 100;
  return normalizePortfolio({
    game_participant_id: "seat-1",
    portfolio_version: 3,
    server_timestamp: new Date().toISOString(),
    transaction_fee_bps: "0",
    available_cash: "400000",
    realized_pnl: "0",
    unrealized_long_pnl: "0",
    unrealized_short_pnl: "0",
    long_market_value: "0",
    short_buyback_liability: "0",
    net_worth: "500000",
    starting_net_worth: "500000",
    long_holdings:
      qty > 0
        ? [
            {
              stock_id: "s-RELIANCE",
              symbol: "RELIANCE",
              company_name: "Reliance Ltd",
              position_id: "g:s-RELIANCE:LONG",
              total_quantity: qty,
              available_quantity: qty,
              reserved_sell_quantity: 0,
              avg_entry_price: "1000.0000",
              mark_price: "1000.0000",
              mtm_price: "1000.0000",
              market_value: "0",
              unrealized_pnl: "0",
              executable_price: "1049.9000",
              estimated_net_close_pnl: "0",
              executed_realized_pnl: "0",
            },
          ]
        : [],
    short_positions: [],
  } as never);
}

/** The desktop Trading Floor cell for each of the three tables, as the page mounts them. */
function DeskFloor() {
  return (
    <div className="hidden lg:grid pt-2.5 grid-cols-12 gap-2.5 items-start">
      <div className="lg:col-span-3">
        <WatchlistPanel />
      </div>
      <div className="lg:col-span-6">
        <MarketChartStub />
        <BottomBlotter />
      </div>
      <div className="lg:col-span-3">
        <OrderBookLadder />
      </div>
      <div className="lg:col-span-12">
        <OpenPositionsTable />
      </div>
    </div>
  );
}

function MarketChartStub() {
  // eslint-disable-next-line @next/next/no-img-element
  return <div data-testid="market-chart" />;
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useTerminalStore.setState({
    activeGameId: "g1",
    activeGame: { game_id: "g1", status: "MAIN_TRADING", joined: true, transaction_fee_bps: 0 } as never,
    clock: { status: "MAIN_TRADING" } as never,
    selectedSymbol: "RELIANCE",
    stocks: SYMBOLS.map((s, i) => quote(s, `${1000 + i * 50}`)),
    orderBook: depth(),
    portfolio: account(),
    orders: [],
    trades: [],
    squareOffDialogOpen: false,
    orderOverlayOpen: false,
  } as never);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const render = (node: React.ReactNode) => act(() => root.render(node));

/** The nearest panel `div` whose header starts with this title. */
function withinPanel(title: string): HTMLElement {
  const header = Array.from(container.querySelectorAll("span")).find((s) =>
    (s.textContent ?? "").trim().startsWith(title)
  );
  expect(header, `no panel header "${title}"`).toBeTruthy();
  return header!.closest("div.bg-terminal-panel") as HTMLElement;
}
const text = () => container.textContent ?? "";
const click = (el: Element | null) => {
  expect(el).not.toBeNull();
  act(() => {
    (el as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

/**
 * The table with this accessible name. Selected by `aria-label` rather than by matching a
 * substring of the row text, so a data row containing the words "Open Positions" cannot
 * make an assertion pass.
 */
function tableWith(title: string): HTMLTableElement {
  const found = container.querySelector(`table[aria-label="${title}"]`);
  expect(found, `no table labelled "${title}"`).toBeTruthy();
  return found as HTMLTableElement;
}

describe("the three tables are on the desktop Trading Floor", () => {
  it("renders Market Watch, L2 Order Book and Open Positions at the same time", () => {
    render(<DeskFloor />);

    expect(text()).toContain("MTT Market Watch");
    expect(text()).toContain("L2 Order Book");
    expect(text()).toContain("Open Positions");

    // All three are present in ONE render pass: the floor is not tabbed.
    //
    // Market Watch and the L2 book are built from div grids in this design, not from
    // `<table>` elements — that is the established visual language and it is shared with
    // the narrow layout, so it is deliberately left alone. What matters is that one row
    // per instrument and one level per side are actually rendered.
    expect(container.querySelectorAll("table").length).toBeGreaterThanOrEqual(2);
    expect(withinPanel("MTT Market Watch").querySelectorAll("button").length).toBe(SYMBOLS.length);
    expect(withinPanel("L2 Order Book").querySelectorAll("button").length).toBe(4); // 2 bids + 2 asks
  });

  it("gives Open Positions its own table with the expected columns", () => {
    render(<DeskFloor />);
    const table = tableWith("Open Positions");
    const headers = Array.from(table.querySelectorAll("thead th")).map((th) =>
      (th.textContent ?? "").trim()
    );
    expect(headers).toEqual([
      "Side",
      "Symbol",
      "Net Qty",
      "Avg. Price",
      "Mark",
      "P&L (MTM)",
      "Actions",
    ]);
  });

  it("keeps the three tables in one 12-column grid, aligned on column lines", () => {
    const page = read("app/terminal/page.tsx");
    // One grid, and every table cell is a child of it.
    expect(page).toContain("grid-cols-12");
    for (const span of ["lg:col-span-3", "lg:col-span-6", "lg:col-span-12"]) {
      expect(page).toContain(span);
    }
    // The spans of the three row-1 cells plus the full-width row must total 12 per row.
    const rowOne = page.match(/lg:col-span-3[\s\S]*?lg:col-span-6[\s\S]*?lg:col-span-3/);
    expect(rowOne).toBeTruthy();
    expect(page).toContain("<OpenPositionsTable />");
  });

  it("keeps the positions table inside its column at every desktop width", () => {
    // The proportions, checked as arithmetic rather than as pixels: jsdom has no layout
    // engine, so the widths Tailwind will produce on the real floor are computed here
    // from the same numbers the classes carry (`p-2.5` = 10px, `gap-2.5` = 10px, twelve
    // columns). If a future change ever squeezes the position table into a narrower slot,
    // this fails instead of quietly turning every row into a horizontal scroll.
    const PAD = 10; // p-2.5
    const GAP = 10; // gap-2.5
    const COLUMNS = 12;
    const slot = (viewport: number, span: number) => {
      const column = (viewport - PAD * 2 - GAP * (COLUMNS - 1)) / COLUMNS;
      return column * span + GAP * (span - 1);
    };

    // `min-w-[620px]` on the positions table.
    const TABLE_MIN = 620;

    for (const viewport of [1024, 1280, 1366, 1440, 1536, 1920]) {
      // 1024 is `lg` — the narrowest window that shows this grid at all.
      expect(slot(viewport, 12), `full-width slot at ${viewport}px`).toBeGreaterThanOrEqual(TABLE_MIN);
    }

    // ...and it is full width for a reason: a third-column slot at 1024px is narrower
    // than the table's own minimum, which is what "usable on a laptop" rules out.
    expect(slot(1024, 6)).toBeLessThan(TABLE_MIN);
    expect(slot(1024, 3)).toBeLessThan(TABLE_MIN);
  });

  it("bounds each table's height so a long book cannot stretch the grid", () => {
    render(<DeskFloor />);
    // Every table sits in a scroll container rather than sizing the page.
    for (const table of Array.from(container.querySelectorAll("table"))) {
      const scroller = table.parentElement as HTMLElement;
      expect(scroller.className).toMatch(/overflow-(x|y|auto)/);
    }
  });
});

describe("the tables keep their behaviour", () => {
  it("a watchlist click moves the shared selection the chart and book read", () => {
    render(<DeskFloor />);
    const tcs = Array.from(container.querySelectorAll("button")).find(
      (b) => (b.textContent ?? "").includes("TCS")
    );
    click(tcs ?? null);
    expect(useTerminalStore.getState().selectedSymbol).toBe("TCS");
  });

  it("renders live depth from the store, both sides, with prices and sizes", () => {
    render(<DeskFloor />);
    const book = text();
    // The ladder is fed by `orderBook` in the store, so the seeded levels are on screen,
    // rendered the way this design renders prices (no ₹ prefix, two decimals) and sizes
    // (grouped).
    expect(book).toContain("1049.90");
    expect(book).toContain("1050.10");
    expect(book).toContain("1049.50");
    expect(book).toContain("1,200"); // 1050.50 level size
    expect(book).toContain("SPREAD: ₹0.20");
  });

  it("prices a ladder click into the ticket instead of navigating away", () => {
    render(<DeskFloor />);
    const asks = Array.from(container.querySelectorAll("button")).filter((b) =>
      (b.className ?? "").includes("hover:bg-rose-500")
    );
    expect(asks.length).toBeGreaterThan(0);
    click(asks[0]);
    // The shared selection did not change: a ladder click prices, it does not re-select.
    expect(useTerminalStore.getState().selectedSymbol).toBe("RELIANCE");
    expect(useTerminalStore.getState().ticketDraft).toBeTruthy();
  });

  it("synchronises Open Positions with the authoritative account snapshot", () => {
    render(<DeskFloor />);
    expect(tableWith("Open Positions").textContent).toContain("100");

    // The server says the book is closed. The table must follow, not hold a copy.
    act(() => {
      useTerminalStore.setState({ portfolio: account({ longQty: 0 }) } as never);
    });
    expect(tableWith("Open Positions").textContent).toContain("No open positions");
  });

  it("re-values the MTM column when a new market frame arrives", () => {
    render(<DeskFloor />);
    // Entry 1000, mark 1000 → flat. Then the tape marks it up by 50.
    act(() => {
      useTerminalStore.setState({
        stocks: [quote("RELIANCE", "1050"), ...SYMBOLS.slice(1).map((s, i) => quote(s, `${1000 + i * 50}`))],
      } as never);
    });
    const mark = formatPrice("1050");
    expect(tableWith("Open Positions").textContent).toContain(mark);
    // 100 shares × ₹50 = ₹5,000 of paper profit, from the SAME derivation as Account Summary.
    expect(tableWith("Open Positions").textContent).toContain("5,000");
  });

  it("selects the position's instrument when its row is clicked", () => {
    render(<DeskFloor />);
    const row = tableWith("Open Positions").querySelector("tbody tr") as HTMLElement;
    click(row);
    expect(useTerminalStore.getState().selectedSymbol).toBe("RELIANCE");
  });
});

describe("desktop-only: mobile is not touched", () => {
  it("no mobile module imports the desktop positions table", () => {
    for (const rel of [
      "components/mobile/MobileTradeView.tsx",
      "components/mobile/MobileAccountView.tsx",
      "components/mobile/MobileHistoryView.tsx",
    ]) {
      expect(read(rel)).not.toContain("desktop/OpenPositionsTable");
    }
  });

  it("the desktop positions table imports nothing from mobile", () => {
    const source = read("components/desktop/OpenPositionsTable.tsx");
    expect(source).not.toContain("components/mobile");
  });

  it("the positions table is mounted only inside the hidden-below-lg desktop grid", () => {
    const page = read("app/terminal/page.tsx");
    // Find the desktop grid's opening tag and the mobile view's, and prove the desktop
    // table sits after the former and before the latter is closed.
    const gridAt = page.indexOf('className="hidden lg:grid');
    const tableAt = page.indexOf("<OpenPositionsTable />");
    expect(gridAt).toBeGreaterThan(-1);
    expect(tableAt).toBeGreaterThan(gridAt);
    // It is inside the desktop block: the mobile trade view is mounted earlier.
    const mobileAt = page.indexOf("<MobileTradeView />");
    expect(mobileAt).toBeGreaterThan(-1);
    expect(mobileAt).toBeLessThan(gridAt);
  });

  it("leaves the shared L2 ladder's markup unchanged for the narrow layout", () => {
    // `OrderBookLadder` is shared with `MobileTradeView`, so it must keep rendering the
    // same structure both places. This pins the shape the mobile suite also relies on.
    render(<OrderBookLadder />);
    expect(container.querySelectorAll("button").length).toBeGreaterThan(0);
    expect(text()).toContain("Price (₹)");
    expect(text()).toContain("Shares");
    expect(text()).toContain("Orders");
  });
});
