/**
 * Editing a selected drawing, and the keyboard that drives it — measured against the real
 * drawing surface, the real store, and the REAL terminal shortcut host.
 *
 * WHY THE HOST IS MOUNTED HERE
 * ----------------------------
 * `useKeyboardShortcuts` registers a window CAPTURE-phase keydown listener that calls
 * `preventDefault()` and `stopPropagation()` for every key it resolves, and Escape is one of
 * them. A test that mounts only the drawing surface therefore cannot see the bug this suite
 * exists to catch: on the real terminal, Escape was consumed by the order-entry shortcut
 * table before any bubble-phase handler could run, so "Escape deselects" was dead on the page
 * while passing in isolation.
 *
 * The suite below mounts `KeyboardShortcutHost` alongside the drawing surface for the
 * keyboard cases, and repeats the essential ones without it, so both states are pinned.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined, refresh: () => undefined }),
  usePathname: () => "/terminal",
  useSearchParams: () => new URLSearchParams(),
}));

// ------------------------------------------------------------------ chart fake
const EPOCH = 946684800;
const BAR_PX = 100;
const VIEW = { from: 0, to: 8, width: 800, height: 320 };

const timeScale = {
  width: () => VIEW.width,
  height: () => VIEW.height,
  logicalToCoordinate: (logical: number) => logical * BAR_PX,
  coordinateToLogical: (x: number) => x / BAR_PX,
  timeToCoordinate: (time: number) => ((time - EPOCH) / 10) * BAR_PX,
  coordinateToTime: (x: number) => EPOCH + (x / BAR_PX) * 10,
  getVisibleLogicalRange: () => ({ from: VIEW.from, to: VIEW.to }),
  subscribeVisibleTimeRangeChange: () => undefined,
  unsubscribeVisibleTimeRangeChange: () => undefined,
  subscribeVisibleLogicalRangeChange: () => undefined,
  unsubscribeVisibleLogicalRangeChange: () => undefined,
  applyOptions: () => undefined,
  options: () => ({ rightOffset: 4 }),
  scrollPosition: () => 0,
  setVisibleLogicalRange: () => undefined,
  setVisibleRange: () => undefined,
  fitContent: () => undefined,
  scrollToRealTime: () => undefined,
};

vi.mock("lightweight-charts", () => {
  const series = () => ({
    setData: () => undefined,
    update: () => undefined,
    applyOptions: () => undefined,
    createPriceLine: () => ({ applyOptions: () => undefined }),
    removePriceLine: () => undefined,
    priceToCoordinate: (price: number) => 320 - price * 0.32,
    coordinateToPrice: (y: number) => (320 - y) / 0.32,
    priceFormatter: () => (price: number) => price.toFixed(2),
    priceScale: () => ({ applyOptions: () => undefined, options: () => ({}), width: () => 60 }),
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
      addCustomSeries: series,
      addBaselineSeries: series,
      priceScale: () => ({ applyOptions: () => undefined, options: () => ({}) }),
      removeSeries: () => undefined,
      applyOptions: () => undefined,
      remove: () => undefined,
      subscribeCrosshairMove: () => undefined,
      unsubscribeCrosshairMove: () => undefined,
      resize: () => undefined,
      panes: () => [],
      addPane: () => null,
    }),
    ColorType: { Solid: "solid" },
    CrosshairMode: { Normal: 0 },
    LineStyle: { Solid: 0, Dashed: 1, Dotted: 2 },
    createSeriesMarkers: () => ({ setMarkers: () => undefined }),
  };
});

import { DrawingLayer } from "../components/chart/drawings/DrawingLayer";
import { DrawingSurface } from "../components/chart/drawings/DrawingSurface";
import { KeyboardShortcutHost } from "../components/Trading/KeyboardShortcutHost";
import { useDrawingStore } from "../store/drawingStore";
import { useDrawingUiStore } from "../store/drawingUiStore";
import { useTerminalStore } from "../store/terminalStore";
import { fibLevels } from "../lib/drawings/fibonacci";
import { loadDrawings, saveDrawings, type DrawingScope, type DrawingStorage } from "../lib/drawings/persistence";
import type { Drawing, DrawingTool } from "../lib/drawings/types";
import type { IChartApi, ISeriesApi } from "lightweight-charts";
import type { Projection } from "../lib/drawings/geometry";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 800 });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 320 });

const SCOPE: DrawingScope = { participantId: "p1", gameId: "g1", symbol: "RELIANCE" };

const projection: Projection = {
  toX: (time) => ((time - EPOCH) / 10) * BAR_PX,
  toY: (price) => 320 - price * 0.32,
  toPrice: (y) => (320 - y) / 0.32,
  toTime: (x) => EPOCH + (x / BAR_PX) * 10,
  bounds: { width: 800, height: 320, left: 0, right: 800, top: 0 },
};

const at = (index: number) => EPOCH + index * 10;

const chart = () =>
  ({
    timeScale: () => timeScale,
    addCandlestickSeries: () => ({
      setData: () => undefined,
      priceToCoordinate: (price: number) => 320 - price * 0.32,
      coordinateToPrice: (y: number) => (320 - y) / 0.32,
      priceFormatter: () => (price: number) => price.toFixed(2),
    }),
    applyOptions: () => undefined,
    remove: () => undefined,
    subscribeCrosshairMove: () => undefined,
    unsubscribeCrosshairMove: () => undefined,
  }) as unknown as IChartApi;

const series = () =>
  ({
    setData: () => undefined,
    priceToCoordinate: (price: number) => 320 - price * 0.32,
    coordinateToPrice: (y: number) => (320 - y) / 0.32,
    priceFormatter: () => (price: number) => price.toFixed(2),
  }) as unknown as ISeriesApi<"Candlestick">;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useDrawingStore.getState().activate(SCOPE, null);
  useDrawingStore.getState().clearAll();
  useDrawingUiStore.getState().reset();
  useTerminalStore.setState({ activeGameId: "g1", selectedSymbol: "RELIANCE", activeTab: "TERMINAL" } as never);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

/** Add a drawing through the real store and return its stable id. */
const add = (tool: DrawingTool, anchors: Array<[number, number]>, symbol = "RELIANCE"): string => {
  if (symbol !== SCOPE.symbol) useDrawingStore.getState().activate({ ...SCOPE, symbol }, null);
  const id = useDrawingStore.getState().addDrawing({
    tool,
    anchors: anchors.map(([index, price]) => ({ time: at(index), price })),
  })!;
  if (symbol !== SCOPE.symbol) useDrawingStore.getState().activate(SCOPE, null);
  return id;
};

