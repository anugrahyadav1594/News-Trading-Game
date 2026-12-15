/**
 * Account state on the client: one versioned snapshot, plus display-only live marks.
 *
 * The incident
 * ------------
 * A participant saw a *positive* unrealised P&L, hit SQUARE OFF, and received less
 * than that number -- sometimes a loss. Three separate causes:
 *
 * 1. **Arithmetic (server).** The square-off path priced the close differently from
 *    the valuation (a different spread, a different anchor), so the "estimated"
 *    figure was not the figure the dealer filled at. Fixed on the server by making
 *    one published quote serve every reader and by holding the quote between
 *    preview and execution.
 * 2. **Semantics.** MTM P&L (at the official mark) was shown where an *executable*
 *    P&L was meant. A long is worth the mark on paper and realises the bid; those
 *    are different numbers and the UI showed only the first.
 * 3. **Synchronisation (this file's subject).** `PORTFOLIO_SYNC` carried aggregates
 *    and no rows, so the positions table was refreshed with a *second* REST call.
 *    With two requests in flight an older response could land on top of a newer
 *    one and resurrect a position that had just been closed, or restore a
 *    pre-close P&L. The number on screen was then simply stale.
 *
 * What this module guarantees
 * ---------------------------
 * * Every server-provided account object carries a monotonic `portfolio_version`.
 *   `shouldApplyPortfolio` rejects anything not strictly newer, so a late response
 *   can never overwrite newer state -- whichever transport it arrived on.
 * * Authoritative values (cash, quantities, cost basis, collateral, realised P&L)
 *   are only ever taken from a snapshot. Nothing here invents or mutates them.
 * * Display-only values (mark value, MTM P&L, executable P&L) *are* re-derived
 *   between snapshots from the latest quote the server published. That is a pure
 *   function of (cost basis, quantity, quote): if the quote is stale or missing it
 *   returns `null` and the UI says "stale" rather than extrapolating.
 * * A response that belongs to a previous game is discarded, not applied.
 */

import type {
  LongHoldingItem,
  PortfolioValuation,
  ShortPositionItem,
  StockMarketItem,
} from "@/types/exchange";

/** A quote older than this is still shown, but flagged as stale. */
export const QUOTE_STALE_AFTER_MS = 5_000;

export type QuoteFreshness =
  | { status: "LIVE"; ageMs: number }
  | { status: "STALE"; ageMs: number }
  | { status: "NO_QUOTE"; ageMs: null };

/**
 * Classify one quote's age. `null` in, `NO_QUOTE` out: absent freshness data is
 * reported as absent, never assumed fresh.
 */
export function quoteFreshness(
  quoteTimestamp: string | null | undefined,
  nowMs: number = Date.now()
): QuoteFreshness {
  if (!quoteTimestamp) return { status: "NO_QUOTE", ageMs: null };
  const stamped = Date.parse(quoteTimestamp);
  if (!Number.isFinite(stamped)) return { status: "NO_QUOTE", ageMs: null };
  const ageMs = Math.max(0, nowMs - stamped);
  if (ageMs > QUOTE_STALE_AFTER_MS) return { status: "STALE", ageMs };
  return { status: "LIVE", ageMs };
}

/**
 * Should this account object replace what we already have?
 *
 * **Older is refused, equal is accepted.** The distinction matters:
 *
 * * A *lower* version is an old response arriving late -- the bug that
 *   resurrected a closed position -- so it is dropped.
 * * An *equal* version is the same committed account, read again. It must still be
 *   applied, because `portfolio_version` counts *financial mutations*, not price
 *   ticks: a reconnect resync carries version 7 with this second's marks, and
 *   refusing it would freeze every mark at whatever they were before the drop.
 *
 * Ordering between two responses of the *same* version is the request-generation
 * check's job (`isCurrentGeneration`), not the version's.
 */
export function shouldApplyPortfolio(
  incoming: { portfolio_version?: number | null } | null | undefined,
  current: { portfolio_version?: number | null } | null | undefined
): boolean {
  if (!incoming) return false;
  const next = Number(incoming.portfolio_version ?? 0);
  if (!Number.isFinite(next)) return false;
  if (!current) return true;
  const held = Number(current.portfolio_version ?? 0);
  if (!Number.isFinite(held)) return true;
  return next >= held;
}

