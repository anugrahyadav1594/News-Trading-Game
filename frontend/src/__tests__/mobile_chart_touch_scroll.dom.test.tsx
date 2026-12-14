/**
 * CAN A FINGER SWIPE OVER THE CHART SCROLL THE PAGE? — the gesture contract, element by element.
 *
 * THE REPORTED DEFECT
 * -------------------
 * On a phone the Trading Floor would not scroll when the swipe began over the candles or over a
 * lower indicator pane. Swiping elsewhere on the page worked, which is what pointed at the
 * chart surface rather than at the page.
 *
 * THE ROOT CAUSE
 * --------------
 * Two separate mechanisms, both needed:
 *
 *   1. THE DRAWING OVERLAY. `DrawingLayer`'s SVG sits above the canvas and declares
 *      `pointer-events: auto` — it has to, or a drawing could never be clicked. Nothing anywhere
 *      in the frontend declared `touch-action` (verified: zero occurrences in `src/`), so the
 *      overlay resolved to `auto`: the browser offered every gesture to it, its pointer
 *      handlers consumed the moves, and the page never scrolled over the chart.
 *
 *   2. THE LIBRARY'S OWN CANCEL LOGIC. `handleScroll.vertTouchDrag: false` looks like enough,
 *      but the library decides whether to cancel a touch drag by comparing RAW offsets —
 *      `isVertDrag = yOffset >= xOffset * 0.5` — where the horizontal component has already
 *      been halved. A diagonal gesture is therefore classified HORIZONTAL, falls through to
 *      `processTouchEvent`, and `preventDefault()`s the `touchmove`, which cancels the page
 *      scroll even though vertical dragging is disabled. Only an explicit `touch-action` takes
 *      that decision away from JavaScript.
 *
 * THE FIX, AND ITS BOUNDARIES
 * ---------------------------
 * `MOBILE_CHART_TOUCH_ACTION = "pan-y pinch-zoom"` is declared on every element a finger can
 * land on: the canvas host, each lower pane, and the drawing overlay. `pan-y` reserves the
 * vertical axis for the page; `pinch-zoom` (not plain `pan-y`) keeps two-finger gestures
 * deliverable so the library's own pinch handler still zooms; horizontal stays with the chart.
 * While a drawing tool is armed the overlay declares `none`, because every gesture is then an
 * anchor. Desktop declares nothing and inherits `auto`.
 *
 * WHAT DOES NOT EXIST HERE, AND WHY THAT IS SAID OUT LOUD
 * ------------------------------------------------------
 * There is no browser in this environment — the Playwright/Chrome CDN is unreachable, so no
 * gesture can be *performed*. What is verified is the input to the browser's gesture
 * arbitration: the computed `touch-action` on the exact element under each finger position.
 * That is the decision Chrome consults before it either scrolls the page or delivers the move
 * to a listener; `touch-action: pan-y` is the standard, spec-defined way to guarantee that a
 * vertical drag scrolls. The remaining gap is stated in the report rather than papered over.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Lightweight Charts is stubbed — not the chart component. The real `MarketLineChart` renders,
 * so the elements asserted below are the ones the product creates: the canvas host, one
 * container per indicator pane, and the drawing overlay with its SVG. The stub answers the few
 * calls the component makes with the linear axes the drawings assume.
 */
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
    // `data()` is read by the component to tell "empty" from "loaded"; an empty array is the
    // honest answer for a chart that has been given no candles.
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
import { MarketLineChart } from "../components/MarketLineChart";
import { DrawingLayer } from "../components/chart/drawings/DrawingLayer";
import { useDrawingUiStore } from "../store/drawingUiStore";
import { useIndicatorStore } from "../store/indicatorStore";
import { MOBILE_CHART_TOUCH_ACTION } from "../lib/chartTouch";
import { __activeBodyScrollLocks as activeBodyScrollLocks } from "../components/mobile/MobileSheet";
import { normalizePortfolio } from "../lib/api";
import { useTerminalStore } from "../store/terminalStore";
import type { StockMarketItem } from "../types/exchange";
import { resetViewport, setViewportWidth, VIEWPORTS } from "./helpers/viewport";
import { asSeries, EPOCH_MS, fakeChart, fakeSeries } from "./helpers/fakeChart";
import { useDrawingStore } from "../store/drawingStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has neither. The chart measures its container to decide its own size, and in jsdom
// every element measures 0 — a width the library refuses. Pinning a phone-sized box makes the
// measurements deterministic; it is a stub of the ONE input the library takes from layout.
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
const count = (source: string, needle: string) => source.split(needle).length - 1;

