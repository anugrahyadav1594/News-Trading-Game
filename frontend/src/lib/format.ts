const inrCurrencyFormatter = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const inrIntegerFormatter = new Intl.NumberFormat("en-IN", {
  maximumFractionDigits: 0,
});

export function toNum(val: string | number | null | undefined, fallback = 0): number {
  if (val === null || val === undefined || val === "") return fallback;
  const parsed = typeof val === "number" ? val : Number(val);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function formatINR(val: string | number | null | undefined): string {
  const num = toNum(val, 0);
  return inrCurrencyFormatter.format(num);
}

export function formatPrice(val: string | number | null | undefined): string {
  if (val === null || val === undefined || val === "") return "—";
  const num = toNum(val, NaN);
  if (!Number.isFinite(num)) return "—";
  return `₹${num.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatSignedINR(val: string | number | null | undefined): string {
  const num = toNum(val, 0);
  const absFormatted = inrCurrencyFormatter.format(Math.abs(num));
  if (num > 0.004) return `+${absFormatted}`;
  if (num < -0.004) return `-${absFormatted}`;
  return absFormatted;
}

export function formatSignedPct(val: string | number | null | undefined): string {
  const num = toNum(val, 0);
  if (num > 0.004) return `+${num.toFixed(2)}%`;
  if (num < -0.004) return `${num.toFixed(2)}%`;
  return `0.00%`;
}

export function formatQty(val: number | string | null | undefined): string {
  const num = Math.trunc(toNum(val, 0));
  return inrIntegerFormatter.format(num);
}

export function formatCountdown(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function snapToTick(price: number, tickSize = 0.05): number {
  if (!Number.isFinite(price) || price <= 0) return tickSize;
  const ticks = Math.round(price / tickSize);
  return Number((Math.max(1, ticks) * tickSize).toFixed(2));
}

export function computeNetWorthFromBuckets(params: {
  availableCash: number;
  orderReservedCash: number;
  shortProceedsLocked: number;
  shortMarginLocked: number;
  longMarketValue: number;
  shortBuybackLiability: number;
  unfundedSettlementDebt: number;
}): number {
  return Number(
    (
      params.availableCash +
      params.orderReservedCash +
      params.shortProceedsLocked +
      params.shortMarginLocked +
      params.longMarketValue -
      params.shortBuybackLiability -
      params.unfundedSettlementDebt
    ).toFixed(4)
  );
}

/**
 * PHASE GATING FOR ORDER ENTRY — the one derivation the whole terminal shares.
 *
 * TWO QUESTIONS, DELIBERATELY KEPT APART
 * --------------------------------------
 *  1. **May this participant act at all right now?** (`isOrderEntryPermittedInStatus`)
 *     That is a phase question, and it is the only thing the ticket's two action
 *     buttons and the mobile BUY/SELL rail may be gated on.
 *
 *  2. **What will a SELL actually mean when it reaches the exchange?**
 *     (`isIntentPermittedInStatus`, plus the server's `sell-preview`) That is a
 *     per-order question, and the server answers it from the authoritative position:
 *     long shares available -> `SELL_LONG`, otherwise `SHORT_SELL`, with the borrow,
 *     margin and oversell checks applied there and nowhere else.
 *
 * Conflating the two is what made SELL look locked. The ticket used to infer
 * "SELL with long shares => SELL_LONG" locally and then ask whether `SELL_LONG` is an
 * order-entry intent in this phase. It is not — closing is SQUARE OFF, not an intent —
 * so a participant holding shares saw a padlock on SELL during `MAIN_TRADING` while the
 * unified SELL API would have accepted the order immediately.
 *
 * The rules below are the frontend's copy of the backend state machine
 * (`app/modules/matching/service.py::_validate_phase_allows_intent` and
 * `GameStatus`), and they must keep matching it.
 */

/** Statuses in which the exchange accepts *new* order entry at all. */
const ORDER_ENTRY_STATUSES = ["MAIN_TRADING"] as const;

/**
 * Can the participant select BUY or SELL in the ticket right now?
 *
 * True only in `MAIN_TRADING`. `SHORT_SETTLEMENT` is the close-only window: BUY and
 * SELL are locked there and positions are closed with SQUARE OFF, whose permission is
 * `isSquareOffPermittedInStatus` below. Every other status — `PAUSED`, `COMPLETED`,
 * `LOBBY`, `CONFIGURED`, an unknown string, or no status at all — denies entry. The
 * default is deny, so a stale or missing phase can never enable trading.
 */
export function isOrderEntryPermittedInStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  return (ORDER_ENTRY_STATUSES as readonly string[]).includes(status);
}

/**
 * Which *resolved transaction* intents the exchange accepts in a given phase.
 *
 * Used to read the server's SELL preview: a SELL that resolves to `SHORT_SELL` opens a
 * position (Phase A only), while one that resolves to `SELL_LONG` reduces an existing
 * long and is also legal in the close-only window. It is NOT an order-entry gate —
 * use `isOrderEntryPermittedInStatus` for that.
 */
export function isIntentPermittedInStatus(status: string, intent: string): boolean {
  if (status === "MAIN_TRADING") {
    return (
      intent === "BUY_LONG" ||
      intent === "SHORT_SELL" ||
      intent === "SELL_LONG" ||
      intent === "BUY_TO_COVER"
    );
  }
  if (status === "SHORT_SETTLEMENT") {
    // Close-only: reduce an existing long, or buy back an existing short.
    return intent === "SELL_LONG" || intent === "BUY_TO_COVER";
  }
  return false;
}

/**
 * Which side of a SELL the submitted order resolves to, from the *preview* the server
 * returned. `null` when the preview has not arrived (or the request was rejected):
 * the ticket must not guess, because guessing is how the wrong label and the wrong
 * affordability maths appear on screen.
 */
export function resolvedSellIntent(
  preview: { resolved_intent?: string | null; side_effect?: string | null } | null,
): "SELL_LONG" | "SHORT_SELL" | null {
  if (!preview) return null;
  if (preview.resolved_intent === "SELL_LONG" || preview.resolved_intent === "SHORT_SELL") {
    return preview.resolved_intent;
  }
  if (preview.side_effect === "SELL_POSITION") return "SELL_LONG";
  if (preview.side_effect === "SHORT_SELL") return "SHORT_SELL";
  return null;
}

/** Can this position be closed right now? (Phase A or the close-only Phase B window.) */
export function isSquareOffPermittedInStatus(status: string): boolean {
  return status === "MAIN_TRADING" || status === "SHORT_SETTLEMENT";
}

/**
 * Chart coordinate origin for synthetic candle record ordinals. Candle times are
 * 10-second-spaced record numbers (the workbook's Date column is a source
 * sequence label), never calendar timestamps.
 */
export const CANDLE_RECORD_EPOCH = 946684800;
export const SECONDS_PER_CANDLE = 10;

/** Human label for a candle chart coordinate: "REC 1", "REC 2", … */
export function candleRecordLabel(stamp: number): string {
  if (!Number.isFinite(stamp)) return "REC —";
  return `REC ${Math.max(1, Math.round((stamp - CANDLE_RECORD_EPOCH) / SECONDS_PER_CANDLE) + 1)}`;
}

/** Seconds remaining in a candle formation window (0..10). */
export function candleFormationSec(intervalSec = 10, updateSec = 2): number[] {
  const pips: number[] = [];
  for (let second = 0; second <= intervalSec; second += updateSec) pips.push(second);
  if (pips[pips.length - 1] !== intervalSec) pips.push(intervalSec);
  return pips;
}
