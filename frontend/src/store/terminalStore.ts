import { create } from "zustand";
import { clockOffset } from "@/lib/candles";
import {
  EMPTY_DATASET,
  bufferCandle,
  commitDataset,
  firstSequenceGap,
  mergeCandles,
  normalizeSeries,
  reportChartSync,
  reportStaleResponse,
  type CandleDataset,
  type CandleWindowId,
} from "@/lib/chartDataset";
import { exchangeApi, normalizeClock, normalizePortfolio, normalizeStock } from "@/lib/api";
import {
  isCurrentGeneration,
  nextGeneration,
  shouldApplyPortfolio,
  type QuoteFreshness,
} from "@/lib/accountSync";
import type {
  CandleWindow,
  CandleBar,
  ClockInfo,
  GameSummary,
  OrderBookDepth,
  OrderIntent,
  OrderRecord,
  PortfolioValuation,
  StockMarketItem,
  TradeRecord,
} from "@/types/exchange";

/**
 * The participant application's screens.
 *
 * `STOCK_DETAIL` is a DESKTOP-ONLY destination — the Stock Profile. It is in the desktop
 * navigation and rendered by the terminal page, and it is deliberately absent from
 * `MobileTabBar`'s four tabs, because the phone layout has its own instrument surface
 * (`MobileTradeView`) and this task's hard constraint is that mobile does not change.
 *
 * The phone and the desktop therefore do not share a tab count; they share the STATE
 * (`selectedSymbol`). `MobileTabBar` maps its own `MOBILE_NAV_ITEMS`, so adding this
 * destination cannot alter the mobile rail.
 */
export type PlayerTab = "LOBBY" | "TERMINAL" | "STOCK_DETAIL" | "PORTFOLIO" | "HISTORY";

export interface ToastNotice {
  id: string;
  tone: "success" | "warning" | "error" | "info";
  title: string;
  detail?: string;
}

export interface AccountFreshness {
  /** `portfolio_version` of the snapshot currently on screen. */
  portfolioVersion: number;
  /** When the server computed it. */
  serverTimestamp: string | null;
  /** When this browser applied it. */
  appliedAt: number | null;
  /** Which transport delivered it. */
  source: "REST" | "SOCKET" | null;
  /** Freshness of the newest market frame relative to the applied snapshot. */
  quotes: QuoteFreshness;
}

const INITIAL_FRESHNESS: AccountFreshness = {
  portfolioVersion: 0,
  serverTimestamp: null,
  appliedAt: null,
  source: null,
  quotes: { status: "NO_QUOTE", ageMs: null },
};

interface TicketDraft {
  intent: OrderIntent;
  limitPrice: string;
  quantity: string;
}

interface TerminalState {
  games: GameSummary[];
  activeGameId: string | null;
  activeGame: GameSummary | null;
  clock: ClockInfo | null;
  activeTab: PlayerTab;

  stocks: StockMarketItem[];
  selectedSymbol: string;
  orderBook: OrderBookDepth | null;
  candleWindow: CandleWindow;
  /**
   * THE chart dataset, and the only source of candles.
   *
   * It carries the identity of what it contains — game, symbol, window, request
   * generation — because a candle array with no identity is what let one
   * instrument's history be rendered under another instrument's name. Read it
   * through `selectChartDataset()` / `renderableCandles()`; never merge into it.
   *
   * `candles` below is retained ONLY as a compatibility mirror for existing call
   * sites and tests. It is never the source of truth and is never written except
   * in lock-step with this object.
   */
  chartDataset: CandleDataset;
  /** @deprecated mirror of `chartDataset.candles`; read `chartDataset`. */
  candles: CandleBar[];
  /** Authoritative candle clock metadata from the server. */
  candleMeta: { intervalSec: number; updateSec: number; marketElapsedSec: number };
  /** Server wall-clock offset so the countdown never drifts on the client. */
  serverOffsetMs: number;
  portfolio: PortfolioValuation | null;
  /**
   * How fresh the account snapshot is, in wall-clock terms. `snapshotAt` is when
   * this browser applied the server's snapshot; `quoteFreshness` describes the
   * newest market frame. Display-only: neither is ever sent back to the server.
   */
  accountFreshness: AccountFreshness;
  orders: OrderRecord[];
  trades: TradeRecord[];

  wsStatus: "DISCONNECTED" | "CONNECTING" | "LIVE";
  toasts: ToastNotice[];
  ticketDraft: TicketDraft;
  /**
   * True while a confirmation modal (SQUARE OFF) owns the keyboard. Global trading
   * shortcuts stand down so a stray F1/F2 cannot fire behind a dialog.
   */
  squareOffDialogOpen: boolean;
  /**
   * True while the central keyboard order overlay is on screen. The corner
   * launcher hides itself and the terminal stops treating the panel as the
   * primary order entry, so there is exactly one order surface at a time.
   */
  orderOverlayOpen: boolean;
  setOrderOverlayOpen: (open: boolean) => void;
  setSquareOffDialogOpen: (open: boolean) => void;

  setActiveTab: (tab: PlayerTab) => void;
  resyncFromServer: () => Promise<void>;
  pushToast: (notice: Omit<ToastNotice, "id">) => void;
  dismissToast: (id: string) => void;
  setTicketFromBook: (price: string, intent?: OrderIntent, qty?: number) => void;
  setSelectedSymbol: (symbol: string) => Promise<void>;
  setCandleWindow: (window: CandleWindow) => Promise<void>;

  loadGamesAndSelectDefault: () => Promise<void>;
  selectGame: (gameId: string, autoJoinPlayer?: boolean) => Promise<void>;
  joinActiveGame: () => Promise<void>;
  refreshAllData: () => Promise<void>;
  refreshPrivateData: () => Promise<void>;
  /** Apply one complete account snapshot (REST or socket) behind a version check. */
  applyPortfolioSnapshot: (snapshot: PortfolioValuation, source: "REST" | "SOCKET") => boolean;
  /** Re-stamp quote freshness after a market frame (no state is mutated). */
  markQuotesFresh: (atIso: string | null) => void;
  /**
   * Load a symbol's chart dataset.
   *
   *   `"select"`  — an explicit instrument change: invalidate immediately, clear the
   *                 series and the order book, show loading.
   *   `"window"`  — the participant changed the visible window for the current
   *                 symbol: same invalidation, keeping the instrument.
   *   `"refresh"` — re-read after a trade/cancel/order; the installed series stays on
   *                 screen and is only replaced by a response that still matches the
   *                 active generation.
   */
  refreshSymbolData: (symbol?: string, mode?: ChartLoadMode) => Promise<void>;
  /** Authoritative chart resync: request a fresh snapshot for the active symbol. */
  resyncChartDataset: (reason: string) => Promise<void>;

