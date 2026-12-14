"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { BottomBlotter } from "@/components/BottomBlotter";
import {
  DesktopAccountMetrics,
  DesktopTournamentBanner,
} from "@/components/desktop/DesktopHeaderBands";
import { MobileTabBar } from "@/components/MobileTabBar";
import { TerminalStatusBar } from "@/components/TerminalStatusBar";
import { MobileAccountView } from "@/components/mobile/MobileAccountView";
import { MobileHistoryView } from "@/components/mobile/MobileHistoryView";
import { MobileTradeView } from "@/components/mobile/MobileTradeView";
import { MarketLineChart } from "@/components/MarketLineChart";
import { DrawingsSidebar } from "@/components/chart/drawings/DrawingsSidebar";
import { DesktopIndicatorSidebar } from "@/components/chart/indicators/IndicatorsPanel";
import { OrderBookLadder } from "@/components/OrderBookLadder";
import { OrderTicket } from "@/components/OrderTicket";
import { KeyboardShortcutHost } from "@/components/Trading/KeyboardShortcutHost";
import { SimulationBanner } from "@/components/SimulationBanner";
import { TopCommandBar } from "@/components/TopCommandBar";
import { WatchlistPanel } from "@/components/WatchlistPanel";
import { HistoryView } from "@/components/views/HistoryView";
import { LobbyView } from "@/components/views/LobbyView";
import { PortfolioView } from "@/components/views/PortfolioView";
import { StockDetailView } from "@/components/views/StockDetailView";
import { useAuthStore } from "@/store/authStore";
import { useIsMobileViewport } from "@/hooks/useIsMobileViewport";
import EntryGatePage from "@/app/page";
import { useTerminalStore } from "@/store/terminalStore";

