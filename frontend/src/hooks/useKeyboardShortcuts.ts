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
}: KeyboardShortcutOptions): void {
  const handlerRef = useRef(onAction);
  handlerRef.current = onAction;
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const allowRef = useRef(allowWhenFocused);
  allowRef.current = allowWhenFocused;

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
