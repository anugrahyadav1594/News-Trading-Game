import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTerminalStore } from "@/store/terminalStore";
import { exchangeApi, normalizePortfolio } from "@/lib/api";

/**
 * The account-sync path through the real store and a fake socket.
 *
 * The store is the last place a stale P&L can be introduced: a snapshot applied in
 * the wrong order, or a snapshot that never arrives so the table keeps showing a
 * position that no longer exists. These tests drive `PORTFOLIO_SNAPSHOT` frames
 * exactly as the backend emits them and assert what the participant ends up seeing.
 */

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    exchangeApi: {
      ...actual.exchangeApi,
      getPortfolio: vi.fn(),
      listOrders: vi.fn(),
      listMyTrades: vi.fn(),
      getCandles: vi.fn(),
      getStockDetailAndBook: vi.fn(),
      getFullState: vi.fn(),
    },
  };
});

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
  emit(event: string, payload: Sent) {
    this.onmessage?.({ data: JSON.stringify({ event, payload }) });
  }
}

function snapshot(
  version: number,
  overrides: Partial<Sent> = {}
): Sent {
  return {
    game_participant_id: "seat-1",
    portfolio_version: version,
    server_timestamp: "2026-12-11T10:00:00.000Z",
    transaction_fee_bps: "0",
    available_cash: "1000000.0000",
    order_reserved_cash: "0",
    short_proceeds_locked: "0",
    short_margin_locked: "0",
    unfunded_settlement_debt: "0",
    realized_pnl: "0.0000",
    unrealized_long_pnl: "95.0000",
    unrealized_short_pnl: "0.0000",
    unrealized_pnl_total: "95.0000",
    long_market_value: "10100.0000",
    short_liability: "0.0000",
    net_worth: "1010100.0000",
    initial_net_worth: "500000",
    return_pct: "102.02",
    long_holdings: [
      {
        stock_id: "s1",
        symbol: "RELIANCE",
        position_id: "g:s1:LONG",
        total_shares: 100,
        available_shares: 100,
        reserved_shares: 0,
        avg_entry_price: "100.0500",
        mark_price: "101.0000",
        market_value: "10100.0000",
        unrealized_pnl: "95.0000",
        estimated_close_price: "100.9500",
        executable_pnl: "90.0000",
        quote_timestamp: "2026-12-11T10:00:00.000Z",
      },
    ],
    short_positions: [],
    ...overrides,
  };
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
  vi.stubGlobal("window", {
    location: { protocol: "http:", host: "localhost:3000" },
    localStorage: { getItem: () => null },
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => undefined,
  } as unknown as Window & typeof globalThis);
  useTerminalStore.setState({
    portfolio: null,
    orders: [],
    trades: [],
    activeGameId: "game-1",
    activeGame: { game_id: "game-1", joined: true } as never,
    wsStatus: "DISCONNECTED",
    accountFreshness: {
      portfolioVersion: 0,
      serverTimestamp: null,
      appliedAt: null,
      source: null,
      quotes: { status: "NO_QUOTE", ageMs: null },
    },
  });
});

function connect() {
  vi.spyOn(useTerminalStore.getState(), "resyncFromServer").mockResolvedValue(undefined);
  useTerminalStore.getState().connectStream("game-1");
  const socket = FakeWebSocket.instances.at(-1);
  if (!socket) throw new Error("socket was not created");
  socket.onopen?.();
  return socket;
}