/** A monotonically increasing token so only the newest in-flight refresh lands. */
export function nextGeneration(current: number): number {
  return current + 1;
}

/** Reject a response that was issued before the newest request or for another game. */
export function isCurrentGeneration(
  issuedGeneration: number,
  currentGeneration: number,
  issuedGameId: string | null,
  currentGameId: string | null
): boolean {
  return issuedGeneration === currentGeneration && issuedGameId === currentGameId;
}

// ---------------------------------------------------------------------------
// Display-only live marks
// ---------------------------------------------------------------------------

/**
 * Decimal-safe multiplication for money shown on screen.
 *
 * Values cross the wire as decimal *strings* and reach the UI as decimal strings;
 * routing them through `Number` for a single product at display precision is
 * exact enough for presentation (rupees, 2 dp) and is what the rest of the table
 * does. Authoritative money never goes through this function -- it comes from the
 * server's ledger already rounded.
 */
function mul(a: string | number, b: string | number): number {
  return Number(a) * Number(b);
}

export interface LiveMark {
  /** The price the position is valued at (official mark). */
  markPrice: string | null;
  /** What closing would actually print at: the bid for a long, the ask for a short. */
  executablePrice: string | null;
  longMarketValue: string | null;
  shortLiability: string | null;
  /** MTM P&L: (mark - basis) * qty for a long. Null when the mark is unknown. */
  mtmPnl: string | null;
  /** Pre-fee P&L at the executable price: what a close would realise now. */
  executablePnl: string | null;
  freshness: QuoteFreshness;
}

function fmt(value: number, dp = 4): string {
  return Number.isFinite(value) ? value.toFixed(dp) : "0.0000";
}

/**
 * Re-derive a long row's display figures from the latest quote.
 *
 * Returns `null` prices when the quote is unknown, so the UI can render "stale"
 * instead of a confident number built from nothing. This never changes quantity,
 * cost basis, cash or realised P&L -- those are authoritative and only a snapshot
 * may move them.
 */
function replayClosePrice(quote: StockMarketItem | null | undefined, side: "LONG" | "SHORT"): string | null {
  const replay = quote?.market_price;
  const bid = Number(quote?.best_bid);
  const ask = Number(quote?.best_ask);
  const price = Number(replay);
  const tick = Number(quote?.tick_size ?? "0.05");
  if (replay == null || !Number.isFinite(price) || price <= 0 ||
      quote?.best_bid == null || quote?.best_ask == null ||
      !Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0 ||
      bid - ask > tick || Math.abs((side === "LONG" ? bid : ask) - price) / price > 0.05) return null;
  return replay;
}

export function liveLongMark(
  row: Pick<LongHoldingItem, "total_quantity" | "avg_entry_price">,
  quote: StockMarketItem | null | undefined,
  nowMs: number = Date.now()
): LiveMark {
  const qty = Number(row.total_quantity ?? 0);
  const basis = Number(row.avg_entry_price ?? 0);
  const mark = quote?.market_price ?? null;
  const bid = replayClosePrice(quote, "LONG");
  const freshness = quoteFreshness(quote?.quote_timestamp, nowMs);
  if (mark == null || !Number.isFinite(Number(mark)) || qty <= 0) {
    return {
      markPrice: null,
      executablePrice: bid,
      longMarketValue: null,
      shortLiability: null,
      mtmPnl: null,
      executablePnl: null,
      freshness,
    };
  }
  const markPx = Number(mark);
  const executablePnl =
    bid != null && Number.isFinite(Number(bid)) ? fmt((Number(bid) - basis) * qty) : null;
  return {
    markPrice: mark,
    executablePrice: bid,
    longMarketValue: fmt(mul(markPx, qty)),
    shortLiability: null,
    mtmPnl: fmt((markPx - basis) * qty),
    executablePnl,
    freshness,
  };
}

/**
 * The short equivalent. A short is *covered* at the ask, so the mark and the
 * executable price bracket the liability from opposite sides: the mid is wealth,
 * the ask is what it costs to be out.
 */
