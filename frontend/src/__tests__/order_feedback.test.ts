import { describe, expect, it } from "vitest";

import {
  EMPTY_TICKET,
  applyOrderResult,
  applyRejection,
  describeRejection,
  orderToast,
  reconnectNotice,
  reconcileAfterReconnect,
  rejectionHint,
  stageForStatus,
} from "@/lib/orderFeedback";

/**
 * Priority 5: the terminal must distinguish every outcome, explain every
 * rejection, and reconcile after a reconnect without ever keeping an optimistic
 * row. The pure helpers behind those three claims are pinned here.
 */

describe("order lifecycle stages", () => {
  it("maps every backend status the player can see", () => {
    expect(stageForStatus("OPEN")).toBe("RESTING");
    expect(stageForStatus("PARTIALLY_FILLED")).toBe("PARTIALLY_FILLED");
    expect(stageForStatus("FILLED")).toBe("FILLED");
    expect(stageForStatus("CANCELLED")).toBe("CANCELLED");
    expect(stageForStatus("REJECTED")).toBe("REJECTED");
    expect(stageForStatus("EXPIRED")).toBe("EXPIRED");
    expect(stageForStatus("PENDING_NEW")).toBe("SUBMITTED");
    expect(stageForStatus("ACCEPTED")).toBe("ACCEPTED");
  });

  it("never claims a fill the server did not report", () => {
    expect(stageForStatus(null)).toBe("SUBMITTED");
    expect(stageForStatus("SOMETHING_NEW")).toBe("SUBMITTED");
  });

  it("distinguishes submitted / accepted / resting / partial / filled", () => {
    const stages = ["PENDING_NEW", "ACCEPTED", "OPEN", "PARTIALLY_FILLED", "FILLED"].map(
      stageForStatus
    );
    expect(new Set(stages).size).toBe(5);
  });
});

describe("order toasts", () => {
  it("calls a resting order resting, not a failure and not a fill", () => {
    const toast = orderToast({
      symbol: "INFY",
      side: "BUY",
      status: "OPEN",
      quantity: 10,
      filled_quantity: 0,
      remaining_quantity: 10,
      limit_price: 1000,
    });
    expect(toast.title).toBe("Order resting in the book");
    expect(toast.tone).toBe("info");
    expect(toast.detail).toContain("limit 1000.00");
    expect(toast.detail).not.toContain("avg");
  });

  it("reports a partial fill as a warning with both quantities", () => {
    const toast = orderToast({
      symbol: "INFY",
      side: "BUY",
      status: "PARTIALLY_FILLED",
      quantity: 10,
      filled_quantity: 4,
      remaining_quantity: 6,
      avg_fill_price: "999.5",
    });
    expect(toast.title).toBe("Order partially filled");
    expect(toast.tone).toBe("warning");
    expect(toast.detail).toContain("4 of 10 executed");
    expect(toast.detail).toContain("6 resting");
  });

  it("reports a fill with the executed price", () => {
    const toast = orderToast({
      symbol: "INFY",
      side: "SELL",
      status: "FILLED",
      quantity: 10,
      filled_quantity: 10,
      remaining_quantity: 0,
      avg_fill_price: "1002.25",
    });
    expect(toast.title).toBe("Order filled");
    expect(toast.tone).toBe("success");
    expect(toast.detail).toContain("10 sh @ avg 1002.25");
  });

  it("surfaces the cancel reason", () => {
    const toast = orderToast({
      symbol: "INFY",
      side: "BUY",
      status: "CANCELLED",
      quantity: 10,
      filled_quantity: 0,
      remaining_quantity: 10,
      cancel_reason: "IOC_UNFILLED_REMAINDER_CANCELLED",
    });
    expect(toast.title).toBe("Order cancelled");
    expect(toast.detail).toContain("ioc unfilled remainder cancelled");
  });
});

