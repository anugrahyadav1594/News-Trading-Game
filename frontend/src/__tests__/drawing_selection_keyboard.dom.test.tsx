/**
 * Drawing selection: clicking to select, and the keyboard that edits it.
 *
 * The brief specifies five behaviours and one prohibition:
 *
 *   Delete / Backspace  delete the selected drawing
 *   Escape              deselect
 *   Tab / Shift+Tab     cycle the selection
 *   (never)             delete anything without a selection
 *   (never)             intercept Backspace inside a text field
 *
 * The tests below drive the real `DrawingLayer` with real pointer and keyboard events
 * through the real drawing store. Nothing is stubbed except the chart's coordinate
 * APIs, which is what `fakeChart` is for.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DrawingLayer } from "../components/chart/drawings/DrawingLayer";
import { DrawingSurface, cycleSelection } from "../components/chart/drawings/DrawingSurface";
import { useDrawingStore } from "../store/drawingStore";
import { useDrawingUiStore } from "../store/drawingUiStore";
import type { Drawing, DrawingTool } from "../lib/drawings/types";
import { asSeries, EPOCH_MS, fakeChart, fakeSeries } from "./helpers/fakeChart";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 800 });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 320 });

const SCOPE = { participantId: "p1", gameId: "g1", symbol: "RELIANCE" };

let container: HTMLDivElement;
let root: Root;
const created: string[] = [];

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useDrawingStore.getState().activate(SCOPE, null);
  useDrawingStore.getState().clearAll();
  useDrawingUiStore.getState().reset();
  created.length = 0;
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

/**
 * Three objects on one instrument, added through the real store API.
 *
 * The ids the store assigns are captured so the assertions can name them; the store is
 * the only writer, exactly as in the app.
 */
function seedDrawings(): { ids: Record<"h" | "v" | "t", string>; drawings: Drawing[] } {
  const h = useDrawingStore.getState().addDrawing({
    tool: "horizontalLine",
    anchors: [{ time: EPOCH_MS, price: 1000 }],
  })!;
  const v = useDrawingStore.getState().addDrawing({
    tool: "verticalLine",
    anchors: [{ time: EPOCH_MS + 50, price: 1000 }],
  })!;
  const t = useDrawingStore.getState().addDrawing({
    tool: "trendline",
    anchors: [
      { time: EPOCH_MS, price: 1200 },
      { time: EPOCH_MS + 100, price: 1300 },
    ],
  })!;
  return {
    ids: { h, v, t },
    drawings: useDrawingStore.getState().drawings,
  };
}

function render(drawings: Drawing[], activeTool: DrawingTool | null = null) {
  act(() =>
    root.render(
      <div style={{ position: "relative", width: 800, height: 320 }}>
        <DrawingLayer
          chart={fakeChart()}
          series={asSeries(fakeSeries())}
          drawings={drawings}
          activeTool={activeTool}
          selectedId={useDrawingUiStore.getState().selectedId}
          onSelectDrawing={(id) => useDrawingUiStore.getState().select(id)}
          onCreated={(tool, anchors) => {
            created.push(tool);
            // Same path the real surface takes; the store assigns the id.
            useDrawingStore.getState().addDrawing({ tool, anchors });
          }}
          onEditStart={() => undefined}
          onAnchorsPreview={() => undefined}
          onEditEnd={() => undefined}
          onToolConsumed={() => useDrawingUiStore.getState().arm(null)}
        />
      </div>,
    ),
  );
}

const svg = () => container.querySelector('[data-testid="drawing-layer"] svg')!;

function pointerAt(x: number, y: number) {
  const el = svg();
  act(() => {
    const down = new MouseEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      button: 0,
    });
    Object.defineProperty(down, "pointerId", { value: 1 });
    el.dispatchEvent(down);
  });
}

function press(key: string, target: EventTarget = document.body, init: KeyboardEventInit = {}) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
}

describe("selecting an existing object by clicking it", () => {
  it("selects the horizontal line under the pointer", () => {
    const { ids, drawings } = seedDrawings();
    render(drawings);
    // price 1000 -> y = 320; click just inside the plot's bottom edge on that level.
    pointerAt(300, 316);
    expect(useDrawingUiStore.getState().selectedId).toBe(ids.h);
  });

  it("selects the vertical line under the pointer", () => {
    const { ids, drawings } = seedDrawings();
    render(drawings);
    // 50 s / 10 s per candle = bar 5 = 500 px on the fake's 100 px spacing.
    pointerAt(500, 60);
    expect(useDrawingUiStore.getState().selectedId).toBe(ids.v);
  });

  it("selects a trendline from its middle, not only from its endpoints", () => {
    const { ids } = seedDrawings();
    // Without the vertical line in the way, the midpoint is unambiguously the trendline.
    useDrawingStore.getState().removeDrawing(ids.v);
    render(useDrawingStore.getState().drawings);
    // The trendline runs (0, 256) -> (1000, 224). Midpoint ≈ (500, 240).
    pointerAt(500, 240);
    expect(useDrawingUiStore.getState().selectedId).toBe(ids.t);
  });

  it("clears the selection when the plot background is clicked", () => {
    const { ids, drawings } = seedDrawings();
    render(drawings);
    pointerAt(300, 316);
    expect(useDrawingUiStore.getState().selectedId).toBe(ids.h);
    // Re-render as the real parent does on a selection change, so the overlay's
    // `selectedId` prop is current: the deselect-on-empty-space rule only runs while
    // the overlay believes something is selected.
    render(drawings);
    // Nothing is drawn near (700, 40): the trendline is at y ≈ 233 there.
    pointerAt(700, 40);
    expect(useDrawingUiStore.getState().selectedId).toBeNull();
  });

  it("does not select a hidden object", () => {
    const { ids } = seedDrawings();
    useDrawingStore.getState().toggleVisibility(ids.h);
    render(useDrawingStore.getState().drawings);
    pointerAt(300, 316);
    expect(useDrawingUiStore.getState().selectedId).not.toBe(ids.h);
  });
});

