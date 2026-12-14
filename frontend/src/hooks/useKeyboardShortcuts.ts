"use client";

import { useEffect, useRef } from "react";
import { resolveShortcut, type TradingShortcut } from "@/config/keyboardShortcuts";

/** Elements whose keystrokes belong to the user's text, not to the terminal. */
const TEXT_ENTRY_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);
/** Elements that opt the keystroke out of the shortcut system. */
const OPT_OUT_SELECTOR = "[data-keyboard-shortcuts='off']";

function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (TEXT_ENTRY_TAGS.has(target.tagName)) return true;
  if (target.isContentEditable) return true;
  return false;
}

function isOptedOut(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.closest(OPT_OUT_SELECTOR) !== null;
}

export interface KeyboardShortcutOptions {
  /** Registering is skipped entirely when false (unauthorised, wrong tab, ...). */
  enabled: boolean;
  /** False while an unrelated modal is open: F1/F2 and friends are suppressed. */
  blocked: boolean;
  /**
   * Consulted BEFORE the handler claims the key, and before propagation is stopped.
   *
   * This exists because `onAction` runs too late to decline: by then the listener has
   * already called `preventDefault()` and `stopPropagation()` on the window capture phase,
   * so a key that turns out to belong to someone else has already been taken away from
   * every bubble-phase handler on the page. Returning false here leaves the event
   * untouched for the rest of the app (and for the browser).
   *
   * Default: handle everything the table resolves.
   */
  shouldHandle?: (event: KeyboardEvent) => boolean;
  /** Called for every recognised shortcut. */
  onAction: (action: TradingShortcut) => void;
  /**
   * Elements that hold the *order-entry* input. The terminal's own prompt is not
   * a real <input>, but a future one may be, and it must keep working.
   */
  allowWhenFocused?: () => boolean;
}

/**
 * One centralised keydown listener.
 *
 * Design notes:
 *  * A single listener is registered (on window, capture phase) and removed on
 *    unmount, so re-renders can never stack duplicate handlers.
 *  * The handler is stored in a ref, so changing props does not re-register the
 *    listener (which would otherwise miss keydowns between renders).
 *  * Keystrokes are ignored inside inputs/textareas/selects/contenteditable and
 *    anywhere marked `data-keyboard-shortcuts="off"`, so typing in an unrelated
 *    field never trades.
 *  * F1/F2 are browser-reserved on some browsers. We only preventDefault when we
 *    actually act on the key, so nothing is swallowed while blocked or idle.
 */
export function useKeyboardShortcuts({
  enabled,
  blocked,
  onAction,
  allowWhenFocused,
  shouldHandle,
}: KeyboardShortcutOptions): void {
  const handlerRef = useRef(onAction);
  handlerRef.current = onAction;
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const allowRef = useRef(allowWhenFocused);
  allowRef.current = allowWhenFocused;
  const shouldHandleRef = useRef(shouldHandle);
  shouldHandleRef.current = shouldHandle;

  useEffect(() => {
    if (typeof window === "undefined") return undefined;

    const onKeyDown = (event: KeyboardEvent) => {
      if (!enabledRef.current || blockedRef.current) return;
      if (event.defaultPrevented) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;

      const focusedInput = isTextEntry(event.target);
      if (focusedInput && !(allowRef.current?.() ?? false)) return;
      if (isOptedOut(event.target)) return;

      const binding = resolveShortcut(event.key);
      if (!binding) return;

      // Declining here is the ONLY way to leave the event intact: once we fall through to
      // `preventDefault`/`stopPropagation` below, no bubble-phase handler on the page will
      // ever see this key. See `shouldHandle` on the options type.
      if (shouldHandleRef.current && !shouldHandleRef.current(event)) return;

      // We are acting on this key, so stop the browser's own handling of it
      // (F1 help, F2 rename, Backspace navigation, Enter form submit, etc.).
      event.preventDefault();
      event.stopPropagation();
      handlerRef.current(binding.action);
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, []);
}