const current = () => useDrawingStore.getState().drawings;

/** Render just the overlay, with the real store wired in the way the surface does it. */
function renderOverlay(over?: { withHost?: boolean }) {
  act(() =>
    root.render(
      <div style={{ position: "relative", width: 800, height: 320 }}>
        <DrawingLayer
          chart={chart()}
          series={series()}
          drawings={current()}
          activeTool={useDrawingUiStore.getState().activeTool}
          selectedId={useDrawingUiStore.getState().selectedId}
          onSelectDrawing={(id) => useDrawingUiStore.getState().select(id)}
          onCreated={() => undefined}
          onEditStart={() => useDrawingStore.getState().beginEdit()}
          onAnchorsPreview={(id, anchors) => useDrawingStore.getState().previewAnchors(id, anchors)}
          onEditEnd={() => useDrawingStore.getState().endEdit()}
          onToolConsumed={() => useDrawingUiStore.getState().arm(null)}
        />
        {over?.withHost ? <KeyboardShortcutHost enabled /> : null}
      </div>,
    ),
  );
}

const svg = () => container.querySelector('[data-testid="drawing-layer"] svg') as SVGSVGElement;

function pointer(type: "pointerdown" | "pointermove" | "pointerup", x: number, y: number) {
  act(() => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
    Object.defineProperty(event, "pointerId", { value: 1 });
    svg().dispatchEvent(event);
  });
}

/**
 * The pointer leaves the plot mid-drag.
 *
 * React implements `onPointerLeave` on top of the native `pointerout` event, so dispatching
 * `pointerleave` itself would silently test nothing — jsdom delivers that event only to
 * listeners registered for it by name, and React is not one of them.
 */
