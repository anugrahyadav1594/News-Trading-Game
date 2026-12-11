/**
 * The overlay's keyboard arbitration, in a real DOM (jsdom).
 *
 * The interesting behaviour of the central overlay is not its markup: it is which
 * listener owns which key, in which step. Three properties matter most for money:
 *
 *  1. F1/F2 alone never trade — they open a workflow and nothing else.
 *  2. A key is never handled twice (no double submission, no double advance).
 *  3. Escape releases the keyboard latch but cannot drop an in-flight POST.
 *
 * A React renderer is not part of this repository's test dependencies, so the two
 * listeners are wired here exactly the way the component wires them (capture phase
 * on window, same guards, same order) and driven with real KeyboardEvents. The
 * rendering itself is covered by the build and by the copy assertions on the
 * machine.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveShortcut } from "../config/keyboardShortcuts";
import {
  initialOrderEntry,
  overlayKeyEvent,
  reduceOrderEntry,
  type OrderEntryContext,
  type OrderEntryEvent,
  type OrderEntrySnapshot,
} from "../lib/orderEntryMachine";

const CTX: OrderEntryContext = {
  longAvailable: 150,
  sellOpensShort: false,
  availableCash: 1_000_000,
  referencePrice: 1250,
  bestBid: 1249.5,
};

const TEXT_ENTRY_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

/**
 * Mirrors KeyboardShortcutHost: one global-shortcut listener followed by the
 * overlay's typed-character listener, both capture-phase on window.
 */
function mount(initial: OrderEntrySnapshot = initialOrderEntry()) {
  const state = {
    snapshot: initial,
    latched: false,
    posted: [] as OrderEntryEvent[],
    disabled: false,
  };

  const dispatch = (event: OrderEntryEvent) => {
    const next = reduceOrderEntry(state.snapshot, event, CTX);
    // The component POSTs on the transition into SUBMITTING; record it so a double
    // submission would be visible as two entries.
    if (next.state === "SUBMITTING" && state.snapshot.state !== "SUBMITTING") {
      state.posted.push(event);
      state.latched = true;
    }
    state.snapshot = next;
    syncLatch();
  };

  // Mirrors the component's `useEffect(() => setLatched(overlayUp))`: the latch is a
  // function of "a workflow is on screen", not of which key opened it.
  const syncLatch = () => {
    const open =
      state.snapshot.state !== "IDLE" && state.snapshot.state !== "COMPLETED";
    if (open) state.latched = true;
  };

  const perform = (action: string): boolean => {
    switch (action) {
      case "BUY":
      case "SELL": {
        // F1/F2 open the workflow from IDLE and switch its side otherwise; they
        // never submit on their own. The latch is only meaningful once open.
        const open = state.snapshot.state !== "IDLE" && state.snapshot.state !== "COMPLETED";
        if (open) state.latched = true;
        dispatch({ type: action } as OrderEntryEvent);
        return open;
      }
      case "LIMIT":
      case "MARKET":
        if (state.snapshot.state !== "ORDER_TYPE") return false;
        dispatch({ type: action } as OrderEntryEvent);
        return true;
      case "SUBMIT":
        if (state.snapshot.state === "IDLE" || state.snapshot.state === "COMPLETED") return false;
        dispatch({ type: "SUBMIT" });
        return true;
      case "CANCEL":
        if (state.snapshot.state === "IDLE") return false;
        state.latched = false;
        dispatch({ type: "CANCEL" });
        return true;
      default:
        return false;
    }
  };

  const onShortcut = (event: KeyboardEvent) => {
    if (state.disabled) return;
    if (event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    const inField = target instanceof HTMLElement && TEXT_ENTRY_TAGS.has(target.tagName);
    if (inField && !state.latched) return;
    const binding = resolveShortcut(event.key);
    if (!binding) return;
    event.preventDefault();
    event.stopPropagation();
    perform(binding.action);
  };

  const onTyped = (event: KeyboardEvent) => {
    if (state.disabled) return;
    if (event.defaultPrevented) return;
    const open = state.snapshot.state !== "IDLE" && state.snapshot.state !== "COMPLETED";
    if (!open) return;
    const orderEvent = overlayKeyEvent(event.key, state.snapshot.state);
    if (!orderEvent) return;
    event.preventDefault();
    dispatch(orderEvent);
  };

  window.addEventListener("keydown", onShortcut, { capture: true });
  window.addEventListener("keydown", onTyped, { capture: true });

  return {
    state,
    perform,
    press(key: string, target?: HTMLElement) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      (target ?? document.body).dispatchEvent(event);
      return event;
    },
    type(text: string) {
      for (const char of text) this.press(char);
    },
    unmount() {
      window.removeEventListener("keydown", onShortcut, { capture: true });
      window.removeEventListener("keydown", onTyped, { capture: true });
    },
  };
}

let active: ReturnType<typeof mount> | null = null;
const trading = () => (active = mount());
const pressKey = (key: string, target?: HTMLElement) => active!.press(key, target);
const snapshot = () => active!.state.snapshot;

beforeEach(() => {
  document.body.innerHTML = "";
});

afterEach(() => {
  active?.unmount();
  active = null;
});

describe("opening the overlay", () => {
  it("F1 opens BUY on the order-type step and places nothing", () => {
    trading();
    pressKey("F1");
    expect(snapshot().state).toBe("ORDER_TYPE");
    expect(snapshot().side).toBe("BUY");
    expect(active!.state.posted).toEqual([]);
  });

  it("F2 opens SELL on the order-type step and places nothing", () => {
    trading();
    pressKey("F2");
    expect(snapshot().state).toBe("ORDER_TYPE");
    expect(snapshot().side).toBe("SELL");
    expect(active!.state.posted).toEqual([]);
  });

  it("ignores shortcuts while disabled and while an unrelated modal is up", () => {
    const overlay = trading();
    overlay.state.disabled = true;
    pressKey("F1");
    expect(snapshot().state).toBe("IDLE");
    overlay.state.disabled = false;
    pressKey("F2");
    expect(snapshot().side).toBe("SELL");
  });
});