export default function TradingTerminalPage() {
  const router = useRouter();
  const { user, hydrated, hydrate } = useAuthStore();
  const activeTab = useTerminalStore((s) => s.activeTab);
  const loadGamesAndSelectDefault = useTerminalStore((s) => s.loadGamesAndSelectDefault);
  const disconnectStream = useTerminalStore((s) => s.disconnectStream);
  const orderOverlayOpen = useTerminalStore((s) => s.orderOverlayOpen);
  /*
   * The SAME breakpoint the phone layout hides itself at — read from the shared hook, never
   * re-typed, so this cannot drift from `lg:hidden` on the mobile views.
   */
  const isPhone = useIsMobileViewport();
  /**
   * False until the viewport has been read. `useIsMobileViewport` starts at `false` and updates
   * in an effect, so this flips on the first post-mount render.
   */
  const [viewportReady, setViewportReady] = useState(false);
  useEffect(() => setViewportReady(true), []);

  useEffect(() => {
    hydrate();
  }, [hydrate]);

  /*
   * WHERE DOES A PHONE GO WHEN IT HAS NO SESSION?
   *
   * The desktop answer was `/`: the left-hand briefing and the credential card are side by
   * side there, so the sign-in form is already on screen. Below `lg` that page is one column,
   * and bouncing every phone to it is what made the login feel buried — the visitor landed on a
   * long page with the way in somewhere down it.
   *
   * So a phone now stays HERE, on the same `/terminal` URL, and is shown the entry gate itself
   * instead of being redirected. Nothing about the URL contract changes (no new route, no new
   * nav item, and a bookmarked `/terminal` still works after signing in), and the desktop keeps
   * its redirect exactly as it was.
   *
   * `viewportReady` gates the redirect. `useIsMobileViewport` reports `false` on the first
   * render (it must, to match the server) and delivers the real answer in its effect, so
   * redirecting on that first frame would send every phone to `/` before the page had
   * discovered it was a phone. The hook's effect is declared ABOVE this one and effects run in
   * order, so by the time this runs the answer is final.
   */
  useEffect(() => {
    if (!hydrated || !viewportReady) return;
    if (!user) {
      if (!isPhone) router.replace("/");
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
  }, [hydrated, viewportReady, isPhone, user, router, loadGamesAndSelectDefault, disconnectStream]);

  if (!hydrated) {
    return (
      <div className="min-h-screen bg-terminal-bg flex items-center justify-center font-mono text-xs text-terminal-muted">
        INITIALIZING MTT EXCHANGE TERMINAL...
      </div>
    );
  }

  if (!user) {
    /*
     * A phone with no session gets the entry gate here — same page component the root route
     * renders, so there is no second login form to keep in step. Gated on `viewportReady` too:
     * rendering the gate on the first frame and then redirecting would be a visible flash on a
     * desktop, and on a phone it must be the gate from the first painted frame.
     */
    if (viewportReady && isPhone) return <EntryGatePage />;
    // A desk still redirects (the effect above) while this frame is on screen.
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
        DESKTOP HEADER BANDS — tournament identity and the account metrics strip.

        Both components render `hidden lg:flex` on their own root, so the phone layout
        never sees a pixel of them. They are mounted here, above the status rail, because
        that is the order the old floor read in: identity first, then money, then state.

        They are NOT folded into `SimulationBanner` or `TopCommandBar`: those two are
        shared with the narrow layout, and the command bar's nav array is read by the
        desktop only since `MobileTabBar` keeps its own list. Adding anything to either
        shared component would have been a mobile change.
      */}
      <DesktopTournamentBanner />
      <DesktopAccountMetrics />

      {/*
        ONE status rail for the whole shell: phase, countdown, the Phase-B and
        read-only notices, and the WebSocket state.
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
          {/*
            DESKTOP TRADING FLOOR.

            Three columns, each scrolling on its own, inside ONE `grid-cols-12` so the
            panel edges line up on the same column lines at every width.

              LEFT  (3) Market Watch, then the chart-drawing tools.
              CENTRE(6) The chart, then the TABBED WORKSPACE docked under it.
              RIGHT (3) L2 order book, then order entry.

            THE CHART AND THE TABBED WORKSPACE ARE SIBLINGS on purpose. The workspace's
            tab state is local to `BottomBlotter`, so switching between Order Book,
            Positions and Trade Book re-renders the table inside that panel and nothing
            else. If the docks had been nested inside a tab container, every tab click
            would have unmounted and rebuilt the candlestick series — losing the viewport
            the participant had set and the drawing layer bound to it.

            Every panel sits at its natural height (`items-start`) and carries its own
            scroll container, so a long order book cannot stretch the row and leave a
            column of dead space under a short one.
          */}
          <div className="hidden lg:grid p-2.5 grid-cols-12 gap-2.5 items-start">
            {/* ── LEFT · 3 of 12 ──────────────────────────────────────────────────
                Market Watch, then the drawing tools. The drawing panel lives HERE, not
                beside the candles: opening it beside them used to take 320 px off the
                chart, which is exactly the width needed to place a line accurately. */}
            {/*
              The left column scrolls INDEPENDENTLY once its contents can be taller than
              the viewport. Market Watch, Chart Drawings and Indicators all live here; the
              brief asks that adding the Indicators section not push the other two out of
              reach, so the column gets its own scroll box rather than growing the page.

              `max-h` is viewport-relative and only applies on the desktop grid, which is
              the only place this column is mounted.
            */}
            <div className="lg:col-span-3 space-y-2.5 min-w-0 lg:max-h-[calc(100vh-9rem)] lg:overflow-y-auto lg:pr-0.5">
              <WatchlistPanel />
              <DrawingsSidebar />
              {/* Desktop-only by mount position: this column is inside `hidden lg:grid`. */}
              <DesktopIndicatorSidebar />
            </div>

            {/* ── CENTRE · 6 of 12 ────────────────────────────────────────────────
                Chart, then the docked three-tab workspace. Both keep full width: the
                chart does not shrink for the drawing panel, and the workspace does not
                sit beside the chart. */}
            <div className="lg:col-span-6 space-y-2.5 min-w-0">
              <MarketLineChart height={355} />
              <BottomBlotter />
            </div>

            {/* ── RIGHT · 3 of 12 ─────────────────────────────────────────────────
                L2 depth, then the click-through ticket. */}
            <div className="lg:col-span-3 space-y-2.5 min-w-0">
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

        {/*
          STOCK PROFILE — desktop only.

          `MobileTabBar` has four tabs and no Stock Profile, so no phone can reach this
          state and no mobile markup is involved. `hidden lg:block` is belt and braces:
          if a stale persisted tab ever restored this branch on a narrow screen, the
          branch renders nothing rather than drawing a desktop page on a phone.
        */}
        {activeTab === "STOCK_DETAIL" && (
          <div className="hidden lg:block">
            <StockDetailView />
          </div>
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