  connectStream: (gameId: string) => void;
  disconnectStream: () => void;
}

import {
  reconcileAfterReconnect,
  reconnectNotice,
  type ReconcileReport,
} from "@/lib/orderFeedback";

let wsInstance: WebSocket | null = null;
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let currentStreamGameId: string | null = null;
/** Bumped whenever the whole candle dataset is replaced instead of merged. */
let candleEpoch = 0;

/** Stable keys for every open book, so a reconnect can be compared set-wise. */
function positionKeys(portfolio: { long_holdings?: { symbol: string; position_id?: string | null }[]; short_positions?: { symbol: string; position_id?: string | null }[] } | null): string[] {
  if (!portfolio) return [];
  const keys: string[] = [];
  for (const holding of portfolio.long_holdings || []) {
    keys.push(holding.position_id || `LONG-${holding.symbol}`);
  }
  for (const short of portfolio.short_positions || []) {
    keys.push(short.position_id || `SHORT-${short.symbol}`);
  }
  return keys.sort();
}

/**
 * Frame coalescing.
 *
 * The backend publishes one tick per second carrying the clock, all five quotes
 * and five candles. Applying each frame with its own `set()` produced a burst of
 * store notifications and React renders per tick. Incoming market frames are
 * therefore buffered and flushed once per animation frame, and the latest value
 * of each kind wins (a newer tick supersedes an older one).
 */
type PendingStream = {
  clock: Record<string, unknown> | null;
  market: { stocks: Array<Record<string, unknown>>; meta: Record<string, unknown> } | null;
  /**
   * Which instrument the candle batch belongs to. Without it a flush scheduled
   * before a switch could land its old-symbol candles in the new dataset: the
   * epoch check alone compared numbers, never identity.
   */
  candleSymbol: string | null;
  /**
   * Keyed by candle `time`: one frame can carry several distinct records (a
   * catch-up burst after a stall or a reconnect), so a single slot would keep only
   * the last one and silently drop the rest. Repeated updates of the same candle
   * still coalesce, because they share a timestamp.
   */
  candles: Map<number, CandleBar>;
  candleEpoch: number;
  book: Record<string, unknown> | null;
};
const emptyPendingStream = (): PendingStream => ({
  clock: null, market: null, candles: new Map(), candleEpoch, book: null,
  candleSymbol: null,
});
let pendingStream: PendingStream = emptyPendingStream();
let flushHandle: number | null = null;
let privateRefreshHandle: ReturnType<typeof setTimeout> | null = null;
let privateRefreshAt = 0;

/**
 * In-flight refresh identity.
 *
 * Every private read is tagged with a generation number and the game it was issued
 * for. A response is applied only if both still match, so:
 *
 * * an older `refreshPrivateData` finishing after a newer one cannot install its
 *   stale account;
 * * a response issued before a game switch cannot land in the new game's store.
 *
 * The version check inside ``applyPortfolioSnapshot`` is the second line of
 * defence: even with matching tokens, an older `portfolio_version` is refused.
 */
let refreshGeneration = 0;
let refreshGameId: string | null = null;

/**
 * Chart load identity.
 *
 * `chartGeneration` is bumped on EVERY selection change, window change, game change
 * and symbol switch -- synchronously, before any request is issued. A response is
 * applied only if all four of its identity fields still match. That fourth field is
 * the one a symbol comparison could never provide: RELIANCE -> TCS -> RELIANCE gives
 * two requests carrying the SAME symbol, and only the newer generation may win.
 */
let chartGeneration = 0;
/** The instrument whose history is currently being fetched, if any. */
let chartLoadingSymbol: string | null = null;
/** Aborts the in-flight chart fetch. An optimisation; generation validation is the guarantee. */
let chartAbort: AbortController | null = null;
/**
 * Live candle frames that arrived while their symbol's history was loading.
 *
 * The new instrument's forming candle used to be merged straight into whatever
 * array was on screen -- the previous instrument's history. Now a frame for a symbol
 * whose dataset is not ready is held here and replayed when that exact symbol's
 * history is installed. Outermost key is always `gameId:symbol`, so a frame can
 * never be replayed into another instrument's series.
 */
const pendingCandlesBySymbol = new Map<string, Map<number, CandleBar>>();

export type ChartLoadMode = "select" | "window" | "refresh";

function candleBufferKey(gameId: string | null, symbol: string): string {
  return `${gameId ?? "-"}:${symbol}`;
}

function bufferKeyFor(dataset: CandleDataset): string {
  return candleBufferKey(dataset.gameId, dataset.symbol ?? "");
}

/** Throw away every buffered frame (game change, resync, or a stale-symbol purge). */
function clearPendingCandleBuffers(reason: string): void {
  if (pendingCandlesBySymbol.size === 0) return;
  if (process.env.NODE_ENV !== "production") {
    // eslint-disable-next-line no-console
    console.debug(`[CHART_SYNC] purged buffered candle frames (${reason})`);
  }
  pendingCandlesBySymbol.clear();
}

/** Cancel the in-flight chart request, if any. */
function abortChartRequest(): void {
  if (chartAbort) {
    chartAbort.abort();
    chartAbort = null;
  }
}

const QUOTE_FIELDS = [
  "market_price",
  "last_traded_price",
  "official_mtm_price",
  "fundamental_ref_price",
  "candle_open",
  "candle_formation_sec",
  "candle_sequence_no",
  "best_bid",
  "best_ask",
  "has_trades",
  "shortable",
  "change_pct_from_open",
] as const satisfies readonly (keyof StockMarketItem)[];

function stockQuotesEqual(a: StockMarketItem, b: StockMarketItem): boolean {
  for (const field of QUOTE_FIELDS) {
    if (a[field] !== b[field]) return false;
  }
  return true;
}

function scheduleFlush(flush: () => void) {
  if (flushHandle !== null) return;
  const run = () => {
    flushHandle = null;
    flush();
  };
  flushHandle =
    typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
      ? window.requestAnimationFrame(run)
      : (setTimeout(run, 16) as unknown as number);
}

/**
 * Development-only diagnostic for the streamed candle buffer.
 *
 * A catch-up burst must survive the frame coalescing intact, so each flush is
 * measured: how many distinct timestamps arrived, how many were already in the
 * series, how many landed, and how the series grew. A batch that reports fewer
 * written rows than distinct timestamps means records are still being lost; a
 * `seq_gaps` count above zero means the authoritative ordinals skipped a candle,
 * which would be a server-side gap rather than a buffer problem.
 */
