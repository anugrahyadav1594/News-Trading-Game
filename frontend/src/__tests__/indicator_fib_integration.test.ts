/**
 * Fibonacci Retracement as a CITIZEN of the existing drawing system.
 *
 * The brief asks that Fibonacci reuse the whole drawing lifecycle rather than bolt on a
 * private one: two-click anchors, select, drag, hide, delete, undo/redo, and persistence
 * with no separate storage. These tests therefore drive it through the SAME functions the
 * other tools use (`renderDrawing`, `pickDrawing`, `moveAnchor`, `translateAnchors`) and the
 * SAME persistence path, with numbers pinned by hand.
 */

import { describe, expect, it } from "vitest";
import {
  hitTestAnchor,
  moveAnchor,
  pickDrawing,
  remainingAnchors,
  renderDrawing,
  translateAnchors,
  type Projection,
} from "../lib/drawings/geometry";
import { defaultStyleFor, TOOL_ANCHOR_COUNT, type Drawing, type DrawingAnchor, type DrawingTool } from "../lib/drawings/types";
import { isToolEnabled, toolsByCategory } from "../lib/drawings/catalog";
import { fibLevels } from "../lib/drawings/fibonacci";
import { loadDrawings, saveDrawings, clearDrawings, type DrawingScope, type DrawingStorage } from "../lib/drawings/persistence";
import { MAX_DRAWINGS_PER_INSTRUMENT } from "../lib/drawings/types";
import { useDrawingUiStore } from "../store/drawingUiStore";

/**
 * x = (time − 1_000_000)/10 px per candle; y = 1000 − price (1 unit = 1 px, inverted).
 * Chosen so every expectation below is arithmetic a reader can check.
 */
const EPOCH = 1_000_000;
const projection: Projection = {
  toX: (time) => ((time - EPOCH) / 10) * 10,
  toY: (price) => 1000 - price,
  toPrice: (y) => 1000 - y,
  toTime: (x) => EPOCH + x,
  // Height 1000 matches the price origin, so prices 0..1000 land inside the plot area and
  // a level is clipped only when it is genuinely off-screen.
  bounds: { width: 800, height: 1000, left: 0, right: 760, top: 0 },
};

