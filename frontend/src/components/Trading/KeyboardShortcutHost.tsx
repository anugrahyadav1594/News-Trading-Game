"use client";

/**
 * `KeyboardShortcutHost` — the keyboard order workflow, with NO launcher panel.
 *
 * WHY THERE IS NO PANEL ANY MORE
 * ------------------------------
 * The terminal's right-hand column used to hold a "Keyboard Entry" card. It held no
 * keyboard handling of its own: F1/F2, L, M, Enter and Escape were always read by the
 * shared shortcut table and handled by the centred overlay below. The card was only a
 * *launcher* — a button that did what a key already did — and it was spending a
 * permanent slot in a three-of-twelve column to do it.
 *
 * So the launcher was deleted and everything behind it was kept, in this file:
 *
 *   • `useKeyboardShortcuts` is still mounted, exactly once, from here;
 *   • F1/F2 still open the centred `TradingOverlay`, which walks `orderEntryMachine`
 *     through ORDER TYPE → QUANTITY → [LIMIT PRICE] → REVIEW → SUBMITTING → COMPLETED;
 *   • the digits/decimal/Backspace capture listener, the keyboard latch, the
 *     single-submission guard and the Escape handling are unchanged;
 *   • the POST, the toasts and the post-fill refreshes are unchanged.
 *
 * With nothing open it renders NOTHING (`return null` where the card used to be). The
 * first-run hint lives in the chart's header strip instead, so a participant who never
 * read the documentation can still discover that F1/F2 exist.
 */

import { describeRejection, orderToast, rejectionHint } from "@/lib/orderFeedback";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  CornerDownLeft,
  Delete,
  Loader2,
  ShieldCheck,
} from "lucide-react";
import { exchangeApi } from "@/lib/api";
import { formatINR, formatQty, isOrderEntryPermittedInStatus } from "@/lib/format";
import {
  draftFromSnapshot,
  initialOrderEntry,
  nextActionFor,
  orderEntryStep,
  orderEntryStepLabels,
  overlayKeyEvent,
  parseQuantity,
  reduceOrderEntry,
  type OrderEntryContext,
  type OrderEntryEvent,
  type OrderEntryResult,
  type OrderEntrySnapshot,
} from "@/lib/orderEntryMachine";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { CANCEL_KEY } from "@/config/keyboardShortcuts";
import { useTerminalStore } from "@/store/terminalStore";
import type { SellPreview } from "@/types/exchange";
import {
  ContextRow,
  KeyOption,
  StepRail,
  TradingOverlay,
  ValueDisplay,
} from "@/components/ui/TradingOverlay";

interface Props {
  /** Shortcuts are only live on the terminal tab, while trading is permitted. */
  enabled: boolean;
}

const isModal = (state: OrderEntrySnapshot["state"]) =>
  state !== "IDLE" && state !== "COMPLETED";

/**
 * Keyboard-first order entry.
 *
 * F1/F2 open a **centred overlay** that walks the participant through
 * `orderEntryMachine` (pure, unit-tested): ORDER TYPE → QUANTITY → [LIMIT PRICE]
 * → REVIEW → SUBMITTING → COMPLETED. The component owns only the server-provided
 * context, the POST, and rendering.
 *
 * This is a presentation change on top of the existing machine: there is no
 * second state machine and no second path to the exchange. The launcher card that
 * used to sit in the right-hand column is gone, so the keys are the only entry
 * point — that is why they are listed in the chart's header strip.
 */