function reportCandleBatch(batch: CandleBar[], merged: CandleBar[], previous: CandleBar[]) {
  const before = new Map(previous.map((item) => [item.time, item]));
  const written = new Map(merged.map((item) => [item.time, item]));
  let coalesced = 0;
  let missing = 0;
  let downgrades = 0;
  for (const candle of batch) {
    const had = before.get(candle.time);
    if (had) coalesced += 1;
    const stored = written.get(candle.time);
    if (!stored) {
      missing += 1;
      continue;
    }
    if (had?.is_final === true && stored.is_final !== true) downgrades += 1;
  }
  let seqGaps = 0;
  const ordered = [...batch].sort((a, b) => a.time - b.time);
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1].sequence_no;
    const next = ordered[i].sequence_no;
    if (prev != null && next != null && next - prev !== 1) seqGaps += 1;
  }
  if (batch.length > 1 || missing > 0 || downgrades > 0) {
    // eslint-disable-next-line no-console
    console.debug(
      `[candles] flush: distinct=${batch.length} coalesced=${coalesced} ` +
        `new=${batch.length - coalesced} series=${previous.length}->${merged.length} ` +
        `missing=${missing} downgrades=${downgrades} seq_gaps=${seqGaps}`
    );
  }
}

function cancelFlush() {
  if (flushHandle === null) return;
  if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(flushHandle);
  } else {
    clearTimeout(flushHandle as unknown as ReturnType<typeof setTimeout>);
  }
  flushHandle = null;
}

/**
 * One store write and one render per animation frame, however many frames the
 * socket delivered in that frame: the clock supersedes itself, quotes supersede
 * themselves, and every distinct candle record of the frame is merged in one pass.
 */
function flushPendingStream() {
  const pending = pendingStream;
  if (!pending.clock && !pending.market && !pending.candles.size && !pending.book) return;
  const batch = Array.from(pending.candles.values());
  pendingStream = emptyPendingStream();

  const state = useTerminalStore.getState();
  const patch: Partial<TerminalState> = {};
  // Two independent checks, and both are needed:
  //
  //   * the epoch rejects a batch buffered before a dataset replacement;
  //   * the symbol rejects a batch that belongs to a different instrument than the
  //     one on screen. A 100 ms frame flush can straddle a switch, and the epoch
  //     alone did not catch it because it compared numbers rather than identity.
  const epochOk = pending.candleEpoch === candleEpoch;
  const symbolOk =
    pending.candleSymbol === null || pending.candleSymbol === state.selectedSymbol;
  const dataset = state.chartDataset;
  // Frames may only be merged into a series that is loaded AND belongs to what is on
  // screen. Before a switch's history arrives, the new instrument's frames go to its
  // buffer instead of being appended to the old instrument's candles.
  const datasetReady =
    dataset.status === "READY" &&
    dataset.symbol === state.selectedSymbol &&
    dataset.gameId === state.activeGameId &&
    dataset.window === state.candleWindow;

  if (pending.market) {
    const offset = clockOffset(
      typeof pending.market.meta.server_time === "string"
        ? (pending.market.meta.server_time as string)
        : undefined
    );
    const incoming = new Map<string, StockMarketItem>();
    for (const rawSt of pending.market.stocks) {
      const norm = normalizeStock(rawSt);
      incoming.set(norm.symbol, norm);
    }
    patch.serverOffsetMs = offset || state.serverOffsetMs;
    patch.candleMeta = {
      intervalSec: Number(pending.market.meta.candle_interval_sec ?? state.candleMeta.intervalSec),
      updateSec: Number(pending.market.meta.candle_update_sec ?? state.candleMeta.updateSec),
      marketElapsedSec: Number(
        pending.market.meta.market_elapsed_sec ?? state.candleMeta.marketElapsedSec
      ),
    };
    // Only instruments whose published quote actually moved get a new object.
    // Preserving the identity of unchanged rows is what lets the watchlist and the
    // side panels skip a render on a tick that touched one symbol.
    patch.stocks = state.stocks.map((existing) => {
      const updated = incoming.get(existing.symbol);
      if (!updated) return existing;
      const merged = { ...updated, exposure_profile: existing.exposure_profile };
      return stockQuotesEqual(existing, merged) ? existing : merged;
    });
  }

  if (pending.clock) {
    const game = state.activeGame;
    const offset = clockOffset(
      typeof pending.clock.server_ts === "string" ? (pending.clock.server_ts as string) : undefined
    );
    const nextClock = normalizeClock(
      pending.clock,
      game?.trading_duration_sec ?? 2700,
      game?.settlement_duration_sec ?? 300
    );
    patch.clock = nextClock;
    if (offset) patch.serverOffsetMs = offset;
    if (game) patch.activeGame = { ...game, status: nextClock.status, clock: nextClock };
    if (state.clock?.status && state.clock.status !== nextClock.status) {
      // A phase transition is rare and needs the full snapshot.
      setTimeout(() => useTerminalStore.getState().refreshAllData(), 0);
    }
  }

  if (pending.book) {
    const book = pending.book;
    patch.orderBook = {
      stock_id: String(book.stock_id ?? ""),
      symbol: String(book.symbol),
      bids: (book.bids as OrderBookDepth["bids"]) || [],
      asks: (book.asks as OrderBookDepth["asks"]) || [],
      best_bid: book.best_bid != null ? String(book.best_bid) : null,
      best_ask: book.best_ask != null ? String(book.best_ask) : null,
      spread: book.spread != null ? String(book.spread) : null,
    };
  }

  if (batch.length) {
    const symbol = pending.candleSymbol;
    if (!epochOk || !symbolOk || symbol === null) {
      // Buffered against a series that has since been replaced, or for an
      // instrument that is no longer selected. Dropped, not "merged hopefully".
      if (process.env.NODE_ENV !== "production") {
        // eslint-disable-next-line no-console
        console.debug(
          `[CHART_SYNC] dropped ${batch.length} candle frame(s) symbol=${symbol ?? "-"} ` +
            `epoch_ok=${epochOk} symbol_ok=${symbolOk}`
        );
      }
    } else if (datasetReady) {
      // Every record buffered for this frame lands in the same write: sorted by
      // timestamp, one row per candle, and a completed candle is never reopened by a
      // provisional tick that arrived late.
      const merged = mergeCandles(dataset.candles, batch);
      const next = commitDataset(
        dataset,
        {
          gameId: dataset.gameId,
          symbol: dataset.symbol,
          window: dataset.window,
          generation: dataset.generation,
          candles: merged,
        },
        { sequenceGap: dataset.sequenceGap }
      );
      patch.chartDataset = next;
      patch.candles = next.candles;
      // Statically dead in a production bundle: the diagnostic never runs there.
      if (process.env.NODE_ENV !== "production") {
        reportCandleBatch(batch, next.candles, dataset.candles);
      }
    } else {
      // The instrument's history is still loading (or failed): hold its live frames
      // so they can be replayed on install. They belong to `dataset.symbol`'s buffer
      // only if that is the symbol on screen; otherwise they are the old
      // instrument's and are discarded.
      if (symbol === state.selectedSymbol) {
        const key = candleBufferKey(state.activeGameId, symbol);
        let buffer = pendingCandlesBySymbol.get(key);
        if (!buffer) {
          buffer = new Map<number, CandleBar>();
          pendingCandlesBySymbol.set(key, buffer);
        }
        for (const candle of batch) bufferCandle(buffer, candle);
        if (process.env.NODE_ENV !== "production") {
          // eslint-disable-next-line no-console
          console.debug(
            `[CHART_SYNC] buffered ${batch.length} frame(s) for ${symbol} ` +
              `while loading (buffer=${buffer.size})`
          );
        }
      }
    }
  }

  useTerminalStore.setState(patch);
}

