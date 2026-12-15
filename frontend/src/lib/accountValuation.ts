/**
 * Live account valuation — the ONE place a displayed P&L is derived.
 *
 * THE DEFECT THIS MODULE EXISTS FOR
 * ---------------------------------
 * A participant bought 100 shares at ₹950, the market moved to ₹960, and the
 * screen kept showing the P&L from the ₹950 snapshot until something else caused a
 * REST read. Three separate causes, all of them in the browser:
 *
 * 1. **Totals were read straight off the snapshot.** `accountTotals` took
 *    `unrealized_pnl_total`, `long_market_value` and `net_worth` from the last
 *    server snapshot, while the position *rows* re-derived their marks from the
 *    live quote. So on a tick the rows moved and the summary did not — and the
 *    "Total Portfolio Value" in the command bar sat still all session.
 * 2. **The snapshot wins forever.** A `PORTFOLIO_SNAPSHOT` is published only when
 *    the account *mutates* (a fill, a square-off). Between fills the marks in that
 *    snapshot are frozen at the prices of the fill, and because the version check
 *    refuses anything not newer, nothing ever replaced them with this second's
 *    prices.
 * 3. **Different components drew their own numbers.** The blotter showed
 *    `last_traded_price` as each position's "LTP" — a traded price, which stops
 *    existing for an instrument nobody is trading — and the top bar computed net
 *    worth from the frozen snapshot. Two components, two answers, one account.
 *
 * THE MODEL
 * ---------
 * One pure function, `valueAccount(portfolio, quotes)`, produces everything the
 * terminal shows about the account:
 *
 *     rows      one per open book (a long and a short in one stock are two rows)
 *     totals    cash, values, realised P&L, unrealised P&L, net worth, return
 *
 * It is a pure function of (authoritative snapshot, latest quotes), so "the rows,
 * the summary and the command bar agree" is true by construction rather than by
 * every component remembering to recompute the same sum.
 *
 * WHAT MOVES AND WHAT DOES NOT
 * ----------------------------
 * On a price tick ONLY the display layer changes:
 *
 *   * `markPrice`, `marketValue`, `unrealizedPnl` and the totals derived from them
 *     are re-derived from the quote;
 *   * quantity, average cost, realised P&L, cash, collateral and every reserved
 *     bucket come from the snapshot and are never touched here;
 *   * a book with zero quantity contributes nothing (it is not a position);
 *   * a partial close is already reflected in the snapshot's quantity, so the
 *     re-derived P&L is computed on the remaining shares — no client-side netting.
 *
 * The formulas match the server's `compute_participant_valuation` exactly:
 *
 *     long   MTM  = (mark − weighted average entry) × open quantity
 *     short  MTM  = sale proceeds locked − (mark × borrowed quantity)
 *                 ≡ (weighted average short price − mark) × borrowed quantity − fee
 *     net worth   = available cash + reserved buckets + long value − short liability
 *                   − unfunded settlement debt
 *
 * A short's *average* is the gross weighted-average sale price, and the position's
 * collateralised sale proceeds are that average times the quantity, so the identity
 * holds. The small difference the server carries (entry fees already deducted from
 * the locked proceeds) is preserved: the snapshot is authoritative for cash, and
 * the re-derived figure is a display mark.
 *
 * Deliberately NO fee is subtracted from MTM P&L — the brief's table (950 → 960 on
 * 100 shares = +₹1,000) is the pre-fee mark-to-market figure, and the *executable*
 * close estimate is the number that carries fees. They are shown as two numbers and
 * never added together.
 */

import {
  type LiveMark,
  type PositionRow,
  type PositionSide,
  type QuoteFreshness,
  liveLongMark,
  liveShortMark,
  quoteFreshness,
} from "@/lib/accountSync";
import type {
  PortfolioValuation,
  StockMarketItem,
} from "@/types/exchange";

/** Money shown on screen: rupees at 4 dp, the same precision the server uses. */
function money(value: number): string {
  return Number.isFinite(value) ? value.toFixed(4) : "0.0000";
}

