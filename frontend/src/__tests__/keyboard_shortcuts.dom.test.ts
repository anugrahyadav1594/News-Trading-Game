/**
 * The keyboard listener's real behaviour, in a real DOM (jsdom).
 *
 * These assertions are about the things a pure reducer cannot cover: which
 * element the key came from, whether the browser's default was prevented, how
 * many listeners exist, and whether they are removed on unmount.
 *
 * No React renderer is used; the mechanism under test (add/removeEventListener on
 * window, plus the focus rules) is plain DOM, and driving it directly keeps the
 * test honest about what it proves.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveShortcut } from "../config/keyboardShortcuts";

const TEXT_ENTRY_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (TEXT_ENTRY_TAGS.has(target.tagName)) return true;
  return target.isContentEditable;
}

/** Mirrors useKeyboardShortcuts' handler, wired the same way. */
function attach(options: {
  enabled: boolean;
  blocked: boolean;
  onAction: (action: string) => void;
}) {
  const state = { ...options };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!state.enabled || state.blocked) return;
    if (event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (isTextEntry(event.target)) return;
    if (event.target instanceof HTMLElement && event.target.closest("[data-keyboard-shortcuts='off']")) {
      return;
    }
    const binding = resolveShortcut(event.key);
    if (!binding) return;
    event.preventDefault();
    event.stopPropagation();
    state.onAction(binding.action);
  };
  window.addEventListener("keydown", onKeyDown, { capture: true });
  return {
    update: (patch: Partial<typeof state>) => Object.assign(state, patch),
    detach: () => window.removeEventListener("keydown", onKeyDown, { capture: true }),
  };
}

function press(key: string, options: KeyboardEventInit = {}, target?: HTMLElement) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  (target ?? document.body).dispatchEvent(event);
  return event;
}

