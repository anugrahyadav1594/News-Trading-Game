import { describe, expect, it } from "vitest";
import {
  accountTotals,
  buildPositionRows,
  isCurrentGeneration,
  liveLongMark,
  liveShortMark,
  nextGeneration,
  quoteFreshness,
  shouldApplyPortfolio,
} from "@/lib/accountSync";
import { normalizePortfolio } from "@/lib/api";
import type { PortfolioValuation, StockMarketItem } from "@/types/exchange";

/**
 * The client half of the P&L incident.
 *
 * Server tests prove the numbers are computed correctly *now*. These prove the
 * browser cannot undo that: it must not apply an older snapshot over a newer one,
 * must not invent a price it was not given, and must show MTM and executable P&L
 * as different figures.
 */

const NOW = Date.parse("2026-12-11T10:00:10.000Z");

function quote(overrides: Partial<StockMarketItem> = {}): StockMarketItem {
  return {
    stock_id: "s1",
    symbol: "RELIANCE",
    company_name: "Reliance Industries",
    sector: "Energy",
    opening_price: "1000.0000",
    tick_size: "0.0500",
    shortable: true,
    short_position_limit: 500,
    last_traded_price: "100.0500",
    has_trades: true,
    market_price: "101.0000",
    reference_price: "101.0000",
    live_price: "101.0000",
    fundamental_ref_price: "101.0000",
    official_mtm_price: "101.0000",
    best_bid: "100.9500",
    best_ask: "101.0500",
    quote_version: 1_796_985_266_902,
    quote_timestamp: "2026-12-11T10:00:09.000Z",
    ...overrides,
  } as StockMarketItem;
}

function rawPortfolio(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    game_participant_id: "seat-1",
    portfolio_version: 7,
    server_timestamp: "2026-12-11T10:00:09.500Z",
    transaction_fee_bps: "10",
    available_cash: "899899.5000",
    order_reserved_cash: "0",
    short_proceeds_locked: "0",
    short_margin_locked: "0",
    reserved_cash_total: "0",
    unfunded_settlement_debt: "0",
    realized_pnl: "0",
    unrealized_long_pnl: "95.0000",
    unrealized_short_pnl: "0",
    unrealized_pnl_total: "95.0000",
    long_market_value: "10100.0000",
    short_liability: "0",
    net_worth: "910000.0000",
    initial_net_worth: "500000",
    net_pnl: "410000",
    return_pct: "82.00",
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
        avg_entry_price: "100.0500",
        mark_price: "101.0000",
        mtm_price: "101.0000",
        market_value: "10100.0000",
        unrealized_pnl: "95.0000",
        estimated_close_price: "100.9500",
        executable_pnl: "90.0000",
        estimated_close_fee: "100.9500",
        estimated_net_close_pnl: "-10.9500",
        best_bid: "100.9500",
        best_ask: "101.0500",
        quote_version: 1_796_985_266_902,
        quote_timestamp: "2026-12-11T10:00:09.000Z",
        realized_pnl: "0.0000",
      },
    ],
    short_positions: [],
    ...overrides,
  };
}

describe("versioned snapshot application", () => {
  it("accepts the first snapshot of any version", () => {
    expect(shouldApplyPortfolio({ portfolio_version: 3 }, null)).toBe(true);
  });

  it("accepts a strictly newer version", () => {
    expect(shouldApplyPortfolio({ portfolio_version: 8 }, { portfolio_version: 7 })).toBe(true);
  });

  it("refuses an older version -- the late-response bug", () => {
    // A REST read issued before the close lands after the socket snapshot that
    // already closed the position. Applying it would resurrect the position.
    expect(shouldApplyPortfolio({ portfolio_version: 6 }, { portfolio_version: 7 })).toBe(false);
  });

  it("accepts a re-read of the same version, because marks move without a mutation", () => {
    // `portfolio_version` counts financial mutations, not ticks. A reconnect
    // resync carries the same version with newer marks; refusing it would freeze
    // every mark at its pre-disconnect value.
    expect(shouldApplyPortfolio({ portfolio_version: 7 }, { portfolio_version: 7 })).toBe(true);
  });

  it("refuses an object with no usable version when it already has state", () => {
    // A versionless payload cannot be ordered against what is on screen. Old
    // snapshots are refused; `applyPortfolioSnapshot` has already been made to
    // receive a version from the server, so this is the defensive branch.
    expect(shouldApplyPortfolio({}, { portfolio_version: 7 })).toBe(false);
    expect(shouldApplyPortfolio(null, { portfolio_version: 7 })).toBe(false);
  });
});

describe("request generation and game switching", () => {
  it("rejects a response issued before the newest request", () => {
    const gen = nextGeneration(4);
    expect(gen).toBe(5);
    expect(isCurrentGeneration(4, gen, "g1", "g1")).toBe(false);
    expect(isCurrentGeneration(5, gen, "g1", "g1")).toBe(true);
  });

  it("discards a response issued for another game", () => {
    expect(isCurrentGeneration(5, 5, "g1", "g2")).toBe(false);
  });
});

