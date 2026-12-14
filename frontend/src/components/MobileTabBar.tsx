"use client";

/**
 * `MobileTabBar` — the fixed bottom navigation for the phone layout.
 *
 * Four destinations: Lobby, Trade, Account, Orders.
 *
 * THESE FOUR ARE DEFINED HERE, NOT DERIVED FROM THE DESKTOP NAV. They used to be mapped
 * from `TopCommandBar`'s `NAV_ITEMS`, which was fine while both navigations happened to
 * have the same four entries. The desktop nav has since regained Stock Profile, and a
 * shared array would have silently added a fifth tab to this rail — changing the mobile
 * UI from a desktop request. `MOBILE_NAV_ITEMS` below is the mobile map and the desktop
 * is free to have its own.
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
import type { PlayerTab } from "@/store/terminalStore";
import { useTerminalStore } from "@/store/terminalStore";

/**
 * The phone's four destinations. Frozen by the desktop-restoration brief: this array is
 * the mobile navigation, and nothing outside this file changes it.
 */
const MOBILE_NAV_ITEMS: Array<{
  id: Extract<PlayerTab, "LOBBY" | "TERMINAL" | "PORTFOLIO" | "HISTORY">;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: "LOBBY", shortLabel: "Lobby", icon: LayoutGrid },
  { id: "TERMINAL", shortLabel: "Trade", icon: Activity },
  { id: "PORTFOLIO", shortLabel: "Account", icon: Wallet },
  { id: "HISTORY", shortLabel: "Orders", icon: History },
];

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
        {MOBILE_NAV_ITEMS.map((item) => {
          const Icon = item.icon;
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
