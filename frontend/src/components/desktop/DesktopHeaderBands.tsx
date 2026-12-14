"use client";

/**
 * The desktop header's two information bands, restored.
 *
 * WHY THEY ARE SEPARATE FROM `SimulationBanner` AND `TopCommandBar`
 * ----------------------------------------------------------------
 * The top strip (`SimulationBanner`) and the command bar (`TopCommandBar`) are rendered
 * on BOTH layouts, and the command bar's `NAV_ITEMS` is also the array `MobileTabBar`
 * maps over. Anything added to either one lands on a phone. So the tournament banner and
 * the account metrics live here, in dedicated desktop components, and the shell mounts
 * them inside `hidden lg:block` wrappers — the same breakpoint the desktop Trading Floor
 * grid uses. The narrow layout is untouched by construction: no markup reaches it, and
 * no shared component grew a variant.
 *
 * WHAT IS RESTORED
 * ----------------
 *   * **Tournament banner** — the simulation indicator, the tournament name and round,
 *     the organiser, the simulated-market disclaimer and the live-stream indicator. The
 *     tournament identity is read from the ACTIVE GAME (`name`, `code`,
 *     `tournament_code`, `participant_count`), not from a hardcoded string, so a
 *     different tournament renders its own banner.
 *   * **Account metrics** — Net Worth, Total P&L, Open P&L (MTM), Available Cash and
 *     Short Margin + POC, in one horizontal strip.
 *
 * NO SECOND SET OF NUMBERS. All five metrics come from `useAccountValuation`, the same
 * derivation the Account Summary screen and the positions tables use. That is what makes
 * them live: the old bug was reading `portfolio.net_worth` straight out of the snapshot,
 * which only advances when the account mutates, so the header froze at the price of the
 * last fill while the rest of the terminal kept moving. Cash and the short collateral are
 * genuine server-side figures and are read from the snapshot as such.
 *
 * STATE-DRIVEN, NOT SCREENSHOT-COPIED. The reference screenshot happens to show a
 * completed tournament, so its banner reads "COMPLETED · FINAL SETTLEMENT LOCKED". That
 * label is computed from the clock/status on every render, and every state has its own
 * wording — scheduled, main trading, short settlement, completed, and the settlement
 * lock. Nothing here assumes the reference's state.
 */

import React from "react";
import { Clock, Lock, RadioTower, ShieldAlert, Trophy, Users, WifiOff } from "lucide-react";
import { formatCountdown, formatINR, formatSignedINR, formatSignedPct, toNum } from "@/lib/format";
import { useAccountValuation } from "@/lib/useAccountValuation";
import { useAuthStore } from "@/store/authStore";
import { useTerminalStore } from "@/store/terminalStore";

/** Organiser of the simulated exchange. A property of the deployment, not of a game. */
const ORGANIZER = "QUANTRELIC ANALYTICS";

type PhaseBand = {
  label: string;
  detail: string | null;
  cls: string;
  timerCls: string;
  showTimer: boolean;
};

/**
 * One label per game state. `clock.status` is authoritative; `activeGame.status` is the
 * fallback before the first clock frame arrives, so a freshly loaded page never shows a
 * blank phase.
 */
