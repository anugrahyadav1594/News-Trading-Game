import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTerminalStore } from "@/store/terminalStore";
import { exchangeApi } from "@/lib/api";
import { EMPTY_DATASET } from "@/lib/chartDataset";
import type { CandleBar } from "@/types/exchange";

// The candle endpoint is the only REST call this suite needs; the socket path is
// driven by the fake below so no request ever leaves the test.
vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    exchangeApi: {
      ...actual.exchangeApi,
      getCandles: vi.fn(),
      getStockDetailAndBook: vi.fn(),
      getFullState: vi.fn(),
    },
  };
});

/**
 * The streamed candle buffer is exercised end-to-end: a fake WebSocket records the
 * client, the test delivers frames exactly as the backend does, one coalescing
 * animation frame is drained, and the resulting series is asserted. jsdom is not
 * involved here: the simulation below is the only stand-in for the browser.
 */

const CANDLE_EPOCH = 1_700_000_000;

type Sent = Record<string, unknown>;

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
  /** Deliver one server frame and let the socket handler buffer it. */
  emit(event: string, payload: Sent) {
    this.onmessage?.({ data: JSON.stringify({ event, payload }) });
  }
}

let frames: Array<() => void> = [];

beforeEach(() => {
  frames = [];
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
  vi.stubGlobal("window", {
    location: { protocol: "http:", host: "localhost:3000" },
    localStorage: { getItem: () => null },
    // Every batch scheduled by the store is queued here; `flushFrame()` runs one.
    requestAnimationFrame: (cb: () => void) => frames.push(cb),
    cancelAnimationFrame: () => undefined,
  } as unknown as Window & typeof globalThis);
  useTerminalStore.setState({
    candles: [],
    selectedSymbol: "RELIANCE",
    activeGameId: null,
    wsStatus: "DISCONNECTED",
  });
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
});

/** Run one animation frame; buffered frames coalesce into a single store write. */
function flushFrame() {
  const queued = frames;
  frames = [];
  for (const cb of queued) cb();
}

/**
 * Connect the store to a fake socket without any REST resync traffic, with the
 * live dataset installed the way `connectStream` expects it (a game is selected).
 */
/**
 * Connect with an already-loaded series for RELIANCE.
 *
 * The chart dataset now carries its identity, so a frame is only merged into a
 * series whose game, symbol and window match the active selection. A test that
 * wants to observe merging has to say which instrument it is looking at -- exactly
 * the information whose absence caused the cross-symbol bug.
 */
function connect(initial: CandleBar[] = []): FakeWebSocket {
  vi.spyOn(useTerminalStore.getState(), "resyncFromServer").mockResolvedValue(undefined);
  useTerminalStore.setState({
    activeGameId: "game-1",
    selectedSymbol: "RELIANCE",
    candles: initial,
    chartDataset: {
      ...EMPTY_DATASET,
      gameId: "game-1",
      symbol: "RELIANCE",
      window: "candles",
      generation: 1,
      // READY even when empty: these tests exercise the stream appending to an
      // already-installed series, not the loading lifecycle (which
      // `chart_dataset_lifecycle.test.ts` covers).
      status: "READY",
      candles: initial,
    },
  });
  useTerminalStore.getState().connectStream("game-1");
  const socket = FakeWebSocket.instances.at(-1);
  if (!socket) throw new Error("socket was not created");
  socket.onopen?.();
  return socket;
}

const bar = (index: number, overrides: Partial<CandleBar> = {}): CandleBar => ({
  time: CANDLE_EPOCH + index * 10,
  bucket_start: null,
  open: 100 + index,
  high: 108 + index,
  low: 96 + index,
  close: 104 + index,
  volume: 1_000 + index,
  sequence_no: index + 1,
  candle_index: index,
  is_final: true,
  direction: "BULLISH",
  formation_pct: 100,
  source_sequence_no: index + 1,
  event_markers: [],
  ...overrides,
});

const candleFrame = (candle: CandleBar, completed = true) => ({
  symbol: "RELIANCE",
  candle,
  ...(completed ? {} : {}),
});