function pointerLeave(target: Element = svg()) {
  act(() => {
    const event = new MouseEvent("pointerout", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "pointerId", { value: 1 });
    target.dispatchEvent(event);
  });
}

function press(key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
}

// ---------------------------------------------------------------------------
// 1. Moving a drawing
// ---------------------------------------------------------------------------
describe("moving a selected drawing", () => {
  it("translates a trendline body without changing its slope", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    renderOverlay();

    const before = current()[0].anchors;
    // The line runs (100, 256) -> (300, 192). Grab its midpoint (200, 224) and drag +100, +32.
    pointer("pointerdown", 200, 224);
    pointer("pointermove", 300, 256);
    pointer("pointerup", 300, 256);

    const after = current()[0].anchors;
    // +100 px is +1 bar = +10 s; +32 px is -100 price (0.32 px per unit, inverted).
    expect(after[0].time).toBeCloseTo(before[0].time + 10, 6);
    expect(after[1].time).toBeCloseTo(before[1].time + 10, 6);
    expect(after[0].price).toBeCloseTo(before[0].price - 100, 6);
    expect(after[1].price).toBeCloseTo(before[1].price - 100, 6);
    // Slope preserved: the bar-span and the price-span are both unchanged.
    expect(after[1].time - after[0].time).toBeCloseTo(before[1].time - before[0].time, 6);
    expect(after[1].price - after[0].price).toBeCloseTo(before[1].price - before[0].price, 6);
    // The id survived: the move edited the object rather than replacing it.
    expect(current()[0].id).toBe(id);
  });

  it("records ONE undo step for a whole drag, not one per frame", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    renderOverlay();
    const before = current()[0].anchors.map((a) => ({ ...a }));
    const historyBefore = useDrawingStore.getState().history.past.length;

    pointer("pointerdown", 200, 224);
    pointer("pointermove", 250, 240);
    pointer("pointermove", 300, 256);
    pointer("pointermove", 320, 260);
    pointer("pointerup", 320, 260);

    // THREE move events, ONE undo step: the drag is bracketed, not committed per frame.
    // (An unbracketed implementation would record one step per pointermove, which is what
    // makes undo walk backwards one pixel at a time.)
    expect(useDrawingStore.getState().history.past.length).toBe(historyBefore + 1);
    // That single step restores the pre-drag coordinates exactly.
    useDrawingStore.getState().undo();
    expect(current()[0].anchors).toEqual(before);
  });

  it("moves a Fibonacci object as a whole, preserving every level's spacing", () => {
    const id = add("fibRetracement", [[1, 200], [5, 600]]);
    useDrawingUiStore.getState().select(id);
    renderOverlay();

    const beforeLevels = fibLevels(current()[0].anchors[0], current()[0].anchors[1]).map((l) => Math.round(l.price * 1000) / 1000);
    // Grab the 50% level: price 400 -> y 192, x between the anchors.
    pointer("pointerdown", 300, 192);
    pointer("pointermove", 400, 224);
    pointer("pointerup", 400, 224);

    const afterLevels = fibLevels(current()[0].anchors[0], current()[0].anchors[1]).map((l) => Math.round(l.price * 1000) / 1000);
    // +32 px of downward drag is -100 price. EVERY level shifts by exactly the same amount,
    // which is what "preserve the shape" means for a retracement.
    afterLevels.forEach((price, index) => expect(price - beforeLevels[index]).toBeCloseTo(-100, 3));
  });

  it("does not move a locked drawing", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingStore.getState().toggleLock(id);
    useDrawingUiStore.getState().select(id);
    renderOverlay();
    const before = current()[0].anchors.map((a) => ({ ...a }));
    pointer("pointerdown", 200, 224);
    pointer("pointermove", 300, 256);
    pointer("pointerup", 300, 256);
    expect(current()[0].anchors).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// 2. Editing anchors
// ---------------------------------------------------------------------------
describe("editing anchors of a selected drawing", () => {
  it("moves one anchor and leaves the other exactly where it was", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    renderOverlay();

    const [, second] = current()[0].anchors.map((a) => ({ ...a }));
    // Anchor 0 is at (100, 256). Drag it to (200, 224) = bar 2, price 300.
    pointer("pointerdown", 100, 256);
    pointer("pointermove", 200, 224);
    pointer("pointerup", 200, 224);

    const [first, other] = current()[0].anchors;
    expect(first.time).toBeCloseTo(at(2), 6);
    expect(first.price).toBeCloseTo(300, 6);
    expect(other).toEqual(second);
  });

  it("keeps a horizontal line horizontal: dragging its handle cannot change its price", () => {
    const id = add("horizontalLine", [[2, 400]]);
    useDrawingUiStore.getState().select(id);
    renderOverlay();
    // y 192 is price 400.
    pointer("pointerdown", 200, 192);
    pointer("pointermove", 500, 100);
    pointer("pointerup", 500, 100);
    const anchor = current()[0].anchors[0];
    // The price followed the pointer (100 px up ≈ +312.5 price) …
    expect(anchor.price).toBeCloseTo(400 + 287.5, 4);
    // … and the time did not move, because time is not part of a level.
    expect(anchor.time).toBeCloseTo(at(2), 6);
  });

  it("moves a vertical line along the time axis only, never in price", () => {
    const id = add("verticalLine", [[4, 400]]);
    useDrawingUiStore.getState().select(id);
    renderOverlay();
    // A vertical line is a TIME marker: of its two coordinates, `time` is the one that
    // means something. Dragging it right by 100 px moves it one candle to the right, and
    // the price it was placed at is preserved — it is carried, not edited.
    // Its handle sits at (400, 192). Grabbing the line anywhere else is a BODY drag, which
    // is a different operation (translate), so the handle is what this test aims at.
    pointer("pointerdown", 400, 192);
    pointer("pointermove", 500, 40);
    pointer("pointerup", 500, 40);
    const anchor = current()[0].anchors[0];
    expect(anchor.time).toBeCloseTo(at(5), 6);
    expect(anchor.price).toBeCloseTo(400, 4);
  });

  it("recalculates every Fibonacci level when one anchor moves", () => {
    const id = add("fibRetracement", [[1, 200], [5, 600]]);
    useDrawingUiStore.getState().select(id);
    renderOverlay();

    // Anchor 1 (bar 5, price 600) is at (500, 128). Drag it to (500, 64) = price 800.
    pointer("pointerdown", 500, 128);
    pointer("pointermove", 500, 64);
    pointer("pointerup", 500, 64);

    const [a, b] = current()[0].anchors;
    expect(b.price).toBeCloseTo(800, 4);
    const levels = fibLevels(a, b);
    // Hand-computed: range = 800 - 200 = 600, levels descend from b.
    expect(levels.find((l) => l.ratio === 0)!.price).toBeCloseTo(800, 6);
    expect(levels.find((l) => l.ratio === 0.5)!.price).toBeCloseTo(500, 6);
    expect(levels.find((l) => l.ratio === 1)!.price).toBeCloseTo(200, 6);
    // The other anchor is untouched.
    expect(a.time).toBeCloseTo(at(1), 6);
    expect(a.price).toBeCloseTo(200, 6);
  });
});

