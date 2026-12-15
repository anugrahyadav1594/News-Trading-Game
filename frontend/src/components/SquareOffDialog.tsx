"use client";

import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Loader2, TriangleAlert, X } from "lucide-react";
import { exchangeApi, ExchangeApiError } from "@/lib/api";
import {
  formatINR,
  formatPrice,
  formatQty,
  formatSignedINR,
  toNum,
} from "@/lib/format";
import { useTerminalStore } from "@/store/terminalStore";
import type { PositionRow } from "@/lib/accountSync";
import type { SquareOffPreview, SquareOffResult } from "@/types/exchange";

export interface SquareOffTarget {
  symbol: string;
  side: "LONG" | "SHORT";
  /**
   * Identity of the book being closed (`<game>:<stock>:<SIDE>`). A long and a
   * short in the same stock are separate positions, so the request names one
   * instead of letting the server infer it from a net quantity.
   */
  positionId?: string | null;
  quantity: number;
  average: string;
  /** Price used for the indicative estimate before the live preview arrives. */
  indicativePrice: string | null;
}

interface Props {
  target: SquareOffTarget;
  gameId: string;
  onClose: () => void;
  onSettled: (row: PositionRow) => Promise<void> | void;
}

/**
 * Confirmation for a one-click close.
 *
 * Everything shown here is read-only: the quantity is the whole position, the side
 * is implied by it and execution is at market. The estimated price comes from the
 * exchange preview and is explicitly labelled indicative — the fill is whatever
 * the exchange prints.
 */
