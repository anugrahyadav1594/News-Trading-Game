"use client";

/**
 * `MobileTradeView` — the phone Trading Floor.
 *
 * NOT A COMPRESSED DESKTOP. The desktop floor is a three-column grid (watchlist, chart +
 * blotter, book + ticket) that cannot be squeezed into 390 px without making every panel
 * unusable, and the current result of trying is a page with three horizontal scrollbars.
 *
 * This screen is a single vertical column with one job per band:
 *
 *   1. stock selector — a horizontal rail of five instruments (the SAME `selectedSymbol`
 *      the desktop uses; there is no second selection state),
 *   2. selected-stock header — mark, LTP, change, sector, in one compact strip,
 *   3. the chart — full available width, the centrepiece, unchanged component,
 *   4. open positions — compact rows with live MTM P&L and a way into Account Summary,
 *   5. BUY / SELL — fixed above the bottom navigation, opening the existing
 *      `OrderTicket` in a bottom sheet.
 *
 * The L2 order book and the drawing tools are sheets rather than permanent panels, so
 * neither can ever take width from the chart. Both are the existing components.
 *
 * What is NOT re-implemented here: order submission (it is `OrderTicket`), the order
 * book, the drawing panel, the market stream, the store, the valuation. This file is
 * layout and two `open` booleans.
 */

import React, { useState } from "react";
import {
  ArrowRight,
  BookOpen,
  Info,
  PencilRuler,
  TrendingDown,
  TrendingUp,
  Wallet,
} from "lucide-react";
import { Activity } from "lucide-react";
import { MarketLineChart } from "@/components/MarketLineChart";
import { OrderBookLadder } from "@/components/OrderBookLadder";
import { OrderTicket } from "@/components/OrderTicket";
import { DrawingPanel } from "@/components/chart/drawings/DrawingPanel";
import { IndicatorsPanel } from "@/components/chart/indicators/IndicatorsPanel";
import { MOBILE_PANE_HEIGHT } from "@/components/chart/indicators/useIndicatorCharts";
import { MobileSheet } from "@/components/mobile/MobileSheet";
import { useDrawings } from "@/components/chart/drawings/useDrawings";
import {
  formatINR,
  formatPrice,
  formatQty,
  formatSignedINR,
  formatSignedPct,
  isOrderEntryPermittedInStatus,
  isSquareOffPermittedInStatus,
  toNum,
} from "@/lib/format";
import { useStableStocks } from "@/lib/selectors";
import { useAccountValuation } from "@/lib/useAccountValuation";
import { useDrawingUiStore } from "@/store/drawingUiStore";
import { useIndicatorStore } from "@/store/indicatorStore";
import { useMobileIndicatorsStore } from "@/store/mobileIndicatorsStore";
import { useTerminalStore } from "@/store/terminalStore";
import type { OrderAction } from "@/types/exchange";