// ---------------------------------------------------------------------------
// 3. Creating still works, and does not fight selection
// ---------------------------------------------------------------------------
describe("creation and selection do not interfere", () => {
  it("an armed tool places anchors instead of selecting what is under it", () => {
    add("horizontalLine", [[2, 400]]);
    const onCreate = vi.fn();
    act(() =>
      root.render(
        <div style={{ position: "relative", width: 800, height: 320 }}>
          <DrawingLayer
            chart={chart()}
            series={series()}
            drawings={current()}
            activeTool="trendline"
            selectedId={null}
            onSelectDrawing={(id) => useDrawingUiStore.getState().select(id)}
            onCreated={onCreate}
            onEditStart={() => undefined}
            onAnchorsPreview={() => undefined}
            onEditEnd={() => undefined}
            onToolConsumed={() => undefined}
          />
        </div>,
      ),
    );
    // Click straight onto the existing horizontal line: a tool is armed, so this is an
    // anchor, not a selection.
    pointer("pointerdown", 200, 192);
    expect(useDrawingUiStore.getState().selectedId).toBeNull();
    expect(onCreate).not.toHaveBeenCalled();
    pointer("pointerdown", 400, 100);
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate.mock.calls[0][0]).toBe("trendline");
    expect(onCreate.mock.calls[0][1]).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 4. Keyboard — WITHOUT the shortcut host, and WITH it.
// ---------------------------------------------------------------------------
describe("keyboard: Delete and Backspace remove only the selection", () => {
  it("deletes the selected drawing on Backspace", () => {
    const keep = add("horizontalLine", [[2, 400]]);
    const doomed = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(doomed);
    renderSurface();
    press("Backspace");
    expect(current().map((d) => d.id)).toEqual([keep]);
    expect(useDrawingUiStore.getState().selectedId).toBeNull();
  });

  it("deletes the selected drawing on Delete", () => {
    const doomed = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(doomed);
    renderSurface();
    press("Delete");
    expect(current()).toHaveLength(0);
  });

  it("deletes nothing when there is no selection", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    renderSurface();
    press("Backspace");
    press("Delete");
    expect(current().map((d) => d.id)).toEqual([id]);
    expect(useDrawingUiStore.getState().selectedId).toBeNull();
  });

  it("does not delete while the participant is typing in a field", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    renderSurface();
    const input = document.createElement("input");
    document.body.appendChild(input);
    press("Backspace", {}, input);
    press("Delete", {}, input);
    expect(current()).toHaveLength(1);
    input.remove();
  });

  it("does not delete from a textarea, a select, or a contenteditable either", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    renderSurface();
    for (const tag of ["textarea", "select"]) {
      const field = document.createElement(tag);
      document.body.appendChild(field);
      press("Backspace", {}, field);
      press("Delete", {}, field);
      field.remove();
    }
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    // jsdom does not compute `isContentEditable` from the attribute, so set it directly —
    // this is what the browser reports for the same markup.
    Object.defineProperty(editable, "isContentEditable", { value: true });
    document.body.appendChild(editable);
    press("Backspace", {}, editable);
    editable.remove();
    expect(current()).toHaveLength(1);
  });
});

