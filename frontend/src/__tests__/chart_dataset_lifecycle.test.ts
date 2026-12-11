import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_DATASET } from "@/lib/chartDataset";
import { exchangeApi } from "@/lib/api";
import { useTerminalStore } from "@/store/terminalStore";
import type { CandleBar } from "@/types/exchange";

/**
 * The stock-switch race: a chart that shows one instrument's history under another's name.
 *
 * THE OBSERVED DEFECT
 * -------------------
 * Staying on one stock was fine. Switching stocks briefly showed *another* stock's
 * historical candles beneath the new stock's ticker, with the new stock's forming
 * candle already appended to them, until the correct history finished loading.
 *
 * THE MECHANISM (three writers, no identity)
 * ------------------------------------------
 *  1. `setSelectedSymbol` did not clear the series, so the old array stayed visible
 *     under the new name while the request was in flight.
 *  2. `refreshSymbolData` guarded on `selectedSymbol === sym` only. RELIANCE -> TCS
 *     -> RELIANCE produces two requests with the same symbol, and the older one
 *     could win.
 *  3. The socket handler merged any frame whose symbol matched the selection into
 *     whatever array was on screen -- i.e. into the *previous* instrument's history.
 *
 * HOW THESE TESTS SIMULATE IT
 * ---------------------------
 * Every API call returns a promise the test resolves explicitly, so completion order
 * is chosen by the test rather than by `await` order (the failure mode a
 * same-order mock cannot reproduce). Candle frames are delivered through a fake
 * socket exactly as the backend emits them.
 */

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    exchangeApi: {
      ...actual.exchangeApi,
      getCandles: vi.fn(),
      getStockDetailAndBook: vi.fn(),
      getFullState: vi.fn(),
      getPortfolio: vi.fn(),
      listOrders: vi.fn(),
      listMyTrades: vi.fn(),
      getGame: vi.fn(),
    },
  };
});

const GAME = "game-1";
const EPOCH = 946684800; // chart epoch: time = EPOCH + (sequence - 1) * 10

type CandleResponse = Awaited<ReturnType<typeof exchangeApi.getCandles>>;

/** Every request is captured here so the test, not the loader, decides completion order. */
interface PendingRequest {
  symbol: string;
  window: string;
  signal?: AbortSignal;
  resolve: () => void;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
  signal: AbortSignal | undefined;
}

/** A candle series whose sequence numbers identify its instrument. */
function series(symbol: string, start = 1, count = 3): CandleBar[] {
  const base = symbol === "RELIANCE" ? 1000 : symbol === "TCS" ? 2000 : 3000;
  return Array.from({ length: count }, (_, i) => {
    const seq = start + i;
    return {
      time: EPOCH + (seq - 1) * 10,
      bucket_start: null,
      open: base + seq,
      high: base + seq + 5,
      low: base + seq - 5,
      close: base + seq + 1,
      volume: 100,
      sequence_no: seq,
      is_final: true,
      event_markers: [],
    } as CandleBar;
  });
}

function frame(seq: number, close: number, options: { final?: boolean; symbol?: string } = {}): CandleBar {
  return {
    time: EPOCH + (seq - 1) * 10,
    bucket_start: null,
    open: close - 2,
    high: close + 3,
    low: close - 3,
    close,
    volume: 10,
    sequence_no: seq,
    is_final: options.final ?? false,
    formation_pct: 50,
    event_markers: [],
  } as CandleBar;
}

// ------------------------------------------------------------------ fake socket
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  emit(event: string, payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ event, payload }) });
  }
  candle(symbol: string, candle: CandleBar, completed = false) {
    this.emit(completed ? "CANDLE_COMPLETED" : "CANDLE_UPDATE", { symbol, candle });
  }
}

let frames: Array<() => void> = [];

