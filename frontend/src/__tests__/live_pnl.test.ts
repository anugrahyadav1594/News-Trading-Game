/**
 * Live P&L, from the socket frame to every number the participant can see.
 *
 * THE INCIDENT THESE TESTS PIN
 * ----------------------------
 * A participant held 100 shares at an average of 950 and watched the mark go to 960.
 * The position row still showed the P&L from the last *ledger* event, because every
 * display read a snapshot field — and snapshots are only published when the ledger
 * changes. Nothing was wrong with the arithmetic; the numbers were simply frozen
 * between fills. The fix is one derivation (`valueAccount`) fed by the same market-data
 * stream the chart already consumes, and every display reading that one derivation.
 *
 * What must remain true:
 *  - a tick moves the mark and everything summed from it, and nothing else;
 *  - cash, collateral, reserved buckets, quantity and realized P&L are snapshot facts;
 *  - a *newer* tick always wins, and a stale or unpriced quote never invents a price;
 *  - MTM P&L and executable (close-estimate) P&L are different figures and never mix.
 */

import { describe, expect, it } from "vitest";
import { valueAccount, quoteMapOf, markFor } from "@/lib/accountValuation";
import { normalizePortfolio } from "@/lib/api";
import type { StockMarketItem } from "@/types/exchange";

const NOW = Date.parse("2026-12-11T10:00:10.000Z");

function quote(overrides: Partial<Record<string, unknown>> = {}): StockMarketItem {
  return {
    stock_id: "s1",
    symbol: "RELIANCE",
    company_name: "Reliance Industries",
    sector: "Energy",
    opening_price: "950.0000",
    tick_size: "0.0500",
    shortable: true,
    short_position_limit: 500,
    last_traded_price: "959.9500",
    has_trades: true,
    market_price: "960.0000",
    reference_price: "960.0000",
    live_price: "960.0000",
    fundamental_ref_price: "960.0000",
    official_mtm_price: "960.0000",
    best_bid: "959.9500",
    best_ask: "960.0500",
    quote_version: 1_796_985_266_902,
    quote_timestamp: "2026-12-11T10:00:09.000Z",
    ...overrides,
  } as unknown as StockMarketItem;
}

function longPortfolio(overrides: Record<string, unknown> = {}) {
  return normalizePortfolio({
    game_participant_id: "seat-1",
    portfolio_version: 7,
    server_timestamp: "2026-12-11T10:00:09.500Z",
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
        position_side: "LONG",
        total_quantity: 100,
        available_quantity: 100,
        reserved_sell_quantity: 0,
        avg_entry_price: "950.0000",
        mark_price: "950.0000", // the snapshot's stale mark
        mtm_price: "950.0000",
        market_value: "95000.0000",
        unrealized_pnl: "0.0000",
        estimated_close_price: "949.9500",
        executable_pnl: "-0.5000",
        estimated_close_fee: "0.9500",
        estimated_net_close_pnl: "-100.0500",
        best_bid: "949.9500",
        best_ask: "950.0500",
        quote_version: 1_796_985_266_900,
        quote_timestamp: "2026-12-11T10:00:08.000Z",
        realized_pnl: "0.0000",
      },
    ],
    short_positions: [],
    ...overrides,
  });
}

