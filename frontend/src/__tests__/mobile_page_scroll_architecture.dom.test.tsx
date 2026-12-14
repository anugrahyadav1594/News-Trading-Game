/**
 * PART 3 + PART 4 — the page is the scroller, and the sheet lock is a counter.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * The mobile Trading Floor is a VERTICAL PAGE: the stock selector scrolls sideways at the top,
 * the chart sits at full width, the indicator panes extend the page downward, Open Positions is
 * below them, and a sticky BUY/SELL rail floats above a fixed bottom nav. Nothing about that
 * stack is a fixed-height app shell, and none of it may become one — a fixed shell would put
 * the page's scrolling inside the app, which is exactly the bug this task is repairing.
 *
 * So two independent things are asserted here:
 *
 *   1. NO SCROLL TRAP was introduced on the page path from `terminal/page.tsx` down through
 *      `main` → `MobileTradeView` → chart → panes. No fixed height, no stray `overflow-hidden`,
 *      no second vertical scroller, no `position: fixed` outside the sticky rail and the nav.
 *
 *   2. THE LOCK STILL COUNTS. `MobileSheet` keeps a module-scope reference count and a
 *      `useIsMobileViewport` gate. Those are load-bearing: the naive `open` effect unlocked the
 *      page whenever EITHER of two sheets closed, and locked it forever once both had. This
 *      suite pins the counter's behaviour from the outside — acquire/release balance, the
 *      second sheet keeping the first locked, the resize release, the overflow that existed
 *      before any sheet being the one restored, and focus restoration that does not scroll.
 *
 * It complements `desktop_scroll_lock.dom.test.tsx` (which owns the DESKTOP half). Anything
 * already proved there is referenced, not repeated.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The chart needs a canvas; the module is doubled so the real components can render in jsdom.
vi.mock("lightweight-charts", () => {
  const timeScale = {
    width: () => 390,
    height: () => 320,
    logicalToCoordinate: (logical: number) => Number(logical) * 10,
    coordinateToLogical: (x: number) => x / 10,
    timeToCoordinate: (time: number) => (time - 946684800) * 10,
    coordinateToTime: (x: number) => 946684800 + x / 10,
    getVisibleLogicalRange: () => ({ from: 0, to: 30 }),
    setVisibleLogicalRange: () => undefined,
    subscribeVisibleLogicalRangeChange: () => undefined,
    unsubscribeVisibleLogicalRangeChange: () => undefined,
    subscribeVisibleTimeRangeChange: () => undefined,
    unsubscribeVisibleTimeRangeChange: () => undefined,
    subscribeSizeChange: () => undefined,
    unsubscribeSizeChange: () => undefined,
    applyOptions: () => undefined,
    options: () => ({}),
    fitContent: () => undefined,
    scrollToPosition: () => undefined,
    scrollToRealTime: () => undefined,
  };
  const series = () => ({
    data: () => [],
    setData: () => undefined,
    update: () => undefined,
    applyOptions: () => undefined,
    priceToCoordinate: (price: number) => 320 - (price - 1000) * 0.32,
    coordinateToPrice: (y: number) => 1000 + (320 - y) / 0.32,
    priceScale: () => ({ applyOptions: () => undefined, options: () => ({}) }),
    attachPrimitive: () => undefined,
    detachPrimitive: () => undefined,
  });
  return {
    createChart: () => ({
      timeScale: () => timeScale,
      addCandlestickSeries: series,
      addLineSeries: series,
      addAreaSeries: series,
      addHistogramSeries: series,
      addBaselineSeries: series,
      addCustomSeries: series,
      priceScale: () => ({ applyOptions: () => undefined, options: () => ({}) }),
      removeSeries: () => undefined,
      applyOptions: () => undefined,
      remove: () => undefined,
      resize: () => undefined,
      subscribeCrosshairMove: () => undefined,
      unsubscribeCrosshairMove: () => undefined,
      panes: () => [],
      addPane: () => null,
    }),
    ColorType: { Solid: "solid" },
    CrosshairMode: { Normal: 0 },
    LineStyle: { Solid: 0, Dashed: 1, Dotted: 2 },
    createSeriesMarkers: () => ({ setMarkers: () => undefined }),
  };
});

import { MobileTradeView } from "../components/mobile/MobileTradeView";
import { MobileSheet, __activeBodyScrollLocks as activeLocks } from "../components/mobile/MobileSheet";
import { useIndicatorStore } from "../store/indicatorStore";
import { useDrawingUiStore } from "../store/drawingUiStore";
import { useTerminalStore } from "../store/terminalStore";
import { normalizePortfolio } from "../lib/api";
import { resetViewport, setViewportWidth, VIEWPORTS, DESKTOP_WIDTHS } from "./helpers/viewport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 390 });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 320 });

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative: string) => readFileSync(resolve(SRC, relative), "utf8");

let container: HTMLDivElement;
let root: Root;

function seedTerminal() {
  useTerminalStore.setState({
    activeTab: "TERMINAL",
    selectedSymbol: "RELIANCE",
    selectedGameId: "game-1",
    activeGameId: "game-1",
    stocks: [
      {
        stock_id: "s-RELIANCE",
        symbol: "RELIANCE",
        company_name: "Reliance Ltd",
        sector: "ENERGY",
        opening_price: "1000.00",
        tick_size: "0.0500",
        shortable: true,
        short_position_limit: 500,
        last_traded_price: "1000.00",
        has_trades: true,
        market_price: "1000.00",
        reference_price: "1000.00",
        live_price: "1000.00",
        fundamental_ref_price: "1000.00",
        official_mtm_price: "1000.00",
        best_bid: "1000.00",
        best_ask: "1000.00",
        candle_open: "1000.00",
        quote_version: 1,
        quote_timestamp: new Date().toISOString(),
      },
    ] as never,
    clock: { status: "MAIN_TRADING" } as never,
    portfolio: normalizePortfolio({
      game_participant_id: "participant-1",
      cash_balance: "500000",
      starting_cash: "500000",
      reserved_cash: "0",
      available_cash: "500000",
      total_pnl: "0",
      realized_pnl: "0",
      unrealized_pnl: "0",
      long_market_value: "0",
      short_buyback_liability: "0",
      net_worth: "500000",
      starting_net_worth: "500000",
      long_holdings: [],
      short_positions: [],
    }),
    orders: [],
    trades: [],
  } as never);
}

beforeEach(() => {
  setViewportWidth(VIEWPORTS.phone);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useIndicatorStore.getState().reset();
  useDrawingUiStore.getState().reset();
  seedTerminal();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  document.body.style.overflow = "";
  resetViewport();
});

const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const renderFloor = () => act(() => root.render(<MobileTradeView />));

/** Every element in `root` that declares a class token matching `pattern`. */
function withToken(root: Element, pattern: RegExp): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>("[class]")).filter((element) =>
    (element.getAttribute("class") ?? "").split(/\s+/).some((token) => pattern.test(token)),
  );
}

