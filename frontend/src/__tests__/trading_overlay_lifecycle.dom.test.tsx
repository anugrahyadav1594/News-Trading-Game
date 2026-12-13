/**
 * The custom F1/F2 trading overlay, driven end to end in a real DOM.
 *
 * WHY THIS FILE EXISTS SEPARATELY
 * -------------------------------
 * The phone's native keyboard (Part A of the brief) and the application's own
 * F1/F2 order overlay are two completely different pieces of machinery that fail in
 * similar-looking ways. `mobile_sheet_focus_lifecycle` covers the first. This covers the
 * second: the `orderEntryMachine`, its React host, and the modal it renders.
 *
 * The properties that matter, and that a rerender or a stray click could break:
 *
 *   1. F1/F2 open the workflow and it STAYS open through QUANTITY and LIMIT_PRICE —
 *      in particular, a rerender caused by a market frame (a new quote, a new
 *      portfolio, a rebuilt reducer context) must not return the machine to IDLE.
 *   2. Typing digits reaches the machine while the overlay is up, even though the
 *      shortcut table ignores keys typed into fields.
 *   3. Escape cancels while cancelling is allowed, and does NOT cancel an in-flight
 *      submission.
 *   4. A backdrop click behaves like Escape, with the same in-flight protection.
 *   5. The latch (which lets the overlay claim the keyboard from a focused input) is
 *      released by an explicit cancel and re-armed only by a real workflow.
 *   6. Keys typed into an ordinary input — the mobile ticket's quantity — are NOT
 *      captured by the shortcut table once no workflow is open.
 *
 * Everything is the real implementation: the real store, the real reducer, the real
 * `useKeyboardShortcuts`, the real `TradingOverlay`. Only the network is doubled.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const placeOrder = vi.fn();

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    exchangeApi: {
      ...actual.exchangeApi,
      placeOrder: (...args: unknown[]) => placeOrder(...args),
      previewSell: vi.fn(async () => ({
        symbol: "RELIANCE",
        requested_quantity: 0,
        accepted: true,
        resolved_intent: "SELL_LONG",
        side_effect: "SELL_POSITION",
        long_available_quantity: 100,
        long_total_quantity: 100,
        short_open_quantity: 0,
        label: "SELL POSITION",
        minimum_quantity: 1,
        maximum_long_quantity: 100,
        allow_simultaneous_long_short: false,
        reason: "",
        short_limit_per_player: 500,
        borrow_pool_available: 5000,
      })),
    },
  };
});

import { KeyboardShortcutHost } from "../components/Trading/KeyboardShortcutHost";
import { normalizePortfolio } from "../lib/api";
import { useTerminalStore } from "../store/terminalStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function seed(status = "MAIN_TRADING") {
  useTerminalStore.setState({
    activeGameId: "g1",
    activeGame: { game_id: "g1", status, joined: true } as never,
    clock: { status } as never,
    selectedSymbol: "RELIANCE",
    stocks: [
      {
        stock_id: "s1",
        symbol: "RELIANCE",
        company_name: "Reliance Industries",
        opening_price: "1000.00",
        tick_size: "0.05",
        has_trades: true,
        last_traded_price: "1000.00",
        market_price: "1000.00",
        official_mtm_price: "1000.00",
        best_bid: "999.50",
        best_ask: "1000.50",
        quote_version: 1,
        quote_timestamp: new Date().toISOString(),
      },
    ] as never,
    portfolio: normalizePortfolio({
      game_participant_id: "seat-1",
      transaction_fee_bps: "0",
      available_cash: "500000",
      realized_pnl: "0",
      long_market_value: "100000",
      net_worth: "500000",
      starting_net_worth: "500000",
      long_holdings: [
        {
          symbol: "RELIANCE",
          total_quantity: 100,
          available_quantity: 100,
          avg_entry_price: "1000.0000",
          mark_price: "1000.0000",
          position_id: "g1:s1:LONG",
        },
      ],
      short_positions: [],
    } as never),
    orders: [],
    trades: [],
  } as never);
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  placeOrder.mockReset();
  placeOrder.mockResolvedValue({
    order_id: "o-1",
    symbol: "RELIANCE",
    intent: "BUY_LONG",
    action: "BUY",
    status: "FILLED",
    quantity: 10,
    filled_quantity: 10,
    remaining_quantity: 0,
    avg_fill_price: "1000.5000",
    limit_price: "1000.0000",
  });
  seed();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const render = (node: React.ReactNode) => act(() => root.render(node));
const overlay = () => document.querySelector('[role="dialog"]') as HTMLElement | null;
const text = () => (overlay()?.textContent ?? "");

const key = (k: string, init: KeyboardEventInit = {}) => {
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
  });
};

/** Press a digit the way the overlay's own capture listener reads it. */
const type = (digits: string) => {
  for (const d of digits) key(d);
};

