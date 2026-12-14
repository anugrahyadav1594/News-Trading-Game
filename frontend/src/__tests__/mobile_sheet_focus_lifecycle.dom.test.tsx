/**
 * The mobile sheet's focus lifecycle — the keyboard-dismissal regression.
 *
 * THE REPORTED DEFECT
 * -------------------
 * On a phone, tapping Quantity or Limit Price in the order sheet opened the numeric
 * keyboard and then closed it again a moment later, so a quantity could not be typed.
 *
 * THE MECHANISM
 * -------------
 * `MobileSheet`'s focus effect depended on `[open, onClose]`, and every caller passes an
 * inline `onClose={() => setSheet(null)}`. A new function identity on each parent render
 * meant every rerender:
 *
 *   1. ran the effect's cleanup, which calls `restoreFocusRef.current?.focus()` — i.e.
 *      pulled focus out of the input the participant was typing in and back onto the
 *      button behind the sheet. Blurring a field inside a modal is what tells iOS and
 *      Android to dismiss the virtual keyboard; and
 *   2. re-ran the effect, which re-armed the 60 ms autofocus timer and could move the
 *      caret to a *different* field when it fired.
 *
 * The parent rerenders on ordinary events — a market frame, a preview arriving, a
 * keystroke — so the keyboard appeared to open and immediately close.
 *
 * These tests reproduce that sequence directly: focus a field, force a rerender with a
 * NEW `onClose` identity, and assert that focus is still in the field. They fail against
 * the old `[open, onClose]` implementation.
 *
 * WHAT JSDOM CAN AND CANNOT SHOW
 * ------------------------------
 * jsdom has no virtual keyboard, so it cannot observe "the OS keyboard stayed up". What it
 * can observe — and what actually causes the dismissal — is focus. `activeElement` after a
 * rerender is therefore the assertion, and it is the right one: the virtual keyboard is
 * bound to the focused element, so a field that keeps focus keeps its keyboard. The real
 * browser check is noted in the report as a manual step; there is no browser in this
 * environment.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetViewport, setViewportWidth, VIEWPORTS } from "./helpers/viewport";

import { MobileSheet } from "../components/mobile/MobileSheet";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // A sheet only behaves modally on a phone; declare the viewport being tested.
  setViewportWidth(VIEWPORTS.phone);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  resetViewport();
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface SheetOptions {
  open?: boolean;
  onClose?: () => void;
  /** Extra rerenders are forced by the test; this is the whole tree. */
  opener?: React.ReactNode;
}

/**
 * Renders a sheet with a real ticket-shaped body: a quantity field, a price field and a
 * submit button. The opener is a real button so "focus was restored to the opener" is
 * distinguishable from "focus is on <body>".
 */
function render(options: SheetOptions = {}) {
  const { open = true, onClose = () => undefined, opener = null } = options;
  act(() => {
    root.render(
      <div>
        <button data-testid="opener">Buy</button>
        {opener}
        <MobileSheet open={open} onClose={onClose} title="Buy order" meta="RELIANCE" testId="ticket">
          <form>
            <label htmlFor="qty">Quantity</label>
            <input id="qty" data-testid="qty" type="number" inputMode="numeric" enterKeyHint="done" />
            <label htmlFor="px">Limit price</label>
            <input id="px" data-testid="px" type="number" inputMode="decimal" step="0.05" />
            <button type="submit" data-testid="submit">
              BUY
            </button>
          </form>
        </MobileSheet>
      </div>,
    );
  });
}

const byTestId = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const active = () => document.activeElement as HTMLElement | null;

/**
 * Open the sheet the way a phone does: the trigger button holds focus, so it is a REAL
 * restore target. This matters — the bug only bites when `restoreFocusRef` points at a
 * focusable element, which is exactly the case in the app.
 */
async function openFromOpener(onClose: () => void = () => undefined) {
  render({ open: false });
  const opener = byTestId("opener")!;
  act(() => opener.focus());
  render({ open: true, onClose });
  await settleAutofocus();
  return opener;
}

/** Let the sheet's 60 ms autofocus timer fire inside act(). */
async function settleAutofocus() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 90));
  });
}

