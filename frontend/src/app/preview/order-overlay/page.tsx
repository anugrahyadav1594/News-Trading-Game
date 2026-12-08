"use client";

/**
 * A static TERMINAL screen used to document and verify the order overlay's visual
 * design without a browser in the loop.
 *
 * It composes the *real* overlay primitives (`StepRail`, `KeyOption`,
 * `ValueDisplay`, `ContextRow`) at the same sizes and spacing the live component
 * uses, inside a simplified terminal shell. Nothing here talks to the exchange or
 * the store; it exists so the design can be reviewed as an image and so the layout
 * regressions are visible in a diff.
 *
 * Not linked from the terminal. Open /preview/order-overlay when you want it.
 */

import React from "react";
import { ContextRow, KeyOption, StepRail, ValueDisplay } from "@/components/ui/TradingOverlay";

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="rounded border border-terminal-border bg-terminal-elevated px-1 font-mono text-[9px] font-bold text-white">
      {children}
    </kbd>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div id="terminal-root" className="min-h-screen bg-terminal-bg p-2.5">
      <div className="mb-2.5 flex items-center justify-between rounded border border-terminal-border bg-terminal-panel px-3 py-2">
        <span className="font-mono text-[10px] font-black uppercase tracking-widest text-terminal-orange">
          MTT Exchange · Terminal
        </span>
        <span className="font-mono text-[10px] text-terminal-muted">
          MAIN TRADING · <span className="text-emerald-400">LIVE</span>
        </span>
      </div>
      <div className="grid grid-cols-12 gap-2.5">
        <div className="col-span-3 space-y-2.5">
          <div className="rounded-lg border border-terminal-border bg-terminal-panel p-3">
            <p className="text-[10px] font-black uppercase tracking-widest text-terminal-muted">
              Market watch
            </p>
            {[
              ["INFY", "1,250.25", "+0.42%"],
              ["RELIANCE", "2,405.10", "-0.18%"],
              ["TCS", "3,120.00", "+0.07%"],
            ].map(([sym, px, chg]) => (
              <div key={sym} className="mt-2 flex justify-between font-mono text-[11px]">
                <span className={sym === "INFY" ? "text-terminal-orange" : "text-slate-300"}>
                  {sym}
                </span>
                <span className="text-white tabular-nums">{px}</span>
                <span className={chg.startsWith("-") ? "text-terminal-ask" : "text-terminal-bid"}>
                  {chg}
                </span>
              </div>
            ))}
          </div>
          <div className="h-40 rounded-lg border border-terminal-border bg-terminal-panel p-3">
            <p className="text-[10px] font-black uppercase tracking-widest text-terminal-muted">
              News wire
            </p>
            <p className="mt-2 text-[10px] leading-relaxed text-slate-400">
              Simulated headlines appear here as the replay advances.
            </p>
          </div>
        </div>
        <div className="col-span-6 space-y-2.5">
          <div className="h-[220px] rounded-lg border border-terminal-border bg-terminal-panel p-3">
            <p className="text-[10px] font-black uppercase tracking-widest text-terminal-muted">
              INFY · 1m
            </p>
            <svg viewBox="0 0 400 170" className="mt-2 h-[170px] w-full" aria-hidden="true">
              <polyline
                points="0,120 30,110 60,118 90,95 120,100 150,80 180,86 210,70 240,78 270,60 300,66 330,50 360,58 400,44"
                fill="none"
                stroke="#FF6B00"
                strokeWidth="2"
              />
            </svg>
          </div>
          <div className="h-24 rounded-lg border border-terminal-border bg-terminal-panel p-3">
            <p className="text-[10px] font-black uppercase tracking-widest text-terminal-muted">
              Blotter
            </p>
          </div>
        </div>
        <div className="col-span-3 space-y-2.5">
          <div className="h-32 rounded-lg border border-terminal-border bg-terminal-panel p-3">
            <p className="text-[10px] font-black uppercase tracking-widest text-terminal-muted">
              Order book
            </p>
          </div>
          <div className="rounded-lg border border-terminal-border bg-terminal-panel px-3 py-2">
            <p className="text-[10px] font-black uppercase tracking-widest text-terminal-muted">
              Click-through ticket (dimmed while the overlay is up)
            </p>
          </div>
        </div>
      </div>
      {children}
    </div>
  );
}

