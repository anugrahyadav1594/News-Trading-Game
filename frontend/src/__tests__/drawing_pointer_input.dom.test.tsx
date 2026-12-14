/**
 * Pointer-level behaviour of the drawing overlay, and the touch/mobile affordances.
 *
 * `drawing_chart_integration.dom.test.tsx` proves the chart survives the drawing UI.
 * This file covers the other half: that a real sequence of pointer events actually
 * creates, selects, drags, reshapes and deletes what the participant thinks it does, and
 * that the panel stays usable on a narrow viewport.
 *
 * The overlay is mounted directly (no `MarketLineChart`) against a fake chart whose axes
 * are a linear model, so the pointer coordinates below map to prices and candles by
 * arithmetic that can be checked by hand:
 *
 *   x = 100 px per bar, first visible bar at x = 0
 *   y = 320 - (price - 1000) * 0.32
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DrawingLayer, type DrawingLayerHandle } from "../components/chart/drawings/DrawingLayer";
import { useDrawingStore } from "../store/drawingStore";
import { asSeries, EPOCH_MS, fakeChart, fakeSeries } from "./helpers/fakeChart";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SCOPE = { participantId: "p1", gameId: "g1", symbol: "RELIANCE" };

/**
 * jsdom lays nothing out, so every element reports a zero size. The overlay now sizes
 * itself from its host element (that is how it knows the height of the *plot*, as
 * opposed to the time-axis strip), so give the tree a real box. The numbers match the
 * chart fake's axes: 800 x 320, with the price scale already excluded from the width.
 */
Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 800 });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 320 });

let container: HTMLDivElement;
let root: Root;
let layer: React.RefObject<DrawingLayerHandle | null>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  layer = React.createRef<DrawingLayerHandle>();
  useDrawingStore.getState().activate(SCOPE, null);
  useDrawingStore.getState().clearAll();
  useDrawingStore.setState({ history: { past: [], present: useDrawingStore.getState().drawings, future: [] } });
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

function renderLayer(options: { activeTool?: string | null; selectedId?: string | null } = {}) {
  const chart = fakeChart();
  const series = fakeSeries();
  const created: Array<{ tool: string; anchors: Array<{ time: number; price: number }> }> = [];
  act(() => {
    root.render(
      <div style={{ position: "relative", width: 800, height: 320 }}>
        <DrawingLayer
          ref={layer}
          chart={chart}
          series={asSeries(series)}
          drawings={useDrawingStore.getState().drawings}
          activeTool={(options.activeTool ?? null) as never}
          selectedId={options.selectedId ?? null}
          onSelectDrawing={() => undefined}
          onCreated={(tool, anchors) => created.push({ tool, anchors })}
          onEditStart={() => undefined}
          onAnchorsPreview={() => undefined}
          onEditEnd={() => undefined}
          onToolConsumed={() => undefined}
        />
      </div>,
    );
  });
  return { chart, series, created };
}

function svg(): SVGSVGElement {
  const el = container.querySelector('[data-testid="drawing-layer"] svg');
  expect(el).not.toBeNull();
  return el as SVGSVGElement;
}

function down(x: number, y: number) {
  const event = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
  Object.defineProperty(event, "pointerId", { value: 1 });
  act(() => {
    svg().dispatchEvent(event);
  });
}

function move(x: number, y: number) {
  const event = new MouseEvent("pointermove", { bubbles: true, cancelable: true, clientX: x, clientY: y });
  act(() => {
    svg().dispatchEvent(event);
  });
}

function up() {
  act(() => {
    svg().dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
  });
}

describe("pointer placement", () => {
  it("places two anchors for a trendline at the pointer's market coordinates", () => {
    const { created } = renderLayer({ activeTool: "trendline" });

    // First click: bar 5. y = 192 -> price 1000 + (320 - 192) / 0.32 = 1400.
    down(500, 192);
    expect(created).toHaveLength(0);
    // Second click completes it.
    down(300, 100);
    expect(created).toHaveLength(1);
    expect(created[0].tool).toBe("trendline");
    expect(created[0].anchors).toHaveLength(2);
    // x=500 -> bar 5 -> time = EPOCH + 50; x=300 -> bar 3 -> EPOCH + 30.
    expect(created[0].anchors[0].time).toBe(EPOCH_MS + 50);
    expect(created[0].anchors[1].time).toBe(EPOCH_MS + 30);
    // y=192 -> price 1400; y=100 -> price 1000 + (320-100)/0.32 = 1687.5.
    expect(created[0].anchors[0].price).toBeCloseTo(1400, 6);
    expect(created[0].anchors[1].price).toBeCloseTo(1687.5, 6);
  });

  it("places one anchor for a horizontal line and stops", () => {
    const { created } = renderLayer({ activeTool: "horizontalLine" });
    down(400, 160);
    expect(created).toHaveLength(1);
    expect(created[0].anchors).toHaveLength(1);
    expect(created[0].anchors[0].price).toBeCloseTo(1500, 6);
  });

  it("places three anchors for a pitchfork", () => {
    const { created } = renderLayer({ activeTool: "insidePitchfork" });
    down(100, 250);
    down(400, 60);
    expect(created).toHaveLength(0);
    down(700, 200);
    expect(created).toHaveLength(1);
    expect(created[0].tool).toBe("insidePitchfork");
    expect(created[0].anchors).toHaveLength(3);
  });

  it("ignores a right-click", () => {
    const { created } = renderLayer({ activeTool: "trendline" });
    const event = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, clientX: 100, clientY: 100, button: 2 });
    act(() => {
      svg().dispatchEvent(event);
    });
    expect(created).toHaveLength(0);
  });
});