const drawing = (
  tool: DrawingTool,
  anchors: Array<{ time: number; price: number }>,
  over: Partial<Drawing> = {},
): Drawing => ({
  id: "fib-1",
  participantId: "p1",
  gameId: "g1",
  symbol: "NIFTY",
  tool,
  anchors,
  style: { ...defaultStyleFor(tool), color: "#38BDF8" },
  visible: true,
  locked: false,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

describe("Fibonacci is a first-class drawing tool", () => {
  it("is enabled, two-anchor, and sits in its own toolbar category", () => {
    expect(isToolEnabled("fibRetracement")).toBe(true);
    expect(TOOL_ANCHOR_COUNT.fibRetracement).toBe(2);
    const lines = toolsByCategory().find((group) => group.category === "lines")!;
    const fib = toolsByCategory().find((group) => group.category === "fibonacci")!;
    expect(lines.tools.map((tool) => tool.tool)).not.toContain("fibRetracement");
    expect(fib.label).toBe("FIBONACCI");
    expect(fib.tools.map((tool) => tool.tool)).toEqual(["fibRetracement"]);
  });

  it("passes the armed-tool gate that parks disabled tools", () => {
    useDrawingUiStore.getState().reset();
    useDrawingUiStore.getState().arm("fibRetracement");
    expect(useDrawingUiStore.getState().activeTool).toBe("fibRetracement");

    // Arming a tool clears any standing selection, exactly like every other tool.
    useDrawingUiStore.getState().select("dy-old");
    useDrawingUiStore.getState().arm("fibRetracement"); // same tool: no-op, selection kept
    expect(useDrawingUiStore.getState().selectedId).toBe("dy-old");
    useDrawingUiStore.getState().arm("trendline");
    expect(useDrawingUiStore.getState().selectedId).toBeNull();
    useDrawingUiStore.getState().reset();
  });

  it("needs exactly two anchors and reports the second click as the completion", () => {
    // One anchor placed: still expecting another.
    expect(remainingAnchors("fibRetracement", 1)).toBe(1);
    expect(remainingAnchors("fibRetracement", 2)).toBe(0);
  });
});

describe("Fibonacci rendering — up-move (anchor 1 low, anchor 2 high)", () => {
  // time 1_000_000 → x 0 ; time 1_000_100 → x 100. price 100 → y 900 ; price 200 → y 800.
  const fib = drawing("fibRetracement", [
    { time: EPOCH, price: 100 },
    { time: EPOCH + 100, price: 200 },
  ]);

  it("draws seven levels at the hand-computed y positions", () => {
    const primitives = renderDrawing(fib, projection, { selected: false, showHandles: true });
    const segments = primitives.filter((p) => p.kind === "segment");
    expect(segments).toHaveLength(7);

    // level = 200 − 100·ratio, and y = 1000 − price, so the 0% level (price 200)
    // sits at y 800 and each retracement is that much further down the screen.
    const expectedY = [800, 800 + 23.6, 800 + 38.2, 800 + 50, 800 + 61.8, 800 + 78.6, 900];
    const actualY = segments.map((segment) => (segment as { points: { y: number }[] }).points[0].y);
    for (let i = 0; i < 7; i += 1) expect(actualY[i]).toBeCloseTo(expectedY[i], 6);
  });

  it("spans exactly the anchor range on the time axis", () => {
    const segments = renderDrawing(fib, projection, { selected: false, showHandles: true }).filter((p) => p.kind === "segment");
    for (const segment of segments) {
      const points = (segment as { points: { x: number }[] }).points;
      expect(points[0].x).toBeCloseTo(0, 6); // first anchor
      expect(points[1].x).toBeCloseTo(100, 6); // second anchor
    }
  });

  it("labels each level with its percentage and its price", () => {
    const primitives = renderDrawing(fib, projection, { selected: false, showHandles: true });
    const labels = primitives.filter((p) => p.kind === "label").map((p) => (p as { text: string }).text);
    expect(labels).toEqual(["0%", "23.6%", "38.2%", "50%", "61.8%", "78.6%", "100%"]);

    const tags = primitives.filter((p) => p.kind === "priceTag").map((p) => (p as { text: string }).text);
    expect(tags).toEqual(["200.00", "176.40", "161.80", "150.00", "138.20", "121.40", "100.00"]);
  });

  it("keeps the two anchors visible when selected, so a move can be seen", () => {
    const primitives = renderDrawing(fib, projection, { selected: true, showHandles: true });
    const handles = primitives.filter((p) => p.kind === "handle");
    expect(handles).toHaveLength(2);
    expect(handles.map((h) => (h as { center: { y: number } }).center.y)).toEqual([900, 800]);
  });

  it("draws nothing with only one anchor placed", () => {
    const half = drawing("fibRetracement", [{ time: EPOCH, price: 100 }]);
    expect(renderDrawing(half, projection, { selected: false, showHandles: true }).filter((p) => p.kind === "segment")).toEqual([]);
  });
});

describe("Fibonacci rendering — down-move (anchor 1 high, anchor 2 low)", () => {
  const fib = drawing("fibRetracement", [
    { time: EPOCH, price: 200 },
    { time: EPOCH + 100, price: 100 },
  ]);

  it("mirrors the levels, with 0% at the low (the second anchor)", () => {
    const primitives = renderDrawing(fib, projection, { selected: false, showHandles: true });
    const tags = primitives.filter((p) => p.kind === "priceTag").map((p) => (p as { text: string }).text);
    // level = 100 + 100·ratio for the opposite orientation.
    expect(tags).toEqual(["100.00", "123.60", "138.20", "150.00", "161.80", "178.60", "200.00"]);
  });

  it("uses the same span but the opposite price order", () => {
    const up = renderDrawing(
      drawing("fibRetracement", [
        { time: EPOCH, price: 100 },
        { time: EPOCH + 100, price: 200 },
      ]),
      projection,
      { selected: false, showHandles: true },
    );
    const down = renderDrawing(fib, projection, { selected: false, showHandles: true });
    const yOf = (primitives: typeof up) =>
      primitives.filter((p) => p.kind === "segment").map((segment) => (segment as { points: { y: number }[] }).points[0].y);
    const upY = yOf(up);
    const downY = yOf(down);
    // y is inverted, so the down-move's level order is the up-move's reversed.
    expect(downY[0]).toBeCloseTo(upY[6], 6);
    expect(downY[6]).toBeCloseTo(upY[0], 6);
  });
});

describe("Fibonacci inherits the drawing interactions", () => {
  const fib = drawing("fibRetracement", [
    { time: EPOCH, price: 100 },
    { time: EPOCH + 100, price: 200 },
  ]);

  it("is picked by clicking near one of its levels", () => {
    // The 50% line sits at price 150 → y 850, and spans x 0..100.
    expect(pickDrawing([fib], projection, { x: 50, y: 850 })).toBe("fib-1");
  });

  it("is not picked far away from any level", () => {
    // y 500 is price 500 — nowhere near the 100..200 band.
    expect(pickDrawing([fib], projection, { x: 50, y: 500 })).toBeNull();
  });

  it("reports which anchor a pointer grabbed", () => {
    expect(hitTestAnchor(fib, projection, { x: 0, y: 900 })).toBe(0);
    expect(hitTestAnchor(fib, projection, { x: 100, y: 800 })).toBe(1);
    expect(hitTestAnchor(fib, projection, { x: 400, y: 400 })).toBeNull();
  });

  it("moves one anchor and recomputes the levels from the new range", () => {
    // Move anchor 2 to y=700, which the projection reads back as price 300.
    const moved = moveAnchor(fib, 1, projection, { x: 100, y: 700 });
    expect(moved[1]).toEqual({ time: EPOCH + 100, price: 300 });
    const levels = fibLevels(moved[0], moved[1]);
    expect(levels.find((l) => l.ratio === 0)!.price).toBe(300);
    expect(levels.find((l) => l.ratio === 0.5)!.price).toBe(200); // (100 + 300) / 2
    expect(levels.find((l) => l.ratio === 1)!.price).toBe(100);
  });

  it("translates the whole drawing without changing its shape", () => {
    const shifted = translateAnchors(fib.anchors, projection, { x: 50, y: -25 });
    // +50 px on x is +50 s of record time; −25 px on y is +25 in price.
    expect(shifted[0]).toEqual<DrawingAnchor>({ time: EPOCH + 50, price: 125 });
    expect(shifted[1]).toEqual<DrawingAnchor>({ time: EPOCH + 150, price: 225 });
    // The spread at every ratio is preserved, so the geometry is unchanged.
    const before = fibLevels(fib.anchors[0], fib.anchors[1]).map((l) => l.price);
    const after = fibLevels(shifted[0], shifted[1]).map((l) => l.price);
    after.forEach((price, i) => expect(price - before[i]).toBeCloseTo(25, 9));
  });

  it("persists through the shared drawing storage with no separate schema", () => {
    const storage = memoryStorage();
    const scope: DrawingScope = { participantId: "p1", gameId: "g1", symbol: "NIFTY" };
    expect(saveDrawings(storage, scope, [fib, { ...fib, id: "fib-2", visible: false }])).toBe(true);

    const restored = loadDrawings(storage, scope);
    expect(restored).toHaveLength(2);
    expect(restored.map((d) => d.tool)).toEqual(["fibRetracement", "fibRetracement"]);
    expect(restored[0].anchors).toEqual(fib.anchors);
    // Visibility survives the round trip, so a hidden Fib stays hidden on reload.
    expect(restored[1].visible).toBe(false);
    // Nothing about the drawing is stored outside the normal envelope — one shared key.
    expect(Object.keys(storage.dump())).toHaveLength(1);
  });

  it("is scoped to its instrument, so a switch does not drag drawings across", () => {
    const storage = memoryStorage();
    const nifty: DrawingScope = { participantId: "p1", gameId: "g1", symbol: "NIFTY" };
    const bank: DrawingScope = { participantId: "p1", gameId: "g1", symbol: "BANKNIFTY" };
    saveDrawings(storage, nifty, [fib]);
    expect(loadDrawings(storage, bank)).toEqual([]);
    expect(loadDrawings(storage, nifty)).toHaveLength(1);
  });

  it("survives a corrupt payload without taking the chart down", () => {
    const storage = memoryStorage();
    const scope: DrawingScope = { participantId: "p1", gameId: "g1", symbol: "NIFTY" };
    saveDrawings(storage, scope, [fib]);
    const key = Object.keys(storage.dump())[0];
    storage.setItem(key, "not json");
    expect(loadDrawings(storage, scope)).toEqual([]);

    // A record that names an unknown tool is dropped individually, not wholesale.
    saveDrawings(storage, scope, [fib]);
    const envelope = JSON.parse(storage.dump()[key]) as { drawings: Array<Record<string, unknown>> };
    envelope.drawings.push({ ...envelope.drawings[0], id: "bogus", tool: "inventedTool" });
    storage.setItem(key, JSON.stringify(envelope));
    const parsed = loadDrawings(storage, scope);
    expect(parsed.map((d) => d.id)).toEqual([fib.id]);

    expect(clearDrawings(storage, scope)).toBe(true);
    expect(loadDrawings(storage, scope)).toEqual([]);
  });

  it("honours the shared per-instrument cap rather than growing forever", () => {
    const storage = memoryStorage();
    const scope: DrawingScope = { participantId: "p1", gameId: "g1", symbol: "NIFTY" };
    const many = Array.from({ length: MAX_DRAWINGS_PER_INSTRUMENT + 5 }, (_, i) => ({ ...fib, id: `fib-${i}` }));
    saveDrawings(storage, scope, many);
    expect(loadDrawings(storage, scope)).toHaveLength(MAX_DRAWINGS_PER_INSTRUMENT);
  });
});

/** A minimal in-memory `DrawingStorage` — the same interface localStorage implements. */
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