describe("a tick moves the mark and everything summed from it", () => {
  it("shows +1000 on the brief's 950 -> 960 move, with no fee deducted", () => {
    const account = valueAccount(longPortfolio(), quoteMapOf([quote()]), { nowMs: NOW });
    const row = account.rows[0];
    expect(row.markPrice).toBeCloseTo(960, 6);
    expect(Number(row.unrealizedPnl)).toBeCloseTo(1000, 6); // (960 - 950) * 100
    expect(row.marketValue).toBeCloseTo(96000, 6);
    expect(row.live).toBe(true);

    // The snapshot's own figures are superseded by the live mark for display...
    expect(account.totals.unrealizedPnl).toBeCloseTo(1000, 6);
    expect(account.totals.longMarketValue).toBeCloseTo(96000, 6);
    // ...while the cash and the settlement buckets are untouched by a price move.
    expect(account.totals.availableCash).toBeCloseTo(404000, 6);
    expect(account.totals.realizedPnl).toBeCloseTo(0, 6);
    expect(account.totals.netWorth).toBeCloseTo(500000, 6); // cash + long value
    expect(account.totals.netPnl).toBeCloseTo(0, 6);
    expect(account.totals.returnPct).toBeCloseTo(0, 6);
  });

  it("marks a short the other way round and never nets it into the long book", () => {
    const portfolio = longPortfolio({
      long_holdings: [],
      short_positions: [
        {
          stock_id: "s2",
          symbol: "TCS",
          company_name: "Tata Consultancy",
          position_id: "g:s2:SHORT",
          borrowed_quantity: 50,
          reserved_cover_quantity: 0,
          avg_short_price: "2000.0000",
          mark_price: "2000.0000",
          mtm_price: "2000.0000",
          short_liability: "100000.0000",
          sale_proceeds_locked: "100000.0000",
          margin_collateral_locked: "0.0000",
          required_maintenance_margin: "0.0000",
          unrealized_pnl: "0.0000",
          margin_ratio: null,
          margin_status: "HEALTHY",
          margin_call_deadline_at: null,
          realized_pnl: "0.0000",
        },
      ],
      long_market_value: "0",
      short_buyback_liability: "100000.0000",
      short_liability: "100000.0000",
      short_proceeds_locked: "100000.0000",
      available_cash: "404000.0000",
      net_worth: "504000.0000",
    });
    // The price falls: a short gains. (2000 - 1950) * 50 = +2500.
    const account = valueAccount(portfolio, quoteMapOf([quote({ stock_id: "s2", symbol: "TCS", official_mtm_price: "1950", market_price: "1950", live_price: "1950" })]), {
      nowMs: NOW,
    });
    const row = account.rows[0];
    expect(Number(row.unrealizedPnl)).toBeCloseTo(2500, 6);
    expect(account.totals.unrealizedShortPnl).toBeCloseTo(2500, 6);
    expect(account.totals.unrealizedLongPnl).toBeCloseTo(0, 6);
    // A short's liability falls with the price, so net worth rises by the same 2500.
    expect(account.totals.netWorth).toBeCloseTo(404000 + 100000 - 97500, 6);
  });

  it("keeps MTM and executable P&L apart", () => {
    const account = valueAccount(longPortfolio(), quoteMapOf([quote()]), { feeBps: 10, nowMs: NOW });
    const row = account.rows[0];
    // MTM uses the official mark and no fee; the close estimate uses the bid and pays
    // the fee. They are two facts, not one number with a tolerance.
    expect(Number(row.unrealizedPnl)).toBeCloseTo(1000, 6);
    expect(Number(row.executablePnl)).toBeLessThan(Number(row.unrealizedPnl));
    expect(account.totals.unrealizedPnl).toBeCloseTo(1000, 6);
    expect(account.totals.executablePnl).toBeLessThan(account.totals.unrealizedPnl);
  });
});