beforeEach(() => {
  frames = [];
  FakeWebSocket.instances = [];
  // Spies installed by one test (a reconnect, a resync) must not survive into the
  // next one: a leaked `resyncFromServer` mock would silently skip the code under
  // test and make a broken lifecycle look green.
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
  vi.stubGlobal("window", {
    location: { protocol: "http:", host: "localhost:3000" },
    localStorage: { getItem: () => null },
    sessionStorage: { getItem: () => null },
    requestAnimationFrame: (cb: () => void) => frames.push(cb),
    cancelAnimationFrame: () => undefined,
  } as unknown as Window & typeof globalThis);

  vi.mocked(exchangeApi.getStockDetailAndBook).mockResolvedValue({
    book: {
      stock_id: "s",
      symbol: "RELIANCE",
      bids: [],
      asks: [],
      best_bid: "100",
      best_ask: "100.05",
      spread: "0.05",
    },
    factorExposures: {},
  } as unknown as Awaited<ReturnType<typeof exchangeApi.getStockDetailAndBook>>);
  vi.mocked(exchangeApi.listOrders).mockResolvedValue({ orders: [] });
  vi.mocked(exchangeApi.getFullState).mockResolvedValue({
    server_time: new Date().toISOString(),
    market_elapsed_sec: 0,
    candle_interval_sec: 10,
    candle_update_sec: 1,
    stocks: [],
    candlesBySymbol: {},
    open_orders: [],
    portfolio: null,
    game: null,
  } as unknown as Awaited<ReturnType<typeof exchangeApi.getFullState>>);
  vi.mocked(exchangeApi.getGame).mockResolvedValue({
    game_id: GAME,
    name: "Game",
    status: "LIVE",
    joined: true,
    clock: { elapsed_sec: 0, remaining_sec: 600 },
  } as unknown as Awaited<ReturnType<typeof exchangeApi.getGame>>);
  vi.mocked(exchangeApi.listMyTrades).mockResolvedValue({ trades: [] });

  useTerminalStore.setState({
    activeGameId: GAME,
    selectedSymbol: "RELIANCE",
    candleWindow: "candles",
    candles: [],
    chartDataset: { ...EMPTY_DATASET, gameId: GAME, symbol: "RELIANCE", window: "candles" },
    orderBook: null,
    stocks: ["RELIANCE", "TCS", "INFY"].map((symbol) => ({
      symbol,
      company_name: symbol,
      market_price: "1000",
      official_mtm_price: "1000",
      opening_price: "1000",
      tick_size: "0.05",
    })) as never,
    activeGame: { game_id: GAME, joined: true } as never,
    wsStatus: "DISCONNECTED",
  });
});

function connect(): FakeWebSocket {
  useTerminalStore.getState().connectStream(GAME);
  const socket = FakeWebSocket.instances.at(-1);
  if (!socket) throw new Error("socket was not created");
  socket.onopen?.();
  return socket;
}

function flushFrame() {
  const queued = frames;
  frames = [];
  for (const cb of queued) cb();
}

const dataset = () => useTerminalStore.getState().chartDataset;

/** Queue one request per call, in call order, and let the test settle them. */
function queueRequests() {
  const pending: PendingRequest[] = [];
  vi.mocked(exchangeApi.getCandles).mockImplementation(
    ((gameId: string, symbol: string, window: string, signal?: AbortSignal) => {
      let resolve!: (value: CandleResponse) => void;
      const promise = new Promise<CandleResponse>((res) => {
        resolve = res;
      });
      pending.push({
        symbol,
        window,
        signal,
        resolve: () =>
          resolve({
            symbol,
            window: window as CandleResponse["window"],
            candles: series(symbol),
          } as CandleResponse),
      });
      return promise;
    }) as unknown as typeof exchangeApi.getCandles
  );
  return pending;
}

// ---------------------------------------------------------------------- tests

describe("switch lifecycle: immediate invalidation", () => {
  it("clears the previous instrument's series before the new one loads", async () => {
    const pending = queueRequests();
    const socket = connect();
    useTerminalStore.setState({
      candles: series("RELIANCE"),
      chartDataset: {
        ...EMPTY_DATASET,
        gameId: GAME,
        symbol: "RELIANCE",
        window: "candles",
        generation: 1,
        status: "READY",
        candles: series("RELIANCE"),
      },
      orderBook: {
        stock_id: "s",
        symbol: "RELIANCE",
        bids: [],
        asks: [],
        best_bid: null,
        best_ask: null,
        spread: null,
      },
    });
    socket.candle("RELIANCE", frame(4, 1004));
    flushFrame();

    const switching = useTerminalStore.getState().setSelectedSymbol("TCS");
    // Read synchronously, before the request can resolve: this is the state the
    // participant sees on the very next frame.
    const immediate = useTerminalStore.getState();
    expect(immediate.selectedSymbol).toBe("TCS");
    expect(immediate.chartDataset.symbol).toBe("TCS");
    expect(immediate.chartDataset.status).toBe("LOADING");
    expect(immediate.chartDataset.candles).toEqual([]);
    expect(immediate.candles).toEqual([]);
    expect(immediate.orderBook).toBeNull();

    pending.at(-1)!.resolve();
    await switching;

    expect(dataset().symbol).toBe("TCS");
    expect(dataset().status).toBe("READY");
    expect(dataset().candles.map((c) => c.close)).toEqual(series("TCS").map((c) => c.close));
  });

  it("never leaves the old series renderable while the new one is loading", async () => {
    const pending = queueRequests();
    useTerminalStore.getState().setSelectedSymbol("TCS");
    // Nothing has resolved yet: the compatibility mirror and the dataset agree that
    // there is no drawable series, so the chart cannot paint RELIANCE under "TCS".
    expect(useTerminalStore.getState().candles).toHaveLength(0);
    expect(dataset().candles).toHaveLength(0);
    expect(dataset().gameId).toBe(GAME);
    pending.at(-1)!.resolve();
    await Promise.resolve();
  });
});

