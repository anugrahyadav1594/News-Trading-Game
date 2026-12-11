import { create } from "zustand";
import { bufferCandle, clockOffset, mergeCandles } from "@/lib/candles";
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

export type PlayerTab =
  | "LOBBY"
  | "TERMINAL"
  | "STOCK_DETAIL"
  | "PORTFOLIO"
  | "HISTORY";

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
  refreshSymbolData: (symbol?: string) => Promise<void>;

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
  // A full dataset replacement (symbol switch, window switch, resync) bumps the
  // epoch; an incremental tail merge on top of a swapped dataset would splice two
  // different series together, so a candle buffered before the swap is dropped.
  const epochOk = pending.candleEpoch === candleEpoch;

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

  if (batch.length && epochOk) {
    // Every record buffered for this frame lands in the same write: sorted by
    // timestamp, one row per candle, and a completed candle is never reopened by a
    // provisional tick that arrived late.
    patch.candles = mergeCandles(state.candles, batch);
    // Statically dead in a production bundle: the diagnostic never runs there.
    if (process.env.NODE_ENV !== "production") {
      reportCandleBatch(batch, patch.candles, state.candles);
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
    set((s) => ({
      selectedSymbol: symbol,
      ticketDraft: { ...s.ticketDraft, limitPrice: Number(defaultPx).toFixed(2) },
    }));
    await get().refreshSymbolData(symbol);
  },

  setCandleWindow: async (window) => {
    set({ candleWindow: window });
    const { activeGameId, selectedSymbol } = get();
    if (!activeGameId) return;
    try {
      const cRes = await exchangeApi.getCandles(activeGameId, selectedSymbol, window);
      set({ candles: cRes.candles });
      candleEpoch += 1;
    } catch {
      // ignore
    }
  },

  resyncFromServer: async () => {
    const { activeGameId, selectedSymbol } = get();
    if (!activeGameId) return;
    // What the player was looking at *before* the authoritative snapshot lands.
    // A reconnect must never leave a stale optimistic row behind, so the snapshot
    // replaces what we have; the difference is reported rather than hidden.
    const before = positionKeys(get().portfolio);
    try {
      const state = await exchangeApi.getFullState(activeGameId);
      const symExists = state.stocks.some((s) => s.symbol === selectedSymbol);
      const sym = symExists ? selectedSymbol : state.stocks[0]?.symbol || selectedSymbol;
      set((s) => ({
        serverOffsetMs: clockOffset(state.server_time),
        candleMeta: {
          intervalSec: state.candle_interval_sec,
          updateSec: state.candle_update_sec,
          marketElapsedSec: state.market_elapsed_sec,
        },
        stocks: s.stocks.length ? state.stocks : state.stocks,
        candles: state.candlesBySymbol[sym] ?? s.candles,
        selectedSymbol: sym,
      }));
      candleEpoch += 1;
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
    set({
      activeGameId: gameId,
      activeGame: gameDetail,
      clock: gameDetail.clock,
      activeTab: defaultTab,
      portfolio: null,
      orders: [],
      trades: [],
      accountFreshness: INITIAL_FRESHNESS,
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

  refreshSymbolData: async (symbolOverride) => {
    const { activeGameId, candleWindow } = get();
    const sym = symbolOverride || get().selectedSymbol;
    if (!activeGameId || !sym) return;
    try {
      const [detRes, candleRes] = await Promise.all([
        exchangeApi.getStockDetailAndBook(activeGameId, sym),
        exchangeApi.getCandles(activeGameId, sym, candleWindow),
      ]);
      const serverTime = (detRes as { server_time?: string }).server_time;
      if (get().selectedSymbol === sym) {
        candleEpoch += 1;
        set((s) => ({
          orderBook: detRes.book,
          candles: candleRes.candles,
          serverOffsetMs: serverTime ? clockOffset(serverTime) : s.serverOffsetMs,
          stocks: s.stocks.map((st) =>
            st.symbol === sym ? { ...st, exposure_profile: detRes.factorExposures } : st
          ),
        }));
      }
    } catch {
      // ignore
    }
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

      const symExists = stocksRes.stocks.some((s) => s.symbol === selectedSymbol);
      const nextSym = symExists ? selectedSymbol : stocksRes.stocks[0]?.symbol || "RELIANCE";

      set({
        activeGame: gameDetail,
        clock: stocksRes.clock || gameDetail.clock,
        stocks: stocksRes.stocks,
        selectedSymbol: nextSym,
        serverOffsetMs: clockOffset(
          (stocksRes.clock || gameDetail.clock)?.server_time ?? gameDetail.clock?.server_time
        ),
      });

      await Promise.all([get().refreshSymbolData(nextSym), get().refreshPrivateData()]);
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