function Frame({
  title,
  subtitle,
  side,
  stepLabel,
  stepIndex,
  stepCount,
  children,
  className = "",
}: {
  title: string;
  subtitle: string;
  side: "BUY" | "SELL";
  stepLabel: string;
  stepIndex: number;
  stepCount: number;
  children: React.ReactNode;
  className?: string;
}) {
  const buy = side === "BUY";
  const labels =
    stepCount === 4
      ? ["SELECT ORDER TYPE", "ENTER QUANTITY", "ENTER LIMIT PRICE", "REVIEW / SUBMIT"]
      : ["SELECT ORDER TYPE", "ENTER QUANTITY", "REVIEW / SUBMIT"];
  return (
    <div
      className={`w-full max-w-[560px] rounded-lg border bg-terminal-panel ${
        buy ? "border-emerald-500/60" : "border-rose-500/60"
      } ${className}`}
    >
      <div className={`h-0.5 w-full rounded-t-lg ${buy ? "bg-emerald-500" : "bg-rose-500"}`} />
      <header className="flex items-start justify-between gap-3 border-b border-terminal-border bg-[#090D15]/90 px-4 py-2.5">
        <div>
          <h2
            className={`text-sm font-black uppercase tracking-widest ${
              buy ? "text-emerald-300" : "text-rose-300"
            }`}
          >
            {title}
          </h2>
          <p className="mt-0.5 font-mono text-[10px] uppercase tracking-wide text-terminal-muted">
            {subtitle}
          </p>
        </div>
        <span className="font-mono text-[10px] text-terminal-muted">✕</span>
      </header>
      <div className="space-y-3 px-4 py-3">
        <StepRail labels={labels} index={stepIndex} tone={side} />
        <div className="flex items-baseline justify-between gap-3">
          <h3 className="font-mono text-[11px] font-black uppercase tracking-widest text-white">
            STEP {stepIndex} — {stepLabel}
          </h3>
          <span className="font-mono text-[9px] uppercase tracking-wide text-terminal-muted">
            INFY
          </span>
        </div>
        {children}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1 rounded border border-terminal-border/70 bg-terminal-panel px-3 py-2 text-[10px]">
          <ContextRow label="Buying power" value="₹ 9,84,500.00" />
          <ContextRow label="Long position" value="150 sh" />
          <ContextRow label={buy ? "Live ask" : "Max long sell"} value={buy ? "₹1250.25" : "150 sh"} />
          <ContextRow label={buy ? "Est. cost" : "Est. proceeds"} value="₹12,502.50" />
        </dl>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className={`rounded px-3 py-2 text-[11px] font-black uppercase tracking-wide text-black ${
              buy ? "bg-emerald-500" : "bg-rose-500"
            }`}
          >
            Continue
          </button>
          <button
            type="button"
            className="rounded border border-terminal-border px-3 py-2 text-[11px] font-bold uppercase tracking-wide text-terminal-muted"
          >
            Cancel
          </button>
          <span className="ml-auto font-mono text-[9px] uppercase tracking-wide text-terminal-muted">
            server-validated
          </span>
        </div>
      </div>
      <footer className="flex items-center justify-between border-t border-terminal-border bg-[#090D15]/90 px-4 py-2 font-mono text-[10px] uppercase tracking-wide text-terminal-muted">
        <span className="flex items-center gap-1">
          <Kbd>ESC</Kbd> cancel
        </span>
        <span className="text-[9px]">MTT · keyboard order entry</span>
      </footer>
    </div>
  );
}