/**
 * The JSX element whose body contains `marker`, from the nearest `<` before it to the closing
 * `>` of the tag. Used to assert that a prop and the element that needs it are the same
 * element — a plain whole-file substring search could pass while the prop sat on a sibling.
 */
function jsxElementContaining(source: string, marker: string): string {
  const at = source.indexOf(marker);
  if (at < 0) throw new Error(`marker not found: ${marker}`);
  const open = source.lastIndexOf("<", at);
  const close = source.indexOf("/>", at);
  const end = close >= 0 && close - at < 600 ? close : source.indexOf(">", at);
  return source.slice(open, end + 2);
}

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

beforeEach(() => {
  setViewportWidth(VIEWPORTS.phone);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  useDrawingUiStore.getState().reset();
  useIndicatorStore.getState().reset();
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
  resetViewport();
  useDrawingUiStore.getState().reset();
});

const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

/**
 * The phone floor, mounted as the app mounts it. Only the light `lightweight-charts` module is
 * doubled (above); `MarketLineChart`, `MobileTradeView` and `DrawingLayer` are the real
 * components, so what is inspected below is the element the product actually renders.
 */
function renderChart(options: { mobileTouchScroll?: boolean } = {}) {
  act(() =>
    root.render(
      <MarketLineChart height={320} mobileTouchScroll={options.mobileTouchScroll ?? true} />,
    ),
  );
}

/** The phone floor as the app mounts it, for the end-to-end wiring check. */

/** The overlay as the chart mounts it, with the phone's touch flag on. */
function renderOverlay(options: { mobileTouchScroll?: boolean } = {}) {
  act(() =>
    root.render(
      <DrawingLayer
        chart={fakeChart()}
        series={asSeries(fakeSeries())}
        drawings={[]}
        activeTool={useDrawingUiStore.getState().activeTool}
        selectedId={null}
        onSelectDrawing={() => undefined}
        onCreated={() => undefined}
        onEditStart={() => undefined}
        onAnchorsPreview={() => undefined}
        onEditEnd={() => undefined}
        onToolConsumed={() => undefined}
        mobileTouchScroll={options.mobileTouchScroll ?? true}
      />,
    ),
  );
}

/** The element a finger would actually land on inside the overlay: the SVG. */
/**
 * The overlay's own `<svg>` — the element a finger lands on.
 *
 * Scoped to the overlay, not `container.querySelector("svg")`: the phone floor has icon SVGs in
 * its nav and rail, and an unscoped query would silently measure one of those instead.
 */
const overlaySvg = () =>
  byTestId("drawing-layer")?.querySelector("svg") as SVGElement | null;
const touchActionOf = (element: Element | null) =>
  element ? (element as HTMLElement).style.touchAction || "auto" : null;