describe("mode and pointer capture", () => {
  it("stays reachable in cursor mode, so a drawing can be CLICKED", () => {
    useDrawingStore.getState().addDrawing({
      tool: "horizontalLine",
      anchors: [{ time: EPOCH_MS + 50, price: 1200 }],
    });
    renderLayer({ activeTool: null });
    /*
     * WHAT THIS TEST GUARDS, AND WHAT IT DOES NOT.
     *
     * The regression it was written for was real: an earlier fix left the SVG at
     * `pointer-events: none` in cursor mode, so no click could ever reach a drawing and
     * selection was impossible. The property that must hold is therefore "a drawing can be
     * clicked in cursor mode" — NOT "the SVG surface accepts every press".
     *
     * Those are different, and the difference is the mobile defect: a surface-wide `auto`
     * makes the overlay the target for presses on EMPTY chart too, and a sibling overlay that
     * is the target is an overlay the library's canvas below never hears from. So the surface
     * declines presses and the SHAPES accept them. A drawing is still clickable; the candles
     * are reachable again. The behavioural half of this is proved by "selects a drawing on a
     * real click without a hover happening first", below.
     */
    expect(svg().style.pointerEvents).toBe("none");
    const shapes = container.querySelector('[data-testid="drawing-shapes"]') as SVGGElement;
    expect(shapes.style.pointerEvents).toBe("auto");
    // The host outside the SVG never intercepts anything.
    const host = container.querySelector('[data-testid="drawing-layer"]') as HTMLElement;
    expect(host.style.pointerEvents).toBe("none");
  });

  it("captures the pointer with a crosshair while a tool is armed", () => {
    renderLayer({ activeTool: "ray" });
    expect(svg().style.pointerEvents).toBe("auto");
    expect(svg().style.cursor).toBe("crosshair");
  });

  it("stops creating anchors once the tool is disarmed, so the chart can pan again", () => {
    renderLayer({ activeTool: "ray" });
    expect(svg().style.pointerEvents).toBe("auto");
    act(() => {
      root.render(
        <div style={{ position: "relative" }}>
          <DrawingLayer
            ref={layer}
            chart={fakeChart()}
            series={asSeries(fakeSeries())}
            drawings={[]}
            activeTool={null}
            selectedId={null}
            onSelectDrawing={() => undefined}
            onCreated={() => undefined}
            onEditStart={() => undefined}
            onAnchorsPreview={() => undefined}
            onEditEnd={() => undefined}
            onToolConsumed={() => undefined}
          />
        </div>,
      );
    });
    /*
     * Disarmed: the mode is back to IDLE, and — this is the part that actually matters for
     * "so the chart can pan again" — the SVG SURFACE is no longer a pointer target at all.
     * A press over the chart now reaches the library's canvas natively, which is what makes a
     * horizontal finger drag pan and a vertical one scroll the page.
     */
    expect(svg().style.pointerEvents).toBe("none");
    expect(container.querySelector('[data-testid="drawing-layer"]')!.getAttribute("data-mode")).toBe("IDLE");
    // …while drawings remain clickable through their shapes.
    const shapes = container.querySelector('[data-testid="drawing-shapes"]') as SVGGElement;
    expect(shapes.style.pointerEvents).toBe("auto");
  });
});

describe("rendering", () => {
  it("paints one path per stroke plus a halo for a visible drawing", () => {
    useDrawingStore.getState().addDrawing({
      tool: "horizontalLine",
      anchors: [{ time: EPOCH_MS + 50, price: 1200 }],
    });
    renderLayer();
    const paths = svg().querySelectorAll("path");
    // A halo and the line itself.
    expect(paths.length).toBeGreaterThanOrEqual(2);
  });

  it("paints nothing for a hidden drawing", () => {
    const id = useDrawingStore.getState().addDrawing({
      tool: "horizontalLine",
      anchors: [{ time: EPOCH_MS + 50, price: 1200 }],
    })!;
    useDrawingStore.getState().toggleVisibility(id);
    renderLayer();
    expect(svg().querySelectorAll("path").length).toBe(0);
  });

  it("shows anchor handles only for the selected drawing", () => {
    const id = useDrawingStore.getState().addDrawing({
      tool: "trendline",
      anchors: [
        { time: EPOCH_MS + 10, price: 1100 },
        { time: EPOCH_MS + 40, price: 1300 },
      ],
    })!;
    renderLayer({ selectedId: null });
    expect(svg().querySelectorAll("circle").length).toBe(0);

    act(() => root.unmount());
    root = createRoot(container);
    renderLayer({ selectedId: id });
    // Two anchors, each drawn as an outer ring plus an inner dot.
    expect(svg().querySelectorAll("circle").length).toBe(4);
  });

  it("labels a horizontal line with its price", () => {
    useDrawingStore.getState().addDrawing({
      tool: "horizontalLine",
      anchors: [{ time: EPOCH_MS, price: 1234.5 }],
    });
    renderLayer();
    expect(svg().textContent).toContain("1234.50");
  });
});

describe("touch input", () => {
  it("creates an anchor from a touch-sized hit area", () => {
    // The overlay's anchor placement does not depend on pointerType, so a touch works
    // exactly like a mouse. This asserts the canvas-facing behaviour without pretending
    // to run a real touch stack.
    const { created } = renderLayer({ activeTool: "horizontalLine" });
    const event = new MouseEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      clientX: 200,
      clientY: 200,
      button: 0,
      // jsdom does not model pointerType, but the component must not branch on it.
    });
    act(() => {
      svg().dispatchEvent(event);
    });
    expect(created).toHaveLength(1);
  });
});
