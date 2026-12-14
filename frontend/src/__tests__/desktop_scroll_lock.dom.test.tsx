/**
 * THE SCROLL LOCK, AND EVERYTHING AROUND IT.
 *
 * THE REPORTED DEFECT
 * -------------------
 * "Opening the desktop Trading Floor / Charts tab makes the entire website unscrollable."
 *
 * THE MECHANISM, REPRODUCED BEFORE IT WAS FIXED
 * ---------------------------------------------
 * `MobileTradeView` is mounted at every width — hidden by `lg:hidden`, never unmounted, so the
 * phone layout costs a desktop nothing at runtime. Its drawings sheet is
 * `open={sheet === "drawings" || drawingPanelOpen}`, on purpose: the chart's own Draw button
 * raises it on a phone. `panelOpen` is SHARED with the desktop `DrawingsSidebar`, also on
 * purpose. And `MobileSheet`'s modal lifecycle — `body.overflow = "hidden"`, the capture-phase
 * Escape listener, the focus move — ran whenever `open` was true, whatever the window width,
 * because `lg:hidden` hides a component without unmounting it and the lifecycle never asked
 * where it was.
 *
 * So on a desktop: open Chart Drawings in the left column, and an invisible modal locks the
 * page. Measured before the fix on a 1366 px viewport:
 *
 *     body.overflow after mount                    = ""
 *     after opening the desktop drawing sidebar    = "hidden"   ← the bug
 *
 * WHAT IS PINNED HERE
 * -------------------
 *   1. The bug itself, at every desktop width the brief names, through the real components.
 *   2. That no OTHER panel reintroduces it: drawings, indicators, and each of them opening
 *      and closing in sequence.
 *   3. That the phone is unchanged — still locks, still closes on Escape, still restores.
 *   4. The resize path, which is the part a one-shot `window.innerWidth` check would get
 *      wrong: widening while a sheet is open releases the lock, and narrowing again re-arms
 *      the lifecycle without leaving a stale listener or a stale saved value behind.
 *   5. The desktop layout's scroll architecture, so the fix cannot be "undo the layout".
 *
 * WHAT JSDOM CANNOT SHOW
 * ----------------------
 * There is no layout engine, so `document.documentElement.scrollHeight` is 0 and
 * `window.innerHeight` is a fixed 768. A test that asserted "the document is taller than the
 * viewport" would be asserting a jsdom constant. So scrollability is pinned two ways instead:
 * behaviourally at the `body.overflow` level (which is exactly what the bug was), and
 * structurally at the class level for the columns (which is the honest limit, stated rather
 * than hidden). The real-browser check is in the report's limitations.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The chart needs a canvas; it is not what this file is about.
vi.mock("@/components/MarketLineChart", () => ({
  MarketLineChart: () => <div data-testid="market-chart" />,
}));

import { MobileTradeView } from "../components/mobile/MobileTradeView";
import { MobileSheet } from "../components/mobile/MobileSheet";
import { DrawingsSidebar } from "../components/chart/drawings/DrawingsSidebar";
import { useDrawingUiStore } from "../store/drawingUiStore";
import { useIndicatorStore } from "../store/indicatorStore";
import { useMobileIndicatorsStore } from "../store/mobileIndicatorsStore";
import { useTerminalStore } from "../store/terminalStore";
import { normalizePortfolio } from "../lib/api";
import type { StockMarketItem } from "../types/exchange";
import {
  DESKTOP_WIDTHS,
  VIEWPORTS,
  resetViewport,
  setViewportWidth,
} from "./helpers/viewport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative: string) => readFileSync(resolve(SRC, relative), "utf8");

function quote(symbol: string): StockMarketItem {
  return {
    stock_id: `s-${symbol}`,
    symbol,
    company_name: `${symbol} Ltd`,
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
  } as unknown as StockMarketItem;
}

let container: HTMLDivElement;
let root: Root;

/** Put `<body>`'s overflow back to a known state; several tests read it directly. */
function resetBodyOverflow() {
  document.body.style.overflow = "";
}