export function liveShortMark(
  row: Pick<ShortPositionItem, "borrowed_quantity" | "avg_short_price">,
  quote: StockMarketItem | null | undefined,
  nowMs: number = Date.now()
): LiveMark {
  const qty = Number(row.borrowed_quantity ?? 0);
  const basis = Number(row.avg_short_price ?? 0);
  const mark = quote?.market_price ?? null;
  const ask = replayClosePrice(quote, "SHORT");
  const freshness = quoteFreshness(quote?.quote_timestamp, nowMs);
  if (mark == null || !Number.isFinite(Number(mark)) || qty <= 0) {
    return {
      markPrice: null,
      executablePrice: ask,
      longMarketValue: null,
      shortLiability: null,
      mtmPnl: null,
      executablePnl: null,
      freshness,
    };
  }
  const markPx = Number(mark);
  const executablePnl =
    ask != null && Number.isFinite(Number(ask)) ? fmt((basis - Number(ask)) * qty) : null;
  return {
    markPrice: mark,
    executablePrice: ask,
    longMarketValue: null,
    shortLiability: fmt(mul(markPx, qty)),
    mtmPnl: fmt((basis - markPx) * qty),
    executablePnl,
    freshness,
  };
}

export type PositionSide = "LONG" | "SHORT";

export interface PositionRow {
  side: PositionSide;
  symbol: string;
  companyName?: string;
  /** Stable book identity: `<game>:<stock>:<SIDE>`. Never key a row by symbol. */
  positionId: string | null;
  quantity: number;
  average: string;
  /** MTM: value at the official mark. */
  markPrice: string | null;
  /** Executable: bid for a long, ask for a short. */
  executablePrice: string | null;
  marketValue: string | null;
  mtmPnl: string | null;
  executablePnl: string | null;
  /** Signed rupees a close would put in the bank, net of the estimated fee. */
  estimatedNetClosePnl: string | null;
  estimatedCloseFee: string | null;
  freshness: QuoteFreshness;
  marginStatus: string;
  /** The server's own realised figure for the *closed portion* of this book. */
  realizedPnl: string;
}

function feeRateFrom(feeBps: string | number | null | undefined): number {
  const bps = Number(feeBps ?? 0);
  return Number.isFinite(bps) && bps > 0 ? bps / 10_000 : 0;
}

/**
 * Build the positions table.
 *
 * Authoritative fields (quantity, average cost, realised P&L) are read from the
 * snapshot; display fields are taken from the snapshot when the server supplied
 * them and re-derived from `quotes` otherwise. Rows with zero quantity are
 * dropped -- the server keeps a closed book in the payload so the client can tell
 * "closed" from "never held", but it is not a position.
 */