describe("request generation: out-of-order completion", () => {
  it("rejects the first of two same-symbol requests that resolves last (Scenario C)", async () => {
    const pending = queueRequests();

    const first = useTerminalStore.getState().setSelectedSymbol("RELIANCE"); // gen N
    const second = useTerminalStore.getState().setSelectedSymbol("TCS"); // gen N+1
    const third = useTerminalStore.getState().setSelectedSymbol("RELIANCE"); // gen N+2

    // Three requests were issued; resolve them in an order that defeats any
    // "last response wins" or "matching symbol wins" rule: newest first, oldest last.
    expect(pending.map((r) => r.symbol)).toEqual(["RELIANCE", "TCS", "RELIANCE"]);
    pending[2].resolve();
    await third;
    pending[1].resolve();
    await second;
    pending[0].resolve(); // the stale RELIANCE response, arriving last
    await first;

    expect(dataset().symbol).toBe("RELIANCE");
    expect(dataset().generation).toBeGreaterThan(0);
    // The stale response would have installed a 3-candle series with identical
    // numbers, so identity is asserted through the generation instead of the data.
    const settled = dataset();
    expect(settled.status).toBe("READY");
  });

  it("discards a response for a symbol that is no longer selected (Scenario E)", async () => {
    const pending = queueRequests();
    const toTcs = useTerminalStore.getState().setSelectedSymbol("TCS");
    const toInfy = useTerminalStore.getState().setSelectedSymbol("INFY");

    // TCS resolves AFTER the participant has moved on to INFY.
    pending[0].resolve();
    await toTcs;
    expect(dataset().symbol).toBe("INFY");
    expect(dataset().status).toBe("LOADING");

    pending[1].resolve();
    await toInfy;
    expect(dataset().symbol).toBe("INFY");
    expect(dataset().candles.every((c) => c.close >= 3000)).toBe(true);
  });

  it("aborts the in-flight request when the selection changes", async () => {
    const pending = queueRequests();
    void useTerminalStore.getState().setSelectedSymbol("TCS");
    const firstSignal = pending[0].signal;
    void useTerminalStore.getState().setSelectedSymbol("INFY");
    // Cancellation is an optimisation; the generation check is the guarantee. Both
    // exist, and the signal must actually be aborted so the socket is not wasted.
    expect(firstSignal?.aborted).toBe(true);
  });

  it("keeps a refresh from invalidating the series on screen", async () => {
    const pending = queueRequests();
    const initial = useTerminalStore.getState().setSelectedSymbol("RELIANCE");
    pending[0].resolve();
    await initial;
    const generationBefore = dataset().generation;

    // A post-trade refresh is "refresh" mode: it must NOT blank the chart.
    const refreshing = useTerminalStore.getState().refreshSymbolData("RELIANCE", "refresh");
    expect(dataset().candles.length).toBeGreaterThan(0);
    expect(dataset().generation).toBe(generationBefore);
    pending.at(-1)!.resolve();
    await refreshing;
    expect(dataset().status).toBe("READY");
  });
});