describe("the freshest authoritative price wins", () => {
  it("ignores a stale quote rather than reverting to the snapshot mark", () => {
    const stale = quote({
      quote_timestamp: "2026-12-11T09:00:00.000Z",
      official_mtm_price: "1000.0000",
    });
    const account = valueAccount(longPortfolio(), quoteMapOf([stale]), { nowMs: NOW });
    // Stale means "not live", but it is still the most recent official mark we were
    // given, so it is used and flagged — never silently replaced by a made-up price.
    expect(account.rows[0].live).toBe(false);
    expect(Number(account.rows[0].markPrice)).toBeCloseTo(1000, 6);
    expect(account.totals.unrealizedPnl).toBeCloseTo(5000, 6);
  });

  it("falls back to the snapshot mark, labelled not-live, when there is no quote at all", () => {
    const account = valueAccount(longPortfolio(), new Map(), { nowMs: NOW });
    expect(account.rows[0].live).toBe(false);
    expect(Number(account.rows[0].markPrice)).toBeCloseTo(950, 6);
    expect(account.totals.unrealizedPnl).toBeCloseTo(0, 6);
    expect(account.unpricedSymbols).toContain("RELIANCE");
  });

  it("takes the official MTM price, not the last traded price", () => {
    // `last_traded_price` and `official_mtm_price` deliberately disagree here: the mark
    // is the valuation convention the backend uses, so the client must use it too.
    const account = valueAccount(
      longPortfolio(),
      quoteMapOf([quote({ last_traded_price: "1000.0000", official_mtm_price: "960.0000" })]),
      { nowMs: NOW },
    );
    expect(Number(account.rows[0].markPrice)).toBeCloseTo(960, 6);
    expect(account.rows[0].unrealizedPnl).toBeCloseTo(1000, 6);
  });

  it("moves when a newer quote arrives, without touching snapshot facts", () => {
    const first = valueAccount(longPortfolio(), quoteMapOf([quote()]), { nowMs: NOW });
    const second = valueAccount(longPortfolio(), quoteMapOf([quote({ official_mtm_price: "970.0000" })]), {
      nowMs: NOW + 1000,
    });
    expect(Number(second.rows[0].unrealizedPnl)).toBeCloseTo(2000, 6);
    expect(second.totals.netWorth - first.totals.netWorth).toBeCloseTo(1000, 6);
    // The ledger did not move: cash, basis and realized P&L are identical.
    expect(second.totals.availableCash).toBeCloseTo(first.totals.availableCash, 6);
    expect(second.rows[0].average).toBe(first.rows[0].average);
    expect(second.totals.realizedPnl).toBeCloseTo(first.totals.realizedPnl, 6);
  });
});

describe("books that are closed or partly closed", () => {
  it("omits a fully closed position from the rows", () => {
    const base = longPortfolio();
    const closed = longPortfolio({
      long_holdings: [
        {
          ...base.long_holdings[0],
          total_quantity: 0,
          available_quantity: 0,
          market_value: "0",
          unrealized_pnl: "0",
          realized_pnl: "1000.0000",
        },
      ],
      realized_pnl: "1000.0000",
    });
    const account = valueAccount(closed, quoteMapOf([quote()]), { nowMs: NOW });
    expect(account.rows).toHaveLength(0);
    // Realized P&L survives the close: a price move afterwards cannot change it.
    expect(account.totals.realizedPnl).toBeCloseTo(1000, 6);
    const after = valueAccount(closed, quoteMapOf([quote({ official_mtm_price: "1200.0000" })]), {
      nowMs: NOW + 1000,
    });
    expect(after.totals.realizedPnl).toBeCloseTo(1000, 6);
  });

  it("uses the snapshot quantity for a partly closed book", () => {
    // 40 of 100 sold: the row must value the remaining 40, not the original 100.
    const base = longPortfolio();
    const partial = longPortfolio({
      long_holdings: [
        { ...base.long_holdings[0], total_quantity: 40, available_quantity: 40, market_value: "38000.0000" },
      ],
      realized_pnl: "600.0000",
    });
    const account = valueAccount(partial, quoteMapOf([quote()]), { nowMs: NOW });
    expect(account.rows[0].quantity).toBe(40);
    expect(account.rows[0].unrealizedPnl).toBeCloseTo(400, 6); // (960 - 950) * 40
    expect(account.totals.realizedPnl).toBeCloseTo(600, 6);
  });
});

describe("the quote map is the one the stream produces", () => {
  it("keys by symbol so a stock switch cannot cross the wires", () => {
    const map = quoteMapOf([quote(), quote({ stock_id: "s2", symbol: "TCS", official_mtm_price: "1950" })]);
    expect(map.get("RELIANCE")!.official_mtm_price).toBe("960.0000");
    expect(map.get("TCS")!.official_mtm_price).toBe("1950");
  });

  it("markFor reads the official mark for one instrument, and never guesses", () => {
    const map = quoteMapOf([quote()]);
    expect(Number(markFor(map, "RELIANCE"))).toBeCloseTo(960, 6);
    // An instrument that is not in the book returns null rather than a stale number.
    expect(markFor(map, "TCS")).toBeNull();
    expect(markFor(null, "RELIANCE")).toBeNull();
  });
});