export function MobileTradeView() {
  const stocks = useStableStocks();
  const selectedSymbol = useTerminalStore((s) => s.selectedSymbol);
  const setSelectedSymbol = useTerminalStore((s) => s.setSelectedSymbol);
  const setActiveTab = useTerminalStore((s) => s.setActiveTab);
  const activeGame = useTerminalStore((s) => s.activeGame);
  const clock = useTerminalStore((s) => s.clock);

  const { rows, totals } = useAccountValuation();

  const [sheet, setSheet] = useState<null | "ticket" | "book" | "drawings">(null);
  const [ticketAction, setTicketAction] = useState<OrderAction>("BUY");

  // The drawing sheet is driven by the SAME panel flag as the desktop sidebar, so the
  // chart's own Draw button opens it on a phone too, and closing it here closes it there.
  const drawingPanelOpen = useDrawingUiStore((s) => s.panelOpen);
  const openDrawingPanel = useDrawingUiStore((s) => s.openPanel);
  const drawingTool = useDrawingUiStore((s) => s.activeTool);
  const drawingSelected = useDrawingUiStore((s) => s.selectedId);
  const armDrawingTool = useDrawingUiStore((s) => s.arm);
  const selectDrawing = useDrawingUiStore((s) => s.select);
  const drawings = useDrawings();

  /*
   * INDICATORS — data from the SHARED store, presentation from the phone's own flag.
   *
   * `instances` here is the same array `MarketLineChart` renders from, so an indicator added
   * in this sheet is on the chart before the sheet is closed, and there is nothing to "sync".
   * Only the sheet's visibility is mobile-specific (see `mobileIndicatorsStore` for why the
   * desktop `panelOpen` must not be reused as a modal flag).
   */
  const indicatorSheetOpen = useMobileIndicatorsStore((s) => s.sheetOpen);
  const openIndicatorSheet = useMobileIndicatorsStore((s) => s.open);
  const closeIndicatorSheet = useMobileIndicatorsStore((s) => s.close);
  const indicatorCount = useIndicatorStore((s) => s.instances.length);

  const stock = stocks.find((s) => s.symbol === selectedSymbol);
  const status = clock?.status || activeGame?.status || "LOBBY";

  /*
   * ONE gate for both buttons, and it is the order-entry gate — not "the market is
   * moving". `SHORT_SETTLEMENT` used to count as live here, which presented BUY and
   * SELL as tappable and then opened a ticket where both were locked: Phase B is
   * close-only, and the route out of a position is SQUARE OFF in Account Summary.
   * Order entry is permitted in `MAIN_TRADING` only; see
   * `isOrderEntryPermittedInStatus` for the full phase table.
   */
  const entryAllowed = isOrderEntryPermittedInStatus(status);
  const squareOffAllowed = isSquareOffPermittedInStatus(status);

  // The same convention the desktop uses for the headline price: the market/MTM price,
  // with LTP shown separately and labelled.
  // The MARK first, matching every other surface; `market_price` is the fallback.
  const markPrice = toNum(stock?.official_mtm_price || stock?.market_price, 0);
  const ltp = stock?.has_trades ? stock.last_traded_price : null;
  const candleOpen = toNum(stock?.candle_open, 0);
  const changePct = candleOpen > 0 ? ((markPrice - candleOpen) / candleOpen) * 100 : 0;

  /*
   * The sheet is the ONLY order surface, and the tapped button decides its opening
   * side. `ticketAction` is therefore set before `sheet` in the same batch, so the
   * ticket always mounts with the side that was just tapped rather than the side left
   * over from the previous sheet.
   */
  const openTicket = (action: OrderAction) => {
    setTicketAction(action);
    closeIndicatorSheet();
    setSheet("ticket");
  };

  /*
   * ONE SHEET AT A TIME.
   *
   * The existing sheets are addressed by this local union, but the drawings sheet is ALSO
   * driven by the shared `drawingUiStore.panelOpen` (so the chart's own Draw button works on a
   * phone). Two flags for one sheet means opening Indicators had to actively close the
   * drawings flag as well, or both panels would be mounted at once — the "opening one opens
   * the other" class of bug.
   *
   * Every entry point routes through here, so exclusivity is asserted in one place rather
   * than re-derived at each button. Closing Indicators never touches drawings or the armed
   * tool, and closing drawings never touches indicators: only the *other* sheet is dismissed.
   */
  /**
   * The Indicators button toggles, like the desktop toolbar's does. Tapping it while the
   * sheet is up closes it — the alternative (open-only) leaves the participant hunting for
   * the ✕ when the button they just pressed is still on screen behind the backdrop.
   */
  const toggleIndicatorSheet = () => {
    if (useMobileIndicatorsStore.getState().sheetOpen) {
      closeIndicatorSheet();
      return;
    }
    openSheet("indicators");
  };

  const openSheet = (target: "book" | "drawings" | "indicators") => {
    if (target === "indicators") {
      openDrawingPanel(false);
      setSheet(null);
      openIndicatorSheet();
      return;
    }
    closeIndicatorSheet();
    if (target === "drawings") openDrawingPanel(true);
    setSheet(target);
  };

  return (
    <div className="lg:hidden flex flex-col min-h-0">
      {/* ---- A. horizontal stock selector ---------------------------------- */}
      <div
        className="flex gap-1.5 overflow-x-auto px-2 py-1.5 border-b border-terminal-border bg-[#080B12]"
        role="tablist"
        aria-label="Select instrument"
        data-testid="mobile-stock-selector"
      >
        {stocks.map((item) => {
          const active = item.symbol === selectedSymbol;
          const px = toNum(item.official_mtm_price || item.market_price, 0);
          const open = toNum(item.candle_open, 0);
          const pct = open > 0 ? ((px - open) / open) * 100 : 0;
          return (
            <button
              key={item.symbol}
              role="tab"
              aria-selected={active}
              onClick={() => void setSelectedSymbol(item.symbol)}
              className={`shrink-0 min-w-[92px] px-2 py-1 rounded border text-left transition ${
                active
                  ? "border-terminal-orange bg-terminal-orange/12"
                  : "border-terminal-border bg-terminal-panel"
              }`}
            >
              <div
                className={`font-mono text-[11px] font-bold ${active ? "text-terminal-orange" : "text-white"}`}
              >
                {item.symbol}
              </div>
              <div className="font-mono text-[11px] text-slate-200 tabular-nums">
                {px ? px.toFixed(2) : "—"}
              </div>
              <div
                className={`font-mono text-[9px] tabular-nums ${
                  pct > 0.01 ? "text-terminal-bid" : pct < -0.01 ? "text-terminal-ask" : "text-terminal-muted"
                }`}
              >
                {pct > 0.01 ? "▲" : pct < -0.01 ? "▼" : "·"} {formatSignedPct(pct)}
              </div>
            </button>
          );
        })}
      </div>

      {/* ---- C. selected stock header -------------------------------------- */}
      <div className="px-3 py-2 border-b border-terminal-border flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-baseline gap-2">
            <span className="font-mono font-black text-base text-white">{selectedSymbol}</span>
            <span className="text-[10px] text-terminal-muted truncate">{stock?.company_name}</span>
          </div>
          <div className="flex items-baseline gap-2 mt-0.5">
            <span className="font-mono text-lg font-bold text-white tabular-nums">
              {formatPrice(markPrice)}
            </span>
            <span
              className={`font-mono text-[11px] font-semibold tabular-nums ${
                changePct > 0.01 ? "text-terminal-bid" : changePct < -0.01 ? "text-terminal-ask" : "text-slate-400"
              }`}
            >
              {formatSignedPct(changePct)}
            </span>
            <span className="font-mono text-[10px] text-terminal-muted">
              LTP {ltp ? formatPrice(ltp) : "—"}
            </span>
          </div>
        </div>
        <div className="flex gap-1 shrink-0">
          <button
            type="button"
            onClick={() => openSheet("book")}
            className="min-h-[36px] px-2 rounded border border-terminal-border text-terminal-muted flex items-center gap-1 text-[10px]"
            aria-label="Open L2 order book"
            data-testid="mobile-open-book"
          >
            <BookOpen className="w-3.5 h-3.5" /> L2
          </button>
          <button
            type="button"
            onClick={() => openSheet("drawings")}
            className={`min-h-[36px] px-2 rounded border flex items-center gap-1 text-[10px] ${
              sheet === "drawings" || drawingPanelOpen
                ? "border-terminal-orange bg-terminal-orange/12 text-terminal-orange"
                : "border-terminal-border text-terminal-muted"
            }`}
            aria-label="Open drawing tools"
            aria-pressed={sheet === "drawings" || drawingPanelOpen}
            data-testid="mobile-open-drawings"
          >
            <PencilRuler className="w-3.5 h-3.5" />
            {drawings.summary.total > 0 ? drawings.summary.total : ""}
          </button>

          {/*
            INDICATORS.

            This used to be missing entirely: the chart's own toolbar has an Indicators button,
            but that button toggles `indicatorStore.panelOpen`, which expands the desktop
            sidebar section — a column that does not exist below `lg`. So on a phone the button
            was either absent or, when reached through the shared toolbar, flipped a flag with
            no observable effect.

            It opens the sheet below, which renders the SAME `IndicatorsPanel` against the
            SAME store. The count is the shared instance count, so it always matches what the
            chart is drawing.
          */}
          <button
            type="button"
            onClick={toggleIndicatorSheet}
            className={`min-h-[36px] px-2 rounded border flex items-center gap-1 text-[10px] ${
              indicatorSheetOpen
                ? "border-terminal-orange bg-terminal-orange/12 text-terminal-orange"
                : "border-terminal-border text-terminal-muted"
            }`}
            aria-label="Open indicators"
            aria-pressed={indicatorSheetOpen}
            aria-expanded={indicatorSheetOpen}
            data-testid="mobile-open-indicators"
          >
            <Activity className="w-3.5 h-3.5" />
            {indicatorCount > 0 ? indicatorCount : ""}
          </button>
        </div>
      </div>

      {/* ---- D. full-width chart ------------------------------------------- */}
      {/*
        The chart is the same component, at the same height, with the same store wiring.
        Nothing here reserves horizontal space for a side panel: the drawing tools and the
        order book are sheets over it, so the plotting area is the full viewport width at
        every moment, including while a drawing is being placed.
      */}
      <div className="px-0 py-1.5">
        {/*
          `paneHeight` and `mobileTouchScroll` are the only mobile differences on the chart:
          lower panes are 132 px instead of 110 px, and a vertical finger drag scrolls the
          PAGE rather than panning a price scale that is pinned anyway. Without the second one
          the panes below the fold could not be reached at all — every vertical swipe was
          swallowed by the chart. Both are opt-in props, so the desktop path is untouched.
        */}
        <MarketLineChart height={300} paneHeight={MOBILE_PANE_HEIGHT} mobileTouchScroll />
      </div>

      {/* ---- F. open positions summary ------------------------------------- */}
      <section className="px-2 pb-2" data-testid="mobile-positions">
        <div className="flex items-center justify-between px-1 pb-1">
          <h2 className="text-[10px] font-bold uppercase tracking-widest text-terminal-muted">
            Open Positions ({rows.length})
          </h2>
          <button
            type="button"
            onClick={() => setActiveTab("PORTFOLIO")}
            className="inline-flex items-center gap-1 text-[10px] font-semibold text-terminal-orange"
          >
            Account <ArrowRight className="w-3 h-3" />
          </button>
        </div>

        {rows.length === 0 ? (
          <p className="px-2 py-3 rounded border border-terminal-border bg-terminal-panel text-[11px] text-terminal-muted text-center">
            No open positions.
          </p>
        ) : (
          <ul className="space-y-1">
            {rows.map((position) => {
              const pnl = toNum(position.unrealizedPnl, 0);
              return (
                <li
                  key={position.positionId ?? `${position.side}-${position.symbol}`}
                  className="rounded border border-terminal-border bg-terminal-panel px-2 py-1.5"
                >
                  <div className="flex items-center justify-between gap-2 font-mono text-[11px]">
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`text-[9px] font-black px-1 rounded ${
                          position.side === "LONG"
                            ? "bg-emerald-500/15 text-emerald-300"
                            : "bg-rose-500/15 text-rose-300"
                        }`}
                      >
                        {position.side}
                      </span>
                      <span className="text-white font-bold truncate">{position.symbol}</span>
                      <span className="text-terminal-muted">
                        {position.side === "SHORT" ? "-" : ""}
                        {formatQty(position.quantity)}
                      </span>
                      {position.marginStatus && (
                        <span className="text-[9px] text-amber-300 truncate">{position.marginStatus}</span>
                      )}
                    </span>
                    <span
                      className={`font-bold tabular-nums shrink-0 ${
                        pnl >= 0 ? "text-emerald-300" : "text-rose-300"
                      }`}
                    >
                      {formatSignedINR(pnl)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between font-mono text-[10px] text-terminal-muted mt-0.5">
                    <span>AVG {formatPrice(position.average)}</span>
                    <span>
                      MTM{" "}
                      {position.markPrice != null ? (
                        formatPrice(position.markPrice)
                      ) : (
                        <span className="text-amber-300">NO QUOTE</span>
                      )}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <div className="flex items-center justify-between px-1 pt-1.5 font-mono text-[10px]">
          <span className="text-terminal-muted">
            Net worth <span className="text-white">{formatINR(totals.netWorth)}</span>
          </span>
          <span
            className={totals.unrealizedPnl >= 0 ? "text-emerald-300" : "text-rose-300"}
            title="Unrealised P&L across every open position at the official mark"
          >
            MTM {formatSignedINR(totals.unrealizedPnl)}
          </span>
        </div>
      </section>

      {/* ---- H. BUY / SELL, pinned above the tab bar ------------------------ */}
      {/*
        The rail states the phase once, above the buttons, and only when the buttons
        are locked: a disabled control with no explanation reads as a broken app.
        During the close-only window the message names the route that does work.
      */}
      {!entryAllowed && (
        <p
          className="px-3 pt-2 text-[10px] font-mono text-amber-300 flex items-start gap-1.5"
          data-testid="mobile-entry-locked"
        >
          <Info className="w-3 h-3 shrink-0 mt-0.5" />
          <span>
            {squareOffAllowed
              ? "Phase B settlement: new orders are closed. Close a position with Square Off in Account Summary."
              : status === "COMPLETED"
                ? "Tournament complete — trading is closed."
                : `Order entry is unavailable (${status}).`}
          </span>
        </p>
      )}
      <div
        className="sticky bottom-[calc(56px+env(safe-area-inset-bottom))] z-20 px-2 py-2 bg-terminal-bg/95 backdrop-blur border-t border-terminal-border flex gap-2"
        data-testid="mobile-trade-actions"
      >
        <button
          type="button"
          onClick={() => openTicket("BUY")}
          disabled={!entryAllowed}
          aria-disabled={!entryAllowed}
          data-testid="mobile-buy"
          className="flex-1 min-h-[48px] rounded bg-emerald-600 active:bg-emerald-500 disabled:opacity-40 text-white font-mono font-black text-sm uppercase tracking-wider flex items-center justify-center gap-1.5"
        >
          <TrendingUp className="w-4 h-4" /> Buy
        </button>
        <button
          type="button"
          onClick={() => openTicket("SELL")}
          disabled={!entryAllowed}
          aria-disabled={!entryAllowed}
          data-testid="mobile-sell"
          className="flex-1 min-h-[48px] rounded bg-terminal-orange active:bg-terminal-orangeHover disabled:opacity-40 text-black font-mono font-black text-sm uppercase tracking-wider flex items-center justify-center gap-1.5"
        >
          <TrendingDown className="w-4 h-4" /> Sell
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("PORTFOLIO")}
          className="min-h-[48px] px-3 rounded border border-terminal-border text-terminal-muted flex items-center justify-center"
          aria-label="Open account summary"
        >
          <Wallet className="w-4 h-4" />
        </button>
      </div>

      {/* ---- sheets -------------------------------------------------------- */}
      <MobileSheet
        open={sheet === "book"}
        onClose={() => setSheet(null)}
        title="L2 Order Book"
        meta={selectedSymbol}
        bodyClassName="pb-2"
        testId="mobile-book-sheet"
      >
        <OrderBookLadder />
      </MobileSheet>

      <MobileSheet
        open={sheet === "ticket"}
        onClose={() => setSheet(null)}
        title={ticketAction === "BUY" ? "Buy order" : "Sell order"}
        meta={selectedSymbol}
        testId="mobile-ticket-sheet"
      >
        <OrderTicket initialAction={ticketAction} />
      </MobileSheet>

      <MobileSheet
        open={sheet === "drawings" || drawingPanelOpen}
        onClose={() => {
          setSheet(null);
          openDrawingPanel(false);
        }}
        title="Drawing tools"
        meta={selectedSymbol}
        bodyClassName="p-0"
        testId="mobile-drawings-sheet"
      >
        <div className="h-[60dvh] flex flex-col">
          <DrawingPanel
            open
            inline
            drawings={drawings.drawings}
            selectedId={drawingSelected}
            activeTool={drawingTool}
            onPickTool={(tool) => armDrawingTool(tool)}
            onSelectDrawing={(id) => (id === drawingSelected ? selectDrawing(null) : selectDrawing(id))}
            onDeleteDrawing={(id) => drawings.remove(id)}
            onToggleVisibility={(id) => drawings.toggleVisibility(id)}
            onStyleChange={(id, patch) => drawings.setStyle(id, patch)}
            onClose={() => openDrawingPanel(false)}
          />
        </div>
      </MobileSheet>

      {/*
        INDICATORS SHEET.

        Same primitive as the book, ticket and drawings sheets, so keyboard handling, focus
        restoration, backdrop dismissal, safe-area padding and scroll locking are the ones
        already tested. The body is the scroll container (no inner scroll box), which is what
        lets a finger flick through a long catalogue without catching on a nested region.

        `h-[72dvh]` gives the catalogue room to be readable while still leaving the chart
        visible above the sheet — `dvh`, not `vh`, so the on-screen keyboard shrinks the sheet
        instead of hiding its controls behind itself. `overflow-x-hidden` is belt and braces
        against a long indicator name: every row already truncates, and horizontal scrolling
        inside a bottom sheet is a trap, not a feature.
      */}
      <MobileSheet
        open={indicatorSheetOpen}
        onClose={closeIndicatorSheet}
        title="Indicators"
        meta={selectedSymbol}
        bodyClassName="px-1 pt-1 pb-2 overflow-x-hidden"
        testId="mobile-indicators-sheet"
      >
        {/*
          THE SHEET BODY IS THE ONE SCROLL OWNER — so the panel must GROW INTO it, not be
          squeezed into a box.

          This used to be wrapped in `<div className="h-[72dvh] flex flex-col">`, and that one
          class was the entire scrolling bug:

            * `h-[72dvh]` is a FIXED height. The body's content could therefore never exceed
              its own visible height, so `overflow-y: auto` on the body had nothing to scroll;
            * the panel was a flex item inside that fixed-height column and carries
              `overflow-hidden`, which resolves its automatic minimum size to 0 (CSS Flexbox
              §4.5) — so it SHRANK to the 72dvh box and clipped the catalogue. The categories
              below the fold were not merely unscrollable, they were cut off.

          Removing the wrapper lets the catalogue grow to its natural height inside the
          scrolling body. No fixed dvh is needed: `MobileSheet` already caps the sheet at
          `92dvh` and gives the body `flex-1 min-h-0`, which is the deterministic height the
          brief asks for — header first, content in the remainder, safe area respected.
        */}
        <IndicatorsPanel variant="sheet" />
      </MobileSheet>
    </div>
  );
}
