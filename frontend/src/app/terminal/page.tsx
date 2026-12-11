"use client";

import React, { useEffect } from "react";
import { useRouter } from "next/navigation";
import { BottomBlotter } from "@/components/BottomBlotter";
import { MarketLineChart } from "@/components/MarketLineChart";
import { DrawingsCard } from "@/components/chart/drawings/DrawingsCard";
import { OrderBookLadder } from "@/components/OrderBookLadder";
import { OrderTicket } from "@/components/OrderTicket";
import { KeyboardOrderEntry } from "@/components/Trading/KeyboardOrderEntry";
import { SimulationBanner } from "@/components/SimulationBanner";
import { TopCommandBar } from "@/components/TopCommandBar";
import { WatchlistPanel } from "@/components/WatchlistPanel";
import { HistoryView } from "@/components/views/HistoryView";
import { LobbyView } from "@/components/views/LobbyView";
import { PortfolioView } from "@/components/views/PortfolioView";
import { StockDetailView } from "@/components/views/StockDetailView";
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

      <main className="flex-1">
        {activeTab === "LOBBY" && <LobbyView />}

        {activeTab === "TERMINAL" && (
          <div className="p-2.5 grid grid-cols-1 lg:grid-cols-12 gap-2.5">
            {/* Left Column (3 cols): 5-Stock Market Watch */}
            <div className="lg:col-span-3 space-y-2.5">
              <WatchlistPanel />
            </div>

            {/* Center Column (6 cols): Real-Time Candlestick Chart + Docked Blotter */}
            <div className="lg:col-span-6 space-y-2.5">
              <MarketLineChart height={355} />
              <BottomBlotter />
            </div>

            {/* Right Column (3 cols): L2 Order Book, click-through ticket, keyboard entry */}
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
              <KeyboardOrderEntry enabled />
              {/* A second, full-width entry point for the drawing tools. The chart's own
                  toolbar is the primary one; this card exists because six-of-twelve
                  columns on a phone is a narrow strip to hit a 44 px tile in. Both share
                  one store, so a tool armed here is the tool the chart uses. */}
              <DrawingsCard />
            </div>
          </div>
        )}

        {activeTab === "STOCK_DETAIL" && <StockDetailView />}
        {activeTab === "PORTFOLIO" && <PortfolioView />}
        {activeTab === "HISTORY" && <HistoryView />}
      </main>
    </div>
  );
}
