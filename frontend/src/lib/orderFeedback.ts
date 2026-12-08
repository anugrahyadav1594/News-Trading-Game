/**
 * Turning the exchange's authoritative state into something a player can read.
 *
 * Priority 5 is about *honesty*: the terminal must never show a state the backend
 * has not confirmed, and it must say why something was rejected. Two rules follow
 * from that, and both live here rather than at each call site:
 *
 * 1. **No optimistic state.** A submitted order is shown as `SUBMITTED` (in
 *    flight) and is replaced by the server's row the moment the response arrives.
 *    Nothing is written into the order list, the blotter or the position table
 *    before that. If the request fails, the in-flight marker is simply dropped --
 *    there is no "temporary" row to un-do, and therefore no stale row to keep.
 *
 * 2. **Every rejection carries a reason.** The API returns
 *    `{error: {code, message, details}}`; the toast shows the message plus the
 *    details that are actually actionable (how many shares you have, what the
 *    limit was, which position is open).
 */

export type OrderLifecycleStage =
  | "DRAFT"
  | "SUBMITTED"
  | "ACCEPTED"
  | "RESTING"
  | "PARTIALLY_FILLED"
  | "FILLED"
  | "CANCELLED"
  | "REJECTED"
  | "EXPIRED"
  | "SQUARE_OFF_SUBMITTED"
  | "POSITION_CLOSED";

/** Backend status string -> what the player is told. */
export const STATUS_STAGE: Record<string, OrderLifecycleStage> = {
  PENDING_NEW: "SUBMITTED",
  ACCEPTED: "ACCEPTED",
  OPEN: "RESTING",
  PARTIALLY_FILLED: "PARTIALLY_FILLED",
  FILLED: "FILLED",
  CANCELLED: "CANCELLED",
  REJECTED: "REJECTED",
  EXPIRED: "EXPIRED",
};

const STAGE_TITLE: Record<OrderLifecycleStage, string> = {
  DRAFT: "Order not sent",
  SUBMITTED: "Order submitted",
  ACCEPTED: "Order accepted",
  RESTING: "Order resting in the book",
  PARTIALLY_FILLED: "Order partially filled",
  FILLED: "Order filled",
  CANCELLED: "Order cancelled",
  REJECTED: "Order rejected",
  EXPIRED: "Order expired",
  SQUARE_OFF_SUBMITTED: "Square off submitted",
  POSITION_CLOSED: "Position closed",
};

const STAGE_TONE: Record<OrderLifecycleStage, "success" | "error" | "warning" | "info"> = {
  DRAFT: "info",
  SUBMITTED: "info",
  ACCEPTED: "info",
  RESTING: "info",
  PARTIALLY_FILLED: "warning",
  FILLED: "success",
  CANCELLED: "warning",
  REJECTED: "error",
  EXPIRED: "warning",
  SQUARE_OFF_SUBMITTED: "info",
  POSITION_CLOSED: "success",
};

export function stageForStatus(status: string | null | undefined): OrderLifecycleStage {
  if (!status) return "SUBMITTED";
  return STATUS_STAGE[String(status).toUpperCase()] ?? "SUBMITTED";
}

function qty(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString("en-IN") : "—";
}

function price(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(2) : "—";
}

export interface OrderSnapshot {
  symbol: string;
  side?: string | null;
  status?: string | null;
  quantity?: unknown;
  filled_quantity?: unknown;
  remaining_quantity?: unknown;
  avg_fill_price?: unknown;
  limit_price?: unknown;
  cancel_reason?: string | null;
}

/**
 * The toast for an order response.
 *
 * A resting order is *not* a success and a partial fill is *not* a failure; the
 * tone and the wording follow the stage, never the HTTP status.
 */
export function orderToast(order: OrderSnapshot): {
  tone: "success" | "error" | "warning" | "info";
  title: string;
  detail: string;
} {
  const stage = stageForStatus(order.status);
  const parts: string[] = [`${order.side ?? ""} ${order.symbol}`.trim()];

  if (order.remaining_quantity != null && Number(order.remaining_quantity) > 0) {
    parts.push(`${qty(order.filled_quantity)} of ${qty(order.quantity)} executed`);
    parts.push(`${qty(order.remaining_quantity)} resting`);
  } else if (Number(order.filled_quantity) > 0) {
    parts.push(
      `${qty(order.filled_quantity)} sh @ avg ${price(order.avg_fill_price)}`
    );
  }
  if (stage === "RESTING" && order.limit_price != null) {
    parts.push(`limit ${price(order.limit_price)}`);
  }
  if (order.cancel_reason) parts.push(String(order.cancel_reason).replaceAll("_", " ").toLowerCase());

  return {
    tone: STAGE_TONE[stage],
    title: STAGE_TITLE[stage],
    detail: parts.join(" · "),
  };
}

export interface RejectionDetail {
  code: string;
  message: string;
  details: Record<string, unknown>;
}

/**
 * Turn anything thrown by the API client into a rejection a player can act on.
 *
 * The backend's contract is `{error: {code, message, details}}`. `details` is
 * where the actionable numbers live (available quantity, resolved intent,
 * position side), so they are surfaced instead of being swallowed by a generic
 * "something went wrong".
 */
