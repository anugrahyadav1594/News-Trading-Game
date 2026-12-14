"use client";

import { describeRejection, orderToast, rejectionHint } from "@/lib/orderFeedback";
import React, { useEffect, useMemo, useState } from "react";
import { AlertCircle, Info, Lock, Zap } from "lucide-react";
import { exchangeApi } from "@/lib/api";
import {
  formatINR,
  formatPrice,
  formatQty,
  isOrderEntryPermittedInStatus,
  resolvedSellIntent,
  snapToTick,
  toNum,
} from "@/lib/format";
import { useAuthStore } from "@/store/authStore";
import { useStableStocks } from "@/lib/selectors";
import { useTerminalStore } from "@/store/terminalStore";
import type { OrderAction, OrderPriceType, SellPreview } from "@/types/exchange";

/**
 * Order entry offers exactly two actions: BUY and SELL.
 *
 * SELL is *unified*: the server decides from the live position whether it is a
 * long-position sale or a short sale, and returns that decision (plus the reason)
 * with the order. The ticket renders the server's label -- it never infers the
 * behaviour from its own copy of the portfolio, because that copy can be a second
 * old and would be a guess. Closing a long and opening a short stay explicit: a
 * SELL larger than the long position is rejected, never partly converted.
 */
interface ActionSpec {
  id: OrderAction;
  label: string;
  activeClass: string;
}

const ACTIONS: ActionSpec[] = [
  { id: "BUY", label: "BUY", activeClass: "bg-emerald-600 text-white border-emerald-400" },
  { id: "SELL", label: "SELL", activeClass: "bg-terminal-orange text-black font-black border-amber-300" },
];

export interface OrderTicketProps {
  /**
   * Side to preselect when the ticket opens.
   *
   * On the desktop the ticket is always mounted and SELL/BUY is chosen inside it. On a
   * phone it opens in a bottom sheet from a BUY or a SELL button, so the button that was
   * tapped must seed the side. It is an initial value only — the participant can still
   * switch sides in the ticket, and the submit path is identical.
   */
  initialAction?: OrderAction;
  /** Renders without the outer panel chrome, for a sheet that supplies its own. */
  bare?: boolean;
}