function phaseBand(status: string): PhaseBand {
  switch (status) {
    case "MAIN_TRADING":
      return {
        label: "PHASE A · MAIN TRADING",
        detail: "Full order entry is open",
        cls: "bg-emerald-500/12 border-emerald-500/40 text-emerald-300",
        timerCls: "text-emerald-300",
        showTimer: true,
      };
    case "SHORT_SETTLEMENT":
      return {
        label: "PHASE B · SHORT SETTLEMENT",
        detail: "New shorts and new spec longs locked — close with SQUARE OFF",
        cls: "bg-terminal-orange/15 border-terminal-orange/50 text-terminal-orange",
        timerCls: "text-terminal-orange",
        showTimer: true,
      };
    case "PAUSED":
      return {
        label: "CIRCUIT BREAKER · PAUSED",
        detail: "Trading is halted by the exchange",
        cls: "bg-amber-500/15 border-amber-500/50 text-amber-300",
        timerCls: "text-amber-300",
        showTimer: false,
      };
    case "COMPLETED":
      return {
        label: "COMPLETED · FINAL SETTLEMENT LOCKED",
        detail: "Shorts settled at official final prices; standings locked",
        cls: "bg-sky-500/12 border-sky-500/40 text-sky-300",
        timerCls: "text-sky-300",
        showTimer: false,
      };
    case "SCHEDULED":
    case "CONFIGURED":
      return {
        label: "SCHEDULED · WAITING FOR START",
        detail: "The floor opens when the tournament begins",
        cls: "bg-slate-700/30 border-slate-600/70 text-slate-300",
        timerCls: "text-slate-300",
        showTimer: false,
      };
    case "LOBBY":
      return {
        label: "PRE-GAME · LOBBY",
        detail: "Join from the Lobby to initialise your seat",
        cls: "bg-slate-700/30 border-slate-600/70 text-slate-300",
        timerCls: "text-slate-300",
        showTimer: false,
      };
    default:
      return {
        label: status.replaceAll("_", " "),
        detail: null,
        cls: "bg-slate-700/30 border-slate-600/70 text-slate-300",
        timerCls: "text-slate-300",
        showTimer: false,
      };
  }
}

/**
 * The tournament band. Desktop only — the shell mounts it inside `hidden lg:block`.
 */
export function DesktopTournamentBanner() {
  const activeGame = useTerminalStore((s) => s.activeGame);
  const clock = useTerminalStore((s) => s.clock);
  const wsStatus = useTerminalStore((s) => s.wsStatus);
  const displaySec = useTerminalStore((s) => s.clock?.remaining_phase_sec ?? 0);

  const status = clock?.status || activeGame?.status || "LOBBY";
  const band = phaseBand(status);
  const round = activeGame?.tournament_code ? `ROUND ${activeGame.tournament_code}` : null;

  return (
    <div
      className="hidden lg:flex items-center gap-2 w-full bg-[#0D131F] border-b border-terminal-border px-3 py-1 text-[11px] tracking-wide select-none"
      data-testid="desktop-tournament-banner"
    >
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-terminal-orange/15 text-terminal-orange font-semibold uppercase tracking-wider text-[10px] border border-terminal-orange/30 shrink-0">
        <ShieldAlert className="w-3 h-3" />
        Tournament Simulation
      </span>

      <span className="inline-flex items-center gap-1 text-terminal-muted min-w-0 truncate">
        <Trophy className="w-3 h-3 shrink-0 text-terminal-muted" />
        <strong className="text-terminal-text font-semibold truncate">
          {activeGame?.name ?? "MUMBAI TRADING TOURNAMENT"}
        </strong>
        {round && <span className="shrink-0">({round})</span>}
        <span className="shrink-0 text-terminal-muted/80">
          • ORGANIZED BY <strong className="text-terminal-text font-medium">{ORGANIZER}</strong>
        </span>
      </span>

      <span className="text-terminal-muted/80 truncate">
        • ALL STOCK-SPECIFIC SIMULATED PRICES &amp; NEWS SCENARIOS (NOT LIVE NSE/BSE DATA)
      </span>

      <span className="ml-auto flex items-center gap-2 shrink-0 font-mono">
        {activeGame?.participant_count != null && (
          <span className="inline-flex items-center gap-1 text-terminal-muted" title="Joined participants">
            <Users className="w-3 h-3" />
            {activeGame.participant_count}
          </span>
        )}
        <span
          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-[10px] font-semibold whitespace-nowrap ${band.cls}`}
          data-testid="desktop-phase-band"
        >
          {status === "COMPLETED" ? (
            <Lock className="w-3 h-3" />
          ) : (
            <Clock className="w-3 h-3" />
          )}
          {band.label}
          {band.showTimer && clock && (
            <span className={`font-bold tabular-nums ${band.timerCls}`}>{formatCountdown(displaySec)}</span>
          )}
        </span>
        <span
          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-[10px] font-semibold whitespace-nowrap ${
            wsStatus === "LIVE"
              ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-400"
              : wsStatus === "CONNECTING"
                ? "bg-amber-500/10 border-amber-500/30 text-amber-400"
                : "bg-slate-500/10 border-slate-500/30 text-slate-400"
          }`}
          data-testid="desktop-stream-status"
          title="Market data stream"
        >
          {wsStatus === "LIVE" ? (
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
          ) : wsStatus === "CONNECTING" ? (
            <RadioTower className="w-3 h-3 animate-pulse" />
          ) : (
            <WifiOff className="w-3 h-3" />
          )}
          {wsStatus === "LIVE" ? "WS STREAM LIVE" : wsStatus === "CONNECTING" ? "WS SYNCING" : "REST SYNC"}
        </span>
      </span>
    </div>
  );
}

