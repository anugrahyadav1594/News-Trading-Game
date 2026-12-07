/**
 * Keyboard shortcut configuration.
 *
 * The table is data, not logic, so shortcuts can be re-bound or extended without
 * touching the handler. `TradingShortcut` is the closed set the order-entry state
 * machine reacts to; anything else falls through to the browser untouched.
 */

export type TradingShortcut =
  | "BUY"
  | "SELL"
  | "LIMIT"
  | "MARKET"
  | "SUBMIT"
  | "CANCEL";

export interface ShortcutBinding {
  /** KeyboardEvent.key value, matched case-insensitively for letters. */
  key: string;
  /** Human label for the on-screen legend. */
  label: string;
  /** What the binding does. */
  action: TradingShortcut;
  /** Shown in the shortcut legend; FALSE means the key is handled silently. */
  discoverable: boolean;
  description: string;
}

/**
 * The exact bindings the brief specifies.
 *
 * F1/F2 are browser-reserved on some platforms (help / rename). We call
 * preventDefault for them, which is safe *because* they only act while the
 * trading terminal is mounted, authorised and not blocked by a modal.
 */
export const SHORTCUT_BINDINGS: readonly ShortcutBinding[] = [
  { key: "F1", label: "F1", action: "BUY", discoverable: true, description: "Start a BUY" },
  { key: "F2", label: "F2", action: "SELL", discoverable: true, description: "Start a SELL" },
  { key: "l", label: "L", action: "LIMIT", discoverable: true, description: "Limit order" },
  { key: "m", label: "M", action: "MARKET", discoverable: true, description: "Market order" },
  { key: "Enter", label: "ENTER", action: "SUBMIT", discoverable: true, description: "Next step / execute" },
  { key: "Escape", label: "ESC", action: "CANCEL", discoverable: true, description: "Cancel order entry" },
] as const;

/** Fast lookup from a raw `KeyboardEvent.key` to an action. */
export function resolveShortcut(
  key: string,
  bindings: readonly ShortcutBinding[] = SHORTCUT_BINDINGS,
): ShortcutBinding | null {
  const normalised = key.length === 1 ? key.toLowerCase() : key;
  return (
    bindings.find((binding) =>
      binding.key.length === 1
        ? binding.key.toLowerCase() === normalised
        : binding.key.toLowerCase() === key.toLowerCase(),
    ) ?? null
  );
}

/** Keys that must never be treated as trading shortcuts while a dialog is open. */
export const CANCEL_KEY = "Escape";