describe("PORTFOLIO_SNAPSHOT application", () => {
  it("applies the complete snapshot from the socket without a REST read", () => {
    const socket = connect();
    socket.emit("PORTFOLIO_SNAPSHOT", snapshot(4));

    const state = useTerminalStore.getState();
    expect(state.portfolio?.portfolio_version).toBe(4);
    expect(state.portfolio?.long_holdings).toHaveLength(1);
    // The row's executable close price came through the socket, so the positions
    // table no longer depends on a follow-up request to be correct.
    expect(state.portfolio?.long_holdings[0].executable_price).toBe("100.9500");
    expect(state.accountFreshness.portfolioVersion).toBe(4);
    expect(state.accountFreshness.source).toBe("SOCKET");
  });

  it("refuses an older snapshot that arrives late", () => {
    const socket = connect();
    socket.emit("PORTFOLIO_SNAPSHOT", snapshot(9, { realized_pnl: "120.0000" }));
    expect(useTerminalStore.getState().portfolio?.portfolio_version).toBe(9);

    // A REST read issued before the close lands afterwards, carrying the account
    // as it was: the position must NOT come back.
    socket.emit("PORTFOLIO_SNAPSHOT", snapshot(8, { realized_pnl: "0.0000" }));
    const after = useTerminalStore.getState();
    expect(after.portfolio?.portfolio_version).toBe(9);
    expect(after.portfolio?.realized_pnl).toBe("120.0000");
  });

  it("applies a same-version snapshot so newer marks are not ignored", () => {
    const socket = connect();
    socket.emit("PORTFOLIO_SNAPSHOT", snapshot(5, { unrealized_long_pnl: "95.0000" }));
    socket.emit("PORTFOLIO_SNAPSHOT", snapshot(5, { unrealized_long_pnl: "205.0000" }));
    expect(useTerminalStore.getState().portfolio?.unrealized_long_pnl).toBe("205.0000");
  });

  it("clears the position when the snapshot reports it flat", () => {
    const socket = connect();
    socket.emit("PORTFOLIO_SNAPSHOT", snapshot(10));
    // After a full close the server keeps the book in the payload at zero.
    socket.emit(
      "PORTFOLIO_SNAPSHOT",
      snapshot(11, {
        realized_pnl: "90.0000",
        unrealized_long_pnl: "0.0000",
        unrealized_pnl_total: "0.0000",
        long_market_value: "0.0000",
        long_holdings: [
          {
            stock_id: "s1",
            symbol: "RELIANCE",
            position_id: "g:s1:LONG",
            total_shares: 0,
            available_shares: 0,
            reserved_shares: 0,
            avg_entry_price: "0.0000",
            mark_price: null,
            market_value: "0.0000",
            unrealized_pnl: "0.0000",
            quote_status: "NO_POSITION",
          },
        ],
      })
    );
    const state = useTerminalStore.getState();
    expect(state.portfolio?.portfolio_version).toBe(11);
    expect(state.portfolio?.long_holdings[0].total_quantity).toBe(0);
    expect(state.portfolio?.realized_pnl).toBe("90.0000");
    // The cash the server reported is what is on screen -- not a locally guessed value.
    expect(state.portfolio?.available_cash).toBe("1000000.0000");
  });

  it("marks quotes live from a market frame", () => {
    const socket = connect();
    socket.emit("MARKET_TICK", {
      server_time: new Date().toISOString(),
      stocks: [
        {
          symbol: "RELIANCE",
          official_mtm_price: "101.0000",
          best_bid: "100.9500",
          best_ask: "101.0500",
          quote_timestamp: new Date().toISOString(),
        },
      ],
    });
    expect(useTerminalStore.getState().accountFreshness.quotes.status).toBe("LIVE");
  });
});

describe("refreshPrivateData ordering", () => {
  it("does not let an older response overwrite a newer snapshot", async () => {
    const socket = connect();
    socket.emit("PORTFOLIO_SNAPSHOT", snapshot(20, { realized_pnl: "300.0000" }));

    // A REST read that started earlier returns the pre-close account.
    vi.mocked(exchangeApi.getPortfolio).mockResolvedValue(
      normalizePortfolio(snapshot(19, { realized_pnl: "0.0000" }))
    );
    vi.mocked(exchangeApi.listOrders).mockResolvedValue({ orders: [] });
    vi.mocked(exchangeApi.listMyTrades).mockResolvedValue({ trades: [] });

    await useTerminalStore.getState().refreshPrivateData();
    expect(useTerminalStore.getState().portfolio?.realized_pnl).toBe("300.0000");
  });

  it("discards a response issued for a game the participant has left", async () => {
    vi.mocked(exchangeApi.getPortfolio).mockResolvedValue(
      normalizePortfolio(snapshot(3, { available_cash: "111.0000" }))
    );
    vi.mocked(exchangeApi.listOrders).mockResolvedValue({ orders: [] });
    vi.mocked(exchangeApi.listMyTrades).mockResolvedValue({ trades: [] });

    const pending = useTerminalStore.getState().refreshPrivateData();
    // The switch happens while the request is in flight.
    useTerminalStore.setState({ activeGameId: "game-2" });
    await pending;
    expect(useTerminalStore.getState().portfolio).toBeNull();
  });
});