/**
 * The account metrics strip. Desktop only — the shell mounts it inside `hidden lg:block`.
 *
 * `hidden xl:block` / `hidden 2xl:block` on the last two cells is the same progressive
 * disclosure the old floor used: a 1024 px laptop shows the three figures that matter
 * most, and the wider the window the more of the strip appears. Nothing is dropped —
 * every figure is also on Account Summary.
 */
export function DesktopAccountMetrics() {
  const portfolio = useTerminalStore((s) => s.portfolio);
  const user = useAuthStore((s) => s.user);
  const account = useAccountValuation();

  if (!portfolio) {
    return (
      <div
        className="hidden lg:flex items-center gap-3 px-3 py-1 bg-terminal-panel border-b border-terminal-border font-mono text-[11px] text-terminal-muted italic"
        data-testid="desktop-account-metrics"
      >
        {user?.role === "ADMIN" ? "Director Observer Mode" : "Join a tournament in the Lobby to initialise your seat"}
      </div>
    );
  }

  const netPnl = account.totals.netPnl;
  const unrealized = account.totals.unrealizedPnl;
  const shortMargin = toNum(portfolio.short_margin_locked) + toNum(portfolio.short_proceeds_locked);
  const unfundedDebt = toNum(portfolio.unfunded_settlement_debt);

  const tone = (v: number) => (v > 0.01 ? "text-terminal-bid" : v < -0.01 ? "text-terminal-ask" : "text-slate-300");

  return (
    <div
      className="hidden lg:flex items-center gap-4 px-3 py-1 bg-terminal-panel border-b border-terminal-border font-mono text-xs overflow-x-auto"
      data-testid="desktop-account-metrics"
    >
      <div className="shrink-0">
        <div className="text-[10px] text-terminal-muted uppercase">Net Worth</div>
        <div className="font-bold text-white text-sm tabular-nums">{formatINR(account.totals.netWorth)}</div>
      </div>
      <div className="shrink-0">
        <div className="text-[10px] text-terminal-muted uppercase">Total P&amp;L</div>
        <div className={`font-bold tabular-nums ${tone(netPnl)}`}>
          {formatSignedINR(netPnl)}{" "}
          <span className="text-[10px] font-normal">({formatSignedPct(account.totals.returnPct)})</span>
        </div>
      </div>
      <div className="shrink-0 hidden xl:block">
        <div className="text-[10px] text-terminal-muted uppercase">Open P&amp;L (MTM)</div>
        <div
          className={`font-semibold tabular-nums ${tone(unrealized)}`}
          title="Unrealised P&L of every open position at the official mark, re-valued on every quote"
          data-testid="desktop-unrealized-pnl"
        >
          {formatSignedINR(unrealized)}
        </div>
      </div>
      <div className="shrink-0 hidden xl:block">
        <div className="text-[10px] text-terminal-muted uppercase">Available Cash</div>
        <div className="text-slate-200 font-semibold tabular-nums" data-testid="desktop-available-cash">
          {formatINR(portfolio.available_cash)}
        </div>
      </div>
      <div className="shrink-0 hidden 2xl:block">
        <div className="text-[10px] text-terminal-muted uppercase" title="Short sale proceeds held back + initial short margin">
          Short Margin + POC
        </div>
        <div className="text-amber-300 font-semibold tabular-nums" data-testid="desktop-short-collateral">
          {formatINR(shortMargin)}
        </div>
      </div>
      {unfundedDebt > 0 && (
        <div className="shrink-0 px-2 py-0.5 rounded bg-rose-500/20 border border-rose-500/50 text-rose-300">
          <div className="text-[9px] uppercase">Unfunded Debt</div>
          <div className="font-bold tabular-nums">{formatINR(unfundedDebt)}</div>
        </div>
      )}
    </div>
  );
}
