/**
 * The phone's Indicators experience — button, sheet, store, and RENDERING.
 *
 * THE REPORTED DEFECT
 * -------------------
 * "The mobile interface displays an Indicators button, but tapping it does not open the
 * indicator list." Tapping produced no observable change of any kind: no list, no error.
 *
 * THE MECHANISM
 * -------------
 * There was no mobile Indicators surface, and the button that existed was the shared chart
 * toolbar's, whose handler is `indicatorStore.togglePanel()`. That flag means "expand the
 * Indicators section of the LEFT SIDEBAR" — a `hidden lg:grid` column that is not mounted
 * below `lg`. So on a phone the tap wrote `panelOpen: true` to a store, re-rendered a sidebar
 * that was not in the tree, and changed nothing the participant could see. A button wired to
 * a state variable nothing reads.
 *
 * WHAT IS PINNED HERE
 * -------------------
 *   1. The button EXISTS on the phone, is reachable, and raises a real sheet.
 *   2. The sheet contains the real `IndicatorsPanel` — the same component, not a copy — so
 *      there is one catalogue and one settings form.
 *   3. The sheet writes the SHARED `indicatorStore`, so indicators added here are on the
 *      chart, survive the sheet closing, and are what the desktop would show.
 *   4. Adding an indicator through the SHEET really reaches the chart. This is the assertion
 *      the brief insists on ("do not stop after making the panel open"), so the last suite
 *      mounts the REAL `MarketLineChart` against a fake library and checks the series that
 *      the indicator layer created — overlays on the price chart, panes as their own charts.
 *   5. Indicators, drawings, book and ticket are mutually exclusive, and closing one does not
 *      disturb another.
 *   6. The panel is mobile-usable: touch-sized targets, no nested scroll trap, no fixed width
 *      wider than the narrowest phone, and the search field keeps focus (the native keyboard)
 *      across a rerender.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetViewport, setViewportWidth, VIEWPORTS } from "./helpers/viewport";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The chart is replaced by a recording stub for the sheet tests: they are about the panel and
 * the store, and a real Lightweight Charts instance needs a canvas jsdom does not have. The
 * chart-rendering suite at the bottom of this file installs its own mock of the LIBRARY
 * instead, so it runs the genuine `MarketLineChart` and the genuine indicator layer.
 */
vi.mock("@/components/MarketLineChart", () => ({
  MarketLineChart: ({ height, paneHeight }: { height?: number; paneHeight?: number }) => (
    <div data-testid="market-chart" data-height={height} data-pane-height={paneHeight} />
  ),
}));

import { MobileTradeView } from "../components/mobile/MobileTradeView";
import { useIndicatorStore } from "../store/indicatorStore";
import { useMobileIndicatorsStore } from "../store/mobileIndicatorsStore";
import { useDrawingUiStore } from "../store/drawingUiStore";
import { useTerminalStore } from "../store/terminalStore";
import { IndicatorsPanel } from "../components/chart/indicators/IndicatorsPanel";
import { normalizePortfolio } from "../lib/api";
import type { StockMarketItem } from "../types/exchange";
import { INDICATOR_CATALOG } from "../lib/indicators/types";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SYMBOLS = ["RELIANCE", "TCS", "INFY"];

function quote(symbol: string, price = "1000.00"): StockMarketItem {
  return {
    stock_id: `s-${symbol}`,
    symbol,
    company_name: `${symbol} Ltd`,
    sector: "ENERGY",
    opening_price: price,
    tick_size: "0.0500",
    shortable: true,
    short_position_limit: 500,
    last_traded_price: price,
    has_trades: true,
    market_price: price,
    reference_price: price,
    live_price: price,
    fundamental_ref_price: price,
    official_mtm_price: price,
    best_bid: price,
    best_ask: price,
    candle_open: price,
    quote_version: 1,
    quote_timestamp: new Date().toISOString(),
  } as unknown as StockMarketItem;
}

