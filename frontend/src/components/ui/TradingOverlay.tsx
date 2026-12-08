"use client";

import React, { useCallback, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  ArrowDownRight,
  ArrowUpRight,
  Check,
  CornerDownLeft,
  Delete,
  Loader2,
  X,
} from "lucide-react";

export interface TradingOverlayProps {
  /** Rendered only when true; the parent owns the decision. */
  open: boolean;
  title: string;
  /** Small line under the title (symbol, order type, ...). */
  subtitle?: string;
  /** Positive (BUY) or negative (SELL / SHORT SELL) accent. */
  side: "BUY" | "SELL";
  /** Called for Escape, the close button and a backdrop click. */
  onClose: () => void;
  /** Escape and backdrop clicks are ignored while this is true. */
  closeDisabled?: boolean;
  /** Element to focus when the overlay opens; a sensible default is chosen. */
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  /** id of the element that labels the dialog, for aria-labelledby. */
  labelledBy?: string;
  children: React.ReactNode;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The terminal's modal surface.
 *
 * Replaces the ad-hoc `fixed inset-0` markup the square-off confirmation used, so
 * every modal in the terminal gets the same behaviour:
 *
 *  * rendered into a portal on <body>, so it is centred in the *viewport* and no
 *    ancestor's `transform`, `filter`, `overflow` or stacking context can clip it
 *    or trap it off-centre;
 *  * a translucent, blurred backdrop that leaves the chart and watchlist visible
 *    behind the dialog rather than blacking the application out;
 *  * a focus trap: Tab and Shift+Tab cycle inside the dialog, the rest of the page
 *    is `aria-hidden` and inert to pointer events, and focus is restored to
 *    whatever had it before the overlay opened;
 *  * role="dialog" / aria-modal so screen readers announce it as a dialog.
 *
 * It deliberately does NOT own Escape-to-close when the caller wants to gate it
 * (an order in flight must not be dismissed), hence `closeDisabled`.
 */
export function TradingOverlay({
  open,
  title,
  subtitle,
  side,
  onClose,
  closeDisabled = false,
  initialFocusRef,
  labelledBy = "trading-overlay-title",
  children,
}: TradingOverlayProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const [mounted, setMounted] = React.useState(false);

  // A portal needs a DOM; render nothing during SSR and on the first client pass.
  useEffect(() => setMounted(true), []);

  const closeIfAllowed = useCallback(() => {
    if (closeDisabled) return;
    onClose();
  }, [closeDisabled, onClose]);

  // Remember what had focus before the dialog opened, and give it back on close,
  // so the participant lands back on the control they were using.
  useEffect(() => {
    if (!open) return undefined;
    const previous = document.activeElement;
    restoreFocusRef.current = previous instanceof HTMLElement ? previous : null;
    return () => {
      const restore = restoreFocusRef.current;
      restoreFocusRef.current = null;
      if (restore && document.contains(restore)) {
        window.requestAnimationFrame(() => restore.focus?.());
      }
    };
  }, [open]);

  // Move focus into the dialog. This waits for `mounted`: the panel does not exist
  // on the first client pass (a portal needs a DOM), so focusing on `open` alone
  // would target nothing and leave the dialog unfocused and untrapped.
  useEffect(() => {
    if (!open || !mounted) return undefined;
    const panel = panelRef.current;
    const target =
      initialFocusRef?.current ??
      panel?.querySelector<HTMLElement>(FOCUSABLE) ??
      panel ??
      null;
    if (!target) return undefined;
    // A frame's delay lets the panel finish mounting before focus moves.
    const frame = window.requestAnimationFrame(() => target.focus?.());
    return () => window.cancelAnimationFrame(frame);
  }, [open, mounted, initialFocusRef]);

  // Hide the background from assistive tech while the dialog is up.
  useEffect(() => {
    if (!open) return undefined;
    const root = document.getElementById("terminal-root");
    const previous = root?.getAttribute("aria-hidden") ?? null;
    root?.setAttribute("aria-hidden", "true");
    return () => {
      if (!root) return;
      if (previous === null) root.removeAttribute("aria-hidden");
      else root.setAttribute("aria-hidden", previous);
    };
  }, [open]);

  // Focus trap + Escape.
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      // Another handler already claimed this key (the shortcut table does that for
      // Escape, and it also cancels the workflow). Acting again would dispatch the
      // same cancellation twice.
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        if (closeDisabled) {
          event.preventDefault();
          return;
        }
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      // Everything inside the dialog is rendered and visible while it is open, so
      // the trap only has to skip what is explicitly hidden (a collapsed section,
      // an aria-hidden decoration). Layout queries would be unreliable here.
      const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => !el.hasAttribute("hidden") && el.getAttribute("aria-hidden") !== "true",
      );
      if (items.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (active === first || active === panel)) {
        event.preventDefault();
        last.focus();
      }
    };
    // Capture phase so the terminal's global shortcut listener never sees these
    // keys while a modal owns the screen.
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [open, closeDisabled, onClose]);

  if (!mounted || !open) return null;

  const accent =
    side === "BUY"
      ? {
          text: "text-emerald-300",
          ring: "border-emerald-500/60",
          glow: "shadow-[0_0_0_1px_rgba(16,185,129,0.25),0_24px_60px_-12px_rgba(0,0,0,0.9)]",
          bar: "bg-emerald-500",
          chip: "bg-emerald-500/15 text-emerald-200 border-emerald-500/40",
        }
      : {
          text: "text-rose-300",
          ring: "border-rose-500/60",
          glow: "shadow-[0_0_0_1px_rgba(244,63,94,0.25),0_24px_60px_-12px_rgba(0,0,0,0.9)]",
          bar: "bg-rose-500",
          chip: "bg-rose-500/15 text-rose-200 border-rose-500/40",
        };

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-3 sm:p-6"
      // Transparent to pointer events except where it matters: the app behind is
      // visible, and clicks land on us (closing the dialog), not on the chart.
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeIfAllowed();
      }}
    >
      {/* Translucent backdrop: the market stays readable behind the overlay. */}
      <div
        className="absolute inset-0 bg-black/55 backdrop-blur-[2px] animate-[overlay-fade_120ms_ease-out]"
        aria-hidden="true"
      />

      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
        className={`relative w-full max-w-[560px] max-h-[calc(100vh-2rem)] overflow-y-auto rounded-lg border ${accent.ring} bg-terminal-panel/95 outline-none ${accent.glow} animate-[overlay-rise_140ms_ease-out]`}
      >
        <div className={`h-0.5 w-full ${accent.bar}`} aria-hidden="true" />

        <header className="flex items-start justify-between gap-3 border-b border-terminal-border bg-[#090D15]/90 px-4 py-2.5">
          <div className="flex items-start gap-2">
            <span className={`mt-0.5 ${accent.text}`} aria-hidden="true">
              {side === "BUY" ? (
                <ArrowUpRight className="h-4 w-4" />
              ) : (
                <ArrowDownRight className="h-4 w-4" />
              )}
            </span>
            <div>
              <h2
                id={labelledBy}
                className={`text-sm font-black uppercase tracking-widest ${accent.text}`}
              >
                {title}
              </h2>
              {subtitle && (
                <p className="mt-0.5 font-mono text-[10px] uppercase tracking-wide text-terminal-muted">
                  {subtitle}
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={closeIfAllowed}
            disabled={closeDisabled}
            aria-label="Cancel order entry"
            className="rounded p-1 text-terminal-muted transition-colors hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-terminal-accent disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="px-4 py-3">{children}</div>

        <footer className="flex items-center justify-between gap-3 border-t border-terminal-border bg-[#090D15]/90 px-4 py-2">
          <span className="flex items-center gap-1 font-mono text-[10px] uppercase tracking-wide text-terminal-muted">
            <kbd className="rounded border border-terminal-border bg-terminal-elevated px-1 py-0.5 text-[9px] font-bold text-slate-200">
              ESC
            </kbd>
            {closeDisabled ? "locked while sending" : "cancel"}
          </span>
          <span className="font-mono text-[9px] uppercase tracking-wide text-terminal-muted">
            MTT · keyboard order entry
          </span>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

/** Step rail: STEP n — LABEL, with the current step highlighted. */
export function StepRail({
  labels,
  index,
  tone,
}: {
  labels: string[];
  index: number;
  tone: "BUY" | "SELL";
}) {
  if (labels.length === 0) return null;
  const activeTone = tone === "BUY" ? "text-emerald-300" : "text-rose-300";
  const doneTone = tone === "BUY" ? "bg-emerald-500/70" : "bg-rose-500/70";
  const activeBar = tone === "BUY" ? "bg-emerald-400" : "bg-rose-400";
  return (
    <ol className="flex items-stretch gap-1" aria-label="Order entry progress">
      {labels.map((label, i) => {
        const stepNo = i + 1;
        const isActive = stepNo === index;
        const isDone = stepNo < index;
        return (
          <li
            key={label}
            className="flex-1"
            aria-current={isActive ? "step" : undefined}
          >
            <div className={`h-1 rounded-full ${isActive ? activeBar : isDone ? doneTone : "bg-terminal-border"}`} />
            <div
              className={`mt-1.5 font-mono text-[9px] font-bold uppercase leading-tight tracking-wide ${
                isActive ? activeTone : "text-terminal-muted/70"
              }`}
            >
              <span className="block">STEP {stepNo}</span>
              <span className="block truncate">{label}</span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** A selectable keyboard option (L = Limit / M = Market). */
export function KeyOption({
  hotkey,
  label,
  description,
  selected,
  tone,
  onSelect,
  disabled,
}: {
  hotkey: string;
  label: string;
  description: string;
  selected: boolean;
  tone: "BUY" | "SELL";
  onSelect: () => void;
  disabled?: boolean;
}) {
  const selectedClass =
    tone === "BUY"
      ? "border-emerald-400 bg-emerald-500/15 text-emerald-100"
      : "border-rose-400 bg-rose-500/15 text-rose-100";
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={disabled}
      aria-pressed={selected}
      className={`flex flex-1 items-center gap-2.5 rounded border px-3 py-2.5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-terminal-accent disabled:opacity-40 ${
        selected
          ? selectedClass
          : "border-terminal-border bg-terminal-elevated/60 text-slate-200 hover:border-terminal-borderBright hover:bg-terminal-elevated"
      }`}
    >
      <kbd className="rounded border border-terminal-border bg-terminal-bg px-1.5 py-0.5 font-mono text-[11px] font-black text-white">
        {hotkey}
      </kbd>
      <span className="min-w-0">
        <span className="block text-xs font-bold uppercase tracking-wide">{label}</span>
        <span className="block truncate font-mono text-[9px] uppercase tracking-wide text-terminal-muted">
          {description}
        </span>
      </span>
      {selected && <Check className="ml-auto h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
    </button>
  );
}

/** The typed-value display: big, monospaced, with a blinking caret. */
export function ValueDisplay({
  value,
  placeholder,
  unit,
  tone,
  invalid,
}: {
  value: string;
  placeholder: string;
  unit: string;
  tone: "BUY" | "SELL";
  invalid?: boolean;
}) {
  const caret = tone === "BUY" ? "bg-emerald-400" : "bg-rose-400";
  return (
    <div
      className={`flex items-baseline justify-between gap-3 rounded border px-3 py-2.5 ${
        invalid
          ? "border-rose-500/70 bg-rose-500/10"
          : "border-terminal-borderBright bg-terminal-bg"
      }`}
      aria-live="polite"
    >
      <span className="flex items-baseline gap-1 font-mono text-2xl font-bold tabular-nums text-white">
        {value ? (
          value
        ) : (
          <span className="text-terminal-muted/60">{placeholder}</span>
        )}
        <span
          className={`ml-0.5 inline-block h-5 w-[2px] ${caret} animate-[caret-blink_1.1s_steps(2,start)_infinite]`}
          aria-hidden="true"
        />
      </span>
      <span className="shrink-0 font-mono text-[9px] uppercase tracking-widest text-terminal-muted">
        {unit}
      </span>
    </div>
  );
}

/** One key/value row in the context grid. */
export function ContextRow({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="text-terminal-muted">{label}</dt>
      <dd className={`font-mono tabular-nums ${tone ?? "text-white"}`}>{value}</dd>
    </div>
  );
}

export const OverlayIcons = { Loader2, CornerDownLeft, Delete, AlertCircle };