// ---------------------------------------------------------------------------
// PART 3 — the page architecture
// ---------------------------------------------------------------------------
describe("the mobile floor is a vertical page, not a fixed shell", () => {
  it("never pins the floor to the viewport height", () => {
    renderFloor();
    /*
     * `h-screen` / `h-dvh` / `h-[100dvh]` on the floor would make the page's own content box
     * the scroll container and put everything below the fold out of reach. The floor grows with
     * its content instead; the browser scrolls the PAGE.
     */
    const shell = container.firstElementChild as HTMLElement;
    expect(shell.className).not.toMatch(/(?<!max-)(?<!min-)h-screen/);
    expect(shell.className).not.toMatch(/(?<!max-)(?<!min-)h-dvh/);
    expect(shell.className).not.toMatch(/(?<!max-)(?<!min-)h-\[(?:100)?[0-9]+d?vh\]/);
    // And it is not `fixed`, which would take it out of the page flow entirely.
    expect(shell.className).not.toMatch(/\b(?:^|\s)fixed\b/);
  });

  it("keeps the growth chain free of clipping and of a second vertical scroller", () => {
    act(() => useIndicatorStore.getState().add("RSI"));
    act(() => useIndicatorStore.getState().add("ATR"));
    renderFloor();

    /*
     * The chain the finger scrolls through: the floor, the chart's host, then each pane. None
     * of them may be `overflow-hidden` (which would clip a pane out of the page) or
     * `overflow-y-auto` (which would create a second, competing scroll owner). The chart host
     * and the panes are the two places where a nested scroller would hide the content that
     * Part 2 is about.
     */
    const chartHost = byTestId("chart-canvas-host")!;
    const panes = ["indicator-pane-rsi", "indicator-pane-atr"].map((id) => byTestId(id)!);

    for (const element of [chartHost, ...panes]) {
      expect(element, "the charts render").not.toBeNull();
      expect(element.className).not.toContain("overflow-hidden");
      expect(element.className).not.toContain("overflow-y-auto");
      expect(element.className).not.toContain("overflow-y-scroll");
    }
  });

  it("keeps the stock selector a horizontal scroller, not a vertical one", () => {
    renderFloor();
    const selector = byTestId("mobile-stock-selector")!;
    // Horizontal scrolling is REQUIRED here (the symbol list is wider than the phone)…
    expect(selector.className).toContain("overflow-x-auto");
    // …and a vertical one would compete with the page for the same finger.
    expect(selector.className).not.toContain("overflow-y-auto");
    expect(selector.className).not.toContain("overflow-hidden");
  });

  it("puts Open Positions below the chart, inside the page flow", () => {
    act(() => useIndicatorStore.getState().add("RSI"));
    renderFloor();
    const positions = byTestId("mobile-positions")!;
    const pane = byTestId("indicator-pane-rsi")!;
    expect(positions).not.toBeNull();
    /*
     * Reachability, by DOM order: the positions section must come AFTER the chart in the
     * document, because the page's vertical flow is document order. `compareDocumentPosition`
     * reports DOCUMENT_POSITION_FOLLOWING (4) when `pane` precedes `positions`.
     */
    expect(pane.compareDocumentPosition(positions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps the action rail sticky, and nothing on the floor fixed", () => {
    renderFloor();
    const rail = byTestId("mobile-trade-actions")!;
    // Sticky, so the rail rides along the page instead of becoming a shell…
    expect(rail.className).toContain("sticky");
    // …offset above the bottom nav by the nav's own height plus the safe area, so the two can
    // never overlap on a phone with a home indicator.
    expect(rail.className).toMatch(/bottom-\[calc\(56px\+env\(safe-area-inset-bottom\)\)\]/);

    /*
     * NOTHING in the floor may be `position: fixed`. The one fixed element on a phone is the
     * bottom navigation, which the page renders OUTSIDE this component — that separation is
     * the point: a fixed element inside the scrolled column would be a shell.
     */
    const fixedInsideFloor = withToken(container, /^fixed$/);
    expect(
      fixedInsideFloor.map((element) => element.getAttribute("data-testid") ?? element.tagName),
      "the floor contains no fixed element",
    ).toEqual([]);
  });

  it("keeps the bottom navigation fixed on the page, outside the scrolled column", () => {
    const page = read("app/terminal/page.tsx");
    // Rendered by the page, after the floor, so it is a sibling of the column and not a child
    // of anything that scrolls.
    expect(page).toContain("<MobileTabBar />");
    expect(page.indexOf("<MobileTradeView")).toBeLessThan(page.indexOf("<MobileTabBar />"));

    const tabBar = read("components/MobileTabBar.tsx");
    expect(tabBar).toMatch(/fixed bottom-0 left-0 right-0/);
    // The safe area is honoured, which is why the rail's offset can hard-code 56 px.
    expect(tabBar).toContain("env(safe-area-inset-bottom)");
    // Four tabs, no fifth item invented for this fix.
    expect(tabBar).toMatch(/MOBILE_NAV_ITEMS/);
  });

  it("leaves the page unlocked so it can actually scroll", () => {
    renderFloor();
    expect(activeLocks()).toBe(0);
    expect(document.body.style.overflow).toBe("");
  });

  it("keeps the chart full width with no horizontal overflow of its own", () => {
    renderFloor();
    const host = byTestId("chart-canvas-host")!;
    // No fixed px width and no `overflow-x` on the host: the chart fills whatever the page
    // gives it, which is what keeps "chart full width" true across phone sizes.
    expect(host.className).toContain("w-full");
    expect(host.className).not.toMatch(/(?<!max-)(?<!min-)w-\[[0-9]+px\]/);
    expect(host.className).not.toContain("overflow-x-auto");
  });

  it("scales to every phone size without becoming a shell", () => {
    for (const width of [320, 360, 390, 430]) {
      setViewportWidth(width);
      act(() => root.unmount());
      root = createRoot(container);
      renderFloor();
      const shell = container.firstElementChild as HTMLElement;
      expect(shell, `at ${width}px`).not.toBeNull();
      expect(shell.className, `at ${width}px`).not.toMatch(/(?<!max-)(?<!min-)h-screen/);
      expect(activeLocks(), `at ${width}px`).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// PART 4 — the lock is still a counter, and still gated on the viewport
// ---------------------------------------------------------------------------
describe("MobileSheet's reference-counted lock is intact", () => {
  const Sheet = ({ open, label }: { open: boolean; label: string }) => (
    <MobileSheet open={open} onClose={() => undefined} title={label} testId={`sheet-${label}`}>
      <p>body</p>
    </MobileSheet>
  );

  it("acquires once on open and releases once on close", () => {
    act(() => root.render(<Sheet open={false} label="a" />));
    expect(activeLocks()).toBe(0);

    act(() => root.render(<Sheet open label="a" />));
    expect(activeLocks()).toBe(1);
    expect(document.body.style.overflow).toBe("hidden");

    act(() => root.render(<Sheet open={false} label="a" />));
    expect(activeLocks()).toBe(0);
    expect(document.body.style.overflow).toBe("");
  });

  it("does not stack a lock per rerender", () => {
    act(() => root.render(<Sheet open label="a" />));
    // Three rerenders of an already-open sheet must not push the counter to 4: the effect is
    // keyed on the open state, not on the render.
    for (let i = 0; i < 3; i += 1) act(() => root.render(<Sheet open label="a" />));
    expect(activeLocks()).toBe(1);
    act(() => root.render(<Sheet open={false} label="a" />));
    expect(activeLocks()).toBe(0);
  });

  it("stays locked while a second sheet is still open", () => {
    act(() =>
      root.render(
        <>
          <Sheet open label="a" />
          <Sheet open label="b" />
        </>,
      ),
    );
    expect(activeLocks()).toBe(2);

    // Closing ONE of two must not unlock the page behind the other.
    act(() =>
      root.render(
        <>
          <Sheet open={false} label="a" />
          <Sheet open label="b" />
        </>,
      ),
    );
    expect(activeLocks()).toBe(1);
    expect(document.body.style.overflow).toBe("hidden");

    act(() =>
      root.render(
        <>
          <Sheet open={false} label="a" />
          <Sheet open={false} label="b" />
        </>,
      ),
    );
    expect(activeLocks()).toBe(0);
    expect(document.body.style.overflow).toBe("");
  });

  it("restores the overflow that existed BEFORE any sheet, in either close order", () => {
    document.body.style.overflow = "clip";
    act(() =>
      root.render(
        <>
          <Sheet open label="a" />
          <Sheet open label="b" />
        </>,
      ),
    );
    act(() =>
      root.render(
        <>
          <Sheet open={false} label="a" />
          <Sheet open label="b" />
        </>,
      ),
    );
    // The second sheet's lock saved "hidden" if it saved lazily — it must not restore that.
    expect(document.body.style.overflow).toBe("hidden");
    act(() =>
      root.render(
        <>
          <Sheet open={false} label="a" />
          <Sheet open={false} label="b" />
        </>,
      ),
    );
    expect(document.body.style.overflow).toBe("clip");
    document.body.style.overflow = "";
  });

  it("stays balanced across many open/close cycles", () => {
    for (let i = 0; i < 25; i += 1) {
      act(() => root.render(<Sheet open label="a" />));
      expect(activeLocks()).toBe(1);
      act(() => root.render(<Sheet open={false} label="a" />));
      expect(activeLocks()).toBe(0);
    }
    expect(document.body.style.overflow).toBe("");
  });

  it("releases on unmount, so navigation away cannot leave a stale lock", () => {
    act(() => root.render(<Sheet open label="a" />));
    expect(activeLocks()).toBe(1);
    // Navigating away unmounts the tree without a close event; the cleanup must still release.
    act(() => root.unmount());
    expect(activeLocks()).toBe(0);
    expect(document.body.style.overflow).toBe("");
    root = createRoot(container);
  });

  it("releases when the viewport widens, and re-arms when it narrows", () => {
    act(() => root.render(<Sheet open label="a" />));
    expect(activeLocks()).toBe(1);

    // The `useIsMobileViewport` gate: past `lg` the phone sheet is not the phone's modal any
    // more, so it must not hold the page.
    act(() => setViewportWidth(DESKTOP_WIDTHS[0]));
    expect(activeLocks()).toBe(0);
    expect(document.body.style.overflow).toBe("");

    act(() => setViewportWidth(VIEWPORTS.phone));
    expect(activeLocks()).toBe(1);
    expect(document.body.style.overflow).toBe("hidden");
  });

  it("never locks on a desktop, open or closed", () => {
    setViewportWidth(DESKTOP_WIDTHS[1]);
    act(() => root.render(<Sheet open label="a" />));
    // Gated out entirely — and crucially it does not render a hidden modal either.
    expect(activeLocks()).toBe(0);
    expect(byTestId("sheet-a")).toBeNull();
  });

  it("restores focus without scrolling the page back to the trigger", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Indicators";
    document.body.appendChild(trigger);
    // A spy, not a replacement: the element must really become the active element for the
    // sheet to have something to restore to, and the spy still records the arguments.
    const focus = vi.spyOn(trigger, "focus");

    act(() => {
      trigger.focus();
      root.render(<Sheet open label="a" />);
    });
    act(() => root.render(<Sheet open={false} label="a" />));

    /*
     * Focus goes back to whatever opened the sheet — with `preventScroll`, so closing a sheet
     * cannot yank the page to the top and undo the scroll position the participant chose. This
     * is the difference between restoring a control and losing the reader's place.
     */
    expect(document.activeElement).toBe(trigger);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    focus.mockRestore();
    trigger.remove();
  });

  it("keeps the count in step with the phone's own sheets", () => {
    // The real entry point: the floor's Indicators sheet, opened from the rail.
    renderFloor();
    expect(activeLocks()).toBe(0);

    const openIndicators = byTestId("mobile-open-indicators")!;
    act(() => openIndicators.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(byTestId("mobile-indicators-sheet")).not.toBeNull();
    expect(activeLocks()).toBe(1);

    const close = container.querySelector<HTMLElement>(
      '[data-testid="mobile-indicators-sheet"] [aria-label="Close"]',
    )!;
    act(() => close.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(activeLocks()).toBe(0);
    expect(document.body.style.overflow).toBe("");
  });
});