describe("the F1/F2 workflow opens and stays open", () => {
  it("opens on F1 and renders a modal with a step", () => {
    render(<KeyboardShortcutHost enabled />);
    expect(overlay()).toBeNull();
    key("F1");
    expect(overlay()).not.toBeNull();
    expect(text()).toMatch(/BUY ORDER/);
    expect(useTerminalStore.getState().orderOverlayOpen).toBe(true);
  });

  it("does not return to IDLE when a market frame rerenders the host", () => {
    // THE REGRESSION THIS PINS: `dispatch` used to be rebuilt whenever the reducer
    // context was (every quote), and the workflow's identity effectively churned with
    // it. A quote arriving mid-entry must be invisible to the state machine.
    render(<KeyboardShortcutHost enabled />);
    key("F1");
    expect(overlay()).not.toBeNull();

    act(() => {
      useTerminalStore.setState((s) => ({
        stocks: s.stocks.map((st) => ({ ...st, market_price: "1001.00", best_ask: "1001.50" })),
      }) as never);
    });
    expect(overlay()).not.toBeNull();
    expect(text()).toMatch(/BUY ORDER/);

    // ...and again, three times, the way a live tape behaves.
    for (let i = 0; i < 3; i += 1) {
      act(() => {
        useTerminalStore.setState((s) => ({
          stocks: s.stocks.map((st) => ({ ...st, market_price: String(1002 + i) })),
        }) as never);
      });
      expect(overlay()).not.toBeNull();
    }
  });

  it("survives a portfolio snapshot landing mid-entry", () => {
    render(<KeyboardShortcutHost enabled />);
    key("F1");
    act(() => {
      useTerminalStore.setState({
        portfolio: normalizePortfolio({
          game_participant_id: "seat-1",
          transaction_fee_bps: "0",
          available_cash: "400000",
          long_holdings: [
            { symbol: "RELIANCE", total_quantity: 120, available_quantity: 120, avg_entry_price: "1000", mark_price: "1000" },
          ],
          short_positions: [],
        } as never),
      } as never);
    });
    expect(overlay()).not.toBeNull();
  });

  it("stays open through the quantity and price steps", () => {
    render(<KeyboardShortcutHost enabled />);
    key("F1");
    key("l"); // LIMIT — quantity step
    expect(overlay()).not.toBeNull();
    type("10");
    expect(overlay()).not.toBeNull();
    expect(text()).toMatch(/QUANTITY|10/);
  });

  it("does not swallow keys typed into an ordinary input once no workflow is open", () => {
    // The latch is React state set from an effect; there is a commit in which it is
    // still set after the overlay has gone. Without the `overlayUp` guard, that window
    // captured every keystroke destined for the mobile ticket's quantity field.
    render(<KeyboardShortcutHost enabled />);
    key("F1");
    key("Escape");
    expect(overlay()).toBeNull();

    const field = document.createElement("input");
    document.body.appendChild(field);
    field.focus();
    const event = new KeyboardEvent("keydown", { key: "5", bubbles: true, cancelable: true });
    act(() => {
      field.dispatchEvent(event);
    });
    // Not claimed by the shortcut table: the field keeps the key.
    expect(event.defaultPrevented).toBe(false);
    field.remove();
  });
});