describe("quote freshness", () => {
  it("reports a fresh quote as LIVE", () => {
    expect(quoteFreshness("2026-12-11T10:00:09.000Z", NOW)).toEqual({
      status: "LIVE",
      ageMs: 1000,
    });
  });

  it("reports an old quote as STALE instead of reusing it silently", () => {
    expect(quoteFreshness("2026-12-11T09:59:55.000Z", NOW).status).toBe("STALE");
  });

  it("marks a row stale from the snapshot when no live frame has arrived", () => {
    const portfolio = normalizePortfolio(
      rawPortfolio({
        long_holdings: [
          {
            ...(rawPortfolio().long_holdings as Array<Record<string, unknown>>)[0],
            quote_timestamp: "2026-12-11T09:59:00.000Z",
          },
        ],
      })
    );
    const [row] = buildPositionRows(portfolio, new Map(), { nowMs: NOW });
    expect(row.freshness.status).toBe("STALE");
  });

  it("prefers the live frame's stamp so streaming prices are not called stale", () => {
    const portfolio = normalizePortfolio(
      rawPortfolio({
        long_holdings: [
          {
            ...(rawPortfolio().long_holdings as Array<Record<string, unknown>>)[0],
            quote_timestamp: "2026-12-11T09:59:00.000Z",
          },
        ],
      })
    );
    const quotes = new Map([["RELIANCE", quote()]]);
    const [row] = buildPositionRows(portfolio, quotes, { nowMs: NOW });
    expect(row.freshness.status).toBe("LIVE");
  });

  it("reports a missing timestamp as NO_QUOTE, never as fresh", () => {
    expect(quoteFreshness(null, NOW)).toEqual({ status: "NO_QUOTE", ageMs: null });
    expect(quoteFreshness("not-a-date", NOW).status).toBe("NO_QUOTE");
  });
});

describe("live marks never invent a price", () => {
  it("derives MTM and executable P&L separately for a long", () => {
    const live = liveLongMark(
      { total_quantity: 100, avg_entry_price: "100.0500" },
      quote(),
      NOW
    );
    expect(live.markPrice).toBe("101.0000");
    expect(live.mtmPnl).toBe("95.0000"); // (101.00 - 100.05) * 100
    expect(live.executablePrice).toBe("100.9500"); // the bid, not the mark
    expect(live.executablePnl).toBe("90.0000"); // (100.95 - 100.05) * 100
    expect(live.freshness.status).toBe("LIVE");
  });

  it("returns nulls, not zeros or marks, when no quote exists", () => {
    const live = liveLongMark({ total_quantity: 100, avg_entry_price: "100.0500" }, null, NOW);
    expect(live.markPrice).toBeNull();
    expect(live.mtmPnl).toBeNull();
    expect(live.executablePnl).toBeNull();
    expect(live.freshness.status).toBe("NO_QUOTE");
  });

  it("a short is marked at the mark and covered at the ask", () => {
    const live = liveShortMark(
      { borrowed_quantity: 100, avg_short_price: "99.9500" },
      quote(),
      NOW
    );
    // A short loses when the mark rises above the sale price.
    expect(live.mtmPnl).toBe("-105.0000"); // (99.95 - 101.00) * 100
    expect(live.executablePrice).toBe("101.0500"); // the ask
    expect(live.executablePnl).toBe("-110.0000"); // (99.95 - 101.05) * 100
    expect(live.shortLiability).toBe("10100.0000");
  });
});