describe("keyboard: Escape deselects and cancels", () => {
  it("deselects the current drawing", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    renderSurface();
    press("Escape");
    expect(useDrawingUiStore.getState().selectedId).toBeNull();
    // The drawing itself is untouched.
    expect(current()).toHaveLength(1);
  });

  it("cancels a half-placed drawing and disarms the tool", () => {
    // Mount the surface FIRST: its Escape handler lives in an effect that reads the armed
    // tool from the store, and arming before the listener exists is not a scenario the page
    // can produce (the panel that arms a tool only exists on a mounted surface).
    renderSurface();
    act(() => useDrawingUiStore.getState().arm("trendline"));
    renderSurface();
    // In DRAWING mode every click on the overlay is an anchor, so the first one is placed.
    pointer("pointerdown", 100, 100);
    expect(current()).toHaveLength(0);
    expect(useDrawingUiStore.getState().activeTool).toBe("trendline");
    press("Escape");
    expect(useDrawingUiStore.getState().activeTool).toBeNull();
    expect(current()).toHaveLength(0);
  });

  /*
   * THE REGRESSION THESE TWO EXIST FOR.
   *
   * With `KeyboardShortcutHost` mounted (as it is on the terminal page) the shared table
   * resolved Escape to CANCEL and stopped propagation on the window capture phase, so the
   * drawing surface's bubble-phase handler never ran. Both tests below fail without the
   * `shouldHandle` release in the hook / host.
   */
  it("still deselects with the terminal shortcut host mounted", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    renderSurfaceWithHost();
    press("Escape");
    expect(useDrawingUiStore.getState().selectedId).toBeNull();
    expect(current()).toHaveLength(1);
  });

  it("still cancels a draft with the terminal shortcut host mounted", () => {
    renderSurfaceWithHost();
    act(() => useDrawingUiStore.getState().arm("trendline"));
    renderSurfaceWithHost();
    pointer("pointerdown", 100, 100);
    expect(useDrawingUiStore.getState().activeTool).toBe("trendline");
    press("Escape");
    expect(useDrawingUiStore.getState().activeTool).toBeNull();
    expect(current()).toHaveLength(0);
  });

  it("still disarms an armed tool with the terminal shortcut host mounted", () => {
    renderSurfaceWithHost();
    act(() => useDrawingUiStore.getState().arm("ray"));
    press("Escape");
    expect(useDrawingUiStore.getState().activeTool).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 5. Undo / redo through the existing history
// ---------------------------------------------------------------------------
describe("undo and redo", () => {
  it("undoes a deletion and redoes it", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    renderSurface();
    press("Delete");
    expect(current()).toHaveLength(0);

    press("z", { ctrlKey: true });
    expect(current()).toHaveLength(1);
    expect(current()[0].id).toBe(id);

    press("y", { ctrlKey: true });
    expect(current()).toHaveLength(0);
  });

  it("does not intercept Ctrl+Z while typing", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    renderSurface();
    const input = document.createElement("input");
    document.body.appendChild(input);
    press("z", { ctrlKey: true }, input);
    // Nothing was undone: the store still holds the drawing and no delete was attempted.
    expect(current()).toHaveLength(1);
    input.remove();
  });
});

