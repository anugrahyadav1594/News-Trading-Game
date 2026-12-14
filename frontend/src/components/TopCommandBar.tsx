"use client";

/**
 * `TopCommandBar` — the application shell's header.
 *
 * WHAT IS IN IT (and why nothing else is)
 * ---------------------------------------
 * MTT branding, the tournament selector, the participant's identity and logout, and the
 * four-screen navigation. That is the whole header.
 *
 * WHAT WAS TAKEN OUT
 * ------------------
 * The header used to carry five live financial readouts — net worth, total P&L, open
 * MTM P&L, available cash and short margin — on top of a phase badge, a countdown, a
 * WebSocket pill and three full-width state banners. Two problems followed from that:
 *
 *   1. **Duplicate destinations.** The same numbers were the entire point of Account
 *      Summary, so the participant could read one number here and a more detailed
 *      version of it one tab away, and had no way to know which was authoritative.
 *   2. **A header that owned the top third of the screen** and pushed the chart down on
 *      every window narrower than 1440 px.
 *
 * Every one of those numbers still exists, live and re-valued on each market frame, in
 * **Account Summary** (`PortfolioView`), which reads the same `useAccountValuation`
 * derivation. Available cash is also shown contextually inside Order Entry, where a
 * participant actually needs it while sizing an order.
 *
 * Phase, countdown, WebSocket state and the read-only/settlement warnings moved to
 * `TerminalStatusBar`, which states each of them exactly once.
 */

import React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Activity, BarChart3, History, LayoutGrid, LogOut, Shield, Wallet } from "lucide-react";
import { useAuthStore } from "@/store/authStore";
import { type PlayerTab, useTerminalStore } from "@/store/terminalStore";

/**
 * The DESKTOP destinations, in order: Lobby, Trading Floor, Stock Profile, Account
 * Summary, Order History.
 *
 * `shortLabel` is carried for the benefit of any compact rendering of this list, but the
 * phone does NOT map this array — `MobileTabBar` owns `MOBILE_NAV_ITEMS` so that the
 * desktop nav can differ from the phone rail. Stock Profile is desktop-only: the phone
 * already has its own instrument surface and must not gain a fifth tab.
 */
export const NAV_ITEMS: Array<{
  id: PlayerTab;
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: "LOBBY", label: "Lobby", shortLabel: "Lobby", icon: LayoutGrid },
  { id: "TERMINAL", label: "Trading Floor", shortLabel: "Trade", icon: Activity },
  { id: "STOCK_DETAIL", label: "Stock Profile", shortLabel: "Profile", icon: BarChart3 },
  { id: "PORTFOLIO", label: "Account Summary", shortLabel: "Account", icon: Wallet },
  { id: "HISTORY", label: "Order History", shortLabel: "Orders", icon: History },
];

export function TopCommandBar() {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);

  const games = useTerminalStore((s) => s.games);
  const activeGame = useTerminalStore((s) => s.activeGame);
  const activeTab = useTerminalStore((s) => s.activeTab);
  const setActiveTab = useTerminalStore((s) => s.setActiveTab);
  const selectGame = useTerminalStore((s) => s.selectGame);
  const disconnectStream = useTerminalStore((s) => s.disconnectStream);

  return (
    <header className="bg-terminal-panel border-b border-terminal-border select-none">
      <div className="px-3 py-2 flex items-center justify-between gap-3">
        {/* Brand + tournament selector */}
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <div className="w-7 h-7 rounded bg-terminal-orange flex items-center justify-center font-mono font-black text-black text-xs shadow-[0_0_15px_rgba(255,107,0,0.45)]">
              MTT
            </div>
            <div className="hidden sm:block">
              <div className="text-sm font-bold tracking-wider text-white leading-tight">
                NEWS TRADING <span className="text-terminal-orange">— MTT</span>
              </div>
              <div className="text-[10px] text-terminal-muted uppercase tracking-widest">
                Mumbai Trading Tournament
              </div>
            </div>
          </div>

          <div className="h-6 w-px bg-terminal-border hidden sm:block" />

          <select
            aria-label="Select Tournament Game"
            value={activeGame?.game_id || ""}
            onChange={(e) => void selectGame(e.target.value, true)}
            className="min-w-0 max-w-[15rem] bg-terminal-elevated border border-terminal-borderBright text-xs text-white rounded px-2 py-1 font-mono focus:outline-none focus:border-terminal-orange truncate"
          >
            {games.length === 0 && <option value="">No tournaments</option>}
            {games.map((g) => (
              <option key={g.game_id} value={g.game_id}>
                [{g.code}] {g.name} ({g.status})
              </option>
            ))}
          </select>
        </div>

        {/* Identity + logout */}
        <div className="flex items-center gap-2 font-sans shrink-0">
          {user?.role === "ADMIN" && (
            <Link
              href="/admin"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-terminal-orange text-black font-bold text-xs hover:bg-terminal-orangeHover transition"
            >
              <Shield className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Control Room</span>
            </Link>
          )}
          <div className="text-right hidden lg:block">
            <div className="text-xs font-semibold text-white leading-tight">
              {user?.display_name || user?.username}
            </div>
            <div className="text-[10px] text-terminal-orange font-mono">
              {activeGame?.tournament_code || user?.role}
            </div>
          </div>
          <button
            onClick={() => {
              disconnectStream();
              logout();
              router.push("/");
            }}
            title="Switch Account / Sign Out"
            aria-label="Switch account or sign out"
            className="p-1.5 rounded border border-terminal-border hover:border-terminal-orange text-terminal-muted hover:text-white transition"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/*
        Desktop navigation.

        Hidden below `lg`, where `MobileTabBar` (a fixed bottom rail) is the navigation
        instead. Two navigations are never on screen at once, and neither one is a
        compressed copy of the other. The switch is at the same breakpoint as the
        terminal's two layouts, so navigation and content change shape together.
      */}
      <nav
        className="hidden lg:flex items-center gap-1 px-3 bg-[#080B12] overflow-x-auto"
        aria-label="Primary"
      >
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              onClick={() => setActiveTab(item.id)}
              aria-current={active ? "page" : undefined}
              className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border-b-2 transition whitespace-nowrap ${
                active
                  ? "border-terminal-orange text-terminal-orange bg-terminal-orange/5"
                  : "border-transparent text-terminal-muted hover:text-white hover:bg-white/[0.02]"
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {item.label}
            </button>
          );
        })}
        <span className="ml-auto hidden xl:inline text-[10px] text-terminal-muted font-mono pr-1">
          UNIVERSE 5 · 10s OHLC · 1s TICKS
        </span>
      </nav>
    </header>
  );
}