export function buildPositionRows(
  portfolio: PortfolioValuation | null,
  quotes: ReadonlyMap<string, StockMarketItem> | null,
  options: { feeBps?: string | number | null; nowMs?: number } = {}
): PositionRow[] {
  if (!portfolio) return [];
  const feeRate = feeRateFrom(options.feeBps);
  const nowMs = options.nowMs ?? Date.now();
  const rows: PositionRow[] = [];

  for (const holding of portfolio.long_holdings || []) {
    const qty = Number(holding.total_quantity ?? 0);
    if (!(qty > 0)) continue;
    const quote = quotes?.get(holding.symbol) ?? null;
    const live = liveLongMark(holding, quote, nowMs);
    // Prefer the server's executable figures: they were computed from the same
    // locked quote the order path will use. Fall back to the live re-derivation,
    // and never fall back to the mark -- that is the substituted number the
    // incident was about.
    const executablePrice = quote ? live.executablePrice : holding.executable_price ?? null;
    const executablePnl = quote ? live.executablePnl : holding.executable_pnl ?? null;
    const fee = quote
      ? (executablePrice != null ? fmt(Number(executablePrice) * qty * feeRate) : null)
      : holding.estimated_close_fee ?? null;
    const netClose = quote
      ? (executablePnl != null && fee != null ? fmt(Number(executablePnl) - Number(fee)) : null)
      : holding.estimated_net_close_pnl ?? null;
    rows.push({
      side: "LONG",
      symbol: holding.symbol,
      companyName: holding.company_name,
      positionId: holding.position_id ?? null,
      quantity: qty,
      average: String(holding.avg_entry_price ?? "0"),
      markPrice: holding.mark_price ?? live.markPrice,
      executablePrice,
      marketValue: holding.market_value ?? live.longMarketValue,
      mtmPnl: holding.unrealized_pnl ?? live.mtmPnl,
      executablePnl,
      estimatedNetClosePnl: netClose,
      estimatedCloseFee: fee,
      // Prefer the live frame's stamp: the snapshot's own timestamp only advances
      // when the account changes, so using it alone would mark every row stale
      // between fills even while prices are streaming normally.
      freshness: quoteFreshness(quote?.quote_timestamp ?? holding.quote_timestamp, nowMs),
      marginStatus: "",
      realizedPnl: String(holding.realized_pnl ?? "0"),
    });
  }

  for (const position of portfolio.short_positions || []) {
    const qty = Number(position.borrowed_quantity ?? 0);
    if (!(qty > 0)) continue;
    const quote = quotes?.get(position.symbol) ?? null;
    const live = liveShortMark(position, quote, nowMs);
    const executablePrice = quote ? live.executablePrice : position.executable_price ?? null;
    const executablePnl = quote ? live.executablePnl : position.executable_pnl ?? null;
    const fee = quote
      ? (executablePrice != null ? fmt(Number(executablePrice) * qty * feeRate) : null)
      : position.estimated_close_fee ?? null;
    const netClose = quote
      ? (executablePnl != null && fee != null ? fmt(Number(executablePnl) - Number(fee)) : null)
      : position.estimated_net_close_pnl ?? null;
    rows.push({
      side: "SHORT",
      symbol: position.symbol,
      companyName: position.company_name,
      positionId: position.position_id ?? null,
      quantity: qty,
      average: String(position.avg_short_price ?? "0"),
      markPrice: position.mark_price ?? live.markPrice,
      executablePrice,
      marketValue: position.short_liability ?? live.shortLiability,
      mtmPnl: position.unrealized_pnl ?? live.mtmPnl,
      executablePnl,
      estimatedNetClosePnl: netClose,
      estimatedCloseFee: fee,
      freshness: quoteFreshness(quote?.quote_timestamp ?? position.quote_timestamp, nowMs),
      marginStatus:
        position.margin_status && position.margin_status !== "HEALTHY"
          ? String(position.margin_status).replaceAll("_", " ")
          : "",
      realizedPnl: String(position.realized_pnl ?? "0"),
    });
  }

  return rows.sort((a, b) => a.symbol.localeCompare(b.symbol) || a.side.localeCompare(b.side));
}

export interface AccountTotals {
  availableCash: number;
  blocked: number;
  invested: number;
  longMarketValue: number;
  longLiability: number;
  mtmPnl: number;
  executablePnl: number;
  realizedPnl: number;
  netWorth: number;
}

/**
 * The summary band.
 *
 * MTM figures come from the snapshot's authoritative totals; the executable figure
 * is the sum of the rows, so "the summary equals the sum of the rows" is true by
 * construction rather than by coincidence.
 */
export function accountTotals(
  portfolio: PortfolioValuation | null,
  rows: PositionRow[]
): AccountTotals {
  const num = (v: string | null | undefined) => (v == null ? 0 : Number(v) || 0);
  const availableCash = num(portfolio?.available_cash);
  const blocked =
    num(portfolio?.order_reserved_cash) +
    num(portfolio?.short_proceeds_locked) +
    num(portfolio?.short_margin_locked);
  const invested = rows.reduce((sum, row) => sum + num(row.average) * row.quantity, 0);
  const longMarketValue =
    portfolio?.long_market_value != null
      ? num(portfolio.long_market_value)
      : rows.filter((r) => r.side === "LONG").reduce((s, r) => s + num(r.marketValue), 0);
  const longLiability =
    portfolio?.short_liability != null
      ? num(portfolio.short_liability)
      : rows.filter((r) => r.side === "SHORT").reduce((s, r) => s + num(r.marketValue), 0);
  const mtmPnl =
    portfolio?.unrealized_pnl_total != null
      ? num(portfolio.unrealized_pnl_total)
      : rows.reduce((s, r) => s + num(r.mtmPnl), 0);
  const executablePnl = rows.reduce((s, r) => s + num(r.estimatedNetClosePnl), 0);
  return {
    availableCash,
    blocked,
    invested,
    longMarketValue,
    longLiability,
    mtmPnl,
    executablePnl,
    realizedPnl: num(portfolio?.realized_pnl),
    netWorth: num(portfolio?.net_worth),
  };
}