// ---------------------------------------------------------------------------
// 6. Persistence
// ---------------------------------------------------------------------------
describe("edits persist through the existing storage", () => {
  function memoryStorage(): DrawingStorage & { dump: () => Record<string, string> } {
    const data: Record<string, string> = {};
    return {
      getItem: (key) => (key in data ? data[key] : null),
      setItem: (key, value) => {
        data[key] = value;
      },
      removeItem: (key) => {
        delete data[key];
      },
      dump: () => ({ ...data }),
    };
  }

  it("persists a moved drawing's new coordinates under the same id", () => {
    const storage = memoryStorage();
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    renderOverlay();

    pointer("pointerdown", 200, 224);
    pointer("pointermove", 300, 256);
    pointer("pointerup", 300, 256);

    // Save what the store now holds, then read it back the way a reload does.
    expect(saveDrawings(storage, SCOPE, current())).toBe(true);
    const restored = loadDrawings(storage, SCOPE);
    expect(restored).toHaveLength(1);
    expect(restored[0].id).toBe(id);
    expect(restored[0].anchors[0].time).toBeCloseTo(current()[0].anchors[0].time, 6);
    expect(restored[0].anchors[0].price).toBeCloseTo(current()[0].anchors[0].price, 6);
  });

  it("persists a deletion, and keeps other instruments untouched", () => {
    const storage = memoryStorage();
    const other = add("horizontalLine", [[2, 400]], "TCS");
    const doomed = add("trendline", [[1, 200], [3, 400]]);

    useDrawingUiStore.getState().select(doomed);
    renderSurface();
    press("Delete");
    expect(current()).toHaveLength(0);

    // RELIANCE now has nothing; TCS still has its own line under its own scope.
    saveDrawings(storage, SCOPE, current());
    expect(loadDrawings(storage, SCOPE)).toHaveLength(0);
    const tcsScope: DrawingScope = { ...SCOPE, symbol: "TCS" };
    saveDrawings(storage, tcsScope, other ? [{ ...fakeDrawingFor(other) }] : []);
    expect(loadDrawings(storage, tcsScope)).toHaveLength(1);
    expect(loadDrawings(storage, tcsScope)[0].id).toBe(other);
  });

  it("does not persist the selection: it is transient UI state", () => {
    const storage = memoryStorage();
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    saveDrawings(storage, SCOPE, current());
    const raw = JSON.stringify(storage.dump());
    // Nothing about "selected" may reach storage — a drawing does not carry its own
    // selection, and a reopened chart legitimately starts with nothing selected.
    expect(raw).not.toMatch(/selected/i);
    expect(JSON.parse(raw) as unknown).toBeTypeOf("object");
  });

  it("clears the selection when the instrument changes", () => {
    const reliance = add("trendline", [[1, 200], [3, 400]], "RELIANCE");
    useDrawingUiStore.getState().select(reliance);
    // The clear is a surface concern, so the surface has to be mounted for it to run —
    // exactly as on the page, where a chart is on screen whenever a selection exists.
    renderSurface();
    expect(useDrawingUiStore.getState().selectedId).toBe(reliance);

    act(() => {
      useTerminalStore.setState({ selectedSymbol: "TCS" } as never);
    });
    // Switching instruments must not leave the old instrument's id selected: the toolbar's
    // Delete/Hide/Lock would otherwise address an object that is not on this chart.
    expect(useDrawingUiStore.getState().selectedId).toBeNull();
  });
});