export default function OrderOverlayPreviewPage() {
  return (
    <Shell>
      <div className="mt-2.5 rounded border border-dashed border-terminal-border bg-terminal-panel/60 p-2 font-mono text-[9px] uppercase tracking-widest text-terminal-muted">
        Static design reference · the live overlay is opened with F1 / F2 and is
        rendered as a portal over the chart
      </div>

      <div className="mt-2.5 grid grid-cols-2 gap-3">
        {/* Step 1 — BUY, order type */}
        <Frame
          title="BUY ORDER"
          subtitle="INFY · choose type · market open"
          side="BUY"
          stepIndex={1}
          stepCount={3}
          stepLabel="SELECT ORDER TYPE"
        >
          <p className="text-[13px] text-slate-200">How would you like to buy?</p>
          <div className="flex gap-2">
            <KeyOption hotkey="L" label="Limit" description="Set your own price" selected={false} tone="BUY" onSelect={() => {}} />
            <KeyOption hotkey="M" label="Market" description="Fill at the best price now" selected tone="BUY" onSelect={() => {}} />
          </div>
          <div className="flex items-center justify-between gap-3 rounded border border-terminal-border bg-[#070A10] px-3 py-2">
            <span className="font-mono text-[11px] text-slate-200">Press L for Limit or M for Market</span>
            <span className="flex gap-1">
              <Kbd>L</Kbd>
              <Kbd>M</Kbd>
            </span>
          </div>
        </Frame>

        {/* Step 2 — quantity, with a validation error */}
        <Frame
          title="BUY ORDER"
          subtitle="INFY · LIMIT · market open"
          side="BUY"
          stepIndex={2}
          stepCount={4}
          stepLabel="ENTER QUANTITY"
        >
          <p className="text-[13px] text-slate-200">Enter number of shares</p>
          <ValueDisplay value="1" placeholder="0" unit="SHARES" tone="BUY" />
          <div className="flex items-center justify-between gap-3 rounded border border-terminal-border bg-[#070A10] px-3 py-2">
            <span className="font-mono text-[11px] text-slate-200">
              Type the number of shares, then press Enter
            </span>
            <Kbd>ENTER</Kbd>
          </div>
          <div className="flex items-start gap-2 rounded border border-rose-500/50 bg-rose-500/10 px-3 py-2 text-[11px] leading-relaxed text-rose-200">
            <span className="mt-0.5 text-rose-400">!</span>
            <span>Enter a share quantity (positive whole number).</span>
          </div>
        </Frame>

        {/* Step 3 — limit price */}
        <Frame
          title="BUY ORDER"
          subtitle="INFY · LIMIT · market open"
          side="BUY"
          stepIndex={3}
          stepCount={4}
          stepLabel="ENTER LIMIT PRICE"
        >
          <p className="text-[13px] text-slate-200">
            Enter limit price{" "}
            <span className="font-mono text-[11px] text-terminal-muted">for 10 shares</span>
          </p>
          <ValueDisplay value="1250.5" placeholder="0.00" unit="₹ / SHARE" tone="BUY" />
          <div className="flex items-center justify-between gap-3 rounded border border-terminal-border bg-[#070A10] px-3 py-2">
            <span className="font-mono text-[11px] text-slate-200">
              Type the limit price, then press Enter
            </span>
            <Kbd>ENTER</Kbd>
          </div>
        </Frame>

        {/* Step 4 — review */}
        <Frame
          title="SELL POSITION ORDER"
          subtitle="INFY · LIMIT · market open"
          side="SELL"
          stepIndex={4}
          stepCount={4}
          stepLabel="REVIEW / SUBMIT"
        >
          <p className="text-[13px] text-slate-200">
            Review the order, then press Enter to submit.
          </p>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded border border-terminal-borderBright bg-terminal-bg px-3 py-2.5 font-mono text-[11px]">
            <ContextRow label="Action" value="SELL POSITION" tone="text-rose-300" />
            <ContextRow label="Type" value="LIMIT" />
            <ContextRow label="Quantity" value="10 shares" />
            <ContextRow label="Price" value="₹1250.50" />
            <ContextRow label="Est. proceeds" value="₹12,505.00" />
            <ContextRow label="Buying power" value="₹9,84,500.00" />
            <ContextRow label="Long available" value="150 sh" />
          </dl>
          <div className="flex items-center justify-between gap-3 rounded border border-terminal-border bg-[#070A10] px-3 py-2">
            <span className="font-mono text-[11px] text-slate-200">Press Enter to submit</span>
            <Kbd>ENTER</Kbd>
          </div>
        </Frame>
      </div>

      {/* Short sell + server confirmation */}
      <div className="mt-3 grid grid-cols-2 gap-3">
        <Frame
          title="SHORT SELL ORDER"
          subtitle="INFY · MARKET · market open"
          side="SELL"
          stepIndex={3}
          stepCount={3}
          stepLabel="REVIEW / SUBMIT"
        >
          <p className="text-[13px] text-slate-200">
            Review the order, then press Enter to submit.
          </p>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded border border-terminal-borderBright bg-terminal-bg px-3 py-2.5 font-mono text-[11px]">
            <ContextRow label="Action" value="SHORT SELL" tone="text-rose-300" />
            <ContextRow label="Type" value="MARKET" />
            <ContextRow label="Quantity" value="25 shares" />
            <ContextRow label="Price" value="Market" />
          </dl>
          <p className="rounded border border-terminal-border bg-terminal-panel px-3 py-2 font-mono text-[10px] leading-relaxed text-terminal-muted">
            No long position in INFY, so this sale opens a short.
          </p>
        </Frame>

        <div className="w-full max-w-[560px] rounded-lg border border-emerald-500/60 bg-terminal-panel">
          <div className="h-0.5 w-full rounded-t-lg bg-emerald-500" />
          <header className="border-b border-terminal-border bg-[#090D15]/90 px-4 py-2.5">
            <h2 className="text-sm font-black uppercase tracking-widest text-emerald-300">
              BUY ORDER
            </h2>
            <p className="mt-0.5 font-mono text-[10px] uppercase tracking-wide text-terminal-muted">
              INFY · MARKET · market open
            </p>
          </header>
          <div className="space-y-2 px-4 py-3">
            <div className="flex items-center gap-2">
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-emerald-500/20 text-emerald-300">
                ↵
              </span>
              <h3 className="font-mono text-[12px] font-black uppercase tracking-widest text-white">
                BUY FILLED
              </h3>
            </div>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded border border-terminal-borderBright bg-terminal-bg px-3 py-2.5 font-mono text-[11px]">
              <ContextRow label="Symbol" value="INFY" />
              <ContextRow label="Order qty" value="10 sh" />
              <ContextRow label="Filled" value="10 sh" />
              <ContextRow label="Avg price" value="₹1250.50" />
            </dl>
            <p className="font-mono text-[10px] uppercase tracking-wide text-terminal-muted">
              ESC closes · F1/F2 for another order
            </p>
          </div>
        </div>
      </div>
    </Shell>
  );
}
