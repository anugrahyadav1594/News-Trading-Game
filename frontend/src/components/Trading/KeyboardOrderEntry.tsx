"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CornerDownLeft, Delete, Keyboard } from "lucide-react";
import { exchangeApi } from "@/lib/api";
import { formatINR, formatQty } from "@/lib/format";
import {
  draftFromSnapshot,
  initialOrderEntry,
  parseQuantity,
  promptFor,
  reduceOrderEntry,
  type OrderEntryContext,
  type OrderEntryEvent,
  type OrderEntrySnapshot,
} from "@/lib/orderEntryMachine";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { useTerminalStore } from "@/store/terminalStore";
import type { SellPreview } from "@/types/exchange";

interface Props {
  /** Shortcuts are only live on the terminal tab, while trading is permitted. */
  enabled: boolean;
}

/**
 * Keyboard-first order entry: F1/F2 → L/M → quantity → ENTER → [price → ENTER].
 *
 * The workflow lives in `orderEntryMachine` (pure, unit-tested). This component
 * owns three things only: the server-provided context (position/buying power),
 * the POST, and the rendering.
 */
export function KeyboardOrderEntry({ enabled }: Props) {
  const activeGame = useTerminalStore((s) => s.activeGame);
  const clock = useTerminalStore((s) => s.clock);
  const selectedSymbol = useTerminalStore((s) => s.selectedSymbol);
  const stocks = useTerminalStore((s) => s.stocks);
  const portfolio = useTerminalStore((s) => s.portfolio);
  const pushToast = useTerminalStore((s) => s.pushToast);
  const refreshPrivateData = useTerminalStore((s) => s.refreshPrivateData);
  const refreshSymbolData = useTerminalStore((s) => s.refreshSymbolData);
  const squareOffOpen = useTerminalStore((s) => s.squareOffDialogOpen);

  const [snapshot, setSnapshot] = useState<OrderEntrySnapshot>(initialOrderEntry);
  const [sellPreview, setSellPreview] = useState<SellPreview | null>(null);
  const submitGuard = useRef(false);

  const status = clock?.status || activeGame?.status || "LOBBY";
  const tradingLive = status === "MAIN_TRADING" || status === "SHORT_SETTLEMENT";
  const stock = stocks.find((s) => s.symbol === selectedSymbol);
  const longAvailable = useMemo(() => {
    const row = portfolio?.long_holdings.find((h) => h.symbol === selectedSymbol);
    return Math.max(0, row?.available_quantity ?? 0);
  }, [portfolio, selectedSymbol]);
  const availableCash = Number(portfolio?.available_cash ?? 0);
  const referencePrice =
    Number(stock?.best_ask ?? stock?.market_price ?? stock?.opening_price ?? 0) || 0;

  const context: OrderEntryContext = useMemo(
    () => ({
      longAvailable,
      sellOpensShort: longAvailable <= 0,
      availableCash,
      referencePrice,
      bestBid: stock?.best_bid ? Number(stock.best_bid) : undefined,
    }),
    [longAvailable, availableCash, referencePrice, stock?.best_bid],
  );

  // The server, not the browser, decides what a SELL means. Refresh whenever the
  // workflow opens on the sell side so the prompt shows the authoritative label.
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

  const dispatch = useCallback(
    (event: OrderEntryEvent) => {
      setSnapshot((current) => reduceOrderEntry(current, event, context));
    },
    [context],
  );

  // Submit exactly once per committed draft. The machine refuses to commit twice
  // and this guard refuses to fire twice, so a held-down Enter cannot double-trade.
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
        pushToast({
          tone: res.status === "FILLED" ? "success" : "info",
          title: `${label} ${res.status === "FILLED" ? "filled" : res.status.toLowerCase()}`,
          detail:
            res.status === "FILLED"
              ? `${formatQty(res.filled_quantity)} ${symbol} @ ${res.avg_fill_price ?? "—"}`
              : `${formatQty(res.quantity)} ${symbol} ${res.status} · ${res.cancel_reason ?? "resting"}`,
        });
        dispatch({ type: "SUBMITTED" });
        await refreshPrivateData();
        await refreshSymbolData(symbol);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Order rejected.";
        pushToast({ tone: "error", title: "Order rejected", detail: message });
        dispatch({ type: "FAILED", message });
        await refreshPrivateData();
      } finally {
        submitGuard.current = false;
      }
    })();
  }, [snapshot, activeGame, selectedSymbol, dispatch, pushToast, refreshPrivateData, refreshSymbolData]);

  // F1/F2 are global on the terminal; L/M/ENTER/ESC belong to an active workflow.
  const onAction = useCallback(
    (action: Parameters<typeof dispatch>[0] extends never ? never : OrderEntryEvent["type"]) => {
      switch (action) {
        case "BUY":
          if (!tradingLive) {
            pushToast({ tone: "warning", title: "Trading closed", detail: `Order entry is disabled (${status}).` });
            return;
          }
          dispatch({ type: "BUY" });
          return;
        case "SELL":
          if (!tradingLive) {
            pushToast({ tone: "warning", title: "Trading closed", detail: `Order entry is disabled (${status}).` });
            return;
          }
          dispatch({ type: "SELL" });
          return;
        case "LIMIT":
          dispatch({ type: "LIMIT" });
          return;
        case "MARKET":
          dispatch({ type: "MARKET" });
          return;
        case "SUBMIT":
          dispatch({ type: "SUBMIT" });
          return;
        case "CANCEL":
          dispatch({ type: "CANCEL" });
          return;
        default:
          return;
      }
    },
    [dispatch, tradingLive, status, pushToast],
  );

  useKeyboardShortcuts({
    enabled,
    // An unrelated modal (the square-off confirmation) owns the keyboard while open.
    blocked: !enabled || squareOffOpen,
    onAction,
  });

  // One listener owns the keys the workflow needs *beyond* the six documented
  // shortcuts: digits (quantity/price), Backspace, and the Enter/Escape that the
  // prompt itself displays. It runs in the bubble phase, so the global manager
  // (capture, F1/F2/L/M) has already had its say and preventDefault() will have
  // stopped this one from also acting on the same event.
  useEffect(() => {
    if (!enabled) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.defaultPrevented) return;
      if (squareOffOpen) return;
      if (snapshot.state === "IDLE" || snapshot.state === "COMPLETED") return;

      if (/^[0-9]$/.test(event.key)) {
        event.preventDefault();
        dispatch({ type: "DIGIT", value: event.key });
      } else if (event.key === "." && snapshot.state === "LIMIT_PRICE") {
        event.preventDefault();
        dispatch({ type: "DIGIT", value: "." });
      } else if (event.key === "Backspace") {
        event.preventDefault();
        dispatch({ type: "BACKSPACE" });
      }
      // Enter and Escape are in the shortcut table, so the *global* manager
      // handles them (and preventDefaults them). This listener only adds the keys
      // the workflow needs beyond that table: digits and Backspace.
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled, squareOffOpen, snapshot.state, dispatch]);

  const prompt = promptFor(snapshot);
  const activeSide = snapshot.side;
  const isSell = activeSide === "SELL";
  const sideLabel =
    !isSell ? "BUY" : sellPreview?.side_effect === "SHORT_SELL" || context.sellOpensShort
      ? "SHORT SELL"
      : "SELL POSITION";
  const inputValue =
    snapshot.state === "LIMIT_PRICE" ? snapshot.priceInput : snapshot.quantityInput;
  const stepIndex = ["IDLE", "ORDER_TYPE", "QUANTITY", "LIMIT_PRICE", "VALIDATION", "SUBMITTING", "COMPLETED"].indexOf(
    snapshot.state,
  );

  return (
    <section
      // NOTE: deliberately NOT `data-keyboard-shortcuts="off"`. This panel is the
      // dedicated order-entry surface, so it owns digits/Enter/Escape while a
      // workflow is active; clicking it moves focus here (tabIndex) so keystrokes
      // land on the panel rather than the document.
      tabIndex={-1}
      onMouseDown={(e) => e.currentTarget.focus()}
      className="rounded-lg border border-terminal-border bg-terminal-panel outline-none"
      aria-label="Keyboard order entry"
    >
      <header className="flex items-center justify-between border-b border-terminal-border px-3 py-1.5">
        <span className="flex items-center gap-1.5 text-[10px] font-black uppercase tracking-widest text-terminal-muted">
          <Keyboard className="h-3 w-3" /> Keyboard Entry
        </span>
        <span className="text-[9px] font-bold uppercase tracking-wide text-terminal-muted">
          {tradingLive ? "LIVE" : status}
        </span>
      </header>

      <div className="space-y-2 px-3 py-2.5">
        {/* Side + step indicator */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex gap-1">
            <button
              type="button"
              onClick={() => onAction("BUY")}
              disabled={!enabled || !tradingLive}
              className="rounded border border-emerald-500/50 bg-emerald-500/10 px-2 py-1 text-[10px] font-black uppercase tracking-wide text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-40"
            >
              F1 Buy
            </button>
            <button
              type="button"
              onClick={() => onAction("SELL")}
              disabled={!enabled || !tradingLive}
              className="rounded border border-rose-500/50 bg-rose-500/10 px-2 py-1 text-[10px] font-black uppercase tracking-wide text-rose-300 hover:bg-rose-500/20 disabled:opacity-40"
            >
              F2 Sell
            </button>
          </div>
          <span className="font-mono text-[10px] text-terminal-muted">
            {selectedSymbol} · {stepIndex <= 1 ? "IDLE" : `${snapshot.state}`}
          </span>
        </div>

        {snapshot.state === "IDLE" ? (
          <p className="text-[11px] leading-relaxed text-terminal-muted">
            Press <Kbd>F1</Kbd> to buy or <Kbd>F2</Kbd> to sell. SELL uses your long
            position if you hold shares, otherwise it opens a short.
          </p>
        ) : (
          <div className="space-y-1.5">
            <p
              className={`text-[10px] font-black uppercase tracking-widest ${
                isSell ? "text-rose-300" : "text-emerald-300"
              }`}
            >
              {sideLabel}
            </p>
            <pre className="whitespace-pre-wrap font-mono text-[11px] leading-snug text-white">
              {prompt.body}
            </pre>

            {/* The input line: shows the digits typed so far, or what is expected. */}
            {(snapshot.state === "QUANTITY" || snapshot.state === "LIMIT_PRICE") && (
              <div className="flex items-center justify-between rounded border border-terminal-accent/50 bg-terminal-bg px-2 py-1">
                <span className="font-mono text-sm text-white">
                  {inputValue || <span className="text-terminal-muted">_</span>}
                </span>
                <span className="font-mono text-[9px] uppercase text-terminal-muted">
                  {snapshot.state === "LIMIT_PRICE" ? "limit price" : "shares"}
                </span>
              </div>
            )}

            <p className="font-mono text-[9px] uppercase tracking-wide text-terminal-muted">
              {prompt.hint}
            </p>
          </div>
        )}

        {/* Live context the participant needs to size the order safely. */}
        <dl className="grid grid-cols-2 gap-x-2 gap-y-1 border-t border-terminal-border/60 pt-2 text-[10px]">
          <dt className="text-terminal-muted">Buying power</dt>
          <dd className="text-right font-mono text-white">{formatINR(availableCash)}</dd>
          <dt className="text-terminal-muted">Long position</dt>
          <dd className="text-right font-mono text-white">{formatQty(longAvailable)} shares</dd>
          <dt className="text-terminal-muted">Max sellable</dt>
          <dd className="text-right font-mono text-white">{formatQty(longAvailable)}</dd>
          {snapshot.state !== "IDLE" && snapshot.priceType === "LIMIT" && (
            <>
              <dt className="text-terminal-muted">Est. value</dt>
              <dd className="text-right font-mono text-white">
                {formatINR(
                  (snapshot.limitPrice ?? parseQuantity(snapshot.quantityInput) ?? 0) *
                    (snapshot.limitPrice ?? 0),
                )}
              </dd>
            </>
          )}
        </dl>

        {snapshot.error && (
          <p className="rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1 text-[10px] text-rose-200">
            {snapshot.error}
          </p>
        )}

        {(snapshot.state === "VALIDATION" || snapshot.state === "SUBMITTING") && (
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => dispatch({ type: "SUBMIT" })}
              disabled={snapshot.state === "SUBMITTING"}
              className="flex flex-1 items-center justify-center gap-1 rounded border border-terminal-accent bg-terminal-accent/20 px-2 py-1 text-[10px] font-black uppercase tracking-wide text-white disabled:opacity-50"
            >
              <CornerDownLeft className="h-3 w-3" />
              {snapshot.state === "SUBMITTING" ? "Submitting" : "Confirm"}
            </button>
            <button
              type="button"
              onClick={() => dispatch({ type: "CANCEL" })}
              className="flex items-center gap-1 rounded border border-terminal-border px-2 py-1 text-[10px] font-bold uppercase tracking-wide text-terminal-muted hover:text-white"
            >
              <Delete className="h-3 w-3" /> Cancel
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="rounded border border-terminal-border bg-terminal-elevated px-1 font-mono text-[9px] font-bold text-white">
      {children}
    </kbd>
  );
}
