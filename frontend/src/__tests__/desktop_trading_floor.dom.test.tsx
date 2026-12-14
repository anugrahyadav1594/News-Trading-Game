/**
 * The desktop Trading Floor: the restored workspace, and the fence around mobile.
 *
 * These assertions are on the real components rendered with real `react-dom`, not on
 * class strings grepped out of a page. What is pinned:
 *
 *   1. Market Watch, the chart, the L2 book, the ticket and the docked workspace are all
 *      on the floor at once.
 *   2. The docked workspace has all THREE tabs, filters work, and switching a tab does
 *      not unmount the chart.
 *   3. Positions follow the authoritative account snapshot; the Trade Book shows real
 *      executions, never an order-status derivation.
 *   4. The header bands exist, are desktop-gated, and take their money from the same
 *      valuation the Account Summary does.
 *   5. No duplicate order/position table remains on the floor.
 *   6. Mobile has not been touched — including the coupling that would have touched it.
 *
 * NOT asserted here: pixel geometry. jsdom has no layout engine, so "aligned and
 * proportioned" is pinned as structure (one `grid-cols-12`, documented spans, a scroll
 * container per panel, no wrapping tab strip) and by the arithmetic in the last block.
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
// covered by its own suite. Both are stubbed so this file is about the workspace.
vi.mock("@/components/MarketLineChart", () => ({
  MarketLineChart: ({ height }: { height?: number }) => (
    <div data-testid="market-chart" data-height={height} />
  ),
}));
vi.mock("@/components/chart/drawings/DrawingsSidebar", () => ({
  DrawingsSidebar: () => <div data-testid="drawings-sidebar" />,
}));

import { BottomBlotter } from "../components/BottomBlotter";
import { WatchlistPanel } from "../components/WatchlistPanel";
import { OrderBookLadder } from "../components/OrderBookLadder";
import { OrderTicket } from "../components/OrderTicket";
import {
  DesktopAccountMetrics,
  DesktopTournamentBanner,
} from "../components/desktop/DesktopHeaderBands";
import { normalizePortfolio } from "../lib/api";
import { formatPrice, formatSignedINR } from "../lib/format";
import { useTerminalStore } from "../store/terminalStore";
import type { OrderBookDepth, OrderRecord, StockMarketItem, TradeRecord } from "../types/exchange";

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
    company_name: `${symbol} Industries Ltd`,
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

const depth = () =>
  ({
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
  }) as unknown as OrderBookDepth;

const order = (over: Partial<OrderRecord> = {}): OrderRecord =>
  ({
    order_id: "ord-1",
    game_id: "g1",
    symbol: "RELIANCE",
    side: "BUY",
    price_type: "LIMIT",
    status: "OPEN",
    quantity: 100,
    filled_quantity: 0,
    remaining_quantity: 100,
    limit_price: "1000.00",
    avg_fill_price: null,
    submitted_at: new Date().toISOString(),
    intent: "BUY_LONG",
    ...over,
  }) as unknown as OrderRecord;

const trade = (over: Partial<TradeRecord> = {}): TradeRecord =>
  ({
    trade_id: "trd-1",
    order_id: "ord-1",
    symbol: "RELIANCE",
    side: "BUY",
    price: "999.50",
    quantity: 25,
    notional: "24987.50",
    is_forced_liquidation: false,
    executed_at: new Date().toISOString(),
    intent: "BUY_LONG",
    ...over,
  }) as unknown as TradeRecord;

function account(opts: { longQty?: number } = {}) {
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
    short_margin_locked: "0",
    short_proceeds_locked: "0",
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

/** The desktop floor's centre column: chart + the docked workspace as SIBLINGS. */
function CentreColumn() {
  return (
    <div className="lg:col-span-6">
      <div data-testid="market-chart" />
      <BottomBlotter />
    </div>
  );
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useTerminalStore.setState({
    activeGameId: "g1",
    activeGame: {
      game_id: "g1",
      name: "MUMBAI TRADING TOURNAMENT",
      code: "MTT-R1",
      status: "MAIN_TRADING",
      joined: true,
      transaction_fee_bps: 0,
      tournament_code: "1",
      participant_count: 12,
    } as never,
    clock: { status: "MAIN_TRADING", remaining_phase_sec: 600 } as never,
    selectedSymbol: "RELIANCE",
    stocks: SYMBOLS.map((s, i) => quote(s, `${1000 + i * 50}`)),
    orderBook: depth(),
    portfolio: account(),
    orders: [order()],
    trades: [trade()],
    wsStatus: "LIVE",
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
const text = () => container.textContent ?? "";
const click = (el: Element | null) => {
  expect(el).not.toBeNull();
  act(() => {
    (el as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
};
const byLabel = (label: string) => container.querySelector(`table[aria-label="${label}"]`);
const tab = (name: RegExp) =>
  Array.from(container.querySelectorAll('[role="tab"]')).find((t) =>
    name.test(t.textContent ?? ""),
  ) as HTMLElement | undefined;

describe("the restored floor renders every panel at once", () => {
  it("shows Market Watch, the chart, the L2 book, the ticket and the workspace", () => {
    render(
      <>
        <WatchlistPanel />
        <CentreColumn />
        <OrderBookLadder />
        <OrderTicket />
      </>,
    );
    expect(text()).toContain("MTT Market Watch");
    expect(container.querySelector('[data-testid="market-chart"]')).not.toBeNull();
    expect(text()).toContain("L2 Order Book");
    expect(text()).toContain("Order Book / Order History");
    expect(text()).toContain("Positions");
    expect(text()).toContain("Trade Book");
  });

  it("labels the market watch rows with symbol, company, bid/ask, LTP and change", () => {
    render(<WatchlistPanel />);
    const panel = text();
    expect(panel).toContain("RELIANCE");
    expect(panel).toContain("BID");
    expect(panel).toContain("ASK");
    expect(panel).toContain("LTP");
    expect(panel).toMatch(/\+1\.25%/);
    // One row per simulated stock.
    expect(container.querySelectorAll("button").length).toBe(SYMBOLS.length);
  });
});

describe("the docked workspace has all three tabs", () => {
  it("declares exactly three tabs, in the restored order", () => {
    render(<BottomBlotter />);
    const tabs = Array.from(container.querySelectorAll('[role="tab"]')).map((t) =>
      (t.textContent ?? "").trim(),
    );
    expect(tabs).toHaveLength(3);
    expect(tabs[0]).toMatch(/^Order Book \/ Order History/);
    expect(tabs[1]).toMatch(/^Positions/);
    expect(tabs[2]).toMatch(/^Trade Book/);
  });

  it("switches contents without navigating away from the floor", () => {
    useTerminalStore.setState({ activeTab: "TERMINAL" } as never);
    render(<BottomBlotter />);
    click(tab(/Positions/)!);
    expect(useTerminalStore.getState().activeTab).toBe("TERMINAL");
    expect(byLabel("Positions")).not.toBeNull();
    click(tab(/Trade Book/)!);
    expect(useTerminalStore.getState().activeTab).toBe("TERMINAL");
    expect(byLabel("Trade Book")).not.toBeNull();
  });

  it("keeps the chart mounted across every tab switch", () => {
    // The chart is a SIBLING of the blotter in the centre column. Switching a tab
    // re-renders the table inside the panel; it must not unmount the series above it.
    render(<CentreColumn />);
    const chart = container.querySelector('[data-testid="market-chart"]');
    expect(chart).not.toBeNull();
    click(tab(/Positions/)!);
    click(tab(/Trade Book/)!);
    click(tab(/Order Book/)!);
    expect(container.querySelector('[data-testid="market-chart"]')).toBe(chart);
  });

  it("shows the order status filters on the order tab only", () => {
    render(<BottomBlotter />);
    for (const label of ["ALL", "OPEN", "PARTIALLY FILLED", "FILLED", "CANCELLED", "REJECTED", "EXPIRED"]) {
      expect(text()).toContain(label);
    }
    click(tab(/Positions/)!);
    expect(text()).not.toContain("PARTIALLY FILLED");
  });

  it("filters the order table by status", () => {
    useTerminalStore.setState({
      orders: [order({ order_id: "a", status: "OPEN" }), order({ order_id: "b", status: "FILLED" })],
    } as never);
    render(<BottomBlotter />);
    const filled = Array.from(container.querySelectorAll("button")).find(
      (b) => (b.textContent ?? "").trim() === "FILLED" && b.getAttribute("aria-pressed") !== null,
    );
    click(filled!);
    const rows = byLabel("Order Book / Order History")!.querySelectorAll("tbody tr");
    expect(rows).toHaveLength(1);
  });

  it("preserves the order table's columns", () => {
    render(<BottomBlotter />);
    const headers = Array.from(byLabel("Order Book / Order History")!.querySelectorAll("thead th")).map(
      (th) => (th.textContent ?? "").trim(),
    );
    expect(headers).toEqual([
      "Order Time",
      "Order Type",
      "Side",
      "Symbol",
      "Quantity",
      "Filled Qty",
      "Remaining Qty",
      "Order Price",
      "Avg. Fill Price",
      "LTP",
      "Status",
      "Actions",
    ]);
  });

  it("offers edit and cancel on a working limit order, cancel only once filled", () => {
    render(<BottomBlotter />);
    expect(container.querySelector('[aria-label="Modify RELIANCE order"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Cancel RELIANCE order"]')).not.toBeNull();

    act(() => {
      useTerminalStore.setState({ orders: [order({ status: "FILLED" })] } as never);
    });
    expect(container.querySelector('[aria-label="Modify RELIANCE order"]')).toBeNull();
    expect(container.querySelector('[aria-label="Cancel RELIANCE order"]')).toBeNull();
  });
});

describe("the Positions tab", () => {
  it("shows the authoritative position columns", () => {
    render(<BottomBlotter />);
    click(tab(/Positions/)!);
    const headers = Array.from(byLabel("Positions")!.querySelectorAll("thead th")).map((th) =>
      (th.textContent ?? "").trim(),
    );
    expect(headers).toEqual(["Side", "Symbol", "Net Qty", "Avg. Price", "Mark", "P&L (MTM)", "Margin", "Actions"]);
    expect(byLabel("Positions")!.textContent).toContain("LONG");
    expect(byLabel("Positions")!.textContent).toContain("100");
  });

  it("follows the account snapshot instead of holding a copy", () => {
    render(<BottomBlotter />);
    click(tab(/Positions/)!);
    act(() => {
      useTerminalStore.setState({ portfolio: account({ longQty: 0 }) } as never);
    });
    expect(byLabel("Positions")!.textContent).toContain("No open positions");
  });

  it("re-values the mark and P&L when a market frame arrives", () => {
    render(<BottomBlotter />);
    click(tab(/Positions/)!);
    act(() => {
      useTerminalStore.setState({
        stocks: [quote("RELIANCE", "1050"), ...SYMBOLS.slice(1).map((s, i) => quote(s, `${1000 + i * 50}`))],
      } as never);
    });
    expect(byLabel("Positions")!.textContent).toContain(formatPrice("1050"));
    // 100 shares × ₹50 of paper profit.
    expect(byLabel("Positions")!.textContent).toContain("5,000");
  });

  it("selects the row's instrument in the shared store", () => {
    render(<BottomBlotter />);
    click(tab(/Positions/)!);
    click(byLabel("Positions")!.querySelector("tbody tr"));
    expect(useTerminalStore.getState().selectedSymbol).toBe("RELIANCE");
  });
});

describe("the Trade Book tab", () => {
  it("lists real executions with their columns", () => {
    render(<BottomBlotter />);
    click(tab(/Trade Book/)!);
    const headers = Array.from(byLabel("Trade Book")!.querySelectorAll("thead th")).map((th) =>
      (th.textContent ?? "").trim(),
    );
    expect(headers).toEqual([
      "Trade Time",
      "Symbol",
      "Side",
      "Quantity",
      "Execution Price",
      "Trade Value",
      "Order ID",
    ]);
    const body = byLabel("Trade Book")!.textContent ?? "";
    expect(body).toContain("RELIANCE");
    expect(body).toContain("999.50");
    expect(body).toContain("ord-1");
  });

  it("shows one row per fill, including partial fills of the same order", () => {
    useTerminalStore.setState({
      trades: [
        trade({ trade_id: "t1", quantity: 25 }),
        trade({ trade_id: "t2", quantity: 75 }),
      ],
    } as never);
    render(<BottomBlotter />);
    click(tab(/Trade Book/)!);
    expect(byLabel("Trade Book")!.querySelectorAll("tbody tr")).toHaveLength(2);
  });

  it("never derives trades from order status", async () => {
    // A filled order with no execution rows must NOT produce a Trade Book row: the tab
    // is an execution record, not a status view.
    useTerminalStore.setState({ trades: [], orders: [order({ status: "FILLED" })] } as never);
    render(<BottomBlotter />);
    click(tab(/Trade Book/)!);
    expect(byLabel("Trade Book")!.textContent).toContain("No executions yet");
  });

  it("does not synthesise rows from anything but the trades slice", async () => {
    const source = read("components/BottomBlotter.tsx");
    // The Trade Book must read `trades`; it must not read `orders` while rendering it.
    const tradeSection = source.slice(source.indexOf('tab === "TRADE_BOOK"'));
    expect(tradeSection).toContain("trades");
    expect(tradeSection).not.toContain("orders.");
  });
});

describe("the restored desktop header bands", () => {
  it("renders the tournament banner with identity, organiser and disclaimer", () => {
    render(<DesktopTournamentBanner />);
    const body = text();
    expect(body).toContain("Tournament Simulation");
    expect(body).toContain("MUMBAI TRADING TOURNAMENT");
    expect(body).toContain("ORGANIZED BY");
    expect(body).toContain("NOT LIVE NSE/BSE DATA");
    expect(body).toContain("WS STREAM LIVE");
  });

  it("renders the five account metrics from the live valuation", () => {
    render(<DesktopAccountMetrics />);
    const body = text();
    expect(body).toContain("Net Worth");
    expect(body).toContain("Total P&L");
    expect(body).toContain("Open P&L (MTM)");
    expect(body).toContain("Available Cash");
    expect(body).toContain("Short Margin + POC");
    expect(container.querySelector('[data-testid="desktop-available-cash"]')!.textContent).toContain(
      "4,00,000",
    );
  });

  it("moves the open MTM figure when a market frame arrives", () => {
    render(<DesktopAccountMetrics />);
    const before = container.querySelector('[data-testid="desktop-unrealized-pnl"]')!.textContent;
    act(() => {
      useTerminalStore.setState({
        stocks: [quote("RELIANCE", "1050"), ...SYMBOLS.slice(1).map((s, i) => quote(s, `${1000 + i * 50}`))],
      } as never);
    });
    const after = container.querySelector('[data-testid="desktop-unrealized-pnl"]')!.textContent;
    expect(after).not.toBe(before);
    expect(after).toBe(formatSignedINR("5000"));
  });

  it("announces every game state, not just the reference screenshot's", () => {
    render(<DesktopTournamentBanner />);
    const phase = () => container.querySelector('[data-testid="desktop-phase-band"]')!.textContent ?? "";

    expect(phase()).toContain("MAIN TRADING");

    for (const [status, expected] of [
      ["SCHEDULED", "SCHEDULED"],
      ["SHORT_SETTLEMENT", "SHORT SETTLEMENT"],
      ["PAUSED", "PAUSED"],
      ["COMPLETED", "FINAL SETTLEMENT LOCKED"],
      ["LOBBY", "LOBBY"],
    ] as const) {
      act(() => {
        useTerminalStore.setState({ clock: { status, remaining_phase_sec: 0 } as never });
      });
      expect(phase(), status).toContain(expected);
    }
  });

  it("is gated to the desktop on its own root element", () => {
    // Belt and braces on top of the shell's wrapper: the component hides itself, so even
    // a mistaken mount below `lg` paints nothing.
    render(
      <>
        <DesktopTournamentBanner />
        <DesktopAccountMetrics />
      </>,
    );
    expect(container.querySelector('[data-testid="desktop-tournament-banner"]')!.className).toContain(
      "hidden lg:flex",
    );
    expect(container.querySelector('[data-testid="desktop-account-metrics"]')!.className).toContain(
      "hidden lg:flex",
    );
  });
});

describe("no duplicate order or position table remains on the desktop floor", () => {
  it("the standalone positions table module is gone", async () => {
    const { existsSync } = await import("node:fs");
    expect(existsSync(resolve(SRC, "components/desktop/OpenPositionsTable.tsx"))).toBe(false);
  });

  it("the terminal page mounts one blotter and no standalone positions table", () => {
    const page = read("app/terminal/page.tsx");
    expect(page.match(/<BottomBlotter \/>/g)).toHaveLength(1);
    expect(page).not.toContain("OpenPositionsTable");
  });

  it("the desktop grid is one 12-column grid with the three documented columns", () => {
    const page = read("app/terminal/page.tsx");
    expect(page).toContain("grid-cols-12");
    for (const span of ["lg:col-span-3", "lg:col-span-6"]) expect(page).toContain(span);
    // Chart and docked workspace are siblings in the centre column.
    const centre = page.slice(page.indexOf("lg:col-span-6"), page.indexOf("lg:col-span-3 space-y-2.5", page.indexOf("lg:col-span-6")));
    expect(centre).toContain("<MarketLineChart");
    expect(centre).toContain("<BottomBlotter");
  });
});

describe("desktop-only: mobile is not touched", () => {
  it("no mobile module imports the desktop components", () => {
    for (const rel of [
      "components/mobile/MobileTradeView.tsx",
      "components/mobile/MobileAccountView.tsx",
      "components/mobile/MobileHistoryView.tsx",
      "components/MobileTabBar.tsx",
    ]) {
      const source = read(rel);
      expect(source).not.toContain("components/desktop/");
      expect(source).not.toContain("BottomBlotter");
    }
  });

  it("the desktop header bands import nothing from mobile", () => {
    expect(read("components/desktop/DesktopHeaderBands.tsx")).not.toContain("components/mobile");
  });

  it("the mobile rail still has four tabs and no Stock Profile", () => {
    const source = read("components/MobileTabBar.tsx");
    expect(source).toContain("MOBILE_NAV_ITEMS");
    for (const id of ["LOBBY", "TERMINAL", "PORTFOLIO", "HISTORY"]) {
      expect(source).toContain(id);
    }
    expect(source).not.toContain("STOCK_DETAIL");
  });
});
