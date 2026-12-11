/**
 * The numbers on screen, end to end.
 *
 * `live_pnl.test.ts` proves the arithmetic. This proves the wiring: that the command
 * bar, the account summary and the positions table are all reading the *same*
 * derivation of *live* marks, so a single market frame moves every one of them at once
 * and none of them can fall back to a frozen snapshot field.
 *
 * The frame is pushed through the real store, exactly as the socket handler does, and
 * the components are rendered with real `react-dom` — no component is fed a number by
 * the test, because the bug being guarded against is precisely a component that reads a
 * number from somewhere else.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// `TopCommandBar` is a client component that uses the router. The tests do not navigate,
// but the import must resolve, so a minimal stand-in is registered before anything from
// the terminal is imported.
import { vi } from "vitest";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined, refresh: () => undefined }),
  usePathname: () => "/terminal",
  useSearchParams: () => new URLSearchParams(),
}));

import { TopCommandBar } from "../components/TopCommandBar";
import { PortfolioView } from "../components/views/PortfolioView";
import { MobileAccountView } from "../components/mobile/MobileAccountView";
import { formatINR, formatPrice, formatSignedINR } from "../lib/format";
import { useTerminalStore } from "../store/terminalStore";
import { normalizePortfolio } from "../lib/api";
import type { StockMarketItem } from "../types/exchange";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

/** A quote as the watchlist frame carries it, with the official mark as the priced field. */
function quote(mark: string, overrides: Partial<Record<string, unknown>> = {}): StockMarketItem {
  return {
    stock_id: "s1",
    symbol: "RELIANCE",
    company_name: "Reliance Industries",
    sector: "Energy",
    opening_price: "950.0000",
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
    quote_version: 1_796_985_266_902,
    quote_timestamp: new Date().toISOString(),
    ...overrides,
  } as unknown as StockMarketItem;
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useTerminalStore.setState({
    portfolio: normalizePortfolio({
      game_participant_id: "seat-1",
      portfolio_version: 7,
      server_timestamp: new Date().toISOString(),
      transaction_fee_bps: "10",
      available_cash: "404000.0000",
      order_reserved_cash: "0",
      short_proceeds_locked: "0",
      short_margin_locked: "0",
      reserved_cash_total: "0",
      unfunded_settlement_debt: "0",
      realized_pnl: "0",
      unrealized_long_pnl: "0.0000",
      unrealized_short_pnl: "0",
      unrealized_pnl_total: "0.0000",
      long_market_value: "95000.0000",
      short_buyback_liability: "0",
      short_liability: "0",
      net_worth: "499000.0000",
      starting_net_worth: "500000",
      initial_net_worth: "500000",
      net_pnl: "-1000",
      total_return_pct: "-0.20",
      long_holdings: [
        {
          stock_id: "s1",
          symbol: "RELIANCE",
          company_name: "Reliance Industries",
          position_id: "g:s1:LONG",
          total_quantity: 100,
          available_quantity: 100,
          reserved_sell_quantity: 0,
          avg_entry_price: "950.0000",
          mark_price: "950.0000", // the snapshot's stale mark; the quote supersedes it
          mtm_price: "950.0000",
          market_value: "95000.0000",
          unrealized_pnl: "0.0000",
          executable_price: "949.9500",
          executable_pnl: "-0.5000",
          estimated_close_fee: "0.9500",
          estimated_net_close_pnl: "-100.0500",
          realized_pnl: "0.0000",
        },
      ],
      short_positions: [],
    }),
    stocks: [quote("950.0000")],
    activeGame: null,
    orders: [],
    trades: [],
    accountFreshness: {
      portfolioVersion: 7,
      serverTimestamp: new Date().toISOString(),
      appliedAt: Date.now(),
      source: "SOCKET",
      quotes: { status: "LIVE", ageMs: 200 },
    },
    clock: null,
    games: [],
    activeTab: "PORTFOLIO",
  } as never);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

function render(node: React.ReactNode) {
  act(() => root.render(node));
}

/** Advance the mark the way the socket does: a new stocks array in the store. */
function tick(mark: string) {
  act(() => {
    useTerminalStore.setState({ stocks: [quote(mark)] } as never);
  });
}

const text = (selector: string) => container.querySelector(selector)?.textContent ?? "";

describe("Account Summary owns the numbers, and they move together", () => {
  /*
   * The financial telemetry moved OUT of the global header and INTO Account Summary, so
   * the assertions moved with it. What has to remain true is the property the original
   * bug violated: one market frame moves the summary band, the position row and the
   * mobile view at the same instant, from one derivation.
   */
  it("shows +1000 of MTM P&L after the mark moves 950 -> 960, everywhere it is shown", () => {
    render(
      <div data-testid="portfolio">
        <PortfolioView />
        <MobileAccountView />
      </div>,
    );

    tick("960.0000");

    // 1. The desktop summary band: holdings value and MTM P&L re-derived from the mark.
    const summary = container.querySelector('[data-testid="portfolio"]')!;
    expect(summary.textContent).toContain(formatINR(96000));
    expect(summary.textContent).toContain(formatSignedINR(1000));

    // 2. The desktop positions row shows the live mark and the row's own MTM P&L.
    expect(summary.textContent).toContain(formatPrice(960));
    expect(summary.textContent).toContain(formatSignedINR(1000));

    // 3. The mobile account view agrees, because it reads the same derivation.
    const mobile = container.querySelector('[data-testid="mobile-account"]')!;
    expect(mobile.textContent).toContain(formatSignedINR(1000));

    // 4. And the ledger did not move with the price.
    expect(useTerminalStore.getState().portfolio?.available_cash).toBe("404000.0000");
    expect(useTerminalStore.getState().portfolio?.realized_pnl).toBe("0");
  });

  it("subtracts for a long when the mark falls", () => {
    render(<PortfolioView />);
    tick("940.0000");
    // (940 - 950) * 100 = -1000
    expect(container.textContent).toContain(formatSignedINR(-1000));
  });

  it("does not re-derive cash or realized P&L from a price move", () => {
    render(<PortfolioView />);
    tick("975.0000");
    const portfolio = useTerminalStore.getState().portfolio!;
    expect(portfolio.available_cash).toBe("404000.0000");
    expect(portfolio.realized_pnl).toBe("0");
    // Net worth is cash + live long value: 404,000 + 97,500 = 501,500.
    expect(container.textContent).toContain(formatINR(501500));
  });

  it("keeps live financial telemetry OUT of the global header", () => {
    // The header states who you are and where you are, not what you are worth: that is
    // Account Summary's job, and a second copy here is how two numbers end up differing.
    render(<TopCommandBar />);
    expect(text('[data-testid="topbar-unrealized-pnl"]')).toBe("");
    expect(container.textContent).not.toContain("Net Worth");
    expect(container.textContent).not.toContain("Avail Cash");
    expect(container.textContent).not.toContain("Total P&amp;L");
  });
});