/**
 * Deliver one candle frame as the backend does: CANDLE_COMPLETED for a record that
 * just closed, CANDLE_UPDATE for the forming candle. The symbol defaults to the one
 * on screen, because the client only applies frames for the selected instrument.
 */
function emitCandle(socket: FakeWebSocket, candle: CandleBar, completed = true) {
  socket.emit(completed ? "CANDLE_COMPLETED" : "CANDLE_UPDATE", {
    symbol: useTerminalStore.getState().selectedSymbol,
    candle: { ...candle, is_final: undefined },
  });
}

function series() {
  return useTerminalStore.getState().candles;
}

describe("streamed candle buffer", () => {
  it("keeps all 23 completed candles of one catch-up burst before a single flush", () => {
    const socket = connect();
    const burst = Array.from({ length: 23 }, (_, i) => bar(i));
    for (const candle of burst) emitCandle(socket, candle);

    // Nothing is written until the frame runs: one batch, not 23 store updates.
    expect(series()).toHaveLength(0);
    expect(frames).toHaveLength(1);

    flushFrame();

    expect(series().map((c) => c.time)).toEqual(burst.map((c) => c.time));
    expect(series().map((c) => c.sequence_no)).toEqual(burst.map((c) => c.sequence_no));
    // Gap-free and duplicate-free.
    for (let i = 1; i < series().length; i += 1) {
      expect(series()[i].time).toBeGreaterThan(series()[i - 1].time);
    }
  });

  it("coalesces several updates of one forming candle to its latest state", () => {
    const socket = connect();
    const forming = (close: number, pct: number) =>
      bar(0, { is_final: false, close, formation_pct: pct });
    emitCandle(socket, forming(101, 20), false);
    emitCandle(socket, forming(103, 55), false);
    emitCandle(socket, forming(106, 90), false);
    flushFrame();

    expect(series()).toHaveLength(1);
    expect(series()[0].close).toBe(106);
    expect(series()[0].formation_pct).toBe(90);
  });

  it("never downgrades a completed candle with a stale provisional update", () => {
    const socket = connect();
    const completed = bar(3, { is_final: true, close: 120 });
    emitCandle(socket, completed);
    flushFrame();
    expect(series()[0].is_final).toBe(true);

    // Same timestamp, arriving late, still marked provisional.
    emitCandle(socket, bar(3, { is_final: false, close: 111, formation_pct: 40 }), false);
    flushFrame();

    expect(series()).toHaveLength(1);
    expect(series()[0].is_final).toBe(true);
    expect(series()[0].close).toBe(120);

    // And inside a single unflushed batch.
    const socket2 = connect();
    emitCandle(socket2, bar(9, { is_final: false, close: 90 }), false);
    emitCandle(socket2, bar(9, { is_final: true, close: 99 }));
    emitCandle(socket2, bar(9, { is_final: false, close: 123 }), false);
    flushFrame();
    const only = series()[0];
    expect(only?.time).toBe(CANDLE_EPOCH + 90);
    expect(only?.is_final).toBe(true);
    expect(only?.close).toBe(99);
  });

  it("sorts out-of-order events into one ascending series", () => {
    const socket = connect();
    emitCandle(socket, bar(5));
    emitCandle(socket, bar(2));
    emitCandle(socket, bar(8));
    emitCandle(socket, bar(0));
    emitCandle(socket, bar(4));
    flushFrame();

    expect(series().map((c) => c.sequence_no)).toEqual([1, 3, 5, 6, 9]);
    expect(series().map((c) => c.time)).toEqual(
      [...series().map((c) => c.time)].sort((a, b) => a - b)
    );
  });

  it("produces no duplicate timestamps from repeated completed events", () => {
    const socket = connect();
    emitCandle(socket, bar(1));
    emitCandle(socket, bar(1));
    emitCandle(socket, bar(2));
    emitCandle(socket, bar(2));
    flushFrame();
    emitCandle(socket, bar(2));
    emitCandle(socket, bar(1));
    flushFrame();

    expect(series().map((c) => c.time)).toEqual([CANDLE_EPOCH + 10, CANDLE_EPOCH + 20]);
  });

  it("drops candles buffered before a symbol/epoch replacement", async () => {
    const socket = connect();
    emitCandle(socket, bar(0));

    // A dataset swap: the new series is authoritative, the buffered record stale.
    const replacement = [bar(40), bar(41), bar(42)];
    vi.mocked(exchangeApi.getCandles).mockResolvedValue({
      symbol: "TCS",
      window: "candles",
      candles: replacement,
    } as Awaited<ReturnType<typeof exchangeApi.getCandles>>);
    vi.mocked(exchangeApi.getStockDetailAndBook).mockResolvedValue({
      book: null,
      factorExposures: [],
    } as unknown as Awaited<ReturnType<typeof exchangeApi.getStockDetailAndBook>>);
    useTerminalStore.setState({ selectedSymbol: "TCS" });

    const refreshing = useTerminalStore.getState().refreshSymbolData("TCS");
    flushFrame(); // the stale record is dropped here, before the new dataset lands
    await refreshing;
    flushFrame();

    expect(series().map((c) => c.sequence_no)).toEqual([41, 42, 43]);

    // Live records for the new dataset are accepted again.
    emitCandle(socket, bar(43));
    flushFrame();
    expect(series().map((c) => c.sequence_no)).toEqual([41, 42, 43, 44]);
  });

  it("drops buffered candles when the stream disconnects", () => {
    const socket = connect();
    emitCandle(socket, bar(0));
    useTerminalStore.getState().disconnectStream();
    flushFrame();

    expect(series()).toHaveLength(0);
    expect(socket.closed).toBe(true);
  });

  it("preserves every distinct record of a reconnect catch-up batch", () => {
    const socket = connect();

    // First a completed run, then a reconnect burst that re-delivers the last
    // completed record plus every record missed while the socket was down.
    for (const candle of [bar(0), bar(1), bar(2)]) emitCandle(socket, candle);
    flushFrame();

    const burst = [bar(2), bar(3), bar(4), bar(5)];
    for (const candle of burst) emitCandle(socket, candle);
    flushFrame();

    expect(series().map((c) => c.sequence_no)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("reports distinct, merged and sequenced counts for each batch", () => {
    const debug = vi.mocked(console.debug);
    const socket = connect();
    const burst = Array.from({ length: 23 }, (_, i) => bar(i));
    for (const candle of burst) emitCandle(socket, candle);
    flushFrame();

    // A catch-up burst: 23 distinct timestamps in, 23 distinct records out, no loss
    // and no gap in the authoritative ordinals.
    const catchUp = debug.mock.calls.map((args) => String(args[0])).find((line) => line.includes("flush:"));
    expect(catchUp).toContain("distinct=23");
    expect(catchUp).toContain("new=23");
    expect(catchUp).toContain("coalesced=0");
    expect(catchUp).toContain("series=0->23");
    expect(catchUp).toContain("missing=0");
    expect(catchUp).toContain("downgrades=0");
    expect(catchUp).toContain("seq_gaps=0");

    // A lone forming tick is the normal case and stays quiet.
    debug.mockClear();
    emitCandle(socket, bar(22, { is_final: false, close: 130 }), false);
    flushFrame();
    expect(debug.mock.calls.some((args) => String(args[0]).includes("flush:"))).toBe(false);

    // A forming tick batched with the next completed record reports both.
    emitCandle(socket, bar(22, { is_final: false, close: 131 }), false);
    emitCandle(socket, bar(23));
    flushFrame();
    const tick = debug.mock.calls.map((args) => String(args[0])).find((line) => line.includes("flush:"));
    expect(tick).toContain("distinct=2");
    expect(tick).toContain("coalesced=1");
    expect(tick).toContain("series=23->24");
  });

  it("writes the store once per frame regardless of frame count", () => {
    const socket = connect();
    const writes: number[] = [];
    const unsubscribe = useTerminalStore.subscribe((state) => writes.push(state.candles.length));

    for (let i = 0; i < 40; i += 1) emitCandle(socket, bar(i));
    expect(writes).toHaveLength(0);
    flushFrame();
    unsubscribe();

    // One notification for the whole burst, carrying all 40 records.
    expect(writes).toEqual([40]);
  });
});