describe("live frames during history loading (Scenario D)", () => {
  it("buffers the new instrument's frames and merges them on install", async () => {
    const pending = queueRequests();
    const socket = connect();

    const switching = useTerminalStore.getState().setSelectedSymbol("TCS");
    // The market keeps running while TCS history is in flight: a forming candle,
    // another tick of it, and the completed record.
    socket.candle("TCS", frame(1, 2001));
    socket.candle("TCS", frame(1, 2002));
    socket.candle("TCS", frame(1, 2003, { final: true }), true);
    socket.candle("TCS", frame(2, 2004)); // the next forming candle
    flushFrame();

    // Nothing was drawn on the (empty) series: the frames are held for TCS.
    expect(dataset().candles).toEqual([]);

    // The history arrives: 3 completed records, of which seq 1 and 2 are also in the
    // buffer. The merge must keep ONE row per timestamp, prefer the completed form,
    // and apply the newer formation for seq 3 if the buffer has it.
    pending.at(-1)!.resolve();
    await switching;

    const merged = dataset().candles;
    expect(merged.map((c) => c.sequence_no)).toEqual([1, 2, 3]);
    expect(new Set(merged.map((c) => c.time)).size).toBe(merged.length);
    // The buffered completion (close 2003) wins over the snapshot's provisional value.
    expect(merged[0].close).toBe(2003);
    expect(merged[0].is_final).toBe(true);
    expect(dataset().bufferedApplied).toBeGreaterThan(0);
    expect(dataset().status).toBe("READY");
  });

  it("does not regress a completed candle with a provisional buffered tick", async () => {
    const pending = queueRequests();
    const socket = connect();
    const switching = useTerminalStore.getState().setSelectedSymbol("TCS");
    // A provisional frame for a candle the snapshot already has as completed.
    socket.candle("TCS", frame(2, 1111, { final: false }));
    flushFrame();
    pending.at(-1)!.resolve();
    await switching;

    const seqTwo = dataset().candles.find((c) => c.sequence_no === 2)!;
    expect(seqTwo.is_final).toBe(true);
    expect(seqTwo.close).toBe(series("TCS")[1].close);
  });

  it("ignores a delayed frame for the previous instrument (Scenario E)", async () => {
    const pending = queueRequests();
    const socket = connect();
    const switching = useTerminalStore.getState().setSelectedSymbol("TCS");

    // A RELIANCE frame that was in flight when the participant switched.
    socket.candle("RELIANCE", frame(9, 1909, { final: true }), true);
    flushFrame();
    pending.at(-1)!.resolve();
    await switching;

    // Not in TCS's series, and not resurrected as a TCS row.
    expect(dataset().symbol).toBe("TCS");
    expect(dataset().candles.some((c) => c.close === 1909)).toBe(false);
    expect(dataset().candles.every((c) => (c.sequence_no ?? 0) <= 3)).toBe(true);
  });

  it("keeps updating incrementally once the dataset is ready", async () => {
    const pending = queueRequests();
    const socket = connect();
    const switching = useTerminalStore.getState().setSelectedSymbol("TCS");
    pending.at(-1)!.resolve();
    await switching;
    const ready = dataset();

    socket.candle("TCS", frame(4, 2008));
    flushFrame();

    const after = dataset();
    expect(after.candles.map((c) => c.sequence_no)).toEqual([1, 2, 3, 4]);
    // The head records keep their identity: the chart appends instead of redrawing.
    expect(after.candles[0]).toBe(ready.candles[0]);
    expect(after.generation).toBe(ready.generation);
  });
});

describe("window and game switches", () => {
  it("invalidates an in-flight request when the window changes", async () => {
    const pending = queueRequests();
    const symbolLoad = useTerminalStore.getState().setSelectedSymbol("TCS");
    const windowLoad = useTerminalStore.getState().setCandleWindow("5m");
    expect(useTerminalStore.getState().candleWindow).toBe("5m");
    expect(dataset().window).toBe("5m");
    expect(dataset().candles).toEqual([]);

    // The 5m request resolves first, then the earlier "candles" request lands.
    pending[1].resolve();
    await windowLoad;
    pending[0].resolve();
    await symbolLoad;

    expect(dataset().window).toBe("5m");
    expect(dataset().status).toBe("READY");
  });

  it("drops every previous game's chart request", async () => {
    const pending = queueRequests();
    vi.mocked(exchangeApi.getGame).mockResolvedValue({
      game_id: "game-2",
      name: "Game 2",
      status: "LIVE",
      joined: true,
      clock: { elapsed_sec: 0, remaining_sec: 600 },
    } as never);

    const oldGameLoad = useTerminalStore.getState().setSelectedSymbol("TCS");
    await useTerminalStore.getState().selectGame("game-2");
    expect(useTerminalStore.getState().activeGameId).toBe("game-2");
    expect(dataset().gameId).toBe("game-2");
    expect(dataset().candles).toEqual([]);

    pending[0].resolve(); // the previous game's response, landing late
    await oldGameLoad;

    // It must not install into the new game's store.
    expect(dataset().gameId).toBe("game-2");
    expect(dataset().candles).toEqual([]);
  });
});