describe("rejections", () => {
  const apiError = {
    name: "ExchangeApiError",
    code: "SELL_EXCEEDS_LONG_POSITION",
    message: "You can sell at most 40 INFY share(s) from your long position.",
    details: {
      symbol: "INFY",
      requested_quantity: 100,
      long_available_quantity: 40,
      long_total_quantity: 40,
      resolved_intent: null,
    },
  };

  it("reads the backend's {error: {code, message, details}} contract", () => {
    const rejection = describeRejection(apiError);
    expect(rejection.code).toBe("SELL_EXCEEDS_LONG_POSITION");
    expect(rejection.message).toContain("at most 40");
    expect(rejection.details.symbol).toBe("INFY");
  });

  it("turns the details into an actionable hint", () => {
    const hint = rejectionHint(apiError);
    expect(hint).toContain("requested: 100");
    expect(hint).toContain("available to sell: 40");
    expect(hint).toContain("symbol: INFY");
  });

  it("handles a plain Error without inventing details", () => {
    const rejection = describeRejection(new Error("network down"));
    expect(rejection.message).toBe("network down");
    expect(rejection.details).toEqual({});
    expect(rejectionHint(new Error("network down"))).toBeNull();
  });

  it("never throws on a non-error value", () => {
    expect(describeRejection(undefined).code).toBe("UNKNOWN");
    expect(describeRejection("boom").message).toBe("The exchange rejected the request.");
  });
});

describe("no optimistic state", () => {
  it("starts a ticket empty and only fills it from the server's answer", () => {
    expect(EMPTY_TICKET.orderId).toBeNull();
    expect(EMPTY_TICKET.inFlight).toBe(false);

    const confirmed = applyOrderResult(EMPTY_TICKET, {
      id: "order-1",
      symbol: "INFY",
      status: "OPEN",
      quantity: 10,
      filled_quantity: 0,
      remaining_quantity: 10,
    });
    expect(confirmed.orderId).toBe("order-1");
    expect(confirmed.stage).toBe("RESTING");
    expect(confirmed.inFlight).toBe(false);
  });

  it("drops the ticket to REJECTED with the reason when the call fails", () => {
    const failed = applyRejection(
      { ...EMPTY_TICKET, inFlight: true },
      { code: "INSUFFICIENT_FUNDS", message: "Not enough cash.", details: {} }
    );
    expect(failed.orderId).toBeNull();
    expect(failed.stage).toBe("REJECTED");
    expect(failed.rejection?.code).toBe("INSUFFICIENT_FUNDS");
    expect(failed.inFlight).toBe(false);
  });
});

describe("reconnect reconciliation", () => {
  it("reports a position that closed while the socket was down", () => {
    const report = reconcileAfterReconnect({
      orders: [
        { id: "1", status: "FILLED" },
        { id: "2", status: "OPEN" },
      ],
      previousPositionKeys: ["g:s:LONG", "g:t:LONG"],
      positionKeys: ["g:t:LONG"],
    });
    expect(report.positionsClosed).toEqual(["g:s:LONG"]);
    expect(report.positionsOpened).toEqual([]);
    expect(report.drifted).toBe(true);
    expect(report.openOrders).toBe(1);
    expect(report.terminalOrders).toBe(1);

    const notice = reconnectNotice(report);
    expect(notice?.tone).toBe("warning");
    expect(notice?.detail).toContain("closed: g:s:LONG");
  });

  it("stays silent when nothing changed", () => {
    const report = reconcileAfterReconnect({
      orders: [{ id: "1", status: "OPEN" }],
      previousPositionKeys: ["g:s:LONG"],
      positionKeys: ["g:s:LONG"],
    });
    expect(report.drifted).toBe(false);
    expect(reconnectNotice(report)).toBeNull();
  });

  it("reports a position that appeared", () => {
    const report = reconcileAfterReconnect({
      orders: [],
      previousPositionKeys: [],
      positionKeys: ["g:s:SHORT"],
    });
    expect(report.positionsOpened).toEqual(["g:s:SHORT"]);
    expect(reconnectNotice(report)?.detail).toContain("opened: g:s:SHORT");
  });

  it("treats a long and a short of one stock as two changes", () => {
    const report = reconcileAfterReconnect({
      orders: [],
      previousPositionKeys: ["g:s:LONG"],
      positionKeys: ["g:s:LONG", "g:s:SHORT"],
    });
    expect(report.positionsOpened).toEqual(["g:s:SHORT"]);
    expect(report.positionsClosed).toEqual([]);
  });
});