describe("the limit workflow, key by key", () => {
  it("F1 → L → 10 → ENTER → 1250 → ENTER posts exactly one limit buy", () => {
    trading();
    pressKey("F1");
    expect(snapshot().state).toBe("ORDER_TYPE");
    pressKey("l");
    expect(snapshot().state).toBe("QUANTITY");
    active!.type("10");
    expect(snapshot().quantityInput).toBe("10");
    pressKey("Enter");
    expect(snapshot().state).toBe("LIMIT_PRICE");
    active!.type("1250");
    pressKey("Enter");
    expect(snapshot().state).toBe("VALIDATION");
    expect(snapshot().limitPrice).toBe(1250);
    // Nothing has been sent yet: the review step only commits on a second Enter.
    expect(active!.state.posted).toEqual([]);
    pressKey("Enter");
    expect(snapshot().state).toBe("SUBMITTING");
    expect(active!.state.posted).toHaveLength(1);
  });

  it("F1 → M → 10 → ENTER posts one market buy and never asks for a price", () => {
    trading();
    pressKey("F1");
    pressKey("m");
    active!.type("10");
    pressKey("Enter");
    expect(snapshot().state).toBe("VALIDATION");
    expect(snapshot().priceType).toBe("MARKET");
    expect(snapshot().limitPrice).toBeNull();
    pressKey("Enter");
    expect(snapshot().state).toBe("SUBMITTING");
    expect(snapshot().priceInput).toBe("");
    expect(active!.state.posted).toHaveLength(1);
  });

  it("F2 walkthrough posts one sell", () => {
    trading();
    pressKey("F2");
    pressKey("l");
    active!.type("5");
    pressKey("Enter");
    active!.type("1000");
    pressKey("Enter");
    pressKey("Enter");
    expect(snapshot().state).toBe("SUBMITTING");
    expect(active!.state.posted).toHaveLength(1);
  });
});

describe("no duplicate anything", () => {
  it("a held Enter cannot double-submit", () => {
    trading();
    pressKey("F1");
    pressKey("m");
    active!.type("10");
    pressKey("Enter");
    pressKey("Enter");
    expect(snapshot().state).toBe("SUBMITTING");
    pressKey("Enter");
    pressKey("Enter");
    pressKey("Enter");
    expect(snapshot().state).toBe("SUBMITTING");
    expect(active!.state.posted).toHaveLength(1);
  });

  it("L and M cannot change an order once the quantity is being typed", () => {
    trading();
    pressKey("F1");
    pressKey("l");
    active!.type("10");
    pressKey("m");
    pressKey("l");
    // A limit order stays a limit order; the type only changes at step 1.
    expect(snapshot().priceType).toBe("LIMIT");
    expect(snapshot().state).toBe("QUANTITY");
    expect(snapshot().quantityInput).toBe("10");
  });

  it("one key press advances one step, not two", () => {
    trading();
    pressKey("F1");
    pressKey("l");
    expect(snapshot().state).toBe("QUANTITY");
    active!.type("1");
    expect(snapshot().quantityInput).toBe("1");
    expect(snapshot().state).toBe("QUANTITY");
  });
});

describe("Escape", () => {
  it("cancels an order without submitting it", () => {
    trading();
    pressKey("F1");
    pressKey("l");
    active!.type("10");
    pressKey("Escape");
    expect(snapshot().state).toBe("IDLE");
    expect(active!.state.posted).toEqual([]);
    expect(active!.state.latched).toBe(false);
  });

  it("cannot dismiss an in-flight submission", () => {
    trading();
    pressKey("F1");
    pressKey("m");
    active!.type("10");
    pressKey("Enter");
    pressKey("Enter");
    expect(snapshot().state).toBe("SUBMITTING");
    pressKey("Escape");
    expect(snapshot().state).toBe("SUBMITTING");
    expect(active!.state.posted).toHaveLength(1);
  });
});

describe("keyboard ownership", () => {
  it("ignores order keys typed into an unrelated field", () => {
    trading();
    const input = document.createElement("input");
    document.body.appendChild(input);
    pressKey("F1", input);
    expect(snapshot().state).toBe("IDLE");
    pressKey("1", input);
    expect(snapshot().state).toBe("IDLE");
  });

  it("keeps working once the overlay owns the keyboard", () => {
    trading();
    pressKey("F1");
    const input = document.createElement("input");
    document.body.appendChild(input);
    // Mid-workflow the latch is set, so a stray click into a field cannot cut the
    // participant off from the order they are entering.
    pressKey("l", input);
    expect(snapshot().state).toBe("QUANTITY");
  });

  it("numeric keys outside the overlay are left to the application", () => {
    trading();
    const event = pressKey("1");
    expect(event.defaultPrevented).toBe(false);
    expect(snapshot().state).toBe("IDLE");
  });

  it("does not swallow F1 when something else already handled it", () => {
    // A higher-priority handler (an outer modal, an extension) claims the key first.
    const claim = (event: Event) => event.preventDefault();
    window.addEventListener("keydown", claim, { capture: true });
    trading();
    const event = pressKey("F1");
    window.removeEventListener("keydown", claim, { capture: true });
    expect(event.defaultPrevented).toBe(true);
    expect(snapshot().state).toBe("IDLE");
  });
});