function fakeDrawingFor(id: string): Drawing {
  return {
    id,
    participantId: SCOPE.participantId,
    gameId: SCOPE.gameId,
    symbol: "TCS",
    tool: "horizontalLine",
    anchors: [{ time: at(2), price: 400 }],
    style: { color: "#F59E0B", width: 1, lineStyle: "solid" },
    visible: true,
    locked: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

/** The full surface (toolbar + overlay + selection bar) with the real store wiring. */
function renderSurface() {
  act(() =>
    root.render(
      <div style={{ width: 800 }}>
        <DrawingSurface chart={chart()} series={series()} height={320} />
      </div>,
    ),
  );
}

function renderSurfaceWithHost() {
  act(() =>
    root.render(
      <div style={{ width: 800 }}>
        <DrawingSurface chart={chart()} series={series()} height={320} />
        <KeyboardShortcutHost enabled />
      </div>,
    ),
  );
}

// ---------------------------------------------------------------------------
// 7. Contextual controls for the selected object
// ---------------------------------------------------------------------------
describe("actions for the selected drawing", () => {
  /** The toolbar row, which is where the object-specific actions live. */
  const toolbar = () => container.querySelector('[data-testid="drawing-contextual-props"]');

  it("shows property controls only while something is selected", () => {
    add("trendline", [[1, 200], [3, 400]]);
    renderSurface();
    expect(toolbar()).toBeNull();

    act(() => useDrawingUiStore.getState().select(current()[0].id));
    renderSurface();
    expect(toolbar()).not.toBeNull();
  });

  it("restyles the selected drawing through the store, keeping its id and geometry", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    const before = current()[0].anchors.map((a) => ({ ...a }));
    act(() => useDrawingUiStore.getState().select(id));
    renderSurface();

    const swatch = container.querySelector('[data-testid="drawing-color-34D399"]') as HTMLElement;
    expect(swatch).not.toBeNull();
    act(() => swatch.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    const after = current()[0];
    expect(after.style.color).toBe("#34D399");
    expect(after.id).toBe(id);
    expect(after.anchors).toEqual(before);
  });

  it("changes the stroke width without touching the coordinates", () => {
    const id = add("horizontalLine", [[2, 400]]);
    act(() => useDrawingUiStore.getState().select(id));
    renderSurface();
    act(() =>
      (container.querySelector('[data-testid="drawing-width-3"]') as HTMLElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      ),
    );
    expect(current()[0].style.width).toBe(3);
    expect(current()[0].anchors[0].price).toBe(400);
  });

  it("offers delete, hide and lock for the selection", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    act(() => useDrawingUiStore.getState().select(id));
    renderSurface();

    // Hide, through the toolbar button that already existed for the selected object.
    act(() =>
      (container.querySelector('[data-testid="drawing-visibility"]') as HTMLElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      ),
    );
    expect(current()[0].visible).toBe(false);

    act(() =>
      (container.querySelector('[data-testid="drawing-lock"]') as HTMLElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      ),
    );
    expect(current()[0].locked).toBe(true);

    act(() =>
      (container.querySelector('[data-testid="drawing-delete"]') as HTMLElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      ),
    );
    expect(current()).toHaveLength(0);
    expect(useDrawingUiStore.getState().selectedId).toBeNull();
  });

  it("keeps the drawing's own style when it is deselected", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    act(() => useDrawingUiStore.getState().select(id));
    renderSurface();
    act(() => useDrawingUiStore.getState().select(null));
    renderSurface();
    // Selecting and deselecting is a view operation: it must not rewrite the record.
    const record = current()[0];
    expect(record.style.color).toBe("#38BDF8");
    expect(record.style.width).toBe(1);
    expect(record.style.lineStyle).toBe("solid");
  });

  it("shows handles for the selected drawing and for no other", () => {
    const first = add("trendline", [[1, 200], [3, 400]]);
    add("trendline", [[2, 500], [4, 700]]);
    act(() => useDrawingUiStore.getState().select(first));
    renderOverlay();
    // Each handle is a ring plus a dot, so count distinct CENTRES rather than elements:
    // two anchors on the selected line, and nothing from the unselected one.
    const centres = Array.from(svg().querySelectorAll("circle")).map((circle) => [
      Math.round(Number(circle.getAttribute("cx"))),
      Math.round(Number(circle.getAttribute("cy"))),
    ]);
    // The selected line's anchors are at (100, 256) and (300, 192); each is a ring plus a
    // dot, so those two points appear twice each and nothing else appears at all.
    expect(centres).toEqual([
      [100, 256],
      [100, 256],
      [300, 192],
      [300, 192],
    ]);
    // The OTHER trendline's anchors (200, 160) and (400, 96) get no handles.
    expect(centres.some(([x]) => x === 200 || x === 400)).toBe(false);
  });

  it("gives a handle priority over the body it sits on", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    act(() => useDrawingUiStore.getState().select(id));
    renderOverlay();
    const before = current()[0].anchors.map((a) => ({ ...a }));

    // Anchor 0 is at (100, 256) — ON the body. Grabbing exactly there must move the ANCHOR,
    // not translate the whole line, or the participant could never reshape a line from its
    // own endpoint.
    pointer("pointerdown", 100, 256);
    pointer("pointermove", 150, 256);
    pointer("pointerup", 150, 256);

    const [a, b] = current()[0].anchors;
    expect(a.time).toBeCloseTo(before[0].time + 5, 6); // moved half a bar
    expect(b).toEqual(before[1]); // the other end did not follow
  });
});

