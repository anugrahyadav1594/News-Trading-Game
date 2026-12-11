"use client";

/**
 * `MobileTabBar` — the fixed bottom navigation for the phone layout.
 *
 * Four destinations, matching the desktop header exactly: Lobby, Trade, Account, Orders.
 * It renders below `lg` only — the same breakpoint at which the desktop grid appears —
 * so the two navigations are never on screen together and the page never shows neither.
 *
 * The details that make it usable rather than merely present:
 *
 *   * `env(safe-area-inset-bottom)` padding, so the rail does not sit under the iPhone
 *     home indicator.
 *   * 56 px minimum height and a full-width hit area per item — the brief's touch-target
 *     requirement, applied to the thing people tap most.
 *   * `aria-current="page"` on the active item, so the state is announced, not just
 *     coloured.
 *   * The active item carries the orange accent and a top rule; the rest stay muted.
 *   * The same `activeTab` state as the desktop header — no second navigation store, no
 *     second source of truth.
 */

import React from "react";
import { Activity, History, LayoutGrid, Wallet } from "lucide-react";
import { NAV_ITEMS } from "@/components/TopCommandBar";
import { useTerminalStore } from "@/store/terminalStore";

const ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  LOBBY: LayoutGrid,
  TERMINAL: Activity,
  PORTFOLIO: Wallet,
  HISTORY: History,
};

export function MobileTabBar() {
  const activeTab = useTerminalStore((s) => s.activeTab);
  const setActiveTab = useTerminalStore((s) => s.setActiveTab);

  return (
    <nav
      className="lg:hidden fixed bottom-0 left-0 right-0 z-40 bg-terminal-panel/98 backdrop-blur border-t border-terminal-border"
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      aria-label="Primary"
      data-testid="mobile-tab-bar"
    >
      <ul className="grid grid-cols-4">
        {NAV_ITEMS.map((item) => {
          const Icon = ICONS[item.id] ?? LayoutGrid;
          const active = activeTab === item.id;
          return (
            <li key={item.id}>
              <button
                type="button"
                onClick={() => setActiveTab(item.id)}
                aria-current={active ? "page" : undefined}
                data-testid={`mobile-tab-${item.id.toLowerCase()}`}
                className={`relative w-full min-h-[56px] flex flex-col items-center justify-center gap-0.5 px-1 transition ${
                  active ? "text-terminal-orange" : "text-terminal-muted active:text-white"
                }`}
              >
                {active && (
                  <span className="absolute top-0 left-1/4 right-1/4 h-0.5 rounded-full bg-terminal-orange" />
                )}
                <Icon className="w-5 h-5" />
                <span className="text-[10px] font-semibold leading-none">{item.shortLabel}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