export function OrderTicket({ initialAction, bare = false }: OrderTicketProps = {}) {
  const user = useAuthStore((s) => s.user);
  const activeGame = useTerminalStore((s) => s.activeGame);
  const clock = useTerminalStore((s) => s.clock);
  const selectedSymbol = useTerminalStore((s) => s.selectedSymbol);
  const stocks = useStableStocks();
  const portfolio = useTerminalStore((s) => s.portfolio);
  const ticketDraft = useTerminalStore((s) => s.ticketDraft);
  const pushToast = useTerminalStore((s) => s.pushToast);
  const refreshPrivateData = useTerminalStore((s) => s.refreshPrivateData);
  const refreshSymbolData = useTerminalStore((s) => s.refreshSymbolData);

  const [action, setAction] = useState<OrderAction>(
    initialAction ??
      (ticketDraft.intent === "SHORT_SELL" || ticketDraft.intent === "SELL_LONG" ? "SELL" : "BUY"),
  );
  const [priceType, setPriceType] = useState<OrderPriceType>("LIMIT");
  /*
   * Venue-wide SELL LIMIT availability. Read from the backend's own read-out so the
   * ticket can disable the combination BEFORE the participant fills the form in; the
   * backend refuses it either way, this is the visible half of that restriction.
   */
  const [sellLimitRestricted, setSellLimitRestricted] = useState<{ disabled: boolean; detail: string }>({
    disabled: false,
    detail: "",
  });
  useEffect(() => {
    let cancelled = false;
    exchangeApi
      .orderRestrictions()
      .then((r) => {
        if (!cancelled) setSellLimitRestricted({ disabled: r.sellLimitDisabled, detail: r.detail });
      })
      .catch(() => {
        /* a failed probe must never block the ticket; the backend still refuses */
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const [limitPrice, setLimitPrice] = useState<string>(ticketDraft.limitPrice);
  const [quantity, setQuantity] = useState<string>(ticketDraft.quantity);
  const [tif, setTif] = useState<"GTC" | "IOC" | "GTD">("GTC");
  const [expiresSec, setExpiresSec] = useState<string>("120");
  const [submitting, setSubmitting] = useState(false);
  const [sellPreview, setSellPreview] = useState<SellPreview | null>(null);

  useEffect(() => {
    // The order book ladder can seed a ticket; it maps onto the two actions. When the
    // sheet says which side it was opened for, that wins over a stale ladder click.
    setAction(
      initialAction ??
        (ticketDraft.intent === "SHORT_SELL" || ticketDraft.intent === "SELL_LONG" ? "SELL" : "BUY"),
    );
    setLimitPrice(ticketDraft.limitPrice);
    setQuantity(ticketDraft.quantity);
  }, [ticketDraft, initialAction]);

  const status = clock?.status || activeGame?.status || "LOBBY";
  const closeOnly = status === "SHORT_SETTLEMENT";

  const stock = stocks.find((s) => s.symbol === selectedSymbol);
  const longPos = portfolio?.long_holdings.find((h) => h.symbol === selectedSymbol);
  const shortPos = portfolio?.short_positions.find((sp) => sp.symbol === selectedSymbol);
  const isBuy = action === "BUY";

  const qtyInt = Math.max(0, Math.trunc(toNum(quantity, 0)));
  // The MARK is the anchor, matching the chart, the watchlist and the valuation.
  const refAnchor = toNum(stock?.official_mtm_price || stock?.market_price || stock?.opening_price, 1000);
  const collarPct = toNum(activeGame?.market_order_collar_pct, 0.1);
  const initMarginRatio = toNum(activeGame?.initial_margin_ratio, 0.5);

  const estExecPx =
    priceType === "LIMIT"
      ? toNum(limitPrice, refAnchor)
      : isBuy
        ? snapToTick(refAnchor * (1 + collarPct))
        : snapToTick(refAnchor * (1 - collarPct));

  const estNotional = qtyInt * estExecPx;
  const estShortMargin = action === "SELL" ? estNotional * initMarginRatio : 0;
  const buyCash = toNum(portfolio?.available_cash, 0);
  const cashShortfall = isBuy && estNotional > buyCash;

  const openShortQty = shortPos ? Math.max(0, shortPos.borrowed_quantity) : 0;
  const openLongQty = longPos?.total_quantity ?? 0;
  const longAvailable = longPos?.available_quantity ?? 0;
  const poolRem = stock?.borrow_pool?.remaining_shares ?? 0;

  /*
   * ORDER-ENTRY PERMISSION vs RESOLVED TRANSACTION — two questions, two answers.
   *
   * `entryAllowed` answers "may this participant submit either action in this phase?"
   * It is the ONLY gate on the BUY and SELL buttons: both or neither. It deliberately
   * knows nothing about positions, because the ticket's two actions are the unified
   * BUY and SELL the API accepts, not the four internal intents.
   *
   * What a SELL *becomes* — a sale of long shares or a new short — is decided by the
   * exchange from its own position (`sell-preview` below), never inferred here from
   * `longAvailable`. The old code inferred it and then gated the buttons on that
   * inference, which locked SELL for anyone holding shares during MAIN_TRADING.
   */
  const entryAllowed = isOrderEntryPermittedInStatus(status);
  const intentAllowed = entryAllowed;
  // SELL + LIMIT is the one combination the venue can switch off while it investigates
  // an execution issue. The backend refuses it with SELL_LIMIT_TEMPORARILY_DISABLED;
  // this is the same rule surfaced in the ticket.
  const sellLimitBlocked = sellLimitRestricted.disabled && action === "SELL" && priceType === "LIMIT";

  // Ask the server what this SELL means, instead of guessing from local state.
  useEffect(() => {
    let cancelled = false;
    if (!activeGame || isBuy) {
      setSellPreview(null);
      return () => {
        cancelled = true;
      };
    }
    exchangeApi
      .previewSell(activeGame.game_id, selectedSymbol, qtyInt)
      .then((preview) => {
        if (!cancelled) setSellPreview(preview);
      })
      .catch(() => {
        if (!cancelled) setSellPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeGame, isBuy, selectedSymbol, qtyInt]);

  /*
   * The server's resolution of this SELL, for LABELLING and AFFORDABILITY only.
   *
   *   resolvedSell  "SELL_LONG" | "SHORT_SELL" | null (not resolved yet / rejected)
   *   sellIsShort   true only when the server says this SELL opens a short.
   *
   * A rejected preview (`accepted === false`, e.g. quantity above the available long)
   * resolves to null: it is neither a long sale nor a short, the excess is never
   * converted into one, and the panel shows the exchange's own message instead.
   */
  const resolvedSell = isBuy ? null : resolvedSellIntent(sellPreview);
  const previewRejected = !isBuy && sellPreview !== null && !sellPreview.accepted;
  const sellIsShort = !isBuy && !previewRejected && resolvedSell === "SHORT_SELL";
  // Before the first preview lands the label stays neutral; it does not guess "short"
  // from a local position that the server may already have replaced.
  const sellLabel = isBuy
    ? "BUY"
    : resolvedSell === "SHORT_SELL"
      ? "SHORT SELL"
      : resolvedSell === "SELL_LONG"
        ? "SELL POSITION"
        : "SELL";
  const oversellMessage = previewRejected ? sellPreview!.reason : null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeGame) return;
    /*
     * The guard is here, not only on the button.
     *
     * A `disabled` submit button stops a click, but it does not stop the form: pressing
     * Enter inside the quantity or limit field still raises `onSubmit`. That is how an
     * order could leave a close-only ticket — the exchange would reject it, but the UI
     * must not ask in the first place.
     */
    if (!entryAllowed) {
      pushToast({
        tone: "error",
        title: closeOnly ? "Order entry closed" : "Trading not active",
        detail: closeOnly
          ? "Phase B settlement is close-only. Use SQUARE OFF in Account Summary to close a position."
          : `Order entry is unavailable while the game is ${status}.`,
      });
      return;
    }
    if (qtyInt <= 0) {
      pushToast({ tone: "error", title: "Invalid Quantity", detail: "Enter a positive integer share quantity." });
      return;
    }
    if (sellLimitBlocked) {
      pushToast({
        tone: "error",
        title: "SELL LIMIT temporarily disabled",
        detail:
          sellLimitRestricted.detail ||
          "SELL LIMIT orders are temporarily disabled. Use a SELL MARKET order instead.",
      });
      return;
    }

    setSubmitting(true);
    try {
      const snappedLimit =
        priceType === "LIMIT" ? snapToTick(toNum(limitPrice, 1000)).toFixed(2) : null;
      // `action` (not `intent`): the server resolves SELL against the locked
      // position and tells us which transaction it executed.
      const res = await exchangeApi.placeOrder(activeGame.game_id, {
        symbol: selectedSymbol,
        action,
        price_type: priceType,
        quantity: qtyInt,
        limit_price: snappedLimit,
        time_in_force: priceType === "MARKET" ? "IOC" : tif,
        expires_in_sec: priceType === "LIMIT" && tif === "GTD" ? Math.max(5, Math.trunc(toNum(expiresSec, 60))) : null,
      });

      // The toast is derived from the server's row, never from what we hoped
      // would happen: resting, partial and filled are three different messages,
      // and a rejection always carries the exchange's reason.
      pushToast(
        orderToast({
          symbol: selectedSymbol,
          side: res.intent === "SHORT_SELL" ? "SHORT SELL" : res.intent === "SELL_LONG" ? "SELL" : "BUY",
          status: res.status,
          quantity: res.quantity,
          filled_quantity: res.filled_quantity,
          remaining_quantity: res.remaining_quantity,
          avg_fill_price: res.avg_fill_price,
          limit_price: snappedLimit,
          cancel_reason: res.cancel_reason || res.sell_resolution,
        })
      );

      await Promise.all([refreshPrivateData(), refreshSymbolData(selectedSymbol)]);
    } catch (err) {
      // A rejection is not a failure of the terminal: show the exchange's code,
      // its message and the actionable numbers from `details`, then resync so the
      // screen cannot drift from the authoritative book.
      const rejection = describeRejection(err);
      const hint = rejectionHint(err);
      pushToast({
        tone: "error",
        title: `Order rejected — ${rejection.code}`,
        detail: [rejection.message, hint].filter(Boolean).join(" · "),
      });
      await refreshPrivateData();
    } finally {
      setSubmitting(false);
    }
  };

  if (user?.role === "ADMIN") {
    return (
      <div className="bg-terminal-panel border border-terminal-border rounded p-4 text-xs text-terminal-muted space-y-2">
        <div className="font-bold text-white uppercase tracking-wider flex items-center gap-1.5">
          <Lock className="w-3.5 h-3.5 text-terminal-orange" />
          Director Observer Mode
        </div>
        <p>
          Administrators cannot submit personal trading orders (strict separation of Exchange
          Surveillance &amp; Player Execution). Switch to a Player account or open the{" "}
          <strong className="text-terminal-orange">Control Room</strong> to manage game phases.
        </p>
      </div>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      className={`${bare ? "" : "bg-terminal-panel border border-terminal-border rounded"} flex flex-col overflow-hidden`}
    >
      <div className="px-3 py-2 border-b border-terminal-border flex items-center justify-between bg-[#090D15]">
        <span className="text-xs font-bold uppercase tracking-wider text-white flex items-center gap-1.5">
          <Zap className="w-3.5 h-3.5 text-terminal-orange" />
          Order Entry • <span className="font-mono text-terminal-orange">{selectedSymbol}</span>
        </span>
        <span className="text-[10px] font-mono text-terminal-muted">TICK ₹0.05 • INTEGER SHARES</span>
      </div>

      <div className="p-3 space-y-3 text-xs">
        {/* Exactly two actions: BUY and the unified SELL. */}
        <div className="grid grid-cols-2 gap-1.5">
          {ACTIONS.map((it) => {
            // Both actions share ONE permission. SELL is never locked for holding
            // shares, and never unlocked for not holding them: the exchange resolves
            // the difference when the order is submitted.
            const permitted = entryAllowed;
            // A side is only *shown* as chosen while it can actually be acted on: an
            // orange SELL button with a padlock on it would still read as "you are
            // selling" in a close-only phase where nothing can be submitted.
            const selected = action === it.id && permitted;
            return (
              <button
                key={it.id}
                type="button"
                onClick={() => setAction(it.id)}
                aria-pressed={selected}
                className={`px-2.5 py-2.5 max-lg:min-h-[56px] rounded border text-center transition relative ${
                  selected
                    ? it.activeClass
                    : permitted
                    ? "bg-terminal-elevated border-terminal-border text-slate-300 hover:border-slate-500"
                    : "bg-[#090C12] border-terminal-border/50 text-slate-600"
                }`}
              >
                <div className="font-mono font-black text-xs flex items-center justify-center gap-1.5">
                  <span>{it.label}</span>
                  {!permitted && <Lock className="w-3 h-3 opacity-70" />}
                </div>
                <div className={`text-[10px] ${selected ? "opacity-90" : "text-terminal-muted"}`}>
                  {it.id === "BUY" ? "Open / add long" : sellIsShort ? "Borrow & sell" : "Sell held shares"}
                </div>
              </button>
            );
          })}
        </div>

        {/* The restriction, said plainly, where the participant is choosing. */}
        {action === "SELL" && sellLimitRestricted.disabled && (
          <div className="flex items-start gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200">
            <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            <span>
              {sellLimitRestricted.detail ||
                "SELL LIMIT orders are temporarily disabled. Use a SELL MARKET order."}
            </span>
          </div>
        )}

        {/* Price Type Toggle */}
        <div className="grid grid-cols-2 gap-1 bg-[#070A10] p-1 rounded border border-terminal-border font-mono">
          {(["LIMIT", "MARKET"] as const).map((pt) => (
            <button
              key={pt}
              type="button"
              onClick={() => setPriceType(pt)}
              disabled={pt === "LIMIT" && action === "SELL" && sellLimitRestricted.disabled}
              title={
                pt === "LIMIT" && action === "SELL" && sellLimitRestricted.disabled
                  ? "SELL LIMIT is temporarily disabled"
                  : undefined
              }
              // `py-1` on a desk, a full 44 px touch target on a phone.
              className={`py-1 max-lg:min-h-[44px] rounded text-[11px] font-bold transition ${
                priceType === pt
                  ? "bg-terminal-elevated text-white border border-terminal-borderBright"
                  : "text-terminal-muted hover:text-white"
              }`}
            >
              {pt === "LIMIT" ? "LIMIT ORDER" : "MARKET (IOC COLLAR)"}
            </button>
          ))}
        </div>

        {/* Quantity & Limit Price Inputs */}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="block text-[10px] uppercase text-terminal-muted mb-1 font-mono">
              Quantity (Shares)
            </label>
            <input
              // `inputMode` is what selects the phone's keypad (digits only); `pattern`
              // keeps iOS from offering its full alphabetic keyboard for `type=number`
              // on some versions, and `autoComplete="off"` stops the OS autofill bar
              // from covering the field and pushing the submit button out of reach.
              type="number"
              min={1}
              step={1}
              inputMode="numeric"
              pattern="[0-9]*"
              enterKeyHint="done"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              className="w-full max-lg:min-h-[44px] bg-[#070A10] border border-terminal-borderBright rounded px-2.5 py-1.5 font-mono text-sm text-white focus:outline-none focus:border-terminal-orange"
            />
          </div>

          <div>
            <label className="block text-[10px] uppercase text-terminal-muted mb-1 font-mono">
              {priceType === "LIMIT" ? "Limit Price (₹)" : "Collar Bound (₹)"}
            </label>
            {priceType === "LIMIT" ? (
              <input
                // `inputMode="decimal"` gives the keypad with a decimal separator on
                // both platforms. `step` stays the 0.05 tick, so the existing tick
                // snapping in `handleSubmit` is unchanged.
                type="number"
                min={0.05}
                step={0.05}
                inputMode="decimal"
                enterKeyHint="done"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                value={limitPrice}
                onChange={(e) => setLimitPrice(e.target.value)}
                className="w-full max-lg:min-h-[44px] bg-[#070A10] border border-terminal-borderBright rounded px-2.5 py-1.5 font-mono text-sm text-white focus:outline-none focus:border-terminal-orange"
              />
            ) : (
              <div className="w-full bg-[#070A10]/60 border border-terminal-border rounded px-2.5 py-1.5 font-mono text-sm text-terminal-muted">
                {formatPrice(estExecPx)}
              </div>
            )}
          </div>
        </div>

        {/* Quick Share Presets */}
        <div className="flex items-center gap-1 font-mono text-[10px]">
          {[10, 25, 50, 100].map((q) => (
            <button
              key={q}
              type="button"
              // `type="button"` (above) is essential: a preset inside a <form> would
              // otherwise submit the order. It only writes the quantity.
              onClick={() => setQuantity(String(q))}
              className="flex-1 py-1 max-lg:min-h-[44px] rounded bg-terminal-elevated border border-terminal-border hover:border-terminal-orange text-slate-300"
            >
              {q} sh
            </button>
          ))}

        </div>

        {/* Time in Force for Limit Orders */}
        {priceType === "LIMIT" && (
          <div className="flex items-center gap-2 font-mono text-[11px]">
            <span className="text-terminal-muted text-[10px] uppercase">TIF:</span>
            {(["GTC", "IOC", "GTD"] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTif(t)}
                className={`px-2 py-0.5 rounded border text-[10px] ${
                  tif === t
                    ? "border-terminal-orange text-terminal-orange bg-terminal-orange/10 font-bold"
                    : "border-terminal-border text-terminal-muted"
                }`}
              >
                {t}
              </button>
            ))}
            {tif === "GTD" && (
              <input
                type="number"
                min={5}
                max={2700}
                value={expiresSec}
                onChange={(e) => setExpiresSec(e.target.value)}
                className="w-20 bg-[#070A10] border border-terminal-border rounded px-1.5 py-0.5 text-white text-[11px]"
                title="Expiry seconds"
              />
            )}
          </div>
        )}

        {/* Position & Margin Pre-Trade Diagnostics */}
        <div className="bg-[#070A10] border border-terminal-border rounded p-2.5 space-y-1 font-mono text-[11px]">
          <div className="flex justify-between">
            <span className="text-terminal-muted">Est. Order Notional:</span>
            <span className="text-white font-semibold tabular-nums">{formatINR(estNotional)}</span>
          </div>
          {action === "SELL" && sellIsShort && (
            <>
              <div className="flex justify-between text-amber-300">
                <span>Initial Margin Lock ({(initMarginRatio * 100).toFixed(0)}%):</span>
                <span className="font-bold tabular-nums">{formatINR(estShortMargin)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-terminal-muted">Central Borrow Pool Rem:</span>
                <span className="text-slate-200 tabular-nums">{formatQty(poolRem)} sh</span>
              </div>
            </>
          )}
          {action === "SELL" && openShortQty > 0 && (
            <div className="flex justify-between">
              <span className="text-terminal-muted">Existing Short Position:</span>
              <span className="text-rose-300 font-semibold">{formatQty(openShortQty)} sh</span>
            </div>
          )}
          {(openLongQty > 0 || openShortQty > 0) && (
            <div className="flex justify-between text-[10px] text-terminal-muted">
              <span>Open exposure here:</span>
              <span className="tabular-nums">
                LONG {formatQty(openLongQty)} · SHORT {formatQty(openShortQty)} — close it with SQUARE OFF
              </span>
            </div>
          )}
          <div className="flex justify-between">
            <span className="text-terminal-muted">Available Cash:</span>
            <span className="text-slate-200 tabular-nums">
              {formatINR(portfolio?.available_cash || 0)}
            </span>
          </div>
        </div>

        {/* Pre-trade cash shortfall (a buy cannot reserve more cash than it has) */}
        {cashShortfall && intentAllowed && (
          <div className="flex items-start gap-2 p-2 rounded bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-200">
            <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <span>
              Estimated cost {formatINR(estNotional)} exceeds available cash {formatINR(buyCash)}.
              The exchange will reject this order unless the quantity is reduced.
            </span>
          </div>
        )}

        {/* Phase Lockout Warning */}
        {!intentAllowed && (
          <div className="flex items-start gap-2 p-2 rounded bg-rose-500/10 border border-rose-500/30 text-[11px] text-rose-200">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span>
              {closeOnly
                ? `New orders are locked during Phase B settlement. Close a position with SQUARE OFF in Account Summary — that is the only route out of a position in this window.`
                : `Trading is currently not active (Game Status: ${status}).`}
            </span>
          </div>
        )}

        <button
          type="submit"
          disabled={submitting || !intentAllowed || !activeGame?.joined || qtyInt <= 0}
          className={`w-full py-2.5 max-lg:min-h-[48px] rounded font-mono font-bold text-xs uppercase tracking-wider transition shadow-lg disabled:opacity-40 disabled:cursor-not-allowed ${
            isBuy
              ? "bg-emerald-500 hover:bg-emerald-400 text-black"
              : "bg-terminal-orange hover:bg-terminal-orangeHover text-black"
          }`}
        >
          {submitting
            ? "ROUTING TO MATCHING ENGINE..."
            : !activeGame?.joined
            ? "JOIN TOURNAMENT IN LOBBY FIRST"
            : priceType === "MARKET"
            ? `${sellLabel} ${qtyInt} ${selectedSymbol} AT MARKET`
            : `${sellLabel} LIMIT ${qtyInt} ${selectedSymbol} @ ₹${limitPrice}`}
        </button>

        {/* Position context for the unified SELL, stated in the server's terms. */}
        {!isBuy && (
          <div className="flex items-start gap-2 p-2 rounded bg-terminal-elevated/60 border border-terminal-border text-[10px] text-terminal-muted">
            <Info className="w-3.5 h-3.5 text-terminal-orange shrink-0 mt-0.5" />
            <span>
              {sellPreview?.reason ? (
                <>{sellPreview.reason}</>
              ) : sellIsShort ? (
                <>
                  You hold no <strong className="text-white">{selectedSymbol}</strong> shares, so
                  this SELL opens a <strong className="text-white">short position</strong> through
                  the central borrow pool.
                </>
              ) : (
                <>
                  Selling <strong className="text-white">{formatQty(longAvailable)}</strong>{" "}
                  available {selectedSymbol} shares from your long position.
                </>
              )}{" "}
              To flatten an entire position at the executable market price, use{" "}
              <strong className="text-white">SQUARE OFF</strong> in Account Summary.
            </span>
          </div>
        )}

        {/* Oversell guard: the excess is never silently turned into a short. */}
        {oversellMessage && (
          <div className="flex items-start gap-2 p-2 rounded bg-rose-500/10 border border-rose-500/30 text-[11px] text-rose-200">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{oversellMessage}</span>
          </div>
        )}
      </div>
    </form>
  );
}