function num(value: string | number | null | undefined, fallback = 0): number {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function feeRateFrom(feeBps: string | number | null | undefined): number {
  const bps = Number(feeBps ?? 0);
  return Number.isFinite(bps) && bps > 0 ? bps / 10_000 : 0;
}

/**
 * One row of the account, in the vector a component needs.
 *
 * `markPrice` and `unrealizedPnl` are LIVE: they are re-derived from the quote on
 * every render. `average`, `quantity` and `realizedPnl` are authoritative and only
 * a snapshot may move them.
 */
export interface AccountPositionRow {
  /** Stable book identity. Never key a row by symbol — a stock can be both. */
  positionId: string | null;
  side: PositionSide;
  symbol: string;
  companyName?: string;
  quantity: number;
  /** Weighted average entry (long) or weighted average sale (short). */
  average: string;
  /** Latest official MTM mark, from the live quote when it has one. */
  markPrice: string | null;
  /** Value at the official mark: long asset, or short liability. */
  marketValue: string | null;
  /** Unrealised P&L at the official mark. The number the brief's table is about. */
  unrealizedPnl: string | null;
  /** Executable side: the bid for a long, the ask for a short. */
  executablePrice: string | null;
  executablePnl: string | null;
  estimatedCloseFee: string | null;
  estimatedNetClosePnl: string | null;
  realizedPnl: string;
  freshness: QuoteFreshness;
  marginStatus: string;
  /**
   * True when the mark came from a quote that is also CURRENT.
   *
   * Three states matter and are deliberately distinct:
   *   - `live` — a quote exists and its timestamp is fresh: the number is this second's.
   *   - a quote exists but is stale — the mark is still used (it is the most recent
   *     official price we were given) and `freshness` says `STALE`.
   *   - no quote at all — the snapshot's own mark is shown, and `hasQuote` is false.
   */
  live: boolean;
  /** Whether any quote for this symbol exists, current or stale. */
  hasQuote: boolean;
}

export interface AccountTotalsView {
  availableCash: number;
  blocked: number;
  invested: number;
  longMarketValue: number;
  shortLiability: number;
  /** Unrealised P&L across every open book, at the official mark. */
  unrealizedPnl: number;
  unrealizedLongPnl: number;
  unrealizedShortPnl: number;
  /** Realised P&L of closed trades. Never changes on a price tick. */
  realizedPnl: number;
  /** If every book were closed now at the executable side, after fees. */
  executablePnl: number;
  netWorth: number;
  startingNetWorth: number;
  netPnl: number;
  returnPct: number;
}

export interface AccountValuation {
  rows: AccountPositionRow[];
  totals: AccountTotalsView;
  /** How many rows were priced from a live quote rather than the snapshot. */
  liveRows: number;
  /** Symbols whose quote is absent — the UI says "stale" instead of guessing. */
  unpricedSymbols: string[];
}

export interface ValueAccountOptions {
  /** Game fee rate, so the close estimate can be explained. */
  feeBps?: string | number | null;
  nowMs?: number;
}

/**
 * Live mark for one book, preferring the quote over the snapshot's frozen price.
 *
 * The snapshot's own `mark_price` is used ONLY when no quote exists for the symbol:
 * a mark that was true at the last fill is better than no number at all, and it is
 * labelled `live: false` so the UI can say so. Anything the quote provides wins,
 * because the quote is this second's.
 */
function resolveMark(
  snapshotMark: string | null | undefined,
  live: LiveMark,
  freshness: QuoteFreshness
): { markPrice: string | null; live: boolean; hasQuote: boolean } {
  if (live.markPrice != null) {
    return { markPrice: live.markPrice, live: freshness.status === "LIVE", hasQuote: true };
  }
  if (snapshotMark != null && snapshotMark !== "") {
    return { markPrice: String(snapshotMark), live: false, hasQuote: false };
  }
  return { markPrice: null, live: false, hasQuote: false };
}

/** Build every open position row, marked to the latest quote. */
export function accountRows(
  portfolio: PortfolioValuation | null,
  quotes: ReadonlyMap<string, StockMarketItem> | null,
  options: ValueAccountOptions = {}
): AccountPositionRow[] {
  if (!portfolio) return [];
  const feeRate = feeRateFrom(options.feeBps ?? portfolio.transaction_fee_bps);
  const nowMs = options.nowMs ?? Date.now();
  const rows: AccountPositionRow[] = [];

  for (const holding of portfolio.long_holdings || []) {
    const qty = num(holding.total_quantity);
    // A closed book is kept in the payload so the client can tell "closed" from
    // "never held". It is not a position and must not contribute a P&L.
    if (!(qty > 0)) continue;
    const quote = quotes?.get(holding.symbol) ?? null;
    const live = liveLongMark(holding, quote, nowMs);
    const freshness = quoteFreshness(quote?.quote_timestamp ?? holding.quote_timestamp, nowMs);
    const mark = resolveMark(holding.mark_price ?? holding.mtm_price, live, freshness);

    const average = String(holding.avg_entry_price ?? "0");
    // Re-derive from the resolved mark so the row cannot show a snapshot P&L beside
    // a live price. Falls back to nothing (not zero) when there is no mark at all.
    const unrealizedPnl =
      mark.markPrice != null
        ? money((num(mark.markPrice) - num(average)) * qty)
        : null;
    const marketValue =
      live.longMarketValue ??
      (mark.markPrice != null ? money(num(mark.markPrice) * qty) : null);
    // A current replay quote supersedes the account snapshot's old estimate.
    // A rejected quote gate remains unavailable rather than falling back silently.
    const executablePrice = quote ? live.executablePrice : holding.executable_price ?? null;
    const executablePnl = quote ? live.executablePnl : holding.executable_pnl ?? null;
    const fee = quote
      ? (executablePrice != null ? money(num(executablePrice) * qty * feeRate) : null)
      : holding.estimated_close_fee ?? null;
    const netClose = quote
      ? (executablePnl != null && fee != null ? money(num(executablePnl) - num(fee)) : null)
      : holding.estimated_net_close_pnl ?? null;

    rows.push({
      positionId: holding.position_id ?? null,
      side: "LONG",
      symbol: holding.symbol,
      companyName: holding.company_name,
      quantity: qty,
      average,
      markPrice: mark.markPrice,
      marketValue,
      unrealizedPnl,
      executablePrice,
      executablePnl,
      estimatedCloseFee: fee,
      estimatedNetClosePnl: netClose,
      realizedPnl: String(holding.realized_pnl ?? "0"),
      freshness,
      marginStatus: "",
      live: mark.live,
      hasQuote: mark.hasQuote,
    });
  }

  for (const position of portfolio.short_positions || []) {
    const qty = num(position.borrowed_quantity);
    if (!(qty > 0)) continue;
    const quote = quotes?.get(position.symbol) ?? null;
    const live = liveShortMark(position, quote, nowMs);
    const freshness = quoteFreshness(quote?.quote_timestamp ?? position.quote_timestamp, nowMs);
    const mark = resolveMark(position.mark_price ?? position.mtm_price, live, freshness);

    const average = String(position.avg_short_price ?? "0");
    // A short profits when the mark falls below the sale price.
    const unrealizedPnl =
      mark.markPrice != null
        ? money((num(average) - num(mark.markPrice)) * qty)
        : null;
    const shortLiability =
      live.shortLiability ??
      (mark.markPrice != null ? money(num(mark.markPrice) * qty) : null);
    // A current replay quote supersedes the account snapshot's old estimate.
    // A rejected quote gate remains unavailable rather than falling back silently.
    const executablePrice = quote ? live.executablePrice : position.executable_price ?? null;
    const executablePnl = quote ? live.executablePnl : position.executable_pnl ?? null;
    const fee = quote
      ? (executablePrice != null ? money(num(executablePrice) * qty * feeRate) : null)
      : position.estimated_close_fee ?? null;
    const netClose = quote
      ? (executablePnl != null && fee != null ? money(num(executablePnl) - num(fee)) : null)
      : position.estimated_net_close_pnl ?? null;

    rows.push({
      positionId: position.position_id ?? null,
      side: "SHORT",
      symbol: position.symbol,
      companyName: position.company_name,
      quantity: qty,
      average,
      markPrice: mark.markPrice,
      // A short's contribution to the balance sheet is a liability, not an asset.
      marketValue: shortLiability,
      unrealizedPnl,
      executablePrice,
      executablePnl,
      estimatedCloseFee: fee,
      estimatedNetClosePnl: netClose,
      realizedPnl: String(position.realized_pnl ?? "0"),
      freshness,
      marginStatus:
        position.margin_status && position.margin_status !== "HEALTHY"
          ? String(position.margin_status).replaceAll("_", " ")
          : "",
      live: mark.live,
      hasQuote: mark.hasQuote,
    });
  }

  return rows.sort((a, b) => a.symbol.localeCompare(b.symbol) || a.side.localeCompare(b.side));
}

/**
 * The summary band — every number recomputed from the LIVE rows.
 *
 * This is the fix for the frozen summary: `unrealizedPnl`, `longMarketValue`,
 * `shortLiability` and `netWorth` are derived here, not copied from the snapshot.
 * The snapshot stays authoritative for cash, collateral and realised P&L, which are
 * ledger facts no price tick can change.
 *
 * Sanity: `netWorth = cash + blocked + longValue − shortLiability − debt`, and
 * `netPnl = netWorth − startingNetWorth`. For a single long bought at ₹950 with the
 * mark at ₹960, netWorth rises by exactly the ₹1,000 the P&L row shows — because
 * both are computed from the same mark.
 */
export function accountTotalsFromRows(
  portfolio: PortfolioValuation | null,
  rows: readonly AccountPositionRow[]
): AccountTotalsView {
  const availableCash = num(portfolio?.available_cash);
  const blocked =
    num(portfolio?.order_reserved_cash) +
    num(portfolio?.short_proceeds_locked) +
    num(portfolio?.short_margin_locked);
  const debt = num(portfolio?.unfunded_settlement_debt);
  const startingNetWorth = num(
    portfolio?.starting_net_worth ?? portfolio?.initial_net_worth,
    0
  );

  let invested = 0;
  let longMarketValue = 0;
  let shortLiability = 0;
  let unrealizedLongPnl = 0;
  let unrealizedShortPnl = 0;
  let executablePnl = 0;

  for (const row of rows) {
    invested += num(row.average) * row.quantity;
    if (row.side === "LONG") {
      longMarketValue += num(row.marketValue);
      unrealizedLongPnl += num(row.unrealizedPnl);
    } else {
      shortLiability += num(row.marketValue);
      unrealizedShortPnl += num(row.unrealizedPnl);
    }
    executablePnl += num(row.estimatedNetClosePnl);
  }

  const unrealizedPnl = unrealizedLongPnl + unrealizedShortPnl;
  const netWorth = availableCash + blocked + longMarketValue - shortLiability - debt;
  const netPnl = netWorth - startingNetWorth;
  const returnPct = startingNetWorth > 0 ? (netPnl / startingNetWorth) * 100 : 0;

  return {
    availableCash,
    blocked,
    invested,
    longMarketValue,
    shortLiability,
    unrealizedPnl,
    unrealizedLongPnl,
    unrealizedShortPnl,
    realizedPnl: num(portfolio?.realized_pnl),
    executablePnl,
    netWorth,
    startingNetWorth,
    netPnl,
    returnPct,
  };
}

/** One call for a component that needs the whole account. */
export function valueAccount(
  portfolio: PortfolioValuation | null,
  quotes: ReadonlyMap<string, StockMarketItem> | null,
  options: ValueAccountOptions = {}
): AccountValuation {
  const rows = accountRows(portfolio, quotes, options);
  const totals = accountTotalsFromRows(portfolio, rows);
  // "Unpriced" means no quote arrived for the instrument, whether or not a stale
  // snapshot mark was available to fall back on. Reporting the symbol lets the UI say
  // "no quote" instead of presenting a snapshot number as if it were current.
  const unpricedSymbols = rows.filter((row) => !row.hasQuote).map((row) => row.symbol);
  return {
    rows,
    totals,
    liveRows: rows.filter((row) => row.live).length,
    unpricedSymbols: Array.from(new Set(unpricedSymbols)),
  };
}

/** Quote lookup, built once per `stocks` array so rows do not rescan it. */
export function quoteMapOf(stocks: readonly StockMarketItem[]): Map<string, StockMarketItem> {
  const map = new Map<string, StockMarketItem>();
  for (const stock of stocks) map.set(stock.symbol, stock);
  return map;
}

/**
 * The live mark for one instrument, for a component that shows a single price.
 * Returns null rather than a guess when the instrument is not in the book.
 */
export function markFor(
  quotes: ReadonlyMap<string, StockMarketItem> | null,
  symbol: string
): string | null {
  return quotes?.get(symbol)?.market_price ?? null;
}

export type { PositionRow };