describe("the sheet keeps focus in the field being typed into", () => {
  it("does not blur the quantity input when the parent rerenders", async () => {
    const opener = await openFromOpener();

    const quantity = byTestId("qty")!;
    act(() => quantity.focus());
    expect(active()).toBe(quantity);

    // A parent rerender with a BRAND NEW onClose identity — exactly what
    // `onClose={() => setSheet(null)}` produces on every market frame.
    render({ open: true, onClose: () => undefined });

    // (a) Immediately: the old implementation's cleanup had already pulled focus back
    // onto the opener by this point, which is what dismisses the phone keyboard.
    expect(active()).not.toBe(opener);
    expect(active()).toBe(quantity);

    // (b) And after the autofocus timer would have re-fired: still the same field, so
    // the caret has not jumped to the first input either.
    await settleAutofocus();
    expect(active()).toBe(quantity);
    expect(byTestId("ticket")).not.toBeNull();
  });

  it("survives the parent changing the onClose identity while open", async () => {
    const first = vi.fn();
    const opener = await openFromOpener(first);
    const quantity = byTestId("qty")!;
    act(() => quantity.focus());

    const second = vi.fn();
    render({ open: true, onClose: second });
    expect(active()).toBe(quantity);
    render({ open: true, onClose: vi.fn() });
    await settleAutofocus();

    expect(active()).toBe(quantity);
    // Focus was never handed back to the opener, even transiently.
    expect(active()).not.toBe(opener);
  });

  it("keeps focus in the limit-price field across a rerender", async () => {
    await openFromOpener();
    const price = byTestId("px")!;
    act(() => price.focus());
    expect(active()).toBe(price);

    render({ open: true, onClose: () => undefined });
    expect(active()).toBe(price);

    // The old code re-armed autofocus here and the caret landed on the quantity field.
    await settleAutofocus();
    expect(active()).toBe(price);
  });

  it("registers the Escape listener exactly once, across rerenders", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");

    render({ onClose: () => undefined });
    const registrations = () =>
      add.mock.calls.filter(([type]) => type === "keydown").length;
    const removals = () => remove.mock.calls.filter(([type]) => type === "keydown").length;

    const afterOpen = registrations();
    expect(afterOpen).toBe(1);

    render({ onClose: vi.fn() });
    render({ onClose: vi.fn() });
    // No churn: the effect never re-ran, so nothing was removed and re-added.
    expect(registrations()).toBe(afterOpen);
    expect(removals()).toBe(0);
  });

  it("Escape still closes, through the LATEST onClose", async () => {
    const stale = vi.fn();
    const latest = vi.fn();
    render({ onClose: stale });
    await settleAutofocus();

    // The parent hands over a new callback, then the participant presses Escape.
    render({ onClose: latest });
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(latest).toHaveBeenCalledTimes(1);
    expect(stale).not.toHaveBeenCalled();
  });

  it("does not re-arm autofocus on every rerender", async () => {
    vi.useFakeTimers();
    render({ open: false });
    act(() => byTestId("opener")!.focus());
    render({ open: true, onClose: () => undefined });
    const quantity = byTestId("qty")!;
    // The participant taps the price field BEFORE the first autofocus lands.
    act(() => byTestId("px")!.focus());
    // A rerender must not let the pending timer steal the caret back to the first field.
    render({ open: true, onClose: vi.fn() });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(active()).toBe(byTestId("px"));
    expect(active()).not.toBe(quantity);
    vi.useRealTimers();
  });
});

describe("the sheet's open and close lifecycle", () => {
  it("restores focus to the opener once the sheet actually closes", async () => {
    const opener = await openFromOpener();

    render({ open: false });
    expect(byTestId("ticket")).toBeNull();
    expect(active()).toBe(opener);
  });

  it("does not restore focus while the sheet is still open", async () => {
    const opener = await openFromOpener();
    const quantity = byTestId("qty")!;
    act(() => quantity.focus());

    render({ open: true, onClose: vi.fn() });
    await settleAutofocus();
    expect(active()).not.toBe(opener);
    expect(active()).toBe(quantity);
  });

  it("closes on a backdrop tap", async () => {
    const onClose = vi.fn();
    render({ onClose });
    await settleAutofocus();
    const backdrop = byTestId("ticket-backdrop")!;
    act(() => {
      backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close when the tap is inside the sheet", async () => {
    const onClose = vi.fn();
    render({ onClose });
    await settleAutofocus();
    const dialog = document.querySelector('[role="dialog"]')!;
    act(() => {
      dialog.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes from the labelled ✕ and keeps the backdrop out of the tab order", async () => {
    const onClose = vi.fn();
    render({ onClose });
    await settleAutofocus();

    const closeButton = document.querySelector('[aria-label="Close"]') as HTMLElement;
    expect(closeButton).not.toBeNull();
    // The header control is a real 40 px target.
    expect(closeButton.className).toMatch(/w-10 h-10/);
    // The backdrop is not a focus stop.
    const backdrop = byTestId("ticket-backdrop")!;
    expect(backdrop.tagName).toBe("DIV");
    expect(backdrop.getAttribute("aria-hidden")).toBe("true");
    expect(backdrop.hasAttribute("tabindex")).toBe(false);

    act(() => {
      closeButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("locks body scroll while open and releases it on close", () => {
    render({ open: true });
    expect(document.body.style.overflow).toBe("hidden");
    render({ open: false });
    expect(document.body.style.overflow).not.toBe("hidden");
  });

  it("consumes Escape so it cannot also fire a drawing or shortcut handler", async () => {
    render({ onClose: () => undefined });
    await settleAutofocus();
    const behind = vi.fn();
    window.addEventListener("keydown", behind);

    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(event);
    });

    // Capture-phase stopPropagation means the later window listener never sees it.
    expect(behind).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    window.removeEventListener("keydown", behind);
  });
});