export function describeRejection(error: unknown): RejectionDetail {
  const asRecord = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};

  const err = asRecord(error);
  const code = typeof err.code === "string" ? err.code : "UNKNOWN";
  const message =
    typeof err.message === "string" && err.message.trim()
      ? err.message
      : "The exchange rejected the request.";

  const details: Record<string, unknown> = { ...asRecord(err.details) };
  // A plain Error has no details; still offer the stack-free message only.
  if (Object.keys(details).length === 0 && typeof err.detail === "string") {
    details.detail = err.detail;
  }
  return { code, message, details };
}

/** One-line rendering of the actionable details, or null when there are none. */
export function rejectionHint(error: unknown): string | null {
  const { details } = describeRejection(error);
  const labels: Record<string, string> = {
    symbol: "symbol",
    requested_quantity: "requested",
    long_available_quantity: "available to sell",
    long_total_quantity: "long position",
    resolved_intent: "resolved as",
    position_side: "position",
    available_quantity: "available",
    limit_price: "limit",
    reason: "reason",
  };
  const parts = Object.entries(details)
    .filter(([key, value]) => key in labels && value != null && value !== "")
    .map(([key, value]) => `${labels[key]}: ${String(value)}`);
  return parts.length ? parts.join(" · ") : null;
}

export interface OrderTicketState {
  /** The order id the server returned, or null while nothing is confirmed. */
  orderId: string | null;
  stage: OrderLifecycleStage;
  /** True from click until the server answers; nothing is written before that. */
  inFlight: boolean;
  rejection: RejectionDetail | null;
}

export const EMPTY_TICKET: OrderTicketState = {
  orderId: null,
  stage: "DRAFT",
  inFlight: false,
  rejection: null,
};

/**
 * Apply the server's answer to a ticket. There is deliberately no
 * "applyOptimistically" counterpart: an unconfirmed order has no row, no id and no
 * balance effect, so a dropped socket can never leave one behind.
 */
export function applyOrderResult(
  current: OrderTicketState,
  order: OrderSnapshot & { id: string }
): OrderTicketState {
  return {
    orderId: order.id,
    stage: stageForStatus(order.status),
    inFlight: false,
    rejection: null,
  };
}

export function applyRejection(
  _current: OrderTicketState,
  error: unknown
): OrderTicketState {
  return {
    orderId: null,
    stage: "REJECTED",
    inFlight: false,
    rejection: describeRejection(error),
  };
}

/* -------------------------------------------------------------------------- */
/* Reconnect reconciliation                                                    */
/* -------------------------------------------------------------------------- */

export interface ReconcileInput {
  /** Every authoritative order for the seat, from the last successful fetch. */
  orders: { id?: string | null; status?: string | null; symbol?: string | null }[];
  /** Open position keys (`side-symbol` or position id) from the portfolio. */
  positionKeys: string[];
  /** What the UI was showing before the socket dropped. */
  previousPositionKeys: string[];
}

export interface ReconcileReport {
  openOrders: number;
  terminalOrders: number;
  positionsOpened: string[];
  positionsClosed: string[];
  /** True when the authoritative state differs from what the user was looking at. */
  drifted: boolean;
}

/**
 * Compare the server's snapshot with what was on screen when the socket dropped.
 *
 * On reconnect the store refetches orders, positions, balances and the candle
 * snapshot and replaces what it has -- it never merges an old optimistic row back
 * in. This function only *reports* the difference so the UI can say "your order
 * filled while you were offline" instead of silently changing numbers.
 */
export function reconcileAfterReconnect(input: ReconcileInput): ReconcileReport {
  const openOrders = input.orders.filter(
    (o) => String(o.status ?? "").toUpperCase() === "OPEN" ||
      String(o.status ?? "").toUpperCase() === "PARTIALLY_FILLED"
  ).length;
  const before = new Set(input.previousPositionKeys);
  const after = new Set(input.positionKeys);
  const positionsOpened = [...after].filter((key) => !before.has(key)).sort();
  const positionsClosed = [...before].filter((key) => !after.has(key)).sort();
  return {
    openOrders,
    terminalOrders: input.orders.length - openOrders,
    positionsOpened,
    positionsClosed,
    drifted: positionsOpened.length > 0 || positionsClosed.length > 0,
  };
}

/** The message shown when a reconnect changed something the player was watching. */
export function reconnectNotice(report: ReconcileReport): {
  tone: "info" | "warning";
  title: string;
  detail: string;
} | null {
  if (!report.drifted) return null;
  const parts: string[] = [];
  if (report.positionsClosed.length) {
    parts.push(`closed: ${report.positionsClosed.join(", ")}`);
  }
  if (report.positionsOpened.length) {
    parts.push(`opened: ${report.positionsOpened.join(", ")}`);
  }
  return {
    tone: "warning",
    title: "Reconnected — your positions changed while you were offline",
    detail: `${parts.join(" · ")} · ${report.openOrders} working order(s)`,
  };
}