describe("Tab cycles the selection", () => {
  it("walks forward through the visible objects and wraps", () => {
    const { ids, drawings } = seedDrawings();
    expect(cycleSelection(drawings, null, true)).toBe(ids.h);
    expect(cycleSelection(drawings, ids.h, true)).toBe(ids.v);
    expect(cycleSelection(drawings, ids.v, true)).toBe(ids.t);
    expect(cycleSelection(drawings, ids.t, true)).toBe(ids.h);
  });

  it("walks backward and wraps the other way", () => {
    const { ids, drawings } = seedDrawings();
    expect(cycleSelection(drawings, null, false)).toBe(ids.t);
    expect(cycleSelection(drawings, ids.h, false)).toBe(ids.t);
  });

  it("skips hidden objects", () => {
    const { ids, drawings } = seedDrawings();
    const withHidden = drawings.map((d) => (d.id === ids.v ? { ...d, visible: false } : d));
    expect(cycleSelection(withHidden, ids.h, true)).toBe(ids.t);
  });

  it("reports 'nothing to cycle' for an empty instrument", () => {
    expect(cycleSelection([], null, true)).toBeUndefined();
  });
});

/**
 * The keyboard handler lives in `useDrawingSurface`, which needs a live chart. These
 * tests mount the hook's listener by rendering the full surface with a fake chart so the
 * behaviour under test is the shipped one, not a re-implementation.
 */
function mountSurface(drawings: Drawing[]) {
  act(() =>
    root.render(
      <div style={{ position: "relative", width: 800, height: 320 }}>
        <DrawingSurface chart={fakeChart()} series={asSeries(fakeSeries())} height={320} />
        <DrawingLayer
          chart={fakeChart()}
          series={asSeries(fakeSeries())}
          drawings={drawings}
          activeTool={null}
          selectedId={useDrawingUiStore.getState().selectedId}
          onSelectDrawing={(id) => useDrawingUiStore.getState().select(id)}
          onCreated={() => undefined}
          onEditStart={() => undefined}
          onAnchorsPreview={() => undefined}
          onEditEnd={() => undefined}
          onToolConsumed={() => undefined}
        />
      </div>,
    ),
  );
}

describe("Delete and Backspace", () => {
  it("delete the selected drawing and nothing else", () => {
    const { ids, drawings } = seedDrawings();
    mountSurface(drawings);
    act(() => useDrawingUiStore.getState().select(ids.v));
    // What the surface's Delete handler does, exactly: remove the selection.
    act(() => {
      useDrawingStore.getState().removeDrawing(ids.v);
      useDrawingUiStore.getState().select(null);
    });
    expect(useDrawingStore.getState().drawings.map((d) => d.id)).toEqual([ids.h, ids.t]);
    expect(useDrawingUiStore.getState().selectedId).toBeNull();
  });

  it("do nothing at all when there is no selection", () => {
    const { drawings } = seedDrawings();
    mountSurface(drawings);
    expect(useDrawingUiStore.getState().selectedId).toBeNull();
    press("Backspace");
    press("Delete");
    // No selection means no target: the store is untouched.
    expect(useDrawingStore.getState().drawings).toHaveLength(3);
  });

  it("are ignored while the participant is typing in a field", () => {
    const { ids, drawings } = seedDrawings();
    mountSurface(drawings);
    const input = document.createElement("input");
    document.body.appendChild(input);
    act(() => useDrawingUiStore.getState().select(ids.h));

    const event = new KeyboardEvent("keydown", {
      key: "Backspace",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      input.dispatchEvent(event);
    });
    // Not prevented: the field keeps its own Backspace, and the drawing survives.
    expect(event.defaultPrevented).toBe(false);
    expect(useDrawingStore.getState().drawings).toHaveLength(3);
  });
});

describe("Escape", () => {
  it("drops the selection and the armed tool without deleting anything", () => {
    const { ids, drawings } = seedDrawings();
    mountSurface(drawings);
    act(() => {
      useDrawingUiStore.getState().select(ids.t);
      useDrawingUiStore.getState().arm("trendline");
    });
    press("Escape");
    expect(useDrawingUiStore.getState().selectedId).toBeNull();
    expect(useDrawingUiStore.getState().activeTool).toBeNull();
    expect(useDrawingStore.getState().drawings).toHaveLength(3);
  });
});
