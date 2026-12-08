"use client";

import React, { useEffect, useState } from "react";
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Loader2, X } from "lucide-react";
import { exchangeApi } from "@/lib/api";
import { formatINR, formatPrice, formatQty, formatSignedINR, toNum } from "@/lib/format";
import { useTerminalStore } from "@/store/terminalStore";
import type { SquareOffPreview } from "@/types/exchange";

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
  onSettled: (symbol: string) => Promise<void> | void;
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

  const confirm = async () => {
    if (submitting || sideMismatch) return;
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
      const filled = result.filled_quantity;
      const price = result.average_price ? formatPrice(result.average_price) : "—";
      pushToast({
        tone: result.fully_closed ? "success" : "warning",
        title: result.fully_closed
          ? "Position squared off successfully."
          : `Square off incomplete — ${result.remaining_quantity} sh still open`,
        detail: [
          `${target.side} ${target.symbol}`,
          `Executed ${formatQty(filled)} sh @ avg ${price}`,
          `Realized P&L ${formatSignedINR(toNum(result.realized_pnl))}`,
          ...result.warnings,
        ].join(" · "),
      });
      await onSettled(target.symbol);
      onClose();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Square off rejected — position unchanged",
        detail: err instanceof Error ? err.message : "The exchange could not close this position.",
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="square-off-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className="w-full max-w-md bg-terminal-panel border border-terminal-border rounded-lg shadow-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-terminal-border bg-[#090D15] flex items-start justify-between">
          <div className="flex items-start gap-2">
            {isLong ? (
              <ArrowDownRight className="w-4 h-4 text-rose-400 mt-0.5" />
            ) : (
              <ArrowUpRight className="w-4 h-4 text-sky-400 mt-0.5" />
            )}
            <div>
              <h3 id="square-off-title" className="text-sm font-bold text-white">
                Square Off Position?
              </h3>
              <p className="text-[11px] text-terminal-muted mt-0.5">
                {isLong
                  ? "You are about to close your entire"
                  : "You are about to buy back the borrowed shares and close your entire"}{" "}
                <strong className={isLong ? "text-emerald-300" : "text-rose-300"}>
                  {target.symbol} {target.side}
                </strong>{" "}
                position.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="p-1 text-terminal-muted hover:text-white disabled:opacity-40"
            aria-label="Cancel"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-2 font-mono text-xs">
          <Row label="Side" value={isLong ? "LONG → SELL" : "SHORT → BUY TO COVER"} />
          <Row label="Quantity" value={`${formatQty(target.quantity)} shares (entire position)`} />
          <Row label="Execution" value="Market order — immediate" />
          <Row
            label="Estimated price"
            value={estimated != null ? `₹${Number(estimated).toFixed(2)}` : "reading live quote…"}
          />
          <Row
            label="Estimated value"
            value={estimatedProceeds != null ? formatINR(estimatedProceeds) : "—"}
          />
          <Row label="Avg. entry" value={formatPrice(target.average)} />
          {unrealized != null && (
            <Row
              label="Unrealized P&L"
              value={formatSignedINR(unrealized)}
              tone={unrealized >= 0 ? "text-emerald-300" : "text-rose-300"}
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
              The estimated price is indicative. The final execution price is set by the exchange
              at execution time and may differ slightly from the quote shown here.
              {isLong
                ? " The entire quantity is sold at the executable bid."
                : " The system buys the borrowed shares back at the executable ask and returns them to the borrowing pool."}
            </span>
          </div>
          {sideMismatch && (
            <div className="text-[10px] text-rose-300" role="alert">
              The exchange now reports this as a {previewSide} position, but this dialog
              was opened from your {target.side} row. Close and reopen it so the correct
              position is selected — nothing has been sent.
            </div>
          )}
          {previewError && (
            <div className="text-[10px] text-amber-300">
              Live preview unavailable ({previewError}). You can still confirm the square off.
            </div>
          )}
        </div>

        <div className="px-4 py-3 border-t border-terminal-border bg-[#090D15] flex items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="flex-1 py-2 rounded border border-terminal-border bg-terminal-elevated text-slate-200 font-bold text-xs uppercase tracking-wider hover:border-slate-500 disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void confirm()}
            disabled={submitting || sideMismatch || target.quantity <= 0}
            className={`flex-1 py-2 rounded font-bold text-xs uppercase tracking-wider flex items-center justify-center gap-1.5 disabled:opacity-50 ${
              isLong
                ? "bg-rose-500 hover:bg-rose-400 text-white"
                : "bg-sky-400 hover:bg-sky-300 text-black"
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
        </div>
      </div>
    </div>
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