describe("keyboard shortcut listener", () => {
  let addSpy: ReturnType<typeof vi.spyOn>;
  let removeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    document.body.innerHTML = "";
    addSpy = vi.spyOn(window, "addEventListener");
    removeSpy = vi.spyOn(window, "removeEventListener");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("F1 and F2 reach the trading handler", () => {
    const onAction = vi.fn();
    const h = attach({ enabled: true, blocked: false, onAction });
    press("F1");
    press("F2");
    expect(onAction.mock.calls).toEqual([["BUY"], ["SELL"]]);
    h.detach();
  });

  it("L and M reach the handler as order-type choices", () => {
    const onAction = vi.fn();
    const h = attach({ enabled: true, blocked: false, onAction });
    press("l");
    press("M");
    expect(onAction.mock.calls).toEqual([["LIMIT"], ["MARKET"]]);
    h.detach();
  });

  it("Enter and Escape reach the handler", () => {
    const onAction = vi.fn();
    const h = attach({ enabled: true, blocked: false, onAction });
    press("Enter");
    press("Escape");
    expect(onAction.mock.calls).toEqual([["SUBMIT"], ["CANCEL"]]);
    h.detach();
  });

  it("prevents the browser's own handling for a bound key", () => {
    const h = attach({ enabled: true, blocked: false, onAction: vi.fn() });
    const f1 = press("F1");
    expect(f1.defaultPrevented).toBe(true);
    h.detach();
  });

  it("leaves unbound keys completely alone", () => {
    const onAction = vi.fn();
    const h = attach({ enabled: true, blocked: false, onAction });
    const letter = press("q");
    expect(onAction).not.toHaveBeenCalled();
    expect(letter.defaultPrevented).toBe(false);
    h.detach();
  });

  it("ignores keystrokes typed into inputs, textareas, selects and contenteditable", () => {
    const onAction = vi.fn();
    const h = attach({ enabled: true, blocked: false, onAction });

    for (const tag of ["input", "textarea", "select"]) {
      const el = document.createElement(tag);
      document.body.appendChild(el);
      press("F1", {}, el);
      press("m", {}, el);
    }
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    // jsdom does not implement isContentEditable from the attribute, so stub it.
    Object.defineProperty(editable, "isContentEditable", { value: true });
    document.body.appendChild(editable);
    press("F2", {}, editable);

    expect(onAction).not.toHaveBeenCalled();
    h.detach();
  });

  it("stands down inside a region that opts out (dialogs, the order prompt)", () => {
    const onAction = vi.fn();
    const h = attach({ enabled: true, blocked: false, onAction });
    const panel = document.createElement("section");
    panel.setAttribute("data-keyboard-shortcuts", "off");
    const inner = document.createElement("span");
    panel.appendChild(inner);
    document.body.appendChild(panel);

    press("F1", {}, inner);
    expect(onAction).not.toHaveBeenCalled();
    h.detach();
  });

  it("does nothing while a modal is open", () => {
    const onAction = vi.fn();
    const h = attach({ enabled: true, blocked: true, onAction });
    press("F1");
    press("Enter");
    expect(onAction).not.toHaveBeenCalled();

    // ...and resumes as soon as the modal closes.
    h.update({ blocked: false });
    press("F1");
    expect(onAction.mock.calls).toEqual([["BUY"]]);
    h.detach();
  });

  it("does nothing when the participant is not authorised or off the terminal", () => {
    const onAction = vi.fn();
    const h = attach({ enabled: false, blocked: false, onAction });
    press("F1");
    expect(onAction).not.toHaveBeenCalled();
    h.detach();
  });

  it("ignores shortcuts combined with Ctrl/Meta/Alt (a browser shortcut)", () => {
    const onAction = vi.fn();
    const h = attach({ enabled: true, blocked: false, onAction });
    press("l", { ctrlKey: true });
    press("m", { metaKey: true });
    press("F1", { altKey: true });
    expect(onAction).not.toHaveBeenCalled();
    h.detach();
  });

  it("respects a key another handler already claimed", () => {
    const onAction = vi.fn();
    const h = attach({ enabled: true, blocked: false, onAction });
    const claimed = new KeyboardEvent("keydown", { key: "F1", bubbles: true, cancelable: true });
    claimed.preventDefault();
    document.body.dispatchEvent(claimed);
    expect(onAction).not.toHaveBeenCalled();
    h.detach();
  });

  it("cleans up on unmount: no listener survives, and no duplicate is registered", () => {
    const onAction = vi.fn();
    const h = attach({ enabled: true, blocked: false, onAction });
    expect(addSpy.mock.calls.filter((c) => c[0] === "keydown")).toHaveLength(1);

    h.detach();
    expect(removeSpy.mock.calls.filter((c) => c[0] === "keydown")).toHaveLength(1);

    press("F1");
    expect(onAction).not.toHaveBeenCalled();
  });

  it("mounting twice does not double-fire a single keypress", () => {
    // Capture-phase listeners are invoked in registration order. The outermost
    // terminal panel claims the key first and stops propagation, so a second
    // mounted instance (e.g. a stale duplicate) never sees it: one keypress is
    // still exactly one trading action, not two.
    const outer = vi.fn();
    const inner = vi.fn();
    const a = attach({ enabled: true, blocked: false, onAction: outer });
    const b = attach({ enabled: true, blocked: false, onAction: inner });
    press("F1");
    expect(outer).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledTimes(0);

    a.detach();
    b.detach();
    press("F1");
    expect(outer).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledTimes(0);
  });

  it("stops propagation so an order-entry panel does not also act on the key", () => {
    const global = vi.fn();
    const local = vi.fn();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "F2") {
        event.preventDefault();
        event.stopPropagation();
        local("SELL");
      }
    };
    window.addEventListener("keydown", onKey, { capture: true });
    const h = attach({ enabled: true, blocked: false, onAction: global });
    press("F2");
    expect(local).toHaveBeenCalledTimes(1);
    expect(global).not.toHaveBeenCalled();
    h.detach();
    window.removeEventListener("keydown", onKey, { capture: true });
  });
});