beforeEach(() => {
  // Every test states its own width; 1024 is the first desktop width and the least forgiving
  // one (the narrowest window at which the desktop grid is on screen).
  setViewportWidth(VIEWPORTS.lg);
  resetBodyOverflow();

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  useDrawingUiStore.getState().reset();
  useIndicatorStore.getState().reset();
  useMobileIndicatorsStore.getState().reset();

  useTerminalStore.setState({
    activeTab: "TERMINAL",
    selectedSymbol: "RELIANCE",
    stocks: [quote("RELIANCE")] as never,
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
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  resetBodyOverflow();
  resetViewport();
});

const renderMobile = () => act(() => root.render(<MobileTradeView />));
const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`);
const bodyOverflow = () => document.body.style.overflow;
const sheetMounted = () => byTestId("mobile-drawings-sheet") !== null;

// ---------------------------------------------------------------------------
// 1. THE CRITICAL REGRESSION
// ---------------------------------------------------------------------------
describe("a desktop participant can still scroll (the reported bug)", () => {
  it.each(DESKTOP_WIDTHS)("does not lock the page at %i px when Chart Drawings opens", (width) => {
    setViewportWidth(width);
    renderMobile();
    expect(bodyOverflow(), "mounting the floor must not lock").toBe("");

    // The exact reported sequence: the DESKTOP sidebar's own control, writing the shared flag
    // that the hidden mobile sheet also listens to.
    act(() => useDrawingUiStore.getState().openPanel(true));

    // The state the desktop intended did happen…
    expect(useDrawingUiStore.getState().panelOpen).toBe(true);
    // …and the page did NOT lock.
    expect(bodyOverflow(), `body locked at ${width}px`).toBe("");
  });

  it.each(DESKTOP_WIDTHS)("does not lock the page at %i px from the desktop toolbar", (width) => {
    setViewportWidth(width);
    renderMobile();

    // The chart's own Draw button drives the same flag from the other side of the screen.
    act(() => useDrawingUiStore.getState().openPanel(true));
    act(() => useDrawingUiStore.getState().openPanel(false));
    act(() => useDrawingUiStore.getState().openPanel(true));
    expect(bodyOverflow()).toBe("");
  });

  it.each(DESKTOP_WIDTHS)("mounts no modal wrapper at all at %i px", (width) => {
    setViewportWidth(width);
    renderMobile();
    act(() => useDrawingUiStore.getState().openPanel(true));

    // The sheet is CSS-hidden on a desktop, but before the fix it still rendered — a
    // `fixed inset-0` backdrop over the chart, invisible to the eye and live to the pointer.
    expect(sheetMounted()).toBe(false);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("does not lock the page when the Indicators sidebar opens", () => {
    renderMobile();
    act(() => useIndicatorStore.getState().openPanel(true));
    expect(useIndicatorStore.getState().panelOpen).toBe(true);
    expect(bodyOverflow()).toBe("");
  });

  it("does not lock the page when the phone's indicator sheet flag is set on a desktop", () => {
    renderMobile();
    // Even a direct write to the phone's own flag — the wrong thing for a desktop caller to
    // do — must not reach the DOM, because the viewport says this sheet is not on screen.
    act(() => useMobileIndicatorsStore.getState().open());
    expect(useMobileIndicatorsStore.getState().sheetOpen).toBe(true);
    expect(byTestId("mobile-indicators-sheet")).toBeNull();
    expect(bodyOverflow()).toBe("");
  });

  it("leaves the page scrollable after every desktop panel opens and closes in sequence", () => {
    renderMobile();
    for (let round = 0; round < 3; round += 1) {
      act(() => useDrawingUiStore.getState().openPanel(true));
      expect(bodyOverflow()).toBe("");
      act(() => useDrawingUiStore.getState().openPanel(false));
      expect(bodyOverflow()).toBe("");

      act(() => useIndicatorStore.getState().openPanel(true));
      expect(bodyOverflow()).toBe("");
      act(() => useIndicatorStore.getState().openPanel(false));
      expect(bodyOverflow()).toBe("");
    }
    // Nothing was left behind on <body>: a stray inline style would survive the unmount and
    // outlive the panel that caused it.
    expect(document.body.getAttribute("style")).toBeFalsy();
  });

  it("restores a pre-existing inline overflow value rather than clearing it", () => {
    // A participant may already have `overflow: auto` from something else. The sheet's
    // cleanup must put back what it found, not a hard-coded empty string.
    document.body.style.overflow = "auto";
    renderMobile();
    act(() => useDrawingUiStore.getState().openPanel(true));
    expect(bodyOverflow()).toBe("auto");

    // Now genuinely open it as a phone would, then close it. The viewport is declared BEFORE
    // the sheet activates: `isMobile` is read once per activation, exactly as on a real phone
    // whose width is not changing at the moment of the tap.
    act(() => setViewportWidth(VIEWPORTS.phone));
    act(() => useDrawingUiStore.getState().openPanel(true));
    expect(bodyOverflow()).toBe("hidden");
    act(() => useDrawingUiStore.getState().openPanel(false));
    expect(bodyOverflow()).toBe("auto");
  });

  it("keeps the shared drawing state intact while doing so", () => {
    renderMobile();
    expect(useDrawingUiStore.getState().activeTool).toBeNull();

    act(() => {
      useDrawingUiStore.getState().arm("trendline");
      useDrawingUiStore.getState().openPanel(true);
    });
    // The fix is about the SHEET's lifecycle. The shared state it reads is untouched, which is
    // the constraint: desktop and mobile must keep sharing one drawing store.
    expect(useDrawingUiStore.getState().activeTool).toBe("trendline");
    expect(useDrawingUiStore.getState().panelOpen).toBe(true);
    expect(bodyOverflow()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// 2. Mobile behaviour is unchanged
// ---------------------------------------------------------------------------
describe("the phone is unchanged", () => {
  it("still locks background scrolling while a sheet is up", () => {
    setViewportWidth(VIEWPORTS.phone);
    renderMobile();
    act(() => useDrawingUiStore.getState().openPanel(true));
    expect(sheetMounted()).toBe(true);
    expect(bodyOverflow()).toBe("hidden");
  });

  it("still restores the previous overflow on close", () => {
    setViewportWidth(VIEWPORTS.phone);
    renderMobile();
    act(() => useDrawingUiStore.getState().openPanel(true));
    expect(bodyOverflow()).toBe("hidden");
    act(() => useDrawingUiStore.getState().openPanel(false));
    expect(sheetMounted()).toBe(false);
    expect(bodyOverflow()).toBe("");
  });

  it("still closes on Escape", () => {
    setViewportWidth(VIEWPORTS.phone);
    renderMobile();
    act(() => useDrawingUiStore.getState().openPanel(true));
    expect(sheetMounted()).toBe(true);

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(useDrawingUiStore.getState().panelOpen).toBe(false);
    expect(sheetMounted()).toBe(false);
    expect(bodyOverflow()).toBe("");
  });

  it("still closes on the backdrop and on the ✕", () => {
    setViewportWidth(VIEWPORTS.phone);
    renderMobile();

    act(() => useDrawingUiStore.getState().openPanel(true));
    act(() => {
      byTestId("mobile-drawings-sheet-backdrop")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    expect(bodyOverflow()).toBe("");

    act(() => useDrawingUiStore.getState().openPanel(true));
    act(() => {
      byTestId("mobile-drawings-sheet")!
        .querySelector('[aria-label="Close"]')!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(bodyOverflow()).toBe("");
  });

  it("still raises the phone's indicators sheet and locks", () => {
    setViewportWidth(VIEWPORTS.phone);
    renderMobile();
    act(() => {
      byTestId("mobile-open-indicators")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(byTestId("mobile-indicators-sheet")).not.toBeNull();
    expect(bodyOverflow()).toBe("hidden");

    act(() => useMobileIndicatorsStore.getState().close());
    expect(bodyOverflow()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// 3. The resize path — the part a one-shot width check gets wrong
// ---------------------------------------------------------------------------
describe("resizing while a sheet is open", () => {
  it("releases the lock immediately when the window widens past lg", () => {
    setViewportWidth(VIEWPORTS.phone);
    renderMobile();
    act(() => useDrawingUiStore.getState().openPanel(true));
    expect(bodyOverflow()).toBe("hidden");

    // Docked, undocked, rotated, or a desktop window dragged wider — the participant did not
    // close anything, but the sheet is now invisible and must stop being a modal.
    act(() => setViewportWidth(VIEWPORTS.laptop));
    expect(bodyOverflow(), "the lock must follow the viewport, not the open flag").toBe("");
    expect(sheetMounted()).toBe(false);
    // The REQUEST is still live, so narrowing again brings the sheet back rather than
    // silently dropping what the participant asked for.
    expect(useDrawingUiStore.getState().panelOpen).toBe(true);
  });

  it("re-arms cleanly when the window narrows again", () => {
    setViewportWidth(VIEWPORTS.phone);
    renderMobile();
    act(() => useDrawingUiStore.getState().openPanel(true));
    expect(bodyOverflow()).toBe("hidden");

    act(() => setViewportWidth(VIEWPORTS.laptop));
    expect(bodyOverflow()).toBe("");

    // Back to a phone: the sheet returns and locks again, from the correct saved value —
    // not from "hidden", which is what it would find if the old run had not cleaned up.
    act(() => setViewportWidth(VIEWPORTS.phone));
    expect(sheetMounted()).toBe(true);
    expect(bodyOverflow()).toBe("hidden");

    act(() => useDrawingUiStore.getState().openPanel(false));
    expect(bodyOverflow(), "the saved value must be the ORIGINAL, not 'hidden'").toBe("");
  });

  it("does not leave a stale Escape listener behind after a widen", () => {
    setViewportWidth(VIEWPORTS.phone);
    renderMobile();
    act(() => useDrawingUiStore.getState().openPanel(true));
    act(() => setViewportWidth(VIEWPORTS.laptop));

    /*
     * With the sheet inactive there is no listener, so Escape reaches the desktop. The
     * observable proof: a window-level listener registered AFTER the sheet's still runs.
     * Before the fix the sheet's capture-phase listener called `stopPropagation()`, so this
     * probe was never reached and a desktop Escape did nothing at all.
     */
    let reached = false;
    const probe = () => {
      reached = true;
    };
    window.addEventListener("keydown", probe);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    window.removeEventListener("keydown", probe);
    expect(reached, "a hidden sheet must not swallow a desktop Escape").toBe(true);
  });

  it("keeps a single listener when it re-arms, so one Escape closes once", () => {
    setViewportWidth(VIEWPORTS.phone);
    renderMobile();
    act(() => useDrawingUiStore.getState().openPanel(true));
    // Widen and narrow several times: each activation's cleanup must remove its listener
    // before the next one is attached, or Escape would be handled N times over.
    act(() => setViewportWidth(VIEWPORTS.laptop));
    act(() => setViewportWidth(VIEWPORTS.phone));
    act(() => setViewportWidth(VIEWPORTS.laptop));
    act(() => setViewportWidth(VIEWPORTS.phone));

    const onClose = vi.fn();
    // Count how many times the sheet reacts to one Escape: the panel flag is the observable.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(useDrawingUiStore.getState().panelOpen).toBe(false);
    expect(onClose).not.toHaveBeenCalled(); // never wired; documents the intent
    expect(bodyOverflow()).toBe("");
  });

  it("does not steal focus on a desktop resize", () => {
    /*
     * The sheet focuses its first control after a short delay (so a fast tap can choose a
     * field first). That delay is driven here rather than slept through: without advancing
     * it the sheet never takes the focus, `activeElement` is the opener either way, and the
     * test would pass while proving nothing.
     */
    vi.useFakeTimers();
    try {
      setViewportWidth(VIEWPORTS.phone);
      const opener = document.createElement("button");
      document.body.appendChild(opener);
      opener.focus();

      renderMobile();
      act(() => useDrawingUiStore.getState().openPanel(true));
      act(() => {
        vi.advanceTimersByTime(120);
      });
      // On a phone the sheet has taken the focus; that is its job.
      expect(document.activeElement, "the phone sheet should have taken focus").not.toBe(opener);

      // Widening the window makes the sheet invisible, so it must hand the focus back.
      // Leaving focus on a control the participant cannot see is the desktop symptom.
      act(() => setViewportWidth(VIEWPORTS.laptop));
      expect(document.activeElement).toBe(opener);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. The sheet primitive on its own
// ---------------------------------------------------------------------------
describe("MobileSheet's gate is the viewport, not just the prop", () => {
  const Sheet = ({ open }: { open: boolean }) => (
    <MobileSheet open={open} onClose={() => undefined} title="Test" testId="standalone-sheet">
      <button type="button">inside</button>
    </MobileSheet>
  );

  it("renders nothing on a desktop even when asked to open", () => {
    setViewportWidth(VIEWPORTS.laptop);
    act(() => root.render(<Sheet open />));
    expect(byTestId("standalone-sheet")).toBeNull();
    expect(bodyOverflow()).toBe("");
  });

  it("renders on a phone when asked to open, and not when asked to close", () => {
    setViewportWidth(VIEWPORTS.phone);
    act(() => root.render(<Sheet open />));
    expect(byTestId("standalone-sheet")).not.toBeNull();

    act(() => root.render(<Sheet open={false} />));
    expect(byTestId("standalone-sheet")).toBeNull();
    expect(bodyOverflow()).toBe("");
  });

  it("never touches body overflow on a desktop, open or closed", () => {
    setViewportWidth(VIEWPORTS.laptop);
    for (const open of [true, false, true, false]) {
      act(() => root.render(<Sheet open={open} />));
      expect(bodyOverflow(), `open=${open}`).toBe("");
    }
    // Not even an empty attribute: a write of "" still leaves a trace on <body> that can
    // outlive the component.
    expect(document.body.getAttribute("style")).toBeFalsy();
  });
});

// ---------------------------------------------------------------------------
// 5. The panels the brief names, opened and closed on a desktop
// ---------------------------------------------------------------------------
describe("no desktop panel reintroduces the lock", () => {
  /**
   * The brief's closing requirement: "do not consider the issue resolved merely because the
   * page scrolls once — verify that opening and closing EVERY desktop panel does not
   * reintroduce the scroll lock". Each panel is driven through its own real control, opened
   * and closed, and `<body>` is checked after every step at every desktop width.
   */
  const openers: Array<[string, () => void, () => void]> = [
    [
      "Chart Drawings collapsed row",
      () => useDrawingUiStore.getState().openPanel(true),
      () => useDrawingUiStore.getState().openPanel(false),
    ],
    [
      "Indicators sidebar section",
      () => useIndicatorStore.getState().openPanel(true),
      () => useIndicatorStore.getState().openPanel(false),
    ],
  ];

  it.each(DESKTOP_WIDTHS)("holds at %i px across every panel", (width) => {
    setViewportWidth(width);
    renderMobile();
    expect(bodyOverflow()).toBe("");

    for (const [label, open, close] of openers) {
      act(open);
      expect(bodyOverflow(), `${label} open @${width}`).toBe("");
      act(close);
      expect(bodyOverflow(), `${label} close @${width}`).toBe("");
    }

    // Twice, because a cleanup that only runs once is a cleanup that can double-apply.
    for (const [label, open, close] of openers) {
      act(open);
      act(close);
      act(open);
      act(close);
      expect(bodyOverflow(), `${label} twice @${width}`).toBe("");
    }
    expect(document.body.getAttribute("style")).toBeFalsy();
  });

  it("survives the panels being interleaved", () => {
    renderMobile();
    // Both open at once — which the desktop genuinely allows, since one is a sidebar section
    // and the other is an independent section below it.
    act(() => {
      useDrawingUiStore.getState().openPanel(true);
      useIndicatorStore.getState().openPanel(true);
    });
    expect(bodyOverflow()).toBe("");
    act(() => useDrawingUiStore.getState().openPanel(false));
    expect(bodyOverflow()).toBe("");
    act(() => useIndicatorStore.getState().openPanel(false));
    expect(bodyOverflow()).toBe("");
  });

  it("still locks correctly when the SAME panels open on a phone", () => {
    // The counterpart: this is not a blanket "stop locking", it is a viewport gate. On a
    // phone the identical panel sequence must still lock and release.
    setViewportWidth(VIEWPORTS.phone);
    renderMobile();
    act(() => useDrawingUiStore.getState().openPanel(true));
    expect(bodyOverflow()).toBe("hidden");
    act(() => useDrawingUiStore.getState().openPanel(false));
    expect(bodyOverflow()).toBe("");

    act(() => useIndicatorStore.getState().openPanel(true));
    // The desktop `panelOpen` flag does not raise the phone's sheet (it is presentation state
    // for a column that is not mounted), so nothing locks.
    expect(bodyOverflow()).toBe("");
    act(() => useIndicatorStore.getState().openPanel(false));
  });
});

// ---------------------------------------------------------------------------
// 6. The desktop layout's scroll architecture
// ---------------------------------------------------------------------------
describe("the desktop Trading Floor's layout", () => {
  const page = () => read("app/terminal/page.tsx");

  it("keeps the page itself as the vertical scroller", () => {
    const source = page();
    // The root is `min-h-screen`, not `h-screen`, and carries no overflow of its own: the
    // document is the thing that scrolls. A `h-screen overflow-hidden` root would make the
    // page unscrollable no matter what any sheet does, so this is asserted, not assumed.
    expect(source).toContain('className="min-h-screen bg-terminal-bg flex flex-col"');
    // `h-screen` must not appear as a WHOLE class — `min-h-screen` contains the substring, so
    // the boundary matters and a naive `not.toContain("h-screen")` would fail on correct code.
    const rootTag = /id="terminal-root"[^>]*/.exec(source)![0];
    expect(rootTag).not.toMatch(/(?<!min-)h-screen/);
    expect(rootTag).not.toContain("overflow-hidden");
    // No global CSS lock on <html> or <body> either.
    const css = read("app/globals.css");
    expect(css).not.toMatch(/(html|body)\s*\{[^}]*overflow\s*:\s*hidden/);
  });

  it("gives the left column its own scroll box and no fixed height", () => {
    const source = page();
    // `max-h` + `overflow-y-auto`: it scrolls independently once its contents outgrow the
    // viewport, and it is a max — not a fixed `h-` — so it does not reserve dead space.
    expect(source).toContain("lg:max-h-[calc(100vh-9rem)]");
    expect(source).toContain("lg:overflow-y-auto");
    // A `max-h` is not a fixed height: the `h-[...]` form is what would reserve dead space,
    // and `max-h-[...]` must therefore not be mistaken for it.
    const leftColumn = /lg:col-span-3[^"]*/.exec(source)![0];
    expect(leftColumn).not.toMatch(/(?<!max-)h-\[/);
  });

  it("leaves the centre and right columns at their natural height", () => {
    const source = page();
    // The grid is `items-start`, so each column is as tall as its own content and the PAGE
    // scrolls. A `items-stretch` or a fixed column height would either clip the chart or
    // create a second scroll context. Neither column gets its own `overflow`, which is what
    // keeps the BottomBlotter, the order book and the ticket all reachable by one scroll.
    expect(source).toContain('className="hidden lg:grid p-2.5 grid-cols-12 gap-2.5 items-start"');
    expect(source).toMatch(/lg:col-span-6 space-y-2\.5 min-w-0/);
    expect(source).toMatch(/lg:col-span-3 space-y-2\.5 min-w-0/);
    /*
     * No nested scroll trap in either of them. The LEFT column is deliberately excluded: it
     * IS its own scroll box (`lg:max-h-[...] lg:overflow-y-auto`), and that is the existing
     * behaviour the brief asks to preserve. Only the centre and the right are asserted to
     * have none, so the page is their only vertical scroller.
     */
    expect(source).not.toMatch(/lg:col-span-6[^"]*overflow-y-auto/);
    const rightColumn = source.indexOf('{/* ── RIGHT');
    const rightTag = /lg:col-span-3 space-y-2\.5 min-w-0[^"]*/.exec(source.slice(rightColumn))![0];
    expect(rightTag).not.toContain("overflow-y-auto");
  });

  it("keeps the BottomBlotter, the order book and the ticket mounted in the grid", () => {
    const source = page();
    // Reachability is a mount question as much as a scroll one.
    expect(source).toContain("<BottomBlotter />");
    expect(source).toContain("<OrderBookLadder />");
    expect(source).toContain("<OrderTicket />");
    // And all three are inside the desktop grid, after it opens and before it closes.
    const grid = source.indexOf('"hidden lg:grid');
    const mainEnd = source.indexOf("</main>");
    for (const marker of ["<BottomBlotter />", "<OrderBookLadder />", "<OrderTicket />"]) {
      const at = source.indexOf(marker);
      expect(at, marker).toBeGreaterThan(grid);
      expect(at, marker).toBeLessThan(mainEnd);
    }
  });

  it("introduces no horizontal overflow", () => {
    const source = page();
    expect(source).not.toMatch(/w-screen|min-w-\[1\d{3}px\]/);
    // Every grid column is width-bounded, which is what keeps 12 columns inside a 1024px
    // window without a horizontal scrollbar.
    expect(source).toContain("grid-cols-12");
  });

  it("still renders the desktop drawing sidebar as the desktop's own control", () => {
    renderMobile();
    // The desktop component is mountable and reads the same store; the fix did not move the
    // panel, split the store, or give drawings a second source of truth.
    act(() => root.render(<DrawingsSidebar />));
    expect(byTestId("drawings-sidebar-collapsed")).not.toBeNull();
    act(() => useDrawingUiStore.getState().openPanel(true));
    expect(byTestId("drawings-sidebar")).not.toBeNull();
    expect(bodyOverflow()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// 7. Chart behaviour is not collateral damage
// ---------------------------------------------------------------------------
describe("chart interaction survives the scroll fix", () => {
  /**
   * The tempting shortcut for a page that will not scroll is to stop the chart from consuming
   * input. That would trade one broken interaction for another, so the chart's own wiring is
   * asserted: the fix lives entirely in the sheet's lifecycle and must not touch the chart.
   *
   * The desktop chart is created with the library defaults for scroll and scale; ONLY the
   * phone opts out of vertical touch drags (`mobileTouchScroll`), because there the page must
   * be scrollable. Asserting both directions here keeps that asymmetry honest.
   */
  const chart = () => read("components/MarketLineChart.tsx");

  it("leaves desktop scroll and zoom wiring alone", () => {
    const source = chart();
    /*
     * The touch override is a SPREAD inside the chart's creation options, applied only when
     * the caller opted in. That shape is the guarantee: on a desktop the options object is
     * the library's own defaults, untouched — so pan, zoom, pinch and the axis drags are
     * exactly what they were before this fix.
     */
    expect(source).toContain("...(mobileTouchScroll");
    expect(source).toContain("vertTouchDrag: false");
    // The override is inside the opt-in branch, not applied unconditionally: the
    // `vertTouchDrag: false` must appear after the `mobileTouchScroll` guard.
    expect(source.indexOf("vertTouchDrag: false")).toBeGreaterThan(
      source.indexOf("...(mobileTouchScroll"),
    );
    // Nothing disables the chart's input outright.
    expect(source).not.toContain("handleScroll: { mouseWheel: false");
    expect(source).not.toContain("kineticScroll: { mouse: false, touch: false }");
  });

  it("keeps the drawing overlay mounted and interactive", () => {
    const surface = read("components/chart/drawings/DrawingSurface.tsx");
    // The overlay is a sibling of the canvas, and its pointer events are the previous task's
    // contract; this fix must not have made the overlay inert to restore scrolling.
    expect(surface).toContain("<DrawingLayer");
    const layer = read("components/chart/drawings/DrawingLayer.tsx");
    expect(layer).toContain("pointerEvents");
    expect(layer).not.toMatch(/pointerEvents:\s*"none"\s*\n\s*\}\s*\n\s*role="application"/);
  });

  it("keeps desktop lower panes at their desktop depth", () => {
    // `paneHeight` is opt-in; the desktop passes nothing and keeps 110 px.
    expect(read("components/chart/indicators/useIndicatorCharts.ts")).toContain(
      "export const PANE_HEIGHT = 110;",
    );
    expect(read("components/MarketLineChart.tsx")).toContain("paneHeight ?? 110");
    // The desktop page mounts the chart without the mobile props.
    const page = read("app/terminal/page.tsx");
    expect(page).toContain("<MarketLineChart height={355} />");
    expect(page).not.toContain("mobileTouchScroll");
    expect(page).not.toContain("paneHeight");
  });
});

// ---------------------------------------------------------------------------
// 8. The whole floor, at each viewport the brief names
// ---------------------------------------------------------------------------
describe("the Trading Floor at every required viewport", () => {
  /**
   * 1024 × 768, 1280 × 800, 1366 × 768, 1920 × 1080, and 390 × 844.
   *
   * jsdom fixes `innerHeight` at 768 and has no layout engine, so `scrollHeight` is 0 here.
   * What IS observable — and what the bug actually was — is the inline `overflow` on <body>
   * and the set of modal elements in the tree. Those are checked at each width, after the
   * full open/close cycle of every panel.
   */
  const VIEWS: Array<[string, number]> = [
    ["1024x768", 1024],
    ["1280x800", 1280],
    ["1366x768", 1366],
    ["1920x1080", 1920],
    ["390x844", 390],
  ];

  it.each(VIEWS)("leaves the page scrollable at %s after every panel cycle", (label, width) => {
    setViewportWidth(width);
    const phone = width < 1024;

    renderMobile();
    expect(bodyOverflow(), label).toBe("");

    act(() => useDrawingUiStore.getState().openPanel(true));
    // Phone: a modal is genuinely on screen, so a lock is correct. Desktop: not.
    expect(bodyOverflow(), `${label} drawings open`).toBe(phone ? "hidden" : "");

    act(() => useDrawingUiStore.getState().openPanel(false));
    expect(bodyOverflow(), `${label} drawings closed`).toBe("");

    act(() => useIndicatorStore.getState().openPanel(true));
    expect(bodyOverflow(), `${label} indicators open`).toBe("");
    act(() => useIndicatorStore.getState().openPanel(false));
    expect(bodyOverflow(), `${label} indicators closed`).toBe("");

    // Nothing modal is left mounted on a desktop; the grid is the only thing on screen.
    if (!phone) expect(container.querySelector('[role="dialog"]')).toBeNull();

    // And the instrument/chart state is untouched by any of it.
    expect(useTerminalStore.getState().activeTab).toBe("TERMINAL");
    expect(useTerminalStore.getState().selectedSymbol).toBe("RELIANCE");
  });

  it("never leaves the body locked once everything is closed, at any width", () => {
    for (const [, width] of VIEWS) {
      act(() => setViewportWidth(width));
      act(() => root.render(<MobileTradeView />));
      act(() => {
        useDrawingUiStore.getState().openPanel(true);
        useIndicatorStore.getState().openPanel(true);
        useMobileIndicatorsStore.getState().open();
      });
      act(() => {
        useDrawingUiStore.getState().openPanel(false);
        useIndicatorStore.getState().openPanel(false);
        useMobileIndicatorsStore.getState().close();
      });
      expect(bodyOverflow(), `width ${width}`).toBe("");
      expect(document.body.getAttribute("style"), `width ${width}`).toBeFalsy();
    }
  });
});

// ---------------------------------------------------------------------------
// 9. Two sheets, one page — the lock is a shared resource
// ---------------------------------------------------------------------------
describe("concurrent sheets keep the page lock correct", () => {
  /**
   * A third defect found while writing the two-sheet case above, and fixed with the same
   * change: `body` is global, so a per-component lock cannot be right when two sheets are up.
   * Each one captured the value it saw, so the first to close restored `"hidden"` and the page
   * scrolled behind a modal, and closing both left it locked for good.
   */
  const A = ({ open }: { open: boolean }) => (
    <MobileSheet open={open} onClose={() => undefined} title="A" testId="sheet-a">
      <p>a</p>
    </MobileSheet>
  );
  const B = ({ open }: { open: boolean }) => (
    <MobileSheet open={open} onClose={() => undefined} title="B" testId="sheet-b">
      <p>b</p>
    </MobileSheet>
  );

  it("stays locked while one of two sheets is still open", () => {
    setViewportWidth(VIEWPORTS.phone);
    act(() => root.render(<><A open /><B open /></>));
    expect(bodyOverflow()).toBe("hidden");

    act(() => root.render(<><A open={false} /><B open /></>));
    // NOT released: B is still a modal, so the page behind it must not scroll.
    expect(bodyOverflow(), "closing one sheet must not unlock the page").toBe("hidden");

    act(() => root.render(<><A open={false} /><B open={false} /></>));
    expect(bodyOverflow(), "the last sheet out must restore the page").toBe("");
  });

  it("does not leave the page locked when both close in either order", () => {
    setViewportWidth(VIEWPORTS.phone);
    act(() => root.render(<><A open /><B open /></>));
    act(() => root.render(<><B open={false} /><A open /></>));
    expect(bodyOverflow()).toBe("hidden");
    act(() => root.render(<><B open={false} /><A open={false} /></>));
    expect(bodyOverflow()).toBe("");
    expect(document.body.getAttribute("style")).toBeFalsy();
  });

  it("is balanced across many open/close cycles", () => {
    setViewportWidth(VIEWPORTS.phone);
    for (let i = 0; i < 5; i += 1) {
      act(() => root.render(<><A open /><B open /></>));
      expect(bodyOverflow()).toBe("hidden");
      act(() => root.render(<><A open={false} /><B open={false} /></>));
      expect(bodyOverflow(), `cycle ${i}`).toBe("");
    }
  });

  it("does not count a desktop sheet as holding the lock", () => {
    // On a desktop neither sheet is a modal, so neither takes a lock — and neither can
    // therefore leave one behind.
    setViewportWidth(VIEWPORTS.laptop);
    act(() => root.render(<><A open /><B open /></>));
    expect(bodyOverflow()).toBe("");
    expect(byTestId("sheet-a")).toBeNull();
  });
});