export function KeyboardShortcutHost({ enabled }: Props) {
  const activeGame = useTerminalStore((s) => s.activeGame);
  const clock = useTerminalStore((s) => s.clock);
  const selectedSymbol = useTerminalStore((s) => s.selectedSymbol);
  const stocks = useTerminalStore((s) => s.stocks);
  const portfolio = useTerminalStore((s) => s.portfolio);
  const pushToast = useTerminalStore((s) => s.pushToast);
  const refreshPrivateData = useTerminalStore((s) => s.refreshPrivateData);
  const refreshSymbolData = useTerminalStore((s) => s.refreshSymbolData);
  const squareOffOpen = useTerminalStore((s) => s.squareOffDialogOpen);
  const setOrderOverlayOpen = useTerminalStore((s) => s.setOrderOverlayOpen);

  const [snapshot, setSnapshot] = useState<OrderEntrySnapshot>(initialOrderEntry);
  const [sellPreview, setSellPreview] = useState<SellPreview | null>(null);
  const submitGuard = useRef(false);

  const status = clock?.status || activeGame?.status || "LOBBY";
  /*
   * F1/F2 are ORDER ENTRY, not "the market is moving". The close-only settlement
   * window used to count as live here, so the keys opened a workflow whose submission
   * the exchange would refuse. Phase B closes positions through SQUARE OFF only.
   */
  const tradingLive = isOrderEntryPermittedInStatus(status);
  const stock = stocks.find((s) => s.symbol === selectedSymbol);

  const longAvailable = useMemo(() => {
    const row = portfolio?.long_holdings.find((h) => h.symbol === selectedSymbol);
    return Math.max(0, row?.available_quantity ?? 0);
  }, [portfolio, selectedSymbol]);

  const availableCash = Number(portfolio?.available_cash ?? 0);
  const referencePrice =
    Number(stock?.best_ask ?? stock?.market_price ?? stock?.opening_price ?? 0) || 0;

  /*
   * `longAvailable` is the LOCAL view, one snapshot old at worst. It must never be used
   * to decide whether a SELL opens a short — that answer comes from the server's
   * preview. It is used here only as the fallback for the pre-submit oversell *hint*
   * before a preview lands, which is why the machine's message says "sell those first,
   * then SELL again to open a short": it explains, it does not authorise.
   */
  const sellOpensShort = useMemo(() => {
    if (sellPreview) return sellPreview.resolved_intent === "SHORT_SELL";
    return longAvailable <= 0;
  }, [sellPreview, longAvailable]);

  const context: OrderEntryContext = useMemo(
    () => ({
      longAvailable,
      sellOpensShort,
      availableCash,
      referencePrice,
      bestBid: stock?.best_bid ? Number(stock.best_bid) : undefined,
    }),
    [longAvailable, sellOpensShort, availableCash, referencePrice, stock?.best_bid],
  );

  /*
   * The reducer context is read from a ref, not captured.
   *
   * `context` is rebuilt whenever a quote or the portfolio moves — once a second in a
   * live game. As a dependency of `dispatch` it produced a new `dispatch` identity on
   * that cadence, which is harmless in itself but spread through every callback that
   * depends on it. Reading it through a ref keeps the identity stable for the whole
   * workflow without changing what the reducer sees: it always gets the newest context,
   * which is what it wants at the moment the key is pressed.
   */
  const contextRef = useRef(context);
  contextRef.current = context;
  const dispatch = useCallback((event: OrderEntryEvent) => {
    setSnapshot((current) => reduceOrderEntry(current, event, contextRef.current));
  }, []);

  // Published so the rest of the terminal knows a modal owns the screen (the
  // launcher hides, and nothing else should start a second order surface).
  const overlayUp = isModal(snapshot.state) || snapshot.state === "COMPLETED";
  useEffect(() => {
    setOrderOverlayOpen(overlayUp);
    return () => setOrderOverlayOpen(false);
  }, [overlayUp, setOrderOverlayOpen]);

  /**
   * The keyboard "latch" that Escape releases.
   *
   * Once the overlay is up the participant's next keystrokes belong to the order,
   * not to the application (otherwise F1 would restart a half-typed order and "l"
   * would open the watchlist). The latch stays set through the whole workflow —
   * including SUBMITTING, where Escape must not drop an in-flight POST — and is
   * released only by Escape, by cancelling, or by leaving the terminal.
   */
  const [latched, setLatched] = useState(false);
  /*
   * LATCHED == "A MODAL OWNS THE KEYBOARD", NOT "A WORKFLOW IS OPEN".
   *
   * The old form was `setLatched(overlayUp)`, which copied the *snapshot* into the latch
   * on every render where that changed. Two consequences, both of which lost keystrokes:
   *
   *   1. `perform("CANCEL")` set the latch to false and then dispatched CANCEL — but the
   *      effect immediately set it back to `overlayUp`, which is still true during the
   *      same commit, so the latch was re-armed by a press that was supposed to release
   *      it. Escape out of a half-typed order therefore left the global shortcut table
   *      swallowing keys that should have gone back to the application.
   *   2. It could never be released independently: any state that kept `overlayUp` true
   *      (COMPLETED, VALIDATION) forced the latch on.
   *
   * It is now released only by an explicit cancel or by the overlay going away, which is
   * what the doc comment above always claimed.
   */
  useEffect(() => {
    if (overlayUp) setLatched(true);
    else setLatched(false);
  }, [overlayUp]);
  const latchRef = useRef(latched);
  latchRef.current = latched;
  const overlayUpRef = useRef(overlayUp);
  overlayUpRef.current = overlayUp;

  // The server, not the browser, decides what a SELL means. Ask it whenever the
  // workflow opens on the sell side so the label shown is the authoritative one.
  useEffect(() => {
    let cancelled = false;
    if (!activeGame || snapshot.side !== "SELL") {
      setSellPreview(null);
      return () => {
        cancelled = true;
      };
    }
    exchangeApi
      .previewSell(activeGame.game_id, selectedSymbol, 0)
      .then((preview) => {
        if (!cancelled) setSellPreview(preview);
      })
      .catch(() => {
        if (!cancelled) setSellPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeGame, snapshot.side, selectedSymbol]);

  // Submit exactly once per committed attempt. The machine refuses to commit a
  // second time and this guard refuses to fire twice, so a held-down Enter can
  // never place two orders.
  useEffect(() => {
    if (snapshot.state !== "SUBMITTING") return;
    if (submitGuard.current) return;
    const draft = draftFromSnapshot(snapshot);
    if (!draft || !activeGame) return;

    submitGuard.current = true;
    const symbol = selectedSymbol;
    const gameId = activeGame.game_id;

    (async () => {
      try {
        const res = await exchangeApi.placeOrder(gameId, {
          symbol,
          action: draft.side,
          price_type: draft.priceType,
          quantity: draft.quantity,
          ...(draft.priceType === "LIMIT" && draft.limitPrice !== null
            ? { limit_price: draft.limitPrice.toFixed(2) }
            : {}),
        });
        const label = res.intent === "SHORT_SELL" ? "SHORT SELL" : draft.side;
        // Same derivation as the ticket: resting / partial / filled are distinct
        // messages, and the quantities always come from the server's row.
        pushToast(
          orderToast({
            symbol,
            side: label,
            status: res.status,
            quantity: res.quantity,
            filled_quantity: res.filled_quantity,
            remaining_quantity: res.remaining_quantity,
            avg_fill_price: res.avg_fill_price,
            limit_price: draft.priceType === "LIMIT" ? draft.limitPrice : null,
            cancel_reason: res.cancel_reason ?? res.sell_resolution,
          })
        );
        // What the overlay shows is the server's answer, never a local guess.
        const result: OrderEntryResult = {
          intent: res.intent,
          status: res.status,
          symbol: res.symbol || symbol,
          quantity: res.quantity,
          filledQuantity: res.filled_quantity,
          averagePrice: res.avg_fill_price ? String(res.avg_fill_price) : null,
          sellResolution: res.sell_resolution ?? null,
        };
        dispatch({ type: "SUBMITTED", result });
        await refreshPrivateData();
        await refreshSymbolData(symbol);
      } catch (err) {
        const rejection = describeRejection(err);
        const hint = rejectionHint(err);
        const message = [rejection.message, hint].filter(Boolean).join(" · ");
        pushToast({
          tone: "error",
          title: `Order rejected — ${rejection.code}`,
          detail: message,
        });
        // FAILED keeps the draft: the overlay stays open, the error stays visible.
        dispatch({ type: "FAILED", message });
        await refreshPrivateData();
      } finally {
        submitGuard.current = false;
      }
    })();
  }, [snapshot, activeGame, selectedSymbol, dispatch, pushToast, refreshPrivateData, refreshSymbolData]);

  const isSell = snapshot.side === "SELL";

  /**
   * The one entry point for both keys and buttons, so neither can drift from the
   * other. Returns true when the key was consumed by the order workflow.
   */
  const perform = useCallback(
    (action: OrderEntryEvent["type"]) => {
      switch (action) {
        case "BUY":
        case "SELL": {
          if (snapshot.state === "SUBMITTING") return false;
          // Opening a side inside an active workflow switches the side without
          // ever submitting — F1/F2 alone can never trade.
          const wasOpen = isModal(snapshot.state) || snapshot.state === "COMPLETED";
          if (!tradingLive) {
            pushToast({
              tone: "warning",
              title: "Trading closed",
              detail: `Order entry is disabled (${status}).`,
            });
            return wasOpen;
          }
          if (wasOpen) setLatched(true);
          dispatch({ type: action });
          return wasOpen;
        }
        case "LIMIT":
        case "MARKET": {
          // The machine itself refuses these outside the order-type step, which is
          // what stops L/M from silently changing an order mid-entry.
          if (snapshot.state !== "ORDER_TYPE") return false;
          dispatch({ type: action });
          return true;
        }
        case "SUBMIT":
          // Enter only means "submit" on the review step; earlier steps advance.
          if (!isModal(snapshot.state)) return false;
          dispatch({ type: "SUBMIT" });
          return true;
        case "CANCEL":
          /*
           * ESCAPE IS NOT OURS WHEN NOTHING IS IN FLIGHT.
           *
           * The shared table resolves Escape to CANCEL unconditionally, and
           * `useKeyboardShortcuts` calls `preventDefault` + `stopPropagation` on the
           * window CAPTURE phase before consulting `onAction`. Returning `false` from here
           * therefore came too late: the propagation had already happened, and every
           * bubble-phase Escape handler on the page — the drawing layer's "deselect and
           * disarm" among them — was structurally unreachable while this host was mounted.
           *
           * Cancelling nothing is not an order-workflow action, so the key is left alone
           * through `shouldHandle` below, which runs BEFORE the propagation stop.
           */
          if (snapshot.state === "IDLE") return false;
          // Escape always releases the latch, even if the machine (correctly)
          // refuses to cancel a submission already in flight.
          setLatched(false);
          dispatch({ type: "CANCEL" });
          return true;
        default:
          return false;
      }
    },
    [dispatch, tradingLive, status, pushToast, snapshot.state],
  );

  useKeyboardShortcuts({
    enabled,
    // A different modal (the square-off confirmation) owns the keyboard while open.
    blocked: !enabled || squareOffOpen,
    /*
     * ESCAPE PASSES THROUGH WHEN THE ORDER WORKFLOW IS IDLE.
     *
     * This runs inside the capture-phase listener BEFORE it stops propagation, so it is the
     * only place that can hand Escape back to the rest of the page. Without it, the drawing
     * layer's deselect/cancel handler could never run on the terminal tab — the shortcut
     * table consumed the key first, silently.
     *
     * Everything else the table owns (F1/F2/L/M/Enter) is unaffected, and Escape is still
     * fully ours while an order is being entered or is in flight.
     */
    shouldHandle: (event) => !(event.key === CANCEL_KEY && snapshot.state === "IDLE"),
    onAction: perform,
    /*
     * While latched, the overlay's own keys are read even if the browser happens to have
     * focus in a text field, so a stray click cannot cut the workflow off.
     *
     * Guarded on `overlayUp` as well as the latch: the latch is React state set from an
     * effect, so there is one commit in which it is still true after the overlay has
     * gone. Without the guard, that window is one in which every key pressed in a
     * normal input (the mobile ticket's quantity, for instance) would be captured by
     * the trading shortcut table instead of reaching the field.
     */
    allowWhenFocused: () => latchRef.current && overlayUpRef.current,
  });

  // F1/F2/L/M/Enter/Escape are owned by the shared table above (it calls
  // preventDefault, and this handler skips prevented keys). Digits, the decimal
  // point and Backspace are not in that table, so the overlay adds them here. The capture-phase listener is registered only while a
  // workflow is active, and it yields to anything that already handled the key
  // (F1/F2/L/M/Enter/Escape), so the two listeners can never double-dispatch.
  useEffect(() => {
    if (!enabled || !overlayUp) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (squareOffOpen) return;
      // Only digits, one decimal point and Backspace are read here; every other
      // key is left to the shared shortcut table (or to the browser, untouched).
      const orderEvent = overlayKeyEvent(event.key, snapshot.state);
      if (!orderEvent) return;
      event.preventDefault();
      dispatch(orderEvent);
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [enabled, overlayUp, squareOffOpen, snapshot.state, dispatch]);

  // ---- derived view state --------------------------------------------------
  // The label follows the server's resolution; only before the first preview does it
  // fall back to the local position, and then to the neutral "SELL".
  const sideLabel: string = !isSell
    ? "BUY"
    : sellPreview?.label === "SHORT SELL"
      ? "SHORT SELL"
      : sellPreview?.label === "SELL POSITION"
        ? "SELL POSITION"
        : sellPreview === null && longAvailable > 0
          ? "SELL POSITION"
          : "SELL";

  const step = orderEntryStep(snapshot);
  const stepLabels = orderEntryStepLabels(snapshot);
  const side: "BUY" | "SELL" = isSell ? "SELL" : "BUY";
  const submitting = snapshot.state === "SUBMITTING";
  const completed = snapshot.state === "COMPLETED";
  const typingValue =
    snapshot.state === "LIMIT_PRICE" ? snapshot.priceInput : snapshot.quantityInput;

  // Frozen at validation, so the review screen cannot re-price itself mid-tick.
  const pricedAt = snapshot.limitPrice ?? snapshot.referencePrice ?? 0;
  const estimatedValue =
    snapshot.state === "LIMIT_PRICE"
      ? (parseQuantity(snapshot.quantityInput) ?? 0) * (Number(snapshot.priceInput) || 0)
      : (snapshot.quantity ?? 0) * pricedAt;

  // A backdrop click behaves like Escape: harmless mid-entry, inert mid-flight.
  const closeOverlay = useCallback(() => {
    if (snapshot.state === "SUBMITTING") return;
    setLatched(false);
    dispatch({ type: "CANCEL" });
  }, [dispatch, snapshot.state]);

  // ---- idle: nothing on screen --------------------------------------------
  //
  // The corner launcher used to live here. It is deliberately gone: the shortcut
  // table above is mounted and does all the work, so with no workflow open there is
  // nothing to render. (A first-run hint is rendered by the chart header.)
  if (!overlayUp) return null;

  // ---- the centred overlay -------------------------------------------------
  return (
    <TradingOverlay
      open
      side={side}
      title={isSell ? `${sideLabel} ORDER` : "BUY ORDER"}
      subtitle={`${selectedSymbol} · ${snapshot.priceType ?? "choose type"} · ${
        tradingLive ? "market open" : status
      }`}
      onClose={closeOverlay}
      closeDisabled={submitting}
      labelledBy="order-overlay-title"
    >
      <div className="space-y-3">
        {/* Step indicator — four steps for a limit order, three for a market. */}
        <StepRail
          labels={stepLabels}
          index={completed ? stepLabels.length + 1 : step.index}
          tone={side}
        />

        {completed ? (
          <CompletedBlock snapshot={snapshot} side={side} onClose={closeOverlay} />
        ) : (
          <>
            <div className="flex items-baseline justify-between gap-3">
              <h3 className="font-mono text-[11px] font-black uppercase tracking-widest text-white">
                {step.active && step.index > 0 ? `STEP ${step.index} — ` : ""}
                {step.label}
              </h3>
              <span className="font-mono text-[9px] uppercase tracking-wide text-terminal-muted">
                {selectedSymbol}
              </span>
            </div>

            {snapshot.state === "ORDER_TYPE" ? (
              <OrderTypeStep snapshot={snapshot} side={side} isSell={isSell} perform={perform} />
            ) : snapshot.state === "QUANTITY" ? (
              <QuantityStep value={snapshot.quantityInput} side={side} />
            ) : snapshot.state === "LIMIT_PRICE" ? (
              <LimitPriceStep
                value={snapshot.priceInput}
                side={side}
                quantity={snapshot.quantity ?? 0}
                bestBid={context.bestBid ?? null}
                referencePrice={referencePrice}
              />
            ) : snapshot.state === "VALIDATION" ? (
              <ReviewStep
                snapshot={snapshot}
                side={side}
                isSell={isSell}
                sideLabel={sideLabel}
                estimatedValue={estimatedValue}
                availableCash={availableCash}
                longAvailable={longAvailable}
                sellPreview={sellPreview}
              />
            ) : (
              <div className="flex items-center gap-2 rounded border border-terminal-border bg-terminal-bg px-3 py-3 font-mono text-xs text-terminal-muted">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Sending the order to the exchange…
              </div>
            )}

            {/* The next expected key command, always on screen. */}
            <div className="flex items-center justify-between gap-3 rounded border border-terminal-border bg-[#070A10] px-3 py-2">
              <span className="font-mono text-[11px] text-slate-200">{nextActionFor(snapshot)}</span>
              <KeyHints state={snapshot.state} />
            </div>

            {/* Validation errors stay inside the overlay; the overlay never closes. */}
            {snapshot.error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded border border-rose-500/50 bg-rose-500/10 px-3 py-2 text-[11px] leading-relaxed text-rose-200"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                <span>{snapshot.error}</span>
              </div>
            )}

            {/* The numbers needed to size the order safely. */}
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 rounded border border-terminal-border/70 bg-terminal-panel px-3 py-2 text-[10px]">
              <ContextRow label="Buying power" value={formatINR(availableCash)} />
              <ContextRow label="Long position" value={`${formatQty(longAvailable)} sh`} />
              <ContextRow
                label={isSell ? "Max long sell" : "Live ask"}
                value={
                  isSell
                    ? `${formatQty(longAvailable)} sh`
                    : referencePrice > 0
                      ? `₹${referencePrice.toFixed(2)}`
                      : "—"
                }
              />
              <ContextRow
                label={isSell ? "Est. proceeds" : "Est. cost"}
                value={estimatedValue > 0 ? formatINR(estimatedValue) : "—"}
              />
            </dl>

            {/* The keyboard is primary; the mouse is an equal alternative. */}
            <div className="flex items-center gap-2 pt-0.5">
              <button
                type="button"
                onClick={() => perform("SUBMIT")}
                disabled={submitting || snapshot.state === "ORDER_TYPE"}
                className={`flex items-center justify-center gap-1.5 rounded px-3 py-2 text-[11px] font-black uppercase tracking-wide text-black transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-terminal-orange disabled:cursor-not-allowed disabled:opacity-40 ${
                  side === "BUY"
                    ? "bg-emerald-500 hover:bg-emerald-400"
                    : "bg-rose-500 hover:bg-rose-400"
                }`}
              >
                {submitting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CornerDownLeft className="h-3.5 w-3.5" />
                )}
                {snapshot.state === "VALIDATION" ? "Submit order" : "Continue"}
              </button>
              <button
                type="button"
                onClick={closeOverlay}
                disabled={submitting}
                className="flex items-center justify-center gap-1.5 rounded border border-terminal-border px-3 py-2 text-[11px] font-bold uppercase tracking-wide text-terminal-muted transition-colors hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-terminal-orange disabled:opacity-40"
              >
                <Delete className="h-3.5 w-3.5" /> Cancel
              </button>
              <span className="ml-auto flex items-center gap-1 font-mono text-[9px] uppercase tracking-wide text-terminal-muted">
                <ShieldCheck className="h-3 w-3" /> server-validated
              </span>
            </div>
          </>
        )}
      </div>
    </TradingOverlay>
  );
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

function OrderTypeStep({
  snapshot,
  side,
  isSell,
  perform,
}: {
  snapshot: OrderEntrySnapshot;
  side: "BUY" | "SELL";
  isSell: boolean;
  perform: (action: OrderEntryEvent["type"]) => unknown;
}) {
  return (
    <div className="space-y-2">
      <p className="text-[13px] text-slate-200">
        {isSell ? "How would you like to sell?" : "How would you like to buy?"}
      </p>
      <div className="flex gap-2">
        <KeyOption
          hotkey="L"
          label="Limit"
          description="Set your own price"
          selected={snapshot.priceType === "LIMIT"}
          tone={side}
          onSelect={() => perform("LIMIT")}
        />
        <KeyOption
          hotkey="M"
          label="Market"
          description="Fill at the best price now"
          selected={snapshot.priceType === "MARKET"}
          tone={side}
          onSelect={() => perform("MARKET")}
        />
      </div>
    </div>
  );
}

function QuantityStep({ value, side }: { value: string; side: "BUY" | "SELL" }) {
  return (
    <div className="space-y-1.5">
      <p className="text-[13px] text-slate-200">Enter number of shares</p>
      <ValueDisplay value={value} placeholder="0" unit="SHARES" tone={side} />
    </div>
  );
}

function LimitPriceStep({
  value,
  side,
  quantity,
  bestBid,
  referencePrice,
}: {
  value: string;
  side: "BUY" | "SELL";
  quantity: number;
  bestBid: number | null;
  referencePrice: number;
}) {
  return (
    <div className="space-y-1.5">
      <p className="text-[13px] text-slate-200">
        Enter limit price{" "}
        <span className="font-mono text-[11px] text-terminal-muted">
          for {formatQty(quantity)} shares
        </span>
      </p>
      <ValueDisplay value={value} placeholder="0.00" unit="₹ / SHARE" tone={side} />
      <div className="flex items-center justify-between font-mono text-[10px] uppercase tracking-wide text-terminal-muted">
        <span>
          Reference{" "}
          <span className="text-slate-200">
            {referencePrice > 0 ? `₹${referencePrice.toFixed(2)}` : "—"}
          </span>
        </span>
        {bestBid !== null && (
          <span>
            Bid <span className="text-slate-200">₹{bestBid.toFixed(2)}</span>
          </span>
        )}
      </div>
    </div>
  );
}

function ReviewStep({
  snapshot,
  side,
  isSell,
  sideLabel,
  estimatedValue,
  availableCash,
  longAvailable,
  sellPreview,
}: {
  snapshot: OrderEntrySnapshot;
  side: "BUY" | "SELL";
  isSell: boolean;
  sideLabel: string;
  estimatedValue: number;
  availableCash: number;
  longAvailable: number;
  sellPreview: SellPreview | null;
}) {
  return (
    <div className="space-y-2">
      <p className="text-[13px] text-slate-200">Review the order, then press Enter to submit.</p>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded border border-terminal-borderBright bg-terminal-bg px-3 py-2.5 font-mono text-[11px]">
        <ContextRow
          label="Action"
          value={sideLabel}
          tone={side === "BUY" ? "text-emerald-300" : "text-rose-300"}
        />
        <ContextRow label="Type" value={snapshot.priceType ?? "—"} />
        <ContextRow label="Quantity" value={`${formatQty(snapshot.quantity ?? 0)} shares`} />
        <ContextRow
          label="Price"
          value={snapshot.limitPrice !== null ? `₹${snapshot.limitPrice.toFixed(2)}` : "Market"}
        />
        <ContextRow
          label={isSell ? "Est. proceeds" : "Est. cost"}
          value={estimatedValue > 0 ? formatINR(estimatedValue) : "—"}
        />
        <ContextRow label="Buying power" value={formatINR(availableCash)} />
        {isSell && <ContextRow label="Long available" value={`${formatQty(longAvailable)} sh`} />}
      </dl>
      {isSell && sellPreview?.reason && (
        <p className="rounded border border-terminal-border bg-terminal-panel px-3 py-2 font-mono text-[10px] leading-relaxed text-terminal-muted">
          {sellPreview.reason}
        </p>
      )}
    </div>
  );
}

function CompletedBlock({
  snapshot,
  side,
  onClose,
}: {
  snapshot: OrderEntrySnapshot;
  side: "BUY" | "SELL";
  onClose: () => void;
}) {
  const result = snapshot.result;
  const label =
    result?.intent === "SHORT_SELL"
      ? "SHORT SELL"
      : result?.intent === "SELL_LONG"
        ? "SELL"
        : result?.intent === "BUY_LONG"
          ? "BUY"
          : side;
  return (
    <div className="space-y-2" role="status" aria-live="polite">
      <div className="flex items-center gap-2">
        <span
          className={`flex h-6 w-6 items-center justify-center rounded-full ${
            side === "BUY" ? "bg-emerald-500/20" : "bg-rose-500/20"
          }`}
        >
          <CornerDownLeft
            className={`h-3.5 w-3.5 ${side === "BUY" ? "text-emerald-300" : "text-rose-300"}`}
          />
        </span>
        <h3 className="font-mono text-[12px] font-black uppercase tracking-widest text-white">
          {label} {result?.status ?? "SUBMITTED"}
        </h3>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded border border-terminal-borderBright bg-terminal-bg px-3 py-2.5 font-mono text-[11px]">
        <ContextRow label="Symbol" value={result?.symbol ?? "—"} />
        <ContextRow label="Order qty" value={`${formatQty(result?.quantity ?? 0)} sh`} />
        <ContextRow label="Filled" value={`${formatQty(result?.filledQuantity ?? 0)} sh`} />
        <ContextRow
          label="Avg price"
          value={result?.averagePrice ? `₹${result.averagePrice}` : "—"}
        />
      </dl>
      {result?.sellResolution && (
        <p className="rounded border border-terminal-border bg-terminal-panel px-3 py-2 font-mono text-[10px] leading-relaxed text-terminal-muted">
          {result.sellResolution}
        </p>
      )}
      <div className="flex gap-2 pt-0.5">
        <button
          type="button"
          onClick={onClose}
          className="rounded bg-terminal-elevated px-3 py-2 text-[11px] font-black uppercase tracking-wide text-white transition-colors hover:bg-terminal-borderBright focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-terminal-orange"
        >
          Close
        </button>
        <span className="self-center font-mono text-[10px] uppercase tracking-wide text-terminal-muted">
          ESC closes · F1/F2 for another order
        </span>
      </div>
    </div>
  );
}

function KeyHints({ state }: { state: OrderEntrySnapshot["state"] }) {
  if (state === "ORDER_TYPE") {
    return (
      <span className="flex shrink-0 items-center gap-1">
        <Kbd>L</Kbd>
        <Kbd>M</Kbd>
      </span>
    );
  }
  return (
    <span className="flex shrink-0 items-center gap-1">
      <Kbd>ENTER</Kbd>
    </span>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="rounded border border-terminal-border bg-terminal-elevated px-1 font-mono text-[9px] font-bold text-white">
      {children}
    </kbd>
  );
}