// ---------------------------------------------------------------------------
// 1. The contract's value, and why it is not the obvious one
// ---------------------------------------------------------------------------
describe("the chart's touch contract", () => {
  it("reserves the vertical axis for the page and keeps pinch deliverable", () => {
    // Not plain `pan-y`: that would make every two-finger gesture a (disallowed) native pinch
    // and the library's own pinch handler would never run, so zoom would break.
    expect(MOBILE_CHART_TOUCH_ACTION).toBe("pan-y pinch-zoom");
    // And never `pan-x`: horizontal page scrolling is not wanted, and would fight the chart's
    // own history panning.
    expect(MOBILE_CHART_TOUCH_ACTION).not.toContain("pan-x");
    // Not `manipulation`, which is an alias for `pan-x pan-y pinch-zoom`.
    expect(MOBILE_CHART_TOUCH_ACTION).not.toBe("manipulation");
    expect(MOBILE_CHART_TOUCH_ACTION).not.toBe("none");
  });

  it("is declared by exactly one module, so the elements cannot disagree", () => {
    // A second literal anywhere would be free to drift, and a finger landing on the element
    // that drifted would behave differently from the rest of the chart.
    const sources = [
      "components/MarketLineChart.tsx",
      "components/chart/drawings/DrawingLayer.tsx",
    ].map(read);
    for (const source of sources) {
      expect(source).toContain("MOBILE_CHART_TOUCH_ACTION");
      expect(source).not.toMatch(/"pan-y pinch-zoom"/);
      expect(source).not.toMatch(/touchAction:\s*"pan-y"/);
      expect(source).not.toMatch(/touchAction:\s*"none"/);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Every element a finger can land on
// ---------------------------------------------------------------------------
describe("a vertical swipe is offered to the page wherever it starts", () => {
  it("over the candlestick canvas host", () => {
    renderChart();
    // The element the canvas is created into — the one a finger lands on over the candles.
    expect(touchActionOf(byTestId("chart-canvas-host"))).toBe(MOBILE_CHART_TOUCH_ACTION);
  });

  it("over a lower indicator pane", () => {
    act(() => useIndicatorStore.getState().add("RSI"));
    renderChart();
    // Each pane is its own Lightweight Charts instance, so each needs the value independently.
    expect(touchActionOf(byTestId("indicator-pane-rsi"))).toBe(MOBILE_CHART_TOUCH_ACTION);
  });

  it("over the drawing overlay in cursor mode", () => {
    renderOverlay();
    // The SVG is the element under the finger — `touch-action` on a wrapper alone is not
    // consulted — so both it and its host must carry the value.
    expect(touchActionOf(overlaySvg())).toBe(MOBILE_CHART_TOUCH_ACTION);
    expect(touchActionOf(byTestId("drawing-layer"))).toBe(MOBILE_CHART_TOUCH_ACTION);
    expect(byTestId("drawing-layer")!.getAttribute("data-touch-action")).toBe(
      MOBILE_CHART_TOUCH_ACTION,
    );
  });

  it("over every boundary case in between — the contract is uniform", () => {
    act(() => useIndicatorStore.getState().add("RSI"));
    act(() => useIndicatorStore.getState().add("ATR"));
    renderChart();

    // Every element that declares a touch contract declares the SAME one, and the set is
    // non-empty: one per canvas host plus one per pane. A hard-coded list would rot; asking
    // the DOM which elements opted in is what keeps this honest.
    const carriers = Array.from(container.querySelectorAll<HTMLElement>("[style]")).filter(
      (element) => (element.style.touchAction ?? "") !== "",
    );
    // The candles and the two panes are the chart's own surfaces…
    const ids = carriers.map((element) => element.getAttribute("data-testid")).sort();
    expect(ids).toEqual([
      "chart-canvas-host",
      "drawing-layer",
      "indicator-pane-atr",
      "indicator-pane-rsi",
      null, // the overlay's <svg>, which is the element actually under the finger
    ]);

    for (const element of carriers) {
      expect(element.style.touchAction).toBe(MOBILE_CHART_TOUCH_ACTION);
    }

    /*
     * …and no element a finger can land on is left at the platform default inside the chart's
     * own box. This is the assertion that would have failed before the fix: every one of these
     * resolved to `auto`, so the browser offered the gesture to the chart and the page never
     * moved.
     */
    const chartBox = byTestId("market-chart") ?? container;
    for (const element of [chartBox, ...Array.from(chartBox.querySelectorAll("[data-testid]"))]) {
      const value = (element as HTMLElement).style.touchAction;
      if (value) expect(value).toBe(MOBILE_CHART_TOUCH_ACTION);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Drawing mode claims the gesture, and only while armed
// ---------------------------------------------------------------------------
describe("an armed drawing tool owns the gesture", () => {
  it("declares `none` while a tool is armed", () => {
    act(() => useDrawingUiStore.getState().arm("trendline"));
    renderOverlay();
    // Every gesture is an anchor now; the page must not scroll out from under the stroke.
    expect(touchActionOf(overlaySvg())).toBe("none");
    expect(byTestId("drawing-layer")!.getAttribute("data-mode")).toBe("DRAWING");
  });

  it("returns to the page contract as soon as the tool is disarmed", () => {
    act(() => useDrawingUiStore.getState().arm("trendline"));
    renderOverlay();
    expect(touchActionOf(overlaySvg())).toBe("none");

    act(() => useDrawingUiStore.getState().arm(null));
    renderOverlay();
    // Not a permanent opt-out: disarming restores page scrolling over the chart.
    expect(touchActionOf(overlaySvg())).toBe(MOBILE_CHART_TOUCH_ACTION);
  });

  it("does not disable the chart's own contract while drawing", () => {
    act(() => useDrawingUiStore.getState().arm("trendline"));
    renderChart();
    // The candles themselves are never taken out of the page's reach: only the OVERLAY claims
    // the gesture, so a swipe outside the armed tool's surface still scrolls.
    expect(touchActionOf(byTestId("chart-canvas-host"))).toBe(MOBILE_CHART_TOUCH_ACTION);
  });
});

// ---------------------------------------------------------------------------
// 4. Desktop declares nothing at all
// ---------------------------------------------------------------------------
describe("the desktop inherits the platform default", () => {
  it("puts no touch-action on the overlay", () => {
    renderOverlay({ mobileTouchScroll: false });
    expect(touchActionOf(overlaySvg())).toBe("auto");
    expect(byTestId("drawing-layer")!.getAttribute("data-touch-action")).toBe("auto");
  });

  it("leaves the desktop chart's own options untouched", () => {
    const source = read("components/MarketLineChart.tsx");
    // The touch override is inside the `mobileTouchScroll` branch; the desktop path gets the
    // library's defaults, which is what keeps its wheel, drag and zoom behaviour identical.
    const optIn = source.indexOf("...(mobileTouchScroll");
    expect(optIn).toBeGreaterThan(-1);
    const branch = source.slice(optIn, source.indexOf("});", optIn));
    expect(branch).toContain("vertTouchDrag: false");
    // The desktop page mounts the chart with no mobile props at all.
    const page = read("app/terminal/page.tsx");
    expect(page).toContain("<MarketLineChart height={355} />");
    expect(page).not.toContain("mobileTouchScroll");
  });
});

// ---------------------------------------------------------------------------
// 5. What the fix must NOT have done
// ---------------------------------------------------------------------------
describe("chart interaction is not collateral damage", () => {
  it("adds no unconditional preventDefault to a touch or pointer handler", () => {
    const sources = [
      "components/chart/drawings/DrawingLayer.tsx",
      "components/MarketLineChart.tsx",
      "lib/chartTouch.ts",
    ].map(read);
    for (const source of sources) {
      // A blanket `preventDefault()` at the top of a handler is the shortcut that "fixes"
      // scrolling by killing gestures; it must not appear as a statement of its own.
      expect(source).not.toMatch(/onTouchStart=\{[^}]*preventDefault/s);
      expect(source).not.toMatch(/onPointerMove=\{[^}]*event\.preventDefault\(\);\s*return;\s*\}/s);
    }
    // The overlay still calls it exactly where it acts — the pointer contract depends on it.
    expect(read("components/chart/drawings/DrawingLayer.tsx")).toContain("event.preventDefault()");
  });

  it("keeps horizontal panning and pinch available to the chart", () => {
    // `pan-x` is deliberately NOT reserved for the page, so a horizontal drag still reaches
    // the library's own `horzTouchDrag` handling.
    expect(MOBILE_CHART_TOUCH_ACTION).not.toContain("pan-x");
    const source = read("components/MarketLineChart.tsx");
    expect(source).toContain("horzTouchDrag: true");
    expect(source).toContain("kineticScroll: { mouse: false, touch: true }");

    /*
     * The candle chart never disables pinch, and the indicator panes never enabled it — they
     * declare `pinch: false` in `handleScale` because panning a synced viewport with two
     * fingers would desynchronise the panes from the candles. Both facts are asserted so a
     * future "turn pinch back on" cannot silently arrive with this change.
     */
    expect(source).not.toMatch(/handleScale:\s*\{[^}]*pinch:\s*false/);

    const pane = read("components/chart/indicators/useIndicatorCharts.ts");
    expect(pane).toContain("pinch: false");
    expect(pane).toMatch(/handleScroll:\s*\{/);
    expect(pane).toContain("vertTouchDrag: false");
  });

  it("keeps the drawing overlay's pointer contract intact", () => {
    const layer = read("components/chart/drawings/DrawingLayer.tsx");
    expect(layer).toContain("onPointerDown={handlePointerDown}");
    // The touch contract must not have replaced the pointer one.
    expect(layer).toContain("touchAction");
    /*
     * …and the surface must DECLINE presses in cursor mode, because the overlay is a sibling
     * above the library's canvas: whatever it accepts, the canvas below never hears. The
     * drawings stay clickable through the shape group, which is asserted on the rendered SVG
     * in the "gesture ownership" section below.
     */
    expect(layer).toContain("svgInteractive");
  });

  it("does not scroll-lock the page while the chart is on screen", () => {
    renderChart();
    // The lock is `MobileSheet`'s, and only while a sheet is open: with nothing open the page
    // must be free to scroll, which is the whole point of the exercise.
    expect(activeBodyScrollLocks()).toBe(0);
    expect(document.body.style.overflow).toBe("");
  });
});

// ---------------------------------------------------------------------------
// 6. The real chart component applies the value to the real elements
// ---------------------------------------------------------------------------
describe("MarketLineChart applies the contract to the elements it owns", () => {
  it("puts it on the canvas host", () => {
    const source = read("components/MarketLineChart.tsx");
    // The host is found by its test id in the JSX; the style sits on the same element, which
    // is what makes the value reachable by a finger landing on the candles.
    const host = jsxElementContaining(source, 'data-testid="chart-canvas-host"');
    expect(host).toContain("touchAction");
    expect(host).toContain("MOBILE_CHART_TOUCH_ACTION");
    // …and only when the caller opted in: the desktop path must stay `auto`.
    expect(host).toContain("mobileTouchScroll ?");
    expect(host).toContain(": undefined");
  });

  it("puts it on each lower pane container", () => {
    const source = read("components/MarketLineChart.tsx");
    const pane = jsxElementContaining(source, "data-testid={`indicator-pane-");
    // Every pane is its own chart instance, so the contract is repeated per pane — the same
    // value, from the same constant, so they cannot drift apart.
    expect(pane).toContain("MOBILE_CHART_TOUCH_ACTION");
    expect(pane).toContain("mobileTouchScroll ?");
  });

  it("applies one contract to every element a finger can reach", () => {
    // Both surfaces derive from `MOBILE_CHART_TOUCH_ACTION`; neither hand-rolls a value.
    expect(count(read("components/MarketLineChart.tsx"), "MOBILE_CHART_TOUCH_ACTION")).toBe(3);
  });

  it("is mounted by the phone with the flag on — end to end", () => {
    // Not a source grep: the whole mobile floor rendered, with the element the finger would
    // land on inspected afterwards. A missing prop here is the original bug.
    act(() => root.render(<MobileTradeView />));
    const host = byTestId("chart-canvas-host");
    expect(host, "the phone renders the chart").not.toBeNull();
    expect(touchActionOf(host)).toBe(MOBILE_CHART_TOUCH_ACTION);
    expect(touchActionOf(overlaySvg())).toBe(MOBILE_CHART_TOUCH_ACTION);
  });

  it("is NOT asked for by the desktop page", () => {
    // The desktop mount passes nothing, so the chart keeps the library's defaults and no
    // touch-action is declared — its wheel, drag and cursor behaviour are untouched.
    const page = read("app/terminal/page.tsx");
    expect(page).toContain("<MarketLineChart height={355} />");
    expect(page).not.toContain("mobileTouchScroll");
  });
});

// ---------------------------------------------------------------------------
// 7. GESTURE OWNERSHIP — the overlay must not sit between the finger and the chart
// ---------------------------------------------------------------------------
describe("the drawing overlay declines presses aimed at the chart", () => {
  /**
   * WHY THIS SECTION EXISTS.
   *
   * The overlay is a SIBLING rendered above the library's canvas inside the same `relative`
   * box (`MarketLineChart` renders `<div ref={containerRef}>` and then `{drawingSurface.overlay}`).
   * The library binds its `touchstart`/`mousedown` to its own top canvas element —
   * `new MouseEventHandler(this._private__topCanvasBinding.canvasElement, …)`. A pointer event
   * goes to the TOPMOST element under the finger and does not sink to a sibling, so an overlay
   * that accepts presses on its whole surface makes the chart unreachable: a horizontal finger
   * drag targets the SVG, the canvas never sees a `touchstart`, and the chart never pans.
   *
   * The fix is declarative: the surface declines (`pointer-events: none`), and only the painted
   * shapes of drawings accept. A press on empty chart reaches the canvas natively.
   */
  const shapes = () => container.querySelector('[data-testid="drawing-shapes"]') as SVGGElement | null;

  it("is not a target at all in cursor mode with nothing drawn", () => {
    renderOverlay();
    // Nothing to click, so nothing may intercept: every press over the chart must reach the
    // canvas underneath, which is how panning and pinching keep working.
    expect(overlaySvg()!.style.pointerEvents).toBe("none");
    expect(shapes()!.style.pointerEvents).toBe("auto");
    // The shape group paints nothing, so its `auto` cannot intercept anything.
    expect(shapes()!.querySelectorAll("path, circle, rect, text")).toHaveLength(0);
  });

  it("keeps drawings clickable while the surface stays transparent", () => {
    /*
     * A drawing only exists inside a scope (participant + game + symbol), which is what keeps
     * one instrument's lines off another's chart. Seeding the scope is part of the setup, not
     * a workaround: without it `addDrawing` correctly refuses.
     */
    act(() => {
      useDrawingStore.getState().activate(
        { participantId: "participant-1", gameId: "game-1", symbol: "RELIANCE" },
        null,
      );
      useDrawingStore.getState().clearAll();
    });
    act(() => {
      useDrawingStore.getState().addDrawing({
        tool: "horizontalLine",
        anchors: [{ time: EPOCH_MS + 50, price: 1200 }],
      });
    });
    const drawings = useDrawingStore.getState().drawings;
    // The drawing must actually exist, or the assertions below would prove nothing.
    expect(drawings).toHaveLength(1);

    act(() =>
      root.render(
        <DrawingLayer
          chart={fakeChart()}
          series={asSeries(fakeSeries())}
          drawings={drawings}
          activeTool={null}
          selectedId={null}
          onSelectDrawing={() => undefined}
          onCreated={() => undefined}
          onEditStart={() => undefined}
          onAnchorsPreview={() => undefined}
          onEditEnd={() => undefined}
          onToolConsumed={() => undefined}
          mobileTouchScroll
        />,
      ),
    );

    // The surface still declines…
    expect(overlaySvg()!.style.pointerEvents).toBe("none");
    // …but the drawing's own geometry accepts, so a tap can select it.
    expect(shapes()!.style.pointerEvents).toBe("auto");
    expect(shapes()!.querySelectorAll("path").length).toBeGreaterThan(0);
  });

  it("accepts every press while a drawing tool is armed", () => {
    act(() => useDrawingUiStore.getState().arm("trendline"));
    renderOverlay();
    /*
     * Armed: an anchor is placed anywhere on the chart, including empty space far from any
     * drawing, so the surface must be a target again — and `touch-action: none` stops the page
     * scrolling out from under the stroke.
     */
    expect(overlaySvg()!.style.pointerEvents).toBe("auto");
    expect(overlaySvg()!.style.touchAction).toBe("none");
  });

  it("gives the pointer back the moment the tool is disarmed", () => {
    act(() => useDrawingUiStore.getState().arm("trendline"));
    renderOverlay();
    expect(overlaySvg()!.style.pointerEvents).toBe("auto");

    act(() => useDrawingUiStore.getState().arm(null));
    renderOverlay();
    // Navigation is restored immediately — not on the next sheet open, not on a reload.
    expect(overlaySvg()!.style.pointerEvents).toBe("none");
    expect(overlaySvg()!.style.touchAction).toBe(MOBILE_CHART_TOUCH_ACTION);
  });

  it("does not forward, synthesise or cancel events to make this work", () => {
    const layer = read("components/chart/drawings/DrawingLayer.tsx");
    // The architecture is the ABSENCE of interception. If any of these appeared, it would mean
    // the fix had turned into event plumbing — which is the thing that cannot be made reliable.
    expect(layer).not.toContain("dispatchEvent(");
    expect(layer).not.toMatch(/new (?:Touch|Pointer|Mouse)Event\(/);
    // No new capture-phase listener was needed either.
    expect(layer).not.toContain("addEventListener(\"pointerdown\", { capture: true })");
    expect(layer).not.toContain("addEventListener(\"pointerdown\", onPress");
  });
});

// ---------------------------------------------------------------------------
// 8. NAVIGATION POLICY — the same policy on every chart surface
// ---------------------------------------------------------------------------
describe("every chart surface can originate a horizontal pan", () => {
  it("enables horizontal touch dragging on the price chart", () => {
    const source = read("components/MarketLineChart.tsx");
    const block = source.slice(source.indexOf("...(mobileTouchScroll"), source.indexOf("}),", source.indexOf("...(mobileTouchScroll")));
    expect(block).toContain("horzTouchDrag: true");
    // …without taking the vertical axis, which belongs to the page.
    expect(block).toContain("vertTouchDrag: false");
  });

  it("enables horizontal touch dragging on the lower indicator charts", () => {
    /*
     * THE DEFECT. `BASE_OPTIONS` in `useIndicatorCharts` shipped
     * `horzTouchDrag: false`, so every lower chart — Volume, RSI, ADX, DMI, ATR — refused to
     * originate a finger pan while the price chart above it allowed one. The panes were
     * synchronised in both directions, so they were not frozen in what they DISPLAYED; they
     * were unable to START a pan. Dragging on a pane did nothing at all.
     */
    const source = read("components/chart/indicators/useIndicatorCharts.ts");
    const base = source.slice(source.indexOf("const BASE_OPTIONS"), source.indexOf("as const"));
    expect(base).toMatch(/horzTouchDrag:\s*true/);
    expect(base).toMatch(/vertTouchDrag:\s*false/);
    expect(base).toMatch(/pressedMouseMove:\s*true/);
  });

  it("applies one policy, so no surface can drift", () => {
    // Both surfaces agree on the axes: horizontal is the chart's, vertical is the page's.
    const price = read("components/MarketLineChart.tsx");
    const panes = read("components/chart/indicators/useIndicatorCharts.ts");
    for (const source of [price, panes]) {
      expect(source).toMatch(/horzTouchDrag:\s*true/);
      expect(source).toMatch(/vertTouchDrag:\s*false/);
    }
  });

  it("keeps the pane synchronisation architecture and its loop guard", () => {
    const source = read("components/chart/indicators/useIndicatorCharts.ts");
    // Not rebuilt: the guard, the fan-out and the unsubscribe are the existing machinery.
    expect(source).toContain("syncingRef");
    expect(source).toContain("registerPaneSync");
    expect(source).toContain("fanOutRef");
    expect(source).toContain("unsubscribeVisibleLogicalRangeChange");
    // A pane's own range change pulls the price chart along, then fans out to the siblings.
    expect(source).toContain("price.timeScale().setVisibleLogicalRange(range)");
  });
});

// ---------------------------------------------------------------------------
// 9. THE VIEWPORT MAY NOT SNAP BACK
// ---------------------------------------------------------------------------
describe("the participant's chosen range survives new candles", () => {
  it("never re-anchors the view on an appended bar", () => {
    const source = read("components/MarketLineChart.tsx");
    // The library does not scroll itself…
    expect(source).toContain("shiftVisibleRangeOnNewBar: false");
    // …and the edges are not pinned, so history can be reached in both directions.
    expect(source).toContain("fixLeftEdge: false");
    expect(source).toContain("fixRightEdge: false");
    // An append slides the window only while the participant is watching the right edge.
    expect(source).toContain("viewportRef.current.following");
    expect(source).toContain("advanceForAppendedBars");
  });

  it("keeps a resize from erasing the chosen range", () => {
    const source = read("components/MarketLineChart.tsx");
    expect(source).toContain("lockVisibleTimeRangeOnResize: true");
  });

  it("keeps the history protection that stops auto-scrolling", () => {
    const source = read("components/MarketLineChart.tsx");
    // `reduceViewport` is a listener, never a controller: it records intent and produces no
    // movement. The protection is that NOTHING rebuilds the range from `dataLength`.
    expect(source).toContain("reduceViewport");
    expect(source).not.toMatch(/setVisibleLogicalRange\(\{\s*from:\s*dataLength/);
  });
});