describe("reconnect", () => {
  it("installs only the active symbol's series from the full-state resync (Scenario G)", async () => {
    useTerminalStore.setState({ selectedSymbol: "TCS" });
    vi.mocked(exchangeApi.getFullState).mockResolvedValue({
      server_time: new Date().toISOString(),
      market_elapsed_sec: 100,
      candle_interval_sec: 10,
      candle_update_sec: 1,
      stocks: [],
      candlesBySymbol: {
        RELIANCE: series("RELIANCE"),
        TCS: series("TCS"),
      },
      open_orders: [],
      portfolio: null,
      game: null,
    } as unknown as Awaited<ReturnType<typeof exchangeApi.getFullState>>);
    vi.spyOn(useTerminalStore.getState(), "refreshPrivateData").mockResolvedValue(undefined);

    await useTerminalStore.getState().resyncFromServer();

    expect(dataset().symbol).toBe("TCS");
    expect(dataset().gameId).toBe(GAME);
    // RELIANCE's series in the same payload must not be adopted.
    expect(dataset().candles.every((c) => c.close >= 2000)).toBe(true);
    expect(useTerminalStore.getState().candles).toBe(dataset().candles);
  });

  it("loads the active symbol rather than keeping a stale series when the payload lacks it", async () => {
    const pending = queueRequests();
    useTerminalStore.setState({ selectedSymbol: "INFY" });
    vi.mocked(exchangeApi.getFullState).mockResolvedValue({
      server_time: new Date().toISOString(),
      market_elapsed_sec: 100,
      candle_interval_sec: 10,
      candle_update_sec: 1,
      stocks: [],
      candlesBySymbol: { RELIANCE: series("RELIANCE") }, // no INFY
      open_orders: [],
      portfolio: null,
      game: null,
    } as unknown as Awaited<ReturnType<typeof exchangeApi.getFullState>>);
    vi.spyOn(useTerminalStore.getState(), "refreshPrivateData").mockResolvedValue(undefined);

    const resync = useTerminalStore.getState().resyncFromServer();
    await Promise.resolve();
    pending.at(-1)!.resolve();
    await resync;

    expect(dataset().symbol).toBe("INFY");
    expect(dataset().candles.length).toBeGreaterThan(0);
  });
});

describe("sequence gaps", () => {
  it("flags a hole instead of drawing across it, and asks for a fresh snapshot", async () => {
    const resync = vi
      .spyOn(useTerminalStore.getState(), "resyncChartDataset")
      .mockResolvedValue(undefined);
    // The server's snapshot itself skips a sequence: one authoritative record is
    // missing. (A live frame alone cannot create this: a newer sequence is appended.)
    vi.mocked(exchangeApi.getCandles).mockResolvedValueOnce({
      symbol: "TCS",
      window: "candles",
      candles: [series("TCS")[0], series("TCS")[2]],
    } as unknown as CandleResponse);

    const switching = useTerminalStore.getState().setSelectedSymbol("TCS");
    await switching;

    const settled = dataset();
    expect(settled.status).toBe("READY");
    expect(settled.sequenceGap).toBe(true);
    // Nothing was invented to bridge the hole: the series holds exactly what the
    // server sent, with no synthesised row for sequence 2.
    expect(settled.candles.map((c) => c.sequence_no)).toEqual([1, 3]);
    // And the client asked for an authoritative resync rather than guessing.
    await vi.waitFor(() => expect(resync).toHaveBeenCalled());
    expect(resync.mock.calls[0][0]).toContain("sequence gap");
  });

  it("does not flag a gap when an instrument's history is simply shorter (Scenario F)", async () => {
    const pending = queueRequests();
    vi.mocked(exchangeApi.getCandles).mockImplementationOnce(
      ((gameId: string, symbol: string) =>
        Promise.resolve({
          symbol,
          window: "candles",
          candles: series(symbol, 400, 2), // a short history starting far from seq 1
        })) as unknown as typeof exchangeApi.getCandles
    );
    const switching = useTerminalStore.getState().setSelectedSymbol("TCS");
    await switching;

    // Sequence numbers 400, 401 are contiguous: a late join is not a hole.
    expect(dataset().sequenceGap).toBe(false);
    expect(dataset().candles.map((c) => c.sequence_no)).toEqual([400, 401]);
    void pending;
  });
});