describe("positions table", () => {
  const portfolio: PortfolioValuation = normalizePortfolio(rawPortfolio());
  const quotes = new Map([["RELIANCE", quote()]]);

  it("shows MTM and the close estimate as different numbers", () => {
    const [row] = buildPositionRows(portfolio, quotes, { feeBps: "10", nowMs: NOW });
    expect(row.side).toBe("LONG");
    expect(row.quantity).toBe(100);
    expect(row.markPrice).toBe("101.0000");
    expect(row.executablePrice).toBe("100.9500");
    expect(Number(row.mtmPnl)).toBeCloseTo(95, 6);
    expect(Number(row.executablePnl)).toBeCloseTo(90, 6);
    // Net of the 10 bps fee the server estimated: 90 - 0.10095*... keeps sign.
    expect(Number(row.estimatedNetClosePnl)).toBeCloseTo(-10.95, 6);
  });

  it("keeps the executable P&L negative when the mark is positive", () => {
    const [row] = buildPositionRows(portfolio, quotes, { feeBps: "0", nowMs: NOW });
    expect(Number(row.mtmPnl)).toBeGreaterThan(0);
    // With no fee the executable P&L is still the bid outcome: +90.
    expect(Number(row.executablePnl)).toBeGreaterThan(0);
    const wide = normalizePortfolio(
      rawPortfolio({
        long_holdings: [
          {
            ...(rawPortfolio().long_holdings as Array<Record<string, unknown>>)[0],
            executable_pnl: "-12.0000",
            estimated_close_price: "99.9300",
          },
        ],
      })
    );
    const [wideRow] = buildPositionRows(wide, quotes, { feeBps: "0", nowMs: NOW });
    expect(Number(wideRow.mtmPnl)).toBeGreaterThan(0);
    expect(Number(wideRow.executablePnl)).toBeLessThan(0);
  });

  it("drops a closed book and keeps a partial one", () => {
    const closed = normalizePortfolio(
      rawPortfolio({
        long_holdings: [
          { ...(rawPortfolio().long_holdings as Array<Record<string, unknown>>)[0], total_quantity: 0 },
        ],
      })
    );
    expect(buildPositionRows(closed, quotes, { nowMs: NOW })).toHaveLength(0);

    const partial = normalizePortfolio(
      rawPortfolio({
        long_holdings: [
          { ...(rawPortfolio().long_holdings as Array<Record<string, unknown>>)[0], total_quantity: 40 },
        ],
      })
    );
    const rows = buildPositionRows(partial, quotes, { nowMs: NOW });
    expect(rows).toHaveLength(1);
    expect(rows[0].quantity).toBe(40);
    expect(rows[0].average).toBe("100.0500"); // basis preserved
  });

  it("keeps a long and a short of one stock as separate rows", () => {
    const both = normalizePortfolio(
      rawPortfolio({
        short_positions: [
          {
            symbol: "RELIANCE",
            position_id: "g:s1:SHORT",
            position_side: "SHORT",
            borrowed_quantity: 40,
            avg_short_price: "99.9500",
            mark_price: "101.0000",
            current_liability: "4040.0000",
            unrealized_pnl: "-42.0000",
            estimated_close_price: "101.0500",
            executable_pnl: "-44.0000",
            quote_timestamp: "2026-12-11T10:00:09.000Z",
            margin_status: "HEALTHY",
          },
        ],
      })
    );
    const rows = buildPositionRows(both, quotes, { nowMs: NOW });
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.side).sort()).toEqual(["LONG", "SHORT"]);
    const short = rows.find((r) => r.side === "SHORT")!;
    expect(short.executablePrice).toBe("101.0500");
    expect(short.quantity).toBe(40);
  });

  it("derives a missing executable price instead of substituting the mark", () => {
    const bare = normalizePortfolio(
      rawPortfolio({
        long_holdings: [
          {
            symbol: "RELIANCE",
            position_id: "g:s1:LONG",
            total_quantity: 100,
            avg_entry_price: "100.0500",
            mark_price: "101.0000",
            unrealized_pnl: "95.0000",
            market_value: "10100.0000",
          },
        ],
      })
    );
    const [row] = buildPositionRows(bare, quotes, { nowMs: NOW });
    expect(row.executablePrice).toBe("100.9500");
    expect(row.executablePrice).not.toBe(row.markPrice);
    expect(Number(row.executablePnl)).toBeCloseTo(90, 6);
  });
});

describe("account totals", () => {
  it("equals the sum of the rows for the close estimate", () => {
    const portfolio = normalizePortfolio(rawPortfolio());
    const quotes = new Map([["RELIANCE", quote()]]);
    const rows = buildPositionRows(portfolio, quotes, { feeBps: "10", nowMs: NOW });
    const totals = accountTotals(portfolio, rows);
    const rowSum = rows.reduce((s, r) => s + Number(r.estimatedNetClosePnl ?? 0), 0);
    expect(totals.executablePnl).toBeCloseTo(rowSum, 6);
    expect(totals.mtmPnl).toBeCloseTo(95, 6);
    expect(totals.netWorth).toBeCloseTo(910000, 6);
  });
});

describe("normalizePortfolio", () => {
  it("keeps the version and does not invent a missing mark", () => {
    const pf = normalizePortfolio(
      rawPortfolio({
        portfolio_version: 12,
        long_holdings: [
          { symbol: "INFY", total_quantity: 10, avg_entry_price: "100", unrealized_pnl: "0" },
        ],
      })
    );
    expect(pf.portfolio_version).toBe(12);
    expect(pf.long_holdings[0].mark_price).toBeNull();
    expect(pf.long_holdings[0].mtm_price).toBeNull();
    expect(pf.long_holdings[0].executable_price).toBeNull();
  });

  it("reads the legacy zero-quantity row the server keeps for a closed book", () => {
    const pf = normalizePortfolio(
      rawPortfolio({
        long_holdings: [
          {
            symbol: "RELIANCE",
            total_quantity: 0,
            total_shares: 0,
            avg_entry_price: "0.0000",
            position_side: "LONG",
            quote_status: "NO_POSITION",
          },
        ],
      })
    );
    expect(pf.long_holdings[0].total_quantity).toBe(0);
    expect(pf.long_holdings[0].quote_status).toBe("NO_POSITION");
    expect(buildPositionRows(pf, new Map(), { nowMs: NOW })).toHaveLength(0);
  });
});