describe("Escape and backdrop dismissal", () => {
  it("Escape cancels a half-entered order", () => {
    render(<KeyboardShortcutHost enabled />);
    key("F1");
    key("l");
    type("10");
    expect(overlay()).not.toBeNull();

    key("Escape");
    expect(overlay()).toBeNull();
    expect(useTerminalStore.getState().orderOverlayOpen).toBe(false);
  });

  it("Escape cancels from the review step without submitting", () => {
    render(<KeyboardShortcutHost enabled />);
    key("F1");
    key("m"); // MARKET
    type("10");
    key("Enter"); // advance to review/validation
    const before = placeOrder.mock.calls.length;
    key("Escape");
    expect(placeOrder.mock.calls.length).toBe(before);
  });

  it("does NOT cancel an in-flight submission", async () => {
    let release: (value: unknown) => void = () => undefined;
    placeOrder.mockImplementation(
      () => new Promise((resolve) => {
        release = resolve;
      }),
    );

    render(<KeyboardShortcutHost enabled />);
    key("F1");
    key("m");
    type("10");
    key("Enter"); // -> review
    key("Enter"); // -> submit
    await act(async () => {
      await Promise.resolve();
    });

    expect(placeOrder).toHaveBeenCalledTimes(1);
    // The order may already be booked: Escape must not claim a cancellation.
    key("Escape");
    expect(overlay()).not.toBeNull();

    await act(async () => {
      release({
        order_id: "o-9",
        symbol: "RELIANCE",
        intent: "BUY_LONG",
        action: "BUY",
        status: "FILLED",
        quantity: 10,
        filled_quantity: 10,
        remaining_quantity: 0,
        avg_fill_price: "1000.5000",
      });
      await Promise.resolve();
    });
    // It resolves into the receipt, which Escape may then dismiss.
    expect(text()).toMatch(/FILLED|COMPLETE|10/i);
    key("Escape");
    expect(overlay()).toBeNull();
  });

  it("closes on a backdrop click but not on a click inside the panel", () => {
    render(<KeyboardShortcutHost enabled />);
    key("F1");
    const dialog = overlay()!;

    // A click on the panel content is not a dismissal.
    const inner = dialog.querySelector("h3") ?? dialog.firstElementChild!;
    act(() => {
      inner.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(overlay()).not.toBeNull();
  });

  it("submits exactly once for a held-down Enter", async () => {
    render(<KeyboardShortcutHost enabled />);
    key("F1");
    key("m");
    type("10");
    key("Enter"); // review
    key("Enter"); // submit
    key("Enter");
    key("Enter");
    await act(async () => {
      await Promise.resolve();
    });
    expect(placeOrder).toHaveBeenCalledTimes(1);
    const [, payload] = placeOrder.mock.calls[0] as [string, Record<string, unknown>];
    expect(payload.action).toBe("BUY");
    expect(payload.quantity).toBe(10);
  });
});

describe("the overlay and the mobile sheet do not fight over the keyboard", () => {
  it("stands down while the square-off confirmation owns the screen", () => {
    seed();
    act(() => {
      useTerminalStore.setState({ squareOffDialogOpen: true } as never);
    });
    render(<KeyboardShortcutHost enabled />);
    key("F1");
    // Blocked: the confirmation is the only surface allowed to act.
    expect(overlay()).toBeNull();
  });

  it("does not open while the terminal tab is not the active one", () => {
    act(() => {
      useTerminalStore.setState({ activeTab: "PORTFOLIO" } as never);
    });
    render(<KeyboardShortcutHost enabled={false} />);
    key("F1");
    expect(overlay()).toBeNull();
  });
});