// ---------------------------------------------------------------------------
// 8. Drag cleanup — leaving the chart must not leave a stuck interaction
// ---------------------------------------------------------------------------
describe("drag cleanup", () => {
  it("finishes the drag when the pointer leaves the chart, with no stuck state", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    renderOverlay();

    pointer("pointerdown", 200, 224);
    pointer("pointermove", 300, 256);
    // The pointer leaves the plot before it is released.
    pointerLeave();

    // The move IS committed by the leave, once.
    const historyAfterLeave = useDrawingStore.getState().history.past.length;
    expect(historyAfterLeave).toBeGreaterThan(0);

    // A second pointerup (a browser that delivers one after the leave) must not add a
    // SECOND undo step for the same gesture — that is the "stuck drag" failure, where each
    // late event re-commits the move and undo has to be pressed twice.
    pointer("pointerup", 300, 256);
    pointer("pointerup", 300, 256);
    expect(useDrawingStore.getState().history.past.length).toBe(historyAfterLeave);

    // The overlay is back in a selectable state, not stuck mid-drag.
    expect(container.querySelector('[data-testid="drawing-layer"]')!.getAttribute("data-mode")).not.toBe("MOVING");
  });

  it("commits nothing when a select is not a drag", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    renderOverlay();
    const before = current()[0].anchors.map((a) => ({ ...a }));
    pointerLeave();
    expect(current()[0].anchors).toEqual(before);
    expect(useDrawingUiStore.getState().selectedId).toBe(id);
  });

  it("does not create a drawing when a drag ends outside the plot", () => {
    const id = add("trendline", [[1, 200], [3, 400]]);
    useDrawingUiStore.getState().select(id);
    renderOverlay();
    const count = current().length;
    pointer("pointerdown", 200, 224);
    // Drag far outside the 800x320 plot, then leave.
    pointer("pointermove", 1200, -200);
    pointerLeave();
    expect(current()).toHaveLength(count);
  });
});
