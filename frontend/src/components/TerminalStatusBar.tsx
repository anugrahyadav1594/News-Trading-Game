"use client";

/**
 * `TerminalStatusBar` — the ONE place a game state is announced.
 *
 * WHAT IT REPLACES
 * ----------------
 * Three separate treatments used to say the same thing:
 *
 *   1. a WS pill in the simulation banner (the top strip),
 *   2. a phase badge with a countdown in the command bar,
 *   3. a full-width banner under the command bar for Phase B and for COMPLETED.
 *
 * On a screen with the terminal badge, the banner and the top strip all visible, the
 * same operational fact was stated three times in three type sizes, and the banners
 * pushed the chart down. This component states it once, at 28 px, with the colour and
 * the countdown that matter.
 *
 * WHAT IT KEEPS
 * -------------
 * * **Phase A (Main Trading)** — phase + countdown.
 * * **Phase B (Short Settlement)** — phase + countdown, plus the one operational fact a
 *   participant must act on: new openings are locked, close with SQUARE OFF.
 * * **PAUSED / circuit breaker** — stated, because a stale screen would otherwise look
 *   like a broken feed.
 * * **COMPLETED / read-only** — stated explicitly and permanently, including that the
 *   standings are locked. A completed tournament must never look tradeable.
 * * **WebSocket status** — one pill, and only when it is NOT live, so a healthy stream
 *   does not occupy attention. Disconnected is the state that needs to be loud.
 */

import React from "react";
import { Clock, Lock, RadioTower, TriangleAlert, WifiOff } from "lucide-react";
import { formatCountdown } from "@/lib/format";
import { useTerminalStore } from "@/store/terminalStore";

type Phase = {
  label: string;
  detail: string | null;
  cls: string;
  timerCls: string;
  showTimer: boolean;
  icon: "clock" | "lock" | "alert";
};

export function TerminalStatusBar() {
  const clock = useTerminalStore((s) => s.clock);
  const activeGame = useTerminalStore((s) => s.activeGame);
  const wsStatus = useTerminalStore((s) => s.wsStatus);
  const displaySec = useTerminalStore((s) => s.clock?.remaining_phase_sec ?? 0);

  const status = clock?.status || activeGame?.status || "LOBBY";

  const phase: Phase = (() => {
    switch (status) {
      case "MAIN_TRADING":
        return {
          label: "PHASE A · MAIN TRADING",
          detail: null,
          cls: "bg-emerald-500/12 border-emerald-500/40 text-emerald-300",
          timerCls: "text-emerald-300",
          showTimer: true,
          icon: "clock",
        };
      case "SHORT_SETTLEMENT":
        return {
          label: "PHASE B · SHORT SETTLEMENT",
          detail: "New shorts and new spec longs locked — close with SQUARE OFF",
          cls: "bg-terminal-orange/15 border-terminal-orange/50 text-terminal-orange",
          timerCls: "text-terminal-orange",
          showTimer: true,
          icon: "clock",
        };
      case "PAUSED":
        return {
          label: "CIRCUIT BREAKER · PAUSED",
          detail: "Trading is halted by the exchange",
          cls: "bg-amber-500/15 border-amber-500/50 text-amber-300",
          timerCls: "text-amber-300",
          showTimer: false,
          icon: "alert",
        };
      case "COMPLETED":
        return {
          label: "COMPLETED · READ-ONLY",
          detail: "Shorts settled at official final prices; standings locked",
          cls: "bg-sky-500/12 border-sky-500/40 text-sky-300",
          timerCls: "text-sky-300",
          showTimer: false,
          icon: "lock",
        };
      case "LOBBY":
      case "CONFIGURED":
        return {
          label: "PRE-GAME · LOBBY",
          detail: "Join from the Lobby to initialise your seat",
          cls: "bg-slate-700/30 border-slate-600/70 text-slate-300",
          timerCls: "text-slate-300",
          showTimer: false,
          icon: "clock",
        };
      default:
        return {
          label: status.replaceAll("_", " "),
          detail: null,
          cls: "bg-slate-700/30 border-slate-600/70 text-slate-300",
          timerCls: "text-slate-300",
          showTimer: false,
          icon: "clock",
        };
    }
  })();

  const Icon = phase.icon === "lock" ? Lock : phase.icon === "alert" ? TriangleAlert : Clock;
  const wsDown = wsStatus !== "LIVE";

  return (
    <div
      className="px-3 py-1.5 border-b border-terminal-border/70 bg-[#080B12] flex items-center gap-2 overflow-x-auto"
      // One line, never wrapping: this is a status rail, not a paragraph. On a phone it
      // scrolls horizontally rather than pushing the chart down.
      data-testid="terminal-status-bar"
    >
      <span
        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-[11px] font-semibold tracking-wide whitespace-nowrap ${phase.cls}`}
      >
        <Icon className="w-3.5 h-3.5" />
        {phase.label}
        {phase.showTimer && clock && (
          <span className={`font-mono font-bold tabular-nums ${phase.timerCls}`}>
            {formatCountdown(displaySec)}
          </span>
        )}
      </span>

      {phase.detail && (
        <span className="text-[11px] text-terminal-muted whitespace-nowrap truncate">{phase.detail}</span>
      )}

      {/* A healthy stream needs no announcement; a broken one does. */}
      {wsDown && (
        <span
          className={`ml-auto inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-[10px] font-mono font-semibold whitespace-nowrap ${
            wsStatus === "CONNECTING"
              ? "bg-amber-500/10 border-amber-500/40 text-amber-300"
              : "bg-rose-500/10 border-rose-500/40 text-rose-300"
          }`}
          data-testid="status-ws"
          title={
            wsStatus === "CONNECTING"
              ? "Connecting to the market stream — prices may briefly hold"
              : "Market stream disconnected — prices are not updating. Reconnecting."
          }
        >
          {wsStatus === "CONNECTING" ? (
            <RadioTower className="w-3 h-3 animate-pulse" />
          ) : (
            <WifiOff className="w-3 h-3" />
          )}
          {wsStatus === "CONNECTING" ? "STREAM SYNCING" : "STREAM OFFLINE"}
        </span>
      )}
    </div>
  );
}