/**
 * Trade/portfolio notifications arrive in bursts (a fill emits three frames).
 * They are debounced into a single REST refresh so a busy book cannot trigger a
 * request storm; the delay is short enough to stay visually immediate.
 */
function schedulePrivateRefresh(refresh: () => void, maxDelayMs = 120) {
  const now = Date.now();
  if (privateRefreshHandle !== null) return;
  const wait = Math.max(0, Math.min(maxDelayMs, privateRefreshAt + maxDelayMs - now));
  privateRefreshAt = now + wait;
  privateRefreshHandle = setTimeout(() => {
    privateRefreshHandle = null;
    refresh();
  }, wait);
}

export const useTerminalStore = create<TerminalState>((set, get) => ({
  games: [],
  activeGameId: null,
  activeGame: null,
  clock: null,
  activeTab: "TERMINAL",

  stocks: [],
  selectedSymbol: "RELIANCE",
  orderBook: null,
  candleWindow: "candles",
  chartDataset: EMPTY_DATASET,
  candles: [],
  candleMeta: { intervalSec: 10, updateSec: 2, marketElapsedSec: 0 },
  serverOffsetMs: 0,
  portfolio: null,
  accountFreshness: INITIAL_FRESHNESS,
  orders: [],
  trades: [],

  wsStatus: "DISCONNECTED",
  toasts: [],
  ticketDraft: {
    intent: "BUY_LONG",
    limitPrice: "1000.00",
    quantity: "10",
  },
  squareOffDialogOpen: false,
  orderOverlayOpen: false,
  setOrderOverlayOpen: (open) => set({ orderOverlayOpen: open }),
  setSquareOffDialogOpen: (open) => set({ squareOffDialogOpen: open }),

  setActiveTab: (tab) => set({ activeTab: tab }),

  pushToast: (notice) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((s) => ({ toasts: [{ ...notice, id }, ...s.toasts].slice(0, 5) }));
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, 5500);
  },

  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  setTicketFromBook: (price, intent, qty) =>
    set((s) => ({
      ticketDraft: {
        intent: intent || s.ticketDraft.intent,
        limitPrice: Number(price).toFixed(2),
        quantity: qty ? String(qty) : s.ticketDraft.quantity,
      },
    })),

  setSelectedSymbol: async (symbol) => {
    const stock = get().stocks.find((st) => st.symbol === symbol);
    const defaultPx =
      stock?.last_traded_price || stock?.market_price || stock?.official_mtm_price ||
      stock?.opening_price || "1000.00";

    // -- invalidate FIRST, synchronously ----------------------------------
    //
    // Everything below happens before a single await, so there is no window in
    // which the new symbol's name is on screen above the old symbol's candles.
    //
    //   1. a new generation, so any request already in flight (including one for
    //      this same symbol, issued by an earlier selection) can no longer install;
    //   2. the epoch bump + flush cancellation, so a buffered WebSocket batch for
    //      the old instrument cannot land after the switch;
    //   3. the old instrument's frames dropped, not carried over;
    //   4. the dataset emptied and marked LOADING for the new instrument;
    //   5. the order book cleared, so a stale depth ladder cannot be read as the
    //      new instrument's.
    const sameSymbol = get().selectedSymbol === symbol;
    chartGeneration += 1;
    const generation = chartGeneration;
    chartLoadingSymbol = symbol;
    abortChartRequest();
    candleEpoch += 1;
    cancelFlush();
    pendingStream = emptyPendingStream();
    if (!sameSymbol) clearPendingCandleBuffers(`symbol switch -> ${symbol}`);

    set((s) => ({
      selectedSymbol: symbol,
      ticketDraft: { ...s.ticketDraft, limitPrice: Number(defaultPx).toFixed(2) },
      chartDataset: {
        ...EMPTY_DATASET,
        gameId: s.activeGameId,
        symbol,
        window: s.candleWindow,
        generation,
        status: "LOADING",
      },
      // The compatibility mirror is cleared in the same write: nothing may render
      // the previous instrument's history while the new one loads.
      candles: [],
      orderBook: null,
    }));

    await get().refreshSymbolData(symbol, "select");
  },

  setCandleWindow: async (window) => {
    const { activeGameId, selectedSymbol, candleWindow } = get();
    if (window === candleWindow) return;
    // A different window over the same instrument is a different series, so it gets
    // the same treatment: new generation, epoch bumped, buffered batch cancelled,
    // series emptied. The instrument stays selected.
    chartGeneration += 1;
    const generation = chartGeneration;
    chartLoadingSymbol = selectedSymbol;
    abortChartRequest();
    candleEpoch += 1;
    cancelFlush();
    pendingStream = emptyPendingStream();
    set((s) => ({
      candleWindow: window,
      chartDataset: {
        ...EMPTY_DATASET,
        gameId: activeGameId,
        symbol: selectedSymbol,
        window,
        generation,
        status: "LOADING",
      },
      candles: [],
    }));
    if (!activeGameId) return;
    await get().refreshSymbolData(selectedSymbol, "window");
  },

  resyncFromServer: async () => {
    const { activeGameId, selectedSymbol } = get();
    if (!activeGameId) return;
    // What the player was looking at *before* the authoritative snapshot lands.
    // A reconnect must never leave a stale optimistic row behind, so the snapshot
    // replaces what we have; the difference is reported rather than hidden.
    const before = positionKeys(get().portfolio);
    // The resync is a *chart* request too: it must win against anything already in
    // flight, and a slower pre-reconnect response must not land after it.
    chartGeneration += 1;
    const generation = chartGeneration;
    abortChartRequest();
    try {
      const state = await exchangeApi.getFullState(activeGameId);
      // A game switch or a newer selection during the full-state read invalidates it.
      if (
        get().activeGameId !== activeGameId ||
        generation !== chartGeneration
      ) {
        reportStaleResponse({
          reason: "full-state resync superseded",
          requestedSymbol: selectedSymbol,
          requestedGameId: activeGameId,
          requestedWindow: get().candleWindow,
          requestedGeneration: generation,
          activeSymbol: get().selectedSymbol,
          activeGameId: get().activeGameId,
          activeWindow: get().candleWindow,
          activeGeneration: chartGeneration,
        });
        return;
      }
      const symExists = state.stocks.some((s) => s.symbol === selectedSymbol);
      const sym = symExists ? selectedSymbol : state.stocks[0]?.symbol || selectedSymbol;
      // Only the *active* symbol's series is installed, and only if the snapshot
      // actually carries it. The payload includes every instrument; adopting another
      // symbol's series is the exact defect this module exists to prevent.
      const snapshot = state.candlesBySymbol[sym];
      // A symbol change during the resync is a new selection with its own request.
      const symbolChanged = sym !== get().selectedSymbol;
      candleEpoch += 1;
      clearPendingCandleBuffers("full-state resync");
      if (snapshot && !symbolChanged) {
        const normalized = normalizeSeries(snapshot);
        const gap = firstSequenceGap(normalized);
        const next = commitDataset(
          get().chartDataset,
          {
            gameId: activeGameId,
            symbol: sym,
            window: get().candleWindow,
            generation,
            candles: normalized,
          },
          { sequenceGap: gap !== null }
        );
        set((s) => ({
          serverOffsetMs: clockOffset(state.server_time),
          candleMeta: {
            intervalSec: state.candle_interval_sec,
            updateSec: state.candle_update_sec,
            marketElapsedSec: state.market_elapsed_sec,
          },
          stocks: state.stocks,
          chartDataset: next,
          candles: next.candles,
        }));
        reportChartSync({
          symbol: sym,
          generation,
          gameId: activeGameId,
          window: get().candleWindow,
          historical: normalized.length,
          buffered: 0,
          dataset: next,
          reason: "full-state resync",
        });
      } else {
        set((s) => ({
          serverOffsetMs: clockOffset(state.server_time),
          candleMeta: {
            intervalSec: state.candle_interval_sec,
            updateSec: state.candle_update_sec,
            marketElapsedSec: state.market_elapsed_sec,
          },
          stocks: state.stocks,
        }));
        // No usable series for the active symbol: load it the normal way rather than
        // keeping whatever the previous connection had shown.
        await get().refreshSymbolData(sym, "select");
      }
      await get().refreshPrivateData();
      const report: ReconcileReport = reconcileAfterReconnect({
        orders: get().orders.map((o) => ({
          id: o.order_id,
          status: o.status,
          symbol: o.symbol,
        })),
        positionKeys: positionKeys(get().portfolio),
        previousPositionKeys: before,
      });
      const notice = reconnectNotice(report);
      if (notice) get().pushToast(notice);
    } catch {
      // ignore — the socket reconnect handler retries
    }
  },

  loadGamesAndSelectDefault: async () => {
    const res = await exchangeApi.listGames();
    set({ games: res.games });
    if (res.games.length === 0) return;

    const currentId = get().activeGameId;
    const preferred =
      res.games.find((g) => g.game_id === currentId) ||
      res.games.find((g) => g.code === "MTT-ROUND1") ||
      res.games.find((g) => g.status === "MAIN_TRADING") ||
      res.games[0];

    await get().selectGame(preferred.game_id, true);
  },

  selectGame: async (gameId, autoJoinPlayer = true) => {
    get().disconnectStream();
    const gameDetail = await exchangeApi.getGame(gameId);

    let defaultTab: PlayerTab = get().activeTab;
    if (gameDetail.status === "LOBBY" || gameDetail.status === "CONFIGURED") {
      defaultTab = "LOBBY";
    } else if (gameDetail.status === "COMPLETED") {
      defaultTab = "PORTFOLIO";
    } else if (defaultTab === "LOBBY") {
      defaultTab = "TERMINAL";
    }

    // Switching games discards everything the previous game's account asserted.
    // The generation bump makes every in-flight private read for the old game a
    // no-op when it lands, and clearing the snapshot means the new game cannot
    // inherit a version number (and therefore cannot refuse its own first frame).
    refreshGeneration = nextGeneration(refreshGeneration);
    refreshGameId = gameId;
    // A game switch invalidates every chart request from the previous game: a
    // late response for the old game could otherwise install a series whose
    // instruments (and sequence numbering) belong to a different tournament. The
    // dataset is emptied and the pending buffers dropped, so the new game's chart
    // starts from a clean loading state.
    chartGeneration += 1;
    abortChartRequest();
    chartLoadingSymbol = null;
    candleEpoch += 1;
    cancelFlush();
    pendingStream = emptyPendingStream();
    clearPendingCandleBuffers(`game switch -> ${gameId}`);
    set({
      activeGameId: gameId,
      activeGame: gameDetail,
      clock: gameDetail.clock,
      activeTab: defaultTab,
      portfolio: null,
      orders: [],
      trades: [],
      accountFreshness: INITIAL_FRESHNESS,
      chartDataset: {
        ...EMPTY_DATASET,
        gameId,
        symbol: get().selectedSymbol,
        window: get().candleWindow,
        generation: chartGeneration,
        status: "LOADING",
      },
      candles: [],
      orderBook: null,
    });

    const rawToken = typeof window !== "undefined" ? window.localStorage.getItem("mtt_access_token") : null;
    if (autoJoinPlayer && rawToken && !gameDetail.joined) {
      try {
        await exchangeApi.joinGame(gameId);
        const updatedGame = await exchangeApi.getGame(gameId);
        set({ activeGame: updatedGame, clock: updatedGame.clock });
      } catch {
        // Admin accounts cannot join as players
      }
    }

    await get().refreshAllData();
    get().connectStream(gameId);
  },

  joinActiveGame: async () => {
    const { activeGameId } = get();
    if (!activeGameId) return;
    const res = await exchangeApi.joinGame(activeGameId);
    const updatedGame = await exchangeApi.getGame(activeGameId);
    set({
      activeGame: updatedGame,
      clock: updatedGame.clock,
    });
    // A fresh seat is version 1 of its account; go through the same gate as every
    // other snapshot so there is exactly one way portfolio state is written.
    get().applyPortfolioSnapshot(res.portfolio, "REST");
    get().pushToast({
      tone: "success",
      title: `Simulated exchange account ready (${updatedGame.tournament_code || "MTT"})`,
      detail: "₹5,00,000 simulated cash credited. Starting share holdings are zero unless game configuration specifies otherwise.",
    });
    await get().refreshAllData();
  },

  refreshSymbolData: async (symbolOverride, mode = "refresh") => {
    const { activeGameId, candleWindow, selectedSymbol } = get();
    const sym = symbolOverride || selectedSymbol;
    if (!activeGameId || !sym) return;

    // ------------------------------------------------------------------ request
    //
    // The request's identity is captured NOW and validated on completion. A
    // `"refresh"` keeps the generation it was issued under (it must not invalidate
    // the series on screen); a `"select"`/`"window"` already bumped the generation
    // in the action that started it.
    if (mode !== "refresh") {
      // The action bumped chartGeneration; make sure a loader invoked directly still
      // has a generation of its own.
      if (chartLoadingSymbol !== sym || get().chartDataset.generation !== chartGeneration) {
        chartGeneration += 1;
      }
    }
    const generation = chartGeneration;
    const request = {
      gameId: activeGameId,
      symbol: sym,
      window: candleWindow as CandleWindowId,
      generation,
    };
    const abort = new AbortController();
    chartAbort = abort;
    chartLoadingSymbol = sym;

    const isStale = (reason: string): boolean => {
      const current = get();
      const stale =
        request.generation !== chartGeneration ||
        request.symbol !== current.selectedSymbol ||
        request.gameId !== current.activeGameId ||
        request.window !== current.candleWindow;
      if (stale) {
        reportStaleResponse({
          reason,
          requestedSymbol: request.symbol,
          requestedGameId: request.gameId,
          requestedWindow: request.window,
          requestedGeneration: request.generation,
          activeSymbol: current.selectedSymbol,
          activeGameId: current.activeGameId,
          activeWindow: current.candleWindow,
          activeGeneration: chartGeneration,
        });
      }
      return stale;
    };

    try {
      const [detRes, candleRes] = await Promise.all([
        exchangeApi.getStockDetailAndBook(request.gameId, request.symbol, abort.signal),
        exchangeApi.getCandles(request.gameId, request.symbol, request.window as CandleWindow, abort.signal),
      ]);

      // A response is applied only if the selection it was issued for is still the
      // active one. Cancellation is not relied upon: an aborted fetch may still
      // resolve, and a server that ignores the abort will answer anyway.
      if (isStale("symbol/game/window/generation changed while loading")) return;
      // Defence in depth: the response must be about the instrument it was asked for.
      if (candleRes.symbol !== request.symbol) {
        isStale("response symbol did not match the request");
        return;
      }

      // -- install the historical snapshot, then replay the buffered live frames --
      const key = candleBufferKey(request.gameId, request.symbol);
      const buffered = pendingCandlesBySymbol.get(key);
      const bufferedFrames = buffered ? Array.from(buffered.values()) : [];

      const snapshot = normalizeSeries(candleRes.candles);
      // The history is authoritative. Buffered frames are replayed through the same
      // rules, so a frame older than a record the snapshot already has cannot
      // regress it (finality monotonicity), and a genuinely newer formation is
      // applied. The result is sorted and unique by timestamp either way.
      const merged = bufferedFrames.length ? mergeCandles(snapshot, bufferedFrames) : snapshot;
      const gap = firstSequenceGap(merged);

      const previous = get().chartDataset;
      const next = commitDataset(
        previous,
        {
          gameId: request.gameId,
          symbol: request.symbol,
          window: request.window,
          generation: request.generation,
          candles: merged,
        },
        { bufferedApplied: bufferedFrames.length, sequenceGap: gap !== null }
      );
      // The dataset is now the series for this instrument: the buffer has been
      // folded in (or discarded), so nothing may be replayed into it later.
      pendingCandlesBySymbol.delete(key);
      candleEpoch += 1;
      chartLoadingSymbol = null;

      const serverTime = (detRes as { server_time?: string }).server_time;
      set((s) => ({
        chartDataset: next,
        candles: next.candles,
        orderBook: detRes.book,
        serverOffsetMs: serverTime ? clockOffset(serverTime) : s.serverOffsetMs,
        stocks: s.stocks.map((st) =>
          st.symbol === request.symbol ? { ...st, exposure_profile: detRes.factorExposures } : st
        ),
      }));

      reportChartSync({
        symbol: request.symbol,
        generation: request.generation,
        gameId: request.gameId,
        window: request.window,
        historical: snapshot.length,
        buffered: bufferedFrames.length,
        dataset: next,
        reason: `${mode} installed${gap !== null ? ` gap_at_${gap}` : ""}`,
      });

      // A hole in the authoritative sequence means this client is missing a record:
      // ask for a fresh snapshot rather than draw a line across it or invent one.
      if (gap !== null) {
        setTimeout(() => {
          void useTerminalStore.getState().resyncChartDataset(`sequence gap at ${gap}`);
        }, 0);
      }
    } catch (error) {
      if (isStale("request failed after the selection changed")) return;
      if (abort.signal.aborted) return; // superseded on purpose; not an error state
      // The chart reports the failure instead of keeping the previous instrument's
      // candles on screen under the new name.
      const failure = get().chartDataset;
      const errored = commitDataset(
        failure,
        {
          gameId: request.gameId,
          symbol: request.symbol,
          window: request.window,
          generation: request.generation,
          candles: [],
        },
        { error: error instanceof Error ? error.message : "Chart data unavailable" }
      );
      chartLoadingSymbol = null;
      set({ chartDataset: errored, candles: [] });
      reportChartSync({
        symbol: request.symbol,
        generation: request.generation,
        gameId: request.gameId,
        window: request.window,
        historical: 0,
        buffered: 0,
        dataset: errored,
        reason: "load failed",
      });
    } finally {
      if (chartAbort === abort) chartAbort = null;
    }
  },

  resyncChartDataset: async (reason) => {
    const { activeGameId, selectedSymbol } = get();
    if (!activeGameId || !selectedSymbol) return;
    // A resync is a *new* request for the active symbol: a fresh generation keeps a
    // slower, older response from installing ahead of it.
    chartGeneration += 1;
    if (process.env.NODE_ENV !== "production") {
      // eslint-disable-next-line no-console
      console.debug(`[CHART_SYNC] resync requested symbol=${selectedSymbol} reason=${reason}`);
    }
    await get().refreshSymbolData(selectedSymbol, "refresh");
  },

  applyPortfolioSnapshot: (snapshot, source) => {
    const state = get();
    if (!shouldApplyPortfolio(snapshot, state.portfolio)) {
      // An older version than what is on screen. This is the late-response case
      // that used to resurrect a closed position: refuse it and say nothing.
      return false;
    }
    const version = Number(snapshot.portfolio_version ?? 0);
    set({
      portfolio: snapshot,
      accountFreshness: {
        portfolioVersion: version,
        serverTimestamp: snapshot.server_timestamp ?? null,
        appliedAt: Date.now(),
        source,
        // The snapshot itself is priced from a server-side quote map; the client's
        // market-frame freshness is unaffected by applying it.
        quotes: state.accountFreshness.quotes,
      },
    });
    return true;
  },

  markQuotesFresh: (atIso) => {
    const at = atIso ? Date.parse(atIso) : NaN;
    const ageMs = Number.isFinite(at) ? Math.max(0, Date.now() - at) : null;
    set((s) => ({
      accountFreshness: {
        ...s.accountFreshness,
        quotes:
          ageMs == null
            ? { status: "NO_QUOTE", ageMs: null }
            : { status: ageMs > 5000 ? "STALE" : "LIVE", ageMs },
      },
    }));
  },

  refreshPrivateData: async () => {
    const { activeGameId, activeGame } = get();
    if (!activeGameId || !activeGame?.joined) return;
    // Tag this read. `refreshGameId` is updated at the same time so a switch
    // invalidates every read already in flight.
    const generation = nextGeneration(refreshGeneration);
    refreshGeneration = generation;
    refreshGameId = activeGameId;
    try {
      const [pf, ordRes, trdRes] = await Promise.all([
        exchangeApi.getPortfolio(activeGameId),
        exchangeApi.listOrders(activeGameId),
        exchangeApi.listMyTrades(activeGameId),
      ]);
      // Both checks matter: the generation rejects a superseded read, the game id
      // rejects a read issued for the game the participant has since left.
      if (!isCurrentGeneration(generation, refreshGeneration, activeGameId, refreshGameId)) return;
      if (get().activeGameId !== activeGameId) return;
      get().applyPortfolioSnapshot(pf, "REST");
      // Orders and trades are not versioned; they are applied only by the newest
      // in-flight read, which is what the generation check above guarantees.
      set({ orders: ordRes.orders, trades: trdRes.trades });
    } catch {
      // ignore
    }
  },

  refreshAllData: async () => {
    const { activeGameId, selectedSymbol } = get();
    if (!activeGameId) return;
    try {
      const [gameDetail, stocksRes] = await Promise.all([
        exchangeApi.getGame(activeGameId),
        exchangeApi.getStocks(activeGameId),
      ]);

      // Read the selection *after* the await: the participant may have switched
      // while these two requests were in flight, and overwriting the selection with
      // a pre-switch snapshot is one way the chart and the ticket drift apart.
      const current = get();
      if (current.activeGameId !== activeGameId) return;
      const keep = current.selectedSymbol;
      const symExists = stocksRes.stocks.some((s) => s.symbol === keep);
      const nextSym = symExists ? keep : stocksRes.stocks[0]?.symbol || "RELIANCE";
      const symbolChanged = nextSym !== keep;

      set({
        activeGame: gameDetail,
        clock: stocksRes.clock || gameDetail.clock,
        stocks: stocksRes.stocks,
        serverOffsetMs: clockOffset(
          (stocksRes.clock || gameDetail.clock)?.server_time ?? gameDetail.clock?.server_time
        ),
      });

      if (symbolChanged) {
        // The active instrument vanished from the game: go through the selection
        // path so the old series is invalidated rather than left on screen.
        await get().setSelectedSymbol(nextSym);
        await get().refreshPrivateData();
      } else {
        await Promise.all([
          get().refreshSymbolData(nextSym, "refresh"),
          get().refreshPrivateData(),
        ]);
      }
    } catch {
      // ignore
    }
  },

  connectStream: (gameId) => {
    if (typeof window === "undefined") return;
    get().disconnectStream();
    currentStreamGameId = gameId;

    const openSocket = () => {
      if (currentStreamGameId !== gameId) return;
      const token = window.localStorage.getItem("mtt_access_token") || "";
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      // Strictly same-origin relative host for Arena live preview compatibility
      const wsUrl = `${proto}//${window.location.host}/ws/v1/games/${gameId}${
        token ? `?token=${encodeURIComponent(token)}` : ""
      }`;

      set({ wsStatus: "CONNECTING" });
      const ws = new WebSocket(wsUrl);
      wsInstance = ws;

      ws.onopen = () => {
        set({ wsStatus: "LIVE" });
        // One authoritative snapshot restores history + completed live candles +
        // the forming candle + prices + clock + portfolio + open orders.
        get().resyncFromServer();
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          const eventName: string = msg.event || msg.type || "";
          const payload = (msg.payload || msg.data || {}) as Record<string, unknown>;

          if (eventName === "CLOCK_SYNC" || eventName === "GAME_TIME_UPDATE") {
            pendingStream.clock = payload;
            scheduleFlush(flushPendingStream);
          } else if ((eventName === "MARKET_TICK" || eventName === "MARKET_PRICE_UPDATE") && Array.isArray(payload.stocks)) {
            pendingStream.market = {
              stocks: payload.stocks as Array<Record<string, unknown>>,
              meta: payload,
            };
            // Freshness is a property of the frame, not of the account: record it
            // as soon as the newest tick arrives so the UI can distinguish "the
            // quote moved" from "the stream stopped".
            const stamped = (payload.stocks as Array<Record<string, unknown>>).find(
              (row) => row.quote_timestamp != null
            );
            get().markQuotesFresh(
              stamped?.quote_timestamp != null
                ? String(stamped.quote_timestamp)
                : typeof payload.server_time === "string"
                  ? String(payload.server_time)
                  : null
            );
            scheduleFlush(flushPendingStream);
          } else if (eventName === "CANDLE_UPDATE" || eventName === "CANDLE_COMPLETED") {
            const symbol = String(payload.symbol ?? "");
            const rawCandle = payload.candle as Record<string, unknown> | undefined;
            if (!rawCandle) return;
            const candle: CandleBar = {
              time: Number(rawCandle.time),
              bucket_start: rawCandle.bucket_start == null ? null : String(rawCandle.bucket_start),
              open: Number(rawCandle.open),
              high: Number(rawCandle.high),
              low: Number(rawCandle.low),
              close: Number(rawCandle.close),
              volume: Number(rawCandle.volume ?? 0),
              sequence_no: rawCandle.sequence_no != null ? Number(rawCandle.sequence_no) : undefined,
              candle_index: rawCandle.candle_index != null ? Number(rawCandle.candle_index) : undefined,
              historical_record_count:
                rawCandle.historical_record_count != null
                  ? Number(rawCandle.historical_record_count)
                  : undefined,
              direction: rawCandle.direction as CandleBar["direction"],
              formation_pct: rawCandle.formation_pct != null ? Number(rawCandle.formation_pct) : undefined,
              source_label: rawCandle.source_label == null ? null : String(rawCandle.source_label),
              source_final_ohlc: (rawCandle.source_final_ohlc as CandleBar["source_final_ohlc"]) ?? null,
              is_final: eventName === "CANDLE_COMPLETED" ? true : Boolean(rawCandle.is_final),
              is_synthetic: Boolean(rawCandle.is_synthetic),
              source_sequence_no:
                rawCandle.source_sequence_no != null ? Number(rawCandle.source_sequence_no) : null,
              formation_elapsed_sec:
                rawCandle.formation_elapsed_sec != null
                  ? Number(rawCandle.formation_elapsed_sec)
                  : undefined,
              event_markers: (rawCandle.event_markers as CandleBar["event_markers"]) || [],
            };
            if (!Number.isFinite(candle.time)) return;
            // The chart is updated incrementally: only the touched record changes,
            // and only for the instrument currently on screen.
            if (symbol === get().selectedSymbol) {
              // Buffered by timestamp: a burst of distinct records survives until the
              // frame flushes, while repeated updates of one candle coalesce.
              //
              // The batch records WHICH instrument it belongs to and under which epoch
              // it was collected. A frame that arrives during a switch is therefore
              // either merged into that instrument's own series, buffered for it until
              // its history lands, or dropped -- never appended to another series.
              //
              // A batch for a different symbol than the one already buffered starts a
              // new batch: the two can never be merged into one series.
              if (pendingStream.candleSymbol !== null && pendingStream.candleSymbol !== symbol) {
                pendingStream.candles = new Map();
              }
              pendingStream.candleSymbol = symbol;
              bufferCandle(pendingStream.candles, candle);
              pendingStream.candleEpoch = candleEpoch;
              scheduleFlush(flushPendingStream);
            }
          } else if (eventName === "ORDER_BOOK_UPDATED" || eventName === "ORDERBOOK_SNAPSHOT" || eventName === "ORDERBOOK_L2") {
            if (payload.symbol === get().selectedSymbol) {
              pendingStream.book = payload;
              scheduleFlush(flushPendingStream);
            }
          } else if (eventName === "GAME_STARTED") {
            get().pushToast({
              tone: "success",
              title: "MARKET OPEN — live simulation started",
              detail: "The authoritative reference-price series is now updating for all five stocks.",
            });
            get().refreshAllData();
          } else if (eventName === "PHASE_CHANGED" || eventName === "GAME_PHASE_CHANGED") {
            const newSt = String(payload.new_phase || payload.status || msg.phase || "");
            get().pushToast({
              tone: "warning",
              title: `TOURNAMENT PHASE: ${newSt}`,
              detail:
                newSt === "SHORT_SETTLEMENT"
                  ? "5-Minute Short Settlement Only! Order entry is locked; close positions with SQUARE OFF in the Positions table."
                  : newSt === "COMPLETED"
                  ? "Tournament Completed! Remaining shorts settled and official rankings locked."
                  : `Game entered ${newSt}`,
            });
            get().refreshAllData();
          } else if (eventName === "PORTFOLIO_SNAPSHOT") {
            // The complete, versioned account -- rows included. Applying it is a
            // single atomic write behind a version check, so the browser no longer
            // has to issue a REST read per fill (which in a 500-seat game is a
            // request storm, and which used to let a late response overwrite a
            // newer frame). This is the authoritative path for private state.
            const snapshot = normalizePortfolio(payload as Record<string, unknown>);
            const applied = get().applyPortfolioSnapshot(snapshot, "SOCKET");
            if (applied) {
              // The order book of this participant may have changed too, but the
              // snapshot does not carry it; a coalesced read keeps the blotter in
              // step without racing the snapshot (orders are not versioned).
              schedulePrivateRefresh(() => get().refreshPrivateData());
            }
          } else if (eventName === "TRADE_EXECUTED") {
            // The trade book moves only on real fills. The portfolio arrives as its
            // own PORTFOLIO_SNAPSHOT frame, so this refreshes orders/trades only.
            schedulePrivateRefresh(() => get().refreshPrivateData());
          } else if (eventName === "ORDER_UPDATED" || eventName === "PORTFOLIO_SYNC") {
            // Legacy aggregate frame: ask for the complete snapshot once.
            schedulePrivateRefresh(() => get().refreshPrivateData());
          } else if (eventName === "MARGIN_ALERT") {
            get().pushToast({
              tone: "error",
              title: `MARGIN ALERT (${payload.symbol || "SHORT"}): ${payload.type}`,
              detail:
                payload.type === "FORCED_LIQUIDATION"
                  ? `Forced Buy-to-Cover executed (${payload.filled_cover_qty} shares) due to margin breach.`
                  : "Short position entered MARGIN CALL! Cover shares before grace window expires.",
            });
            get().refreshPrivateData();
          }
        } catch {
          // ignore malformed frame
        }
      };

      ws.onclose = () => {
        if (currentStreamGameId !== gameId) return;
        set({ wsStatus: "DISCONNECTED" });
        wsReconnectTimer = setTimeout(openSocket, 2200);
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    openSocket();
    // No polling loop: every state transition arrives over the socket. A stalled
    // or dropped socket is handled by the reconnect handler above, which performs
    // a single full resynchronisation.
  },

  disconnectStream: () => {
    currentStreamGameId = null;
    // Drop anything buffered for the closed stream so a stale tick can never be
    // applied after reconnecting to a different game, and release the timers.
    pendingStream = emptyPendingStream();
    cancelFlush();
    if (privateRefreshHandle !== null) {
      clearTimeout(privateRefreshHandle);
      privateRefreshHandle = null;
    }
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    if (wsInstance) {
      wsInstance.onclose = null;
      wsInstance.close();
      wsInstance = null;
    }
    set({ wsStatus: "DISCONNECTED" });
  },
}));
