"use client";

import React, { useEffect } from "react";
import { useRouter } from "next/navigation";
import { BottomBlotter } from "@/components/BottomBlotter";
import { MobileTabBar } from "@/components/MobileTabBar";
import { TerminalStatusBar } from "@/components/TerminalStatusBar";
import { MobileAccountView } from "@/components/mobile/MobileAccountView";
import { MobileHistoryView } from "@/components/mobile/MobileHistoryView";
import { MobileTradeView } from "@/components/mobile/MobileTradeView";
import { MarketLineChart } from "@/components/MarketLineChart";
import { DrawingsSidebar } from "@/components/chart/drawings/DrawingsSidebar";
import { OrderBookLadder } from "@/components/OrderBookLadder";
import { OrderTicket } from "@/components/OrderTicket";
import { KeyboardShortcutHost } from "@/components/Trading/KeyboardShortcutHost";
import { SimulationBanner } from "@/components/SimulationBanner";
import { TopCommandBar } from "@/components/TopCommandBar";
import { WatchlistPanel } from "@/components/WatchlistPanel";
import { HistoryView } from "@/components/views/HistoryView";
import { LobbyView } from "@/components/views/LobbyView";
import { PortfolioView } from "@/components/views/PortfolioView";
import { useAuthStore } from "@/store/authStore";
import { useTerminalStore } from "@/store/terminalStore";

export default function TradingTerminalPage() {
  const router = useRouter();
  const { user, hydrated, hydrate } = useAuthStore();
  const activeTab = useTerminalStore((s) => s.activeTab);
  const loadGamesAndSelectDefault = useTerminalStore((s) => s.loadGamesAndSelectDefault);
  const disconnectStream = useTerminalStore((s) => s.disconnectStream);
  const orderOverlayOpen = useTerminalStore((s) => s.orderOverlayOpen);

  useEffect(() => {
    hydrate();
  }, [hydrate]);

  useEffect(() => {
    if (!hydrated) return;
    if (!user) {
      router.replace("/");
      return;
    }
    if (user.role !== "PLAYER") {
      router.replace("/admin");
      return;
    }
    loadGamesAndSelectDefault();
    return () => {
      disconnectStream();
    };
  }, [hydrated, user, router, loadGamesAndSelectDefault, disconnectStream]);

  if (!hydrated || !user) {
    return (
      <div className="min-h-screen bg-terminal-bg flex items-center justify-center font-mono text-xs text-terminal-muted">
        INITIALIZING MTT EXCHANGE TERMINAL...
      </div>
    );
  }

  return (
    // `terminal-root` is what the order overlay marks aria-hidden while it is up:
    // the overlay itself is portalled to <body>, so the entire application behind
    // it becomes invisible to assistive tech without hiding the dialog too.
    <div id="terminal-root" className="min-h-screen bg-terminal-bg flex flex-col">
      <SimulationBanner />
      <TopCommandBar />
      {/*
        ONE status rail for the whole shell: phase, countdown, the Phase-B and
        read-only notices, and the WebSocket state. It replaces a header badge, a
        WebSocket pill in the top strip and two full-width banners that each said the
        same thing in a different type size.
      */}
      <TerminalStatusBar />

      {/*
        The keyboard shortcuts' host, not a panel.

        F1/F2, L, M, Enter and Escape keep working exactly as before — removing the
        "Keyboard Entry" card removed a launcher, not the feature. This component owns
        the shared shortcut listening and the centred order overlay; it renders nothing
        until a shortcut opens the workflow.
      */}
      <KeyboardShortcutHost enabled={activeTab === "TERMINAL"} />

      {/*
        `pb-[calc(56px+safe-area)]` below `lg` reserves the height of the fixed bottom
        navigation, so no content — the BUY/SELL rail, the last position card, the last
        order in the history list — can hide behind it.
      */}
      <main className="flex-1 pb-[calc(56px+env(safe-area-inset-bottom))] lg:pb-0">
        {activeTab === "LOBBY" && <LobbyView />}

        {/*
          TRADING FLOOR.
          Two layouts, one screen: the desktop grid from `lg` up, and a dedicated narrow
          column below it. They are separate components rather than one responsive
          component because a trading floor cannot be "compressed" — the narrow layout has
          a different order of information, not a narrower version of the same one.

          THE BREAKPOINT IS `lg` ON BOTH SIDES, AND IT MUST STAY THAT WAY. The narrow
          screens hide themselves at `lg`, so this grid has to appear at exactly `lg`;
          when the two sides disagreed (`md` for the phone, `lg` for the grid) a 768-1023
          px window — an iPad in portrait, a half-screen desktop window — rendered the
          navigation and the status bar over nothing at all. There is therefore never a
          window where neither layout is on screen.
        */}
        {activeTab === "TERMINAL" && (
          <>
          <MobileTradeView />
          <div className="hidden lg:grid p-2.5 grid-cols-12 gap-2.5">
            {/* Left Column (3 cols): 5-Stock Market Watch, then the drawing tools.
                The drawing panel lives HERE, not beside the candles: opening it used
                to take 320 px off the chart, which is exactly the width a participant
                needs to place a line accurately. */}
            <div className="lg:col-span-3 space-y-2.5">
              <WatchlistPanel />
              <DrawingsSidebar />
            </div>

            {/* Center Column (6 cols): Real-Time Candlestick Chart + Docked Blotter.
                The chart keeps its full width whether or not the drawing panel is
                open; nothing in this column reserves space for it any more. */}
            <div className="lg:col-span-6 space-y-2.5">
              <MarketLineChart height={355} />
              <BottomBlotter />
            </div>

            {/* Right Column (3 cols): L2 order book and the click-through ticket.
                The Keyboard Entry launcher and the standalone Chart Drawings card
                were removed: both duplicated a surface that already exists (the
                keyboard overlay and the chart's own drawing toolbar), and both were
                spending a third of the right-hand column doing it. */}
            <div className="lg:col-span-3 space-y-2.5">
              <OrderBookLadder />
              {/* While the keyboard overlay is open it is the only order surface:
                  the click-through ticket goes inert rather than competing for
                  clicks and keystrokes behind the dialog. */}
              <div
                className={
                  orderOverlayOpen
                    ? "pointer-events-none opacity-40 transition-opacity"
                    : "transition-opacity"
                }
                aria-hidden={orderOverlayOpen || undefined}
              >
                <OrderTicket />
              </div>
            </div>
          </div>
          </>
        )}

        {activeTab === "PORTFOLIO" && (
          <>
            <MobileAccountView />
            <div className="hidden lg:block">
              <PortfolioView />
            </div>
          </>
        )}
        {activeTab === "HISTORY" && (
          <>
            <MobileHistoryView />
            <div className="hidden lg:block">
              <HistoryView />
            </div>
          </>
        )}
      </main>

      <MobileTabBar />
    </div>
  );
}