export function SquareOffDialog({ target, gameId, onClose, onSettled }: Props) {
  const pushToast = useTerminalStore((s) => s.pushToast);
  const setDialogOpen = useTerminalStore((s) => s.setSquareOffDialogOpen);
  const [preview, setPreview] = useState<SquareOffPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [receipt, setReceipt] = useState<SquareOffResult | null>(null);
  const isLong = target.side === "LONG";

  // While this modal is up it owns the keyboard: global F1/F2 shortcuts stand down
  // so a stray keystroke cannot start an order behind the confirmation.
  useEffect(() => {
    setDialogOpen(true);
    return () => setDialogOpen(false);
  }, [setDialogOpen]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, submitting]);

  /**
   * Which book is actually being closed.
   *
   * ``target.side`` comes from the position row, never from a default: a stock can
   * carry a long AND a short at the same time, and choosing the wrong one would
   * close a real position the participant never pointed at. The preview is the
   * authority -- it is computed server-side from the locked rows -- so once it
   * disagrees with the row we opened the dialog from, we surface that instead of
   * sending a request.
   */
  const previewSide = preview?.side ?? null;
  const sideMismatch =
    previewSide != null && previewSide !== target.side;

  useEffect(() => {
    let cancelled = false;
    setPreviewError(null);
    void exchangeApi
      .previewSquareOff(gameId, target.symbol, {
        positionSide: target.side,
        positionId: target.positionId ?? undefined,
      })
      .then((p) => {
        if (!cancelled) setPreview(p);
      })
      .catch((err: unknown) => {
        if (!cancelled) setPreviewError(err instanceof Error ? err.message : "Preview unavailable");
      });
    return () => {
      cancelled = true;
    };
  }, [gameId, target.symbol, target.side, target.positionId]);

  const estimated = preview?.estimated_price ?? target.indicativePrice;
  const estimatedProceeds =
    estimated != null ? toNum(estimated) * target.quantity : null;
  const unrealized = preview ? toNum(preview.unrealized_pnl) : null;

  /*
   * `submitting` is React state, so two clicks dispatched inside the same task both read
   * `false` before either re-render lands — which is exactly what a
   * double-tap on a phone produces. The ref is set synchronously, so the second press
   * sees it and returns. Without this, a double-tap sent two market orders.
   */
  const inFlightRef = useRef(false);

  const confirm = async () => {
    if (inFlightRef.current || submitting || sideMismatch) return;
    inFlightRef.current = true;
    setSubmitting(true);
    try {
      // Name the book three ways when we can: the derived id (the server's own
      // identity for it), the side as stated by the position record, and the side
      // the preview confirmed. The backend still validates all three, so a stale
      // row can never close the wrong book -- it is refused, not guessed.
      const result = await exchangeApi.squareOff(gameId, target.symbol, {
        positionSide: (previewSide ?? target.side) as "LONG" | "SHORT",
        positionId: target.positionId ?? undefined,
        expectedSide: target.side,
      });
      // Show the actual receipt *in the dialog* before it closes: the participant
      // must see the price that printed next to the price that was estimated, and
      // the realised P&L next to the MTM they were looking at. A toast alone is
      // too easy to miss, and it was how a disappointing fill went unexplained.
      setReceipt(result);
      await onSettled(rowForSettled);
    } catch (err) {
      const knownRejection = err instanceof ExchangeApiError && err.status >= 400 && err.status < 500;
      pushToast({
        tone: "error",
        title: knownRejection ? "Square off rejected" : "Square off outcome unknown",
        detail: knownRejection
          ? err.message
          : `The request may have completed. Refresh your account and check the order history before retrying. ${err instanceof Error ? err.message : ""}`,
      });
      if (!knownRejection) {
        // A timeout or server error can occur after the financial transaction commits.
        // Reconcile with the server; never infer that the position is unchanged.
        try { await onSettled(rowForSettled); } catch { /* Keep the unknown outcome visible. */ }
      }
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  };

  const rowForSettled: PositionRow = {
    side: target.side,
    symbol: target.symbol,
    positionId: target.positionId ?? null,
    quantity: target.quantity,
    average: target.average,
    markPrice: preview?.mark_price ?? null,
    executablePrice: preview?.estimated_price ?? target.indicativePrice,
    marketValue: null,
    mtmPnl: preview?.unrealized_pnl ?? null,
    executablePnl: preview?.executable_pnl ?? null,
    estimatedNetClosePnl: preview?.estimated_net_close_pnl ?? null,
    estimatedCloseFee: preview?.estimated_close_fee ?? null,
    freshness: { status: "NO_QUOTE", ageMs: null },
    marginStatus: "",
    realizedPnl: "0",
  };

  const executable = preview ? toNum(preview.executable_pnl ?? "0", NaN) : null;
  const executablePnl = executable != null && Number.isFinite(executable) ? executable : null;
  const mtm = preview ? toNum(preview.unrealized_pnl, NaN) : null;
  const mtmPnl = mtm != null && Number.isFinite(mtm) ? mtm : null;
  const estFee = preview?.estimated_close_fee != null ? toNum(preview.estimated_close_fee) : null;
  const estNet =
    preview?.estimated_net_close_pnl != null ? toNum(preview.estimated_net_close_pnl) : null;

  return (
    <div
      /*
       * `items-center` on a desk; on a phone the sheet is anchored to the bottom and
       * allowed to scroll, so the confirmation and Cancel controls stay reachable when
       * the virtual keyboard is open and the visible viewport has shrunk. Without this,
       * a centred dialog taller than the remaining height is clipped at BOTH ends.
       */
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-3 sm:p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="square-off-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting && !receipt) onClose();
      }}
    >
      <div className="w-full max-w-md bg-terminal-panel border border-terminal-border rounded-lg shadow-2xl overflow-hidden max-h-[92dvh] flex flex-col my-auto min-h-0">
        <div className="px-4 py-3 border-b border-terminal-border bg-[#090D15] flex items-start justify-between">
          <div className="flex items-start gap-2">
            {isLong ? (
              <ArrowDownRight className="w-4 h-4 text-rose-400 mt-0.5" />
            ) : (
              <ArrowUpRight className="w-4 h-4 text-sky-400 mt-0.5" />
            )}
            <div>
              <h3 id="square-off-title" className="text-sm font-bold text-white">
                {receipt ? "Square Off Executed" : "Square Off Position?"}
              </h3>
              <p className="text-[11px] text-terminal-muted mt-0.5">
                {receipt ? (
                  <>
                    <strong className={isLong ? "text-emerald-300" : "text-rose-300"}>
                      {target.symbol} {target.side}
                    </strong>{" "}
                    {receipt.fully_closed ? "is closed." : "is partially closed."}
                  </>
                ) : (
                  <>
                    {isLong
                      ? "You are about to close your entire"
                      : "You are about to buy back the borrowed shares and close your entire"}{" "}
                    <strong className={isLong ? "text-emerald-300" : "text-rose-300"}>
                      {target.symbol} {target.side}
                    </strong>{" "}
                    position.
                  </>
                )}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="p-1 w-9 h-9 -mr-1 flex items-center justify-center shrink-0 text-terminal-muted hover:text-white disabled:opacity-40"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* The scrollable body: on a phone with the keyboard up, the footer must stay put. */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
        {receipt ? (
          <div className="p-4 space-y-2 font-mono text-xs">
            <SectionLabel>Actual receipt</SectionLabel>
            <Row label="Filled" value={`${formatQty(receipt.filled_quantity)} of ${formatQty(receipt.requested_quantity)} shares`} />
            <Row
              label={isLong ? "Sold at (bid)" : "Bought back at (ask)"}
              value={receipt.average_price ? formatPrice(receipt.average_price) : "—"}
            />
            <Row label="Notional" value={formatINR(receipt.filled_notional)} />
            {receipt.estimated_exit_fee != null && (
              <Row label="Exit fee" value={formatINR(receipt.estimated_exit_fee)} />
            )}
            <Row
              label="Realized P&L (net)"
              value={formatSignedINR(toNum(receipt.realized_pnl))}
              tone={toNum(receipt.realized_pnl) >= 0 ? "text-emerald-300" : "text-rose-300"}
            />

            <div className="h-px bg-terminal-border my-1" />
            <SectionLabel>Reconciliation</SectionLabel>
            <Row
              label="MTM P&L (was)"
              value={mtmPnl != null ? formatSignedINR(mtmPnl) : "—"}
              tone="text-slate-300"
            />
            <Row
              label="Estimated at confirm"
              value={estNet != null ? formatSignedINR(estNet) : "—"}
              tone="text-slate-300"
            />
            <Row
              label="Actually realised"
              value={formatSignedINR(toNum(receipt.realized_pnl))}
              tone={toNum(receipt.realized_pnl) >= 0 ? "text-emerald-300" : "text-rose-300"}
            />
            <p className="text-[10px] text-terminal-muted pt-1">
              {receipt.price_promised_honoured === false
                ? "The quote moved after you confirmed, so the fill printed at the new price. "
                : "The quote in force at submission was honoured exactly. "}
              MTM measures the position at the official mark; the realised figure is the actual
              print after fees.
            </p>

            {!receipt.fully_closed && (
              <div className="text-[10px] text-amber-300 flex items-start gap-1.5">
                <TriangleAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>
                  Partial close: {formatQty(receipt.remaining_quantity)} shares are still open at the
                  original cost basis.
                </span>
              </div>
            )}
            {(receipt.warnings ?? []).length > 0 && (
              <ul className="text-[10px] text-amber-300 list-disc pl-4 space-y-0.5">
                {(receipt.warnings ?? []).map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <div className="p-4 space-y-2 font-mono text-xs">
            <Row label="Side" value={isLong ? "LONG → SELL" : "SHORT → BUY TO COVER"} />
            <Row label="Quantity" value={`${formatQty(target.quantity)} shares (entire position)`} />
            <Row label="Execution" value="Market order — immediate" />
            <Row label="Avg. entry" value={formatPrice(target.average)} />

            <div className="h-px bg-terminal-border my-1" />
            <SectionLabel>What it is worth vs what you would get</SectionLabel>
            {mtmPnl != null && (
              <Row
                label={`MTM P&L @ ${preview?.mark_price ? formatPrice(preview.mark_price) : "mark"}`}
                value={formatSignedINR(mtmPnl)}
                tone={mtmPnl >= 0 ? "text-emerald-300" : "text-rose-300"}
              />
            )}
            <Row
              label={`${isLong ? "Executable bid" : "Executable ask"}`}
              value={estimated != null ? formatPrice(estimated) : "reading live quote…"}
            />
            <Row
              label="Estimated proceeds"
              value={estimatedProceeds != null ? formatINR(estimatedProceeds) : "—"}
            />
            {estFee != null && <Row label="Estimated fee" value={formatINR(estFee)} />}
            {executablePnl != null && (
              <Row
                label="Est. P&L before fees"
                value={formatSignedINR(executablePnl)}
                tone="text-slate-300"
              />
            )}
            {estNet != null && (
              <Row
                label="Est. P&L if closed now"
                value={formatSignedINR(estNet)}
                tone={estNet >= 0 ? "text-emerald-300" : "text-rose-300"}
              />
            )}
            {preview && (
              <Row
                label="Bid / Ask"
                value={`${preview.best_bid ? formatPrice(preview.best_bid) : "—"} / ${
                  preview.best_ask ? formatPrice(preview.best_ask) : "—"
                }`}
              />
            )}

            <div className="flex items-start gap-2 mt-2 p-2 rounded bg-[#070A10] border border-terminal-border text-[10px] text-terminal-muted">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
              <span>
                {isLong
                  ? "The entire quantity is sold at the executable bid, not at the mark: the mark is what the position is worth, the bid is what a buyer pays. "
                  : "The system buys the borrowed shares back at the executable ask, not at the mark. "}
                The final price is whatever the exchange prints at execution time; the receipt will
                show both.
              </span>
            </div>
            {sideMismatch && (
              <div className="text-[10px] text-rose-300" role="alert">
                The exchange now reports this as a {previewSide} position, but this dialog was opened
                from your {target.side} row. Close and reopen it so the correct position is selected —
                nothing has been sent.
              </div>
            )}
            {previewError && (
              <div className="text-[10px] text-amber-300">
                Live preview unavailable ({previewError}). You can still confirm the square off, but
                you will not see an estimate until it fills.
              </div>
            )}
          </div>
        )}
        </div>

        <div className="px-4 py-3 border-t border-terminal-border bg-[#090D15] flex items-center gap-2 shrink-0">
          {receipt ? (
            <button
              type="button"
              onClick={onClose}
              className="flex-1 py-2 rounded bg-terminal-elevated border border-terminal-border text-slate-200 font-bold text-xs uppercase tracking-wider hover:border-slate-500"
            >
              Done
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={onClose}
                disabled={submitting}
                className="flex-1 py-2 max-lg:min-h-[44px] rounded border border-terminal-border bg-terminal-elevated text-slate-200 font-bold text-xs uppercase tracking-wider hover:border-slate-500 disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void confirm()}
                disabled={submitting || sideMismatch || target.quantity <= 0}
                className={`flex-1 py-2 max-lg:min-h-[44px] rounded font-bold text-xs uppercase tracking-wider flex items-center justify-center gap-1.5 disabled:opacity-50 ${
                  isLong ? "bg-rose-500 hover:bg-rose-400 text-white" : "bg-sky-400 hover:bg-sky-300 text-black"
                }`}
              >
                {submitting ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" /> Executing…
                  </>
                ) : (
                  "Confirm Square Off"
                )}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="text-[9px] uppercase tracking-wider text-terminal-muted pt-0.5">{children}</div>
  );
}

function Row({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-terminal-muted">{label}</span>
      <span className={`tabular-nums text-right ${tone ?? "text-white"}`}>{value}</span>
    </div>
  );
}