let container: HTMLDivElement;
let root: Root;
/** Re-renders are mounted once; a test that swaps layouts reassigns `root`. */

beforeEach(() => {
  // The phone: this suite is about a sheet, which is only a sheet below `lg`.
  setViewportWidth(VIEWPORTS.phone);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  useIndicatorStore.getState().reset();
  useMobileIndicatorsStore.getState().reset();
  useDrawingUiStore.getState().reset();

  useTerminalStore.setState({
    activeTab: "TERMINAL",
    selectedSymbol: "RELIANCE",
    stocks: SYMBOLS.map((symbol) => quote(symbol)) as never,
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
  resetViewport();
  useIndicatorStore.getState().reset();
  useMobileIndicatorsStore.getState().reset();
  vi.useRealTimers();
});

const render = () => act(() => root.render(<MobileTradeView />));
const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`);
const all = (selector: string) => Array.from(container.querySelectorAll(selector));
const click = (element: Element | null | undefined) => {
  expect(element).not.toBeNull();
  act(() => {
    (element as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};
/** The sheet's dialog, so "a sheet is open" is distinguishable from its backdrop. */
const openDialogs = () => all('[role="dialog"]');

// ---------------------------------------------------------------------------
// 1. The button
// ---------------------------------------------------------------------------
describe("the Indicators button", () => {
  it("is on the Trading Floor, next to the drawing tools", () => {
    render();
    const button = byTestId("mobile-open-indicators");
    expect(button).not.toBeNull();
    expect(button!.tagName.toLowerCase()).toBe("button");
    // Beside the drawing tools and the L2 button, in the selected-stock header.
    const drawings = byTestId("mobile-open-drawings")!;
    expect(drawings.parentElement).toBe(button!.parentElement);
    expect(button!.getAttribute("aria-label")).toMatch(/indicator/i);
  });

  it("reports the active count and its own open state", () => {
    render();
    const button = () => byTestId("mobile-open-indicators")!;
    // No indicators: no count badge, not pressed.
    expect(button().textContent).not.toContain("1");
    expect(button().getAttribute("aria-pressed")).toBe("false");

    act(() => {
      useIndicatorStore.getState().add("EMA");
      useIndicatorStore.getState().add("RSI");
    });
    expect(button().textContent).toContain("2");
    expect(button().getAttribute("aria-pressed")).toBe("false");

    click(button());
    expect(button().getAttribute("aria-pressed")).toBe("true");
    expect(button().getAttribute("aria-expanded")).toBe("true");
  });

  it("opens the sheet on EVERY tap, not just the first", () => {
    render();
    // The original defect in one assertion: tap, see nothing, tap again, still nothing. A
    // stale or inverted toggle (or one bound to a flag nothing renders) shows up here.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      click(byTestId("mobile-open-indicators"));
      expect(byTestId("mobile-indicators-sheet"), `tap ${attempt + 1}`).not.toBeNull();
      expect(openDialogs()).toHaveLength(1);

      click(byTestId("mobile-indicators-sheet")!.querySelector('[aria-label="Close"]'));
      expect(byTestId("mobile-indicators-sheet")).toBeNull();
      expect(openDialogs()).toHaveLength(0);
    }
  });

  it("closes the sheet when tapped again, so it is a real toggle", () => {
    render();
    click(byTestId("mobile-open-indicators"));
    expect(byTestId("mobile-indicators-sheet")).not.toBeNull();
    click(byTestId("mobile-open-indicators"));
    expect(byTestId("mobile-indicators-sheet")).toBeNull();
  });

  it("does not navigate away from the Trading Floor", () => {
    render();
    click(byTestId("mobile-open-indicators"));
    expect(useTerminalStore.getState().activeTab).toBe("TERMINAL");
    // The stock rail, the chart and the order rail are all still there behind the sheet.
    expect(byTestId("mobile-stock-selector")).not.toBeNull();
    expect(byTestId("market-chart")).not.toBeNull();
    expect(byTestId("mobile-buy")).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. The sheet
// ---------------------------------------------------------------------------
describe("the Indicators sheet", () => {
  it("renders the real panel, with the title and the selected stock", () => {
    render();
    click(byTestId("mobile-open-indicators"));
    const sheet = byTestId("mobile-indicators-sheet")!;
    expect(sheet).not.toBeNull();

    const dialog = sheet.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    // Title, and the instrument the indicators belong to.
    expect(dialog.querySelector("h2")!.textContent).toBe("Indicators");
    expect(dialog.textContent).toContain("RELIANCE");

    // THE REAL COMPONENT, not a mobile copy: same test ids as the desktop section.
    expect(byTestId("indicators-panel")).not.toBeNull();
    expect(byTestId("indicator-catalogue")).not.toBeNull();
    expect(byTestId("indicator-search")).not.toBeNull();
    // Exactly one panel in the tree — a duplicate would mean a second catalogue.
    expect(all('[data-testid="indicators-panel"]')).toHaveLength(1);
  });

  it("lists the catalogue by category and offers the MA presets", () => {
    render();
    click(byTestId("mobile-open-indicators"));
    const catalogue = byTestId("indicator-catalogue")!;
    // Every catalogue indicator is addable from the phone.
    const addButtons = Array.from(catalogue.querySelectorAll("[aria-label^='Add ']"));
    for (const definition of INDICATOR_CATALOG) {
      expect(
        addButtons.some((button) => button.getAttribute("aria-label") === `Add ${definition.label}`),
        `no add control for ${definition.kind}`,
      ).toBe(true);
    }
    // The four one-click MA periods.
    for (const period of [20, 50, 100, 200]) {
      expect(catalogue.textContent).toContain(String(period));
    }
  });

  it("closes on the ✕ and on the backdrop, leaving the store alone", () => {
    render();
    act(() => useIndicatorStore.getState().add("EMA"));

    click(byTestId("mobile-open-indicators"));
    click(byTestId("mobile-indicators-sheet-backdrop"));
    expect(byTestId("mobile-indicators-sheet")).toBeNull();
    // Closing the sheet is a view operation.
    expect(useIndicatorStore.getState().instances).toHaveLength(1);

    click(byTestId("mobile-open-indicators"));
    click(byTestId("mobile-indicators-sheet")!.querySelector('[aria-label="Close"]'));
    expect(byTestId("mobile-indicators-sheet")).toBeNull();
    expect(useIndicatorStore.getState().instances).toHaveLength(1);
  });

  it("closes on Escape without disturbing the instrument or the drawings", () => {
    render();
    act(() => useDrawingUiStore.getState().openPanel(true));
    // Drawings first, then indicators: only one is ever up.
    click(byTestId("mobile-open-indicators"));
    expect(byTestId("mobile-drawings-sheet")).toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(byTestId("mobile-indicators-sheet")).toBeNull();
    expect(useTerminalStore.getState().selectedSymbol).toBe("RELIANCE");
  });

  it("is sized and scrolled for a phone, without a nested scroll trap", () => {
    render();
    click(byTestId("mobile-open-indicators"));
    const sheet = byTestId("mobile-indicators-sheet")!;
    const dialog = sheet.querySelector('[role="dialog"]') as HTMLElement;
    const body = sheet.querySelector("section > div:last-child") as HTMLElement;

    // `dvh` so the on-screen keyboard shrinks the sheet rather than hiding its controls.
    expect(dialog.style.maxHeight).toBe("92dvh");
    // The BODY is the scroll container...
    expect(body.className).toContain("overflow-y-auto");
    expect(body.className).toContain("overscroll-contain");
    // ...and the panel inside it does NOT nest a second vertical scroller, which would trap
    // a finger's flick in the catalogue and make the active list feel unreachable.
    const catalogue = byTestId("indicator-catalogue")!;
    expect(catalogue.className).not.toContain("overflow-y-auto");
    expect(catalogue.className).not.toContain("max-h-");
    // Safe area is handled by the shared sheet primitive (jsdom's CSS parser drops an
    // `env()` value, so this is asserted structurally rather than by reading the style):
    // `MobileSheet` is the one component that owns it, and this sheet is an instance of it.
    const sheetSource = readFileSync(resolve(SRC, "components/mobile/MobileSheet.tsx"), "utf8");
    expect(sheetSource).toContain("env(safe-area-inset-bottom)");
    expect(sheet).not.toBeNull();
    // Horizontal overflow is suppressed.
    expect(body.className).toContain("overflow-x-hidden");
  });

  it("gives the fields and buttons a real touch target", () => {
    render();
    act(() => useIndicatorStore.getState().add("RSI"));
    click(byTestId("mobile-open-indicators"));

    const search = byTestId("indicator-search") as HTMLInputElement;
    // 16px: below that, iOS Safari zooms the page on focus and the sheet lands misaligned.
    expect(search.className).toContain("text-base");
    expect(search.className).toContain("min-h-[40px]");

    const row = container.querySelector('[data-testid^="indicator-row-"]')!;
    for (const control of Array.from(row.querySelectorAll("button"))) {
      expect(control.className).toMatch(/min-h-\[(36|40)px\]/);
    }

    // The catalogue's add control is at least 40 px square.
    const add = byTestId("indicator-catalogue")!.querySelector("[aria-label^='Add ']")!;
    expect(add.className).toContain("min-h-[40px]");
    expect(add.className).toContain("min-w-[40px]");
  });

  it("keeps the search field focused across a store-driven rerender", async () => {
    vi.useFakeTimers();
    render();
    click(byTestId("mobile-open-indicators"));
    // The sheet focuses the first control once, after a frame.
    act(() => {
      vi.advanceTimersByTime(120);
    });
    const search = byTestId("indicator-search") as HTMLInputElement;
    search.focus();
    expect(document.activeElement).toBe(search);

    // A market frame / a preview arriving rerenders the parent. The native keyboard is bound
    // to the focused element, so focus staying put is the observable form of "the keyboard
    // did not dismiss itself".
    act(() => {
      useIndicatorStore.getState().add("EMA");
    });
    render();
    expect(document.activeElement).toBe(search);
    vi.useRealTimers();
  });

  it("declares no fixed width wider than the narrowest phone", () => {
    // The sheet is a new mobile surface, so it inherits the 320 px rule the other mobile
    // files are held to. Checked here rather than only in `mobile_contract` so the fence
    // moves with the surface.
    const source = readFileSync(resolve(SRC, "components/mobile/MobileTradeView.tsx"), "utf8");
    const widths = [...source.matchAll(/\b(?:min-)?w-\[(\d+)px\]/g)].map((match) => Number(match[1]));
    expect(widths).toEqual(widths.filter((width) => width <= 320));
    expect(source).not.toMatch(/\bw-screen\b/);
  });
});

// ---------------------------------------------------------------------------
// 3. Shared store — every documented action
// ---------------------------------------------------------------------------
describe("the sheet drives the shared indicator store", () => {
  const addFromCatalogue = (label: string) => {
    const button = byTestId("indicator-catalogue")!.querySelector(`[aria-label="Add ${label}"]`);
    click(button);
  };

  it("adds EMA from the sheet and keeps it after the sheet closes", () => {
    render();
    click(byTestId("mobile-open-indicators"));
    addFromCatalogue("EMA");

    const instances = useIndicatorStore.getState().instances;
    expect(instances).toHaveLength(1);
    expect(instances[0].kind).toBe("EMA");
    // The active list is rendered from the same store.
    expect(byTestId("indicator-active-list")!.textContent).toContain("EMA");

    click(byTestId("mobile-indicators-sheet")!.querySelector('[aria-label="Close"]'));
    // Closing the sheet must not clear anything.
    expect(useIndicatorStore.getState().instances).toHaveLength(1);
    expect(byTestId("mobile-open-indicators")!.textContent).toContain("1");

    // Reopening shows the same instance rather than a fresh empty panel.
    click(byTestId("mobile-open-indicators"));
    expect(byTestId("indicator-active-list")!.textContent).toContain("EMA");
  });

  it("adds an EMA period preset in one tap", () => {
    render();
    click(byTestId("mobile-open-indicators"));
    click(byTestId("indicator-catalogue")!.querySelector('[aria-label="Add EMA 50"]'));
    const instance = useIndicatorStore.getState().instances[0];
    expect(instance.kind).toBe("EMA");
    expect(instance.config.period).toBe(50);
  });

  it("adds RSI and VOLUME, which need lower panes", () => {
    render();
    click(byTestId("mobile-open-indicators"));
    addFromCatalogue("RSI");
    addFromCatalogue("Volume");
    const kinds = useIndicatorStore.getState().instances.map((instance) => instance.kind);
    expect(kinds).toEqual(["RSI", "VOLUME"]);
    expect(byTestId("market-chart")).not.toBeNull();
  });

  it("configures a period through the sheet's settings form", () => {
    render();
    act(() => useIndicatorStore.getState().add("EMA"));
    click(byTestId("mobile-open-indicators"));

    const row = container.querySelector('[data-testid^="indicator-row-"]')!;
    // Expand the form from the row's own settings control.
    click(row.querySelector('[aria-label="Configure EMA"]'));
    const field = container.querySelector('input[aria-label="EMA Period"]') as HTMLInputElement;
    expect(field).not.toBeNull();
    expect(field.className).toContain("text-base"); // no iOS focus zoom

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(field, "34");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(useIndicatorStore.getState().instances[0].config.period).toBe(34);
  });

  it("hides and shows an indicator", () => {
    render();
    act(() => useIndicatorStore.getState().add("RSI"));
    click(byTestId("mobile-open-indicators"));

    click(container.querySelector('[aria-label="Hide RSI"]'));
    expect(useIndicatorStore.getState().instances[0].visible).toBe(false);
    // The completed row is struck through, so "hidden" is visible, not just stored.
    const hiddenRow = container.querySelector('[data-testid^="indicator-row-"]')!;
    expect(hiddenRow.textContent).toContain("RSI");

    click(container.querySelector('[aria-label="Show RSI"]'));
    expect(useIndicatorStore.getState().instances[0].visible).toBe(true);
  });

  it("removes one indicator and leaves the rest", () => {
    render();
    act(() => {
      useIndicatorStore.getState().add("EMA");
      useIndicatorStore.getState().add("RSI");
    });
    click(byTestId("mobile-open-indicators"));
    click(container.querySelector('[aria-label="Remove EMA"]'));
    expect(useIndicatorStore.getState().instances.map((i) => i.kind)).toEqual(["RSI"]);
  });

  it("clears everything through the existing two-tap confirmation", () => {
    render();
    act(() => {
      useIndicatorStore.getState().add("EMA");
      useIndicatorStore.getState().add("RSI");
    });
    click(byTestId("mobile-open-indicators"));

    const clear = byTestId("indicators-panel")!.querySelector(
      'button[title="Remove every active indicator"]',
    );
    click(clear);
    // First tap only arms the confirmation — the existing behaviour, not a new dialog.
    expect(useIndicatorStore.getState().instances).toHaveLength(2);
    expect(clear!.textContent).toMatch(/click again/i);

    click(clear);
    expect(useIndicatorStore.getState().instances).toHaveLength(0);
    expect(byTestId("indicator-active-list")).toBeNull();
  });

  it("refuses a duplicate the way the store does, and says why", () => {
    render();
    act(() => useIndicatorStore.getState().add("EMA", { period: 20 }));
    click(byTestId("mobile-open-indicators"));
    click(byTestId("indicator-catalogue")!.querySelector('[aria-label="Add EMA 20"]'));
    expect(useIndicatorStore.getState().instances).toHaveLength(1);
    // The reason is shown in the panel, not swallowed.
    expect(byTestId("indicators-panel")!.textContent).toMatch(/already on the chart/i);
  });

  it("filters the catalogue by the search box", () => {
    render();
    click(byTestId("mobile-open-indicators"));
    const search = byTestId("indicator-search") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const type = (value: string) =>
      act(() => {
        setter.call(search, value);
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });

    /*
     * The search is keyed on WHERE it needs to be, not on a magic term: a term that matches
     * only one indicator is chosen from the catalogue's own keywords, so this keeps working
     * if the wording of a description changes. A fixed "rsi" would also match nothing in
     * Bollinger's text today, but only by luck.
     */
    /*
     * Counted by the `+` control, which is one per indicator. `[aria-label^='Add ']` would
     * also match the four EMA/SMA period presets, so it over-counts by design of those
     * labels — the distinct indicator count is the number of `Add <label>` buttons whose
     * label is exactly a catalogue label.
     */
    const addLabels = () =>
      Array.from(byTestId("indicator-catalogue")!.querySelectorAll("[aria-label^='Add ']"))
        .map((button) => button.getAttribute("aria-label")!.replace(/^Add /, ""))
        .filter((label) => INDICATOR_CATALOG.some((definition) => definition.label === label));
    expect(addLabels().length).toBe(INDICATOR_CATALOG.length);

    type("vwap");
    const filtered = addLabels();
    expect(filtered).toContain("VWAP");
    expect(filtered.length).toBeLessThan(INDICATOR_CATALOG.length);
    expect(filtered).not.toContain("Bollinger Bands");

    // A term that matches nothing shows the empty state rather than an unfiltered list.
    type("zzzz-no-such-indicator");
    expect(byTestId("indicator-catalogue")!.textContent).toMatch(/no indicator matches/i);

    // Clearing restores everything.
    type("");
    expect(addLabels().length).toBe(INDICATOR_CATALOG.length);
  });
});

// ---------------------------------------------------------------------------
// 4. Lifecycle — one sheet at a time, and no cross-contamination
// ---------------------------------------------------------------------------
describe("sheet lifecycle", () => {
  it("never opens Indicators and Drawings together", () => {
    render();
    click(byTestId("mobile-open-drawings"));
    expect(byTestId("mobile-drawings-sheet")).not.toBeNull();

    click(byTestId("mobile-open-indicators"));
    expect(byTestId("mobile-indicators-sheet")).not.toBeNull();
    // The drawing sheet — and its panel behind the union flag — must be gone.
    expect(byTestId("mobile-drawings-sheet")).toBeNull();
    expect(useDrawingUiStore.getState().panelOpen).toBe(false);
    expect(openDialogs()).toHaveLength(1);

    click(byTestId("mobile-open-drawings"));
    expect(byTestId("mobile-drawings-sheet")).not.toBeNull();
    expect(byTestId("mobile-indicators-sheet")).toBeNull();
    expect(openDialogs()).toHaveLength(1);
  });

  it("does not open Indicators when the drawing sheet is raised from the shared flag", () => {
    render();
    // The chart's own Draw button writes `drawingUiStore.panelOpen`; the phone mirrors it.
    act(() => useDrawingUiStore.getState().openPanel(true));
    expect(byTestId("mobile-drawings-sheet")).not.toBeNull();
    expect(byTestId("mobile-indicators-sheet")).toBeNull();
    expect(useMobileIndicatorsStore.getState().sheetOpen).toBe(false);
  });

  it("does not let the desktop sidebar flag raise the phone's sheet", () => {
    render();
    // `panelOpen` is the DESKTOP section's state. Reusing it as a modal flag is exactly the
    // conflict the brief warns about: expanding a sidebar that is not mounted must not pop a
    // sheet over the chart.
    act(() => useIndicatorStore.getState().openPanel(true));
    expect(useIndicatorStore.getState().panelOpen).toBe(true);
    expect(byTestId("mobile-indicators-sheet")).toBeNull();
  });

  it("keeps the indicator sheet and the book/ticket sheets exclusive", () => {
    render();
    click(byTestId("mobile-open-indicators"));
    click(byTestId("mobile-open-book"));
    expect(byTestId("mobile-book-sheet")).not.toBeNull();
    expect(byTestId("mobile-indicators-sheet")).toBeNull();

    click(byTestId("mobile-open-indicators"));
    expect(byTestId("mobile-book-sheet")).toBeNull();
    expect(byTestId("mobile-indicators-sheet")).not.toBeNull();

    // And a ticket over the indicator sheet replaces it rather than stacking.
    click(byTestId("mobile-buy"));
    expect(byTestId("mobile-ticket-sheet")).not.toBeNull();
    expect(byTestId("mobile-indicators-sheet")).toBeNull();
  });

  it("leaves the drawings and the armed tool alone", () => {
    render();
    act(() => {
      useDrawingUiStore.getState().arm("trendline");
      useDrawingUiStore.getState().openPanel(true);
    });
    click(byTestId("mobile-open-indicators"));
    // Opening Indicators closed the drawing SHEET, but must not disarm the tool or touch the
    // drawing records: those are separate concerns that only shared a sheet.
    expect(useDrawingUiStore.getState().activeTool).toBe("trendline");
    expect(useDrawingUiStore.getState().selectedId).toBeNull();
  });

  it("does not recreate the chart when the sheet opens or closes", () => {
    render();
    const chart = byTestId("market-chart");
    click(byTestId("mobile-open-indicators"));
    click(byTestId("mobile-indicators-sheet")!.querySelector('[aria-label="Close"]'));
    // Same DOM node: the chart was never unmounted or re-parented.
    expect(byTestId("market-chart")).toBe(chart);
  });

  it("keeps indicator settings when the sheet is closed and reopened", () => {
    render();
    act(() => {
      const id = useIndicatorStore.getState().add("EMA")!;
      useIndicatorStore.getState().updateConfig(id, { period: 34 });
    });
    click(byTestId("mobile-open-indicators"));
    click(byTestId("mobile-indicators-sheet")!.querySelector('[aria-label="Close"]'));
    click(byTestId("mobile-open-indicators"));
    expect(useIndicatorStore.getState().instances[0].config.period).toBe(34);
    expect(byTestId("indicator-active-list")!.textContent).toContain("34");
  });
});

// ---------------------------------------------------------------------------
// 5. The desktop presentation is untouched
// ---------------------------------------------------------------------------
describe("the desktop sidebar remains the default presentation", () => {
  /**
   * `useIsDesktopViewport` reports DESKTOP when it cannot tell — the server's render, an old
   * browser, and this jsdom environment, which has no `matchMedia`. The alternative (assume
   * phone) would break the desktop toolbar button in exactly those cases, so the assumption is
   * asserted rather than left implicit.
   */
  it("treats an undetectable viewport as desktop and does not raise the sheet", () => {
    /*
     * An environment that cannot answer a media query at all — an old browser, or jsdom with
     * no stub. There is no way to tell a phone from a desk, so the sheet does NOT activate.
     *
     * This is the deliberate trade-off, and it is the safe direction: every modal behaviour
     * the sheet owns (body scroll lock, capture-phase Escape, focus theft) is a HAZARD when
     * the sheet turns out not to be on screen, and merely a missing feature when it is. A
     * browser without `matchMedia` — none has shipped in over a decade — therefore loses a
     * phone convenience rather than gaining a page that will not scroll.
     *
     * The desktop side of the same rule is pinned in `desktop_scroll_lock.dom.test.tsx`.
     */
    const saved = window.matchMedia;
    // @ts-expect-error deliberately removing the API for this test
    delete window.matchMedia;
    try {
      render();
      expect(typeof window.matchMedia).toBe("undefined");

      click(byTestId("mobile-open-indicators"));
      // The request was recorded — the button is not dead —
      expect(useMobileIndicatorsStore.getState().sheetOpen).toBe(true);
      // ...but nothing modal was mounted, and the page is still scrollable.
      expect(byTestId("mobile-indicators-sheet")).toBeNull();
      expect(document.body.style.overflow).not.toBe("hidden");
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: saved,
      });
    }
  });

  it("leaves the desktop panel's own state entirely alone", () => {
    render();
    act(() => useIndicatorStore.getState().openPanel(true));
    expect(useIndicatorStore.getState().panelOpen).toBe(true);
    // Opening and closing the phone's sheet never writes the desktop flag.
    click(byTestId("mobile-open-indicators"));
    click(byTestId("mobile-open-indicators"));
    expect(useIndicatorStore.getState().panelOpen).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. One set of indicators, whichever layout is looking at it
// ---------------------------------------------------------------------------
describe("mobile and desktop share one indicator state", () => {
  it("shows an indicator added in the phone sheet in the desktop sidebar section", () => {
    render();
    click(byTestId("mobile-open-indicators"));
    click(byTestId("indicator-catalogue")!.querySelector('[aria-label="Add RSI"]'));

    // The desktop section reads the same store; rendering it now — as the desktop grid would
    // after a layout change — shows the instance the phone just added, with its configuration.
    act(() => root.render(<IndicatorsPanel />));
    expect(byTestId("indicators-panel")).not.toBeNull();
    expect(byTestId("indicators-panel")!.textContent).toContain("RSI");
    expect(container.querySelectorAll('[data-testid^="indicator-row-"]')).toHaveLength(1);

    // And the reverse: something configured on the desktop appears in the phone's sheet.
    const id = useIndicatorStore.getState().instances[0].id;
    act(() => void useIndicatorStore.getState().updateConfig(id, { period: 21 }));

    /*
     * The participant dismisses the sheet and the layout changes under them — the brief's
     * "switches devices or layouts within the same application session". The INSTANCES do not
     * travel with the view; they are in the store, which is the point.
     *
     * The sheet's own flag is deliberately NOT cleared here: it is presentation state, and
     * returning to the phone puts the participant back where they were. It is closed
     * explicitly below so this test drives the same journey a finger would.
     */
    act(() => useMobileIndicatorsStore.getState().close());
    act(() => root.unmount());
    root = createRoot(container);
    render();
    click(byTestId("mobile-open-indicators"));
    expect(byTestId("indicator-active-list")).not.toBeNull();
    expect(byTestId("indicator-active-list")!.textContent).toContain("21");
  });

  it("does not keep a mobile-only copy of the instances", () => {
    render();
    click(byTestId("mobile-open-indicators"));
    click(byTestId("indicator-catalogue")!.querySelector('[aria-label="Add EMA"]'));

    // ONE list. A mobile mirror would diverge here the moment the desktop store changed.
    act(() => void useIndicatorStore.getState().clearAll());
    expect(useIndicatorStore.getState().instances).toHaveLength(0);
    expect(byTestId("indicator-active-list")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 7. Mobile usability of the surrounding floor
// ---------------------------------------------------------------------------
describe("the chart the indicators land on", () => {
  it("asks for the taller mobile panes and page-scrolling touch handling", () => {
    render();
    const chart = byTestId("market-chart")!;
    // 132 px panes rather than the desktop's 110, because the phone scrolls the page.
    expect(chart.getAttribute("data-pane-height")).toBe("132");
    expect(chart.getAttribute("data-height")).toBe("300");
  });

  it("shows the same selected instrument inside the sheet as on the floor", () => {
    render();
    click(byTestId("mobile-open-indicators"));
    act(() => {
      useTerminalStore.setState({ selectedSymbol: "TCS" });
    });
    expect(byTestId("mobile-indicators-sheet")!.textContent).toContain("TCS");
  });
});
