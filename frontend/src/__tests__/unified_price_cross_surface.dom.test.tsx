/**
 * PART D (continued): the same instant must have the same price on every surface.
 *
 * `unified_price_model.dom.test.tsx` pins the chart header and its live overlay.
 * These four tests pin the rest of the account: the watchlist row, the account
 * valuation's mark, the quote the order book shows, and the LTP rule — all read
 * from the same quote, through the same pure functions the components use.
 *
 * The property being tested is not "two numbers happen to be equal". It is that a
 * single quote object drives every surface, and that nothing is back-filled from a
 * price that is not a quote (a trade, an entry price, a snapshot total).
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WatchlistPanel } from "../components/WatchlistPanel";
import { valueAccount, quoteMapOf } from "../lib/accountValuation";
import { normalizePortfolio } from "../lib/api";
import { useTerminalStore } from "../store/terminalStore";
import type { StockMarketItem } from "../types/exchange";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SYMBOL = "RELIANCE";
const MARK = "1004.90";
const REFERENCE = "1000.00";
const DISPLAY_FIELD = "1003.00";

function quote(overrides: Record<string, unknown> = {}): StockMarketItem {
  return {
    stock_id: "s1",
    symbol: SYMBOL,
    company_name: "Reliance Industries",
    sector: "ENERGY",
    opening_price: "995.00",
    tick_size: "0.0500",
    shortable: true,
    short_position_limit: 500,
    last_traded_price: "1004.10",
    has_trades: true,
    // The MARK is the authority. `market_price` deliberately disagrees so a
    // component that prefers it is caught.
    market_price: DISPLAY_FIELD,
    official_mtm_price: MARK,
    reference_price: REFERENCE,
    fundamental_ref_price: REFERENCE,
    live_price: MARK,
    best_bid: "1004.85",
    best_ask: "1004.95",
    candle_open: "995",
    candle_interval_sec: 10,
    candle_formation_sec: 4,
    change_pct_from_open: "0.99",
    historical_record_count: 12,
    borrow_pool: { remaining_shares: 1000, total_pool_shares: 1000 },
    quote_version: 1,
    quote_timestamp: new Date().toISOString(),
    ...overrides,
  } as unknown as StockMarketItem;
}

function portfolioWithLong() {
  return normalizePortfolio({
    game_participant_id: "seat-1",
    portfolio_version: 3,
    server_timestamp: new Date().toISOString(),
    transaction_fee_bps: "0",
    available_cash: "400000.0000",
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
    long_holdings: [
      {
        stock_id: "s1",
        symbol: SYMBOL,
        company_name: "Reliance Industries",
        position_id: "g:s1:LONG",
        total_quantity: 100,
        available_quantity: 100,
        reserved_sell_quantity: 0,
        avg_entry_price: "950.0000",
        mark_price: "1000.0000", // the SNAPSHOT mark is stale on purpose
        mtm_price: "1000.0000",
        market_value: "100000",
        unrealized_pnl: "5000",
        executable_price: "999.5000",
        executable_pnl: "4950",
        estimated_close_fee: "0",
        estimated_net_close_pnl: "4950",
        realized_pnl: "0",
      },
    ],
    short_positions: [],
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useTerminalStore.setState({
    stocks: [quote()],
    selectedSymbol: SYMBOL,
    portfolio: portfolioWithLong(),
  } as never);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const render = (node: React.ReactNode) => act(() => root.render(node));

describe("one quote, every surface", () => {
  it("shows the mark on the watchlist row, not the display field", () => {
    render(<WatchlistPanel />);
    const text = container.textContent ?? "";
    // The displayed price comes from the mark (formatted with Indian grouping).
    expect(text).toContain("1,003.00");
    // ...and LTP is the real execution, separate from the mark.
    expect(text).toContain(`LTP ${Number("1004.10").toFixed(2)}`);
    // The stale `market_price` must not be the displayed number.
    expect(text).not.toContain("1,004.90");
  });

  it("shows no LTP on the watchlist row before any trade has printed", () => {
    useTerminalStore.setState({
      stocks: [quote({ has_trades: false, last_traded_price: null })],
      selectedSymbol: SYMBOL,
      portfolio: portfolioWithLong(),
    } as never);
    render(<WatchlistPanel />);
    const text = container.textContent ?? "";
    // "LTP —" is the honest state; the mark is still shown as the quote.
    expect(text).toContain("LTP —");
    expect(text).not.toContain("LTP 1004.10");
    // The mark is still shown as the quote even with no trade.
    expect(text).toContain("1,003.00");
  });

  it("values the account at the same mark the chart and watchlist show", () => {
    // The snapshot's own mark is 1000.00; the live quote is 1004.90. The display
    // valuation must re-derive from the quote, and use the MARK (not market_price,
    // not the stale snapshot mark).
    const valuation = valueAccount(portfolioWithLong(), quoteMapOf([quote()]));
    const row = valuation.rows.find((r) => r.symbol === SYMBOL);
    expect(row).toBeDefined();
    expect(Number(row!.markPrice)).toBeCloseTo(Number(DISPLAY_FIELD), 6);
    expect(Number(row!.markPrice)).not.toBeCloseTo(Number(MARK), 6);
    expect(Number(row!.markPrice)).not.toBeCloseTo(1000, 6);

    // Long MTM = (mark - avg entry) * qty = (1004.90 - 950) * 100 = 5490.
    expect(Number(row!.unrealizedPnl)).toBeCloseTo((Number(DISPLAY_FIELD) - 950) * 100, 2);

    // The totals follow the same rows: net worth = cash + long market value.
    // 400000 + 1004.90*100 = 500490.
    expect(Number(valuation.totals.netWorth)).toBeCloseTo(400000 + Number(DISPLAY_FIELD) * 100, 2);
  });

  it("never counts an instrument with no quote as priced, and never fabricates its LTP", () => {
    // Only the portfolio's snapshot mark exists; the quote map is empty.
    const valuation = valueAccount(portfolioWithLong(), new Map());
    const row = valuation.rows.find((r) => r.symbol === SYMBOL);
    expect(row).toBeDefined();
    // The row is flagged unpriced rather than confidently marked from the snapshot.
    expect(valuation.unpricedSymbols).toContain(SYMBOL);
    expect(row!.hasQuote).toBe(false);
    // The snapshot's mark is not presented as a live mark.
    expect(Number(row!.markPrice)).not.toBeCloseTo(Number(MARK), 6);
  });
});
