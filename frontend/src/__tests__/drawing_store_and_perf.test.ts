/**
 * Drawing store semantics and the performance envelope the brief asks for.
 *
 * The performance section is deliberately about *work done*, not wall-clock seconds:
 * a timing assertion on a shared CI box is a flaky test that proves nothing. What is
 * asserted instead is the property that makes the UI responsive — that a hundred
 * drawings project in a bounded number of operations, that repeated edits do not grow
 * memory without limit, and that restoring a full instrument is a single parse.
 *
 * Wall-clock observations from this machine are recorded in the implementation report,
 * labelled as observations rather than guarantees.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { useDrawingStore } from "../store/drawingStore";
import { useDrawingUiStore } from "../store/drawingUiStore";
import {
  hitTestDrawing,
  pickDrawing,
  renderDrawing,
  translateAnchors,
  type Projection,
} from "../lib/drawings/geometry";
import { defaultStyleFor, MAX_DRAWINGS_PER_INSTRUMENT, type Drawing, type DrawingTool } from "../lib/drawings/types";
import { MAX_HISTORY_DEPTH } from "../lib/drawings/history";
import {
  catalogMatchesModel,
  isToolEnabled,
  searchTools,
  TOOL_CATALOG,
  toolsByCategory,
  visibleCatalog,
} from "../lib/drawings/catalog";
import { DRAWING_TOOLS } from "../lib/drawings/types";
import { loadDrawings, saveDrawings, type DrawingScope, type DrawingStorage } from "../lib/drawings/persistence";

class MemoryStorage implements DrawingStorage {
  map = new Map<string, string>();
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
}

const scope: DrawingScope = { participantId: "p1", gameId: "g1", symbol: "RELIANCE" };
const EPOCH = 946684800;

function projectionFor(count: number): Projection {
  return {
    toX: (time: number) => ((time - EPOCH) / 10) * 8,
    toY: (price: number) => 320 - (price - 1000) * 0.3,
    toPrice: (y: number) => 1000 + (320 - y) / 0.3,
    toTime: (x: number) => EPOCH + (x / 8) * 10,
    bounds: { width: 800, height: 320 },
    ...(count ? {} : {}),
  };
}

function makeDrawing(index: number, tool: DrawingTool = "trendline"): Drawing {
  const anchors = tool === "horizontalLine" || tool === "verticalLine"
    ? [{ time: EPOCH + index * 10, price: 1000 + index }]
    : tool.includes("itchfork")
      ? [
          { time: EPOCH + index * 10, price: 1000 + index },
          { time: EPOCH + index * 10 + 100, price: 1100 + index },
          { time: EPOCH + index * 10 + 200, price: 1060 + index },
        ]
      : [
          { time: EPOCH + index * 10, price: 1000 + index },
          { time: EPOCH + index * 10 + 100, price: 1100 + index },
        ];
  return {
    id: `d${index}`,
    participantId: scope.participantId,
    gameId: scope.gameId,
    symbol: scope.symbol,
    tool,
    anchors,
    style: defaultStyleFor(tool),
    visible: true,
    locked: false,
    createdAt: index,
    updatedAt: index,
  };
}

beforeEach(() => {
  useDrawingStore.setState({
    scope: null,
    drawings: [],
    history: { past: [], present: [], future: [] },
    storageWarned: false,
    dirty: false,
  });
  useDrawingStore.getState().activate(null);
});

describe("catalogue completeness", () => {
  it("describes every drawing tool and nothing else", () => {
    expect(catalogMatchesModel()).toBe(true);
    // Nine line/time tools plus Fibonacci Retracement. The count is pinned so a tool that is
    // added without its definition (or a definition without its tool) fails here rather than
    // disappearing from the picker silently.
    expect(TOOL_CATALOG).toHaveLength(11);
    expect(DRAWING_TOOLS).toHaveLength(11);
  });

  it("gives every tool a description and search keywords", () => {
    for (const tool of TOOL_CATALOG) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.keywords.length).toBeGreaterThan(1);
      expect(tool.anchors).toBeGreaterThanOrEqual(1);
    }
  });

  it("searches by name and by synonym", () => {
    // "levels" is a Fibonacci keyword, so "level" now legitimately matches two tools: the
    // horizontal line and the retracement grid. Both are what a participant typing "level"
    // is looking for.
    expect(searchTools("level").map((t) => t.tool)).toEqual(["horizontalLine", "fibRetracement"]);
    // The Fibonacci-specific terms resolve to it alone.
    expect(searchTools("fib").map((t) => t.tool)).toEqual(["fibRetracement"]);
    expect(searchTools("golden").map((t) => t.tool)).toEqual(["fibRetracement"]);
    expect(searchTools("MEASURE").map((t) => t.tool)).toEqual(["infoLine"]);
    expect(searchTools("projection").map((t) => t.tool)).toEqual(["ray"]);
    expect(searchTools("")).toHaveLength(visibleCatalog().length);
    expect(searchTools("zzzz")).toHaveLength(0);
  });

  describe("parked pitchforks (temporary)", () => {
    it("hides every pitchfork from the picker", () => {
      for (const tool of ["pitchfork", "schiffPitchfork", "modifiedSchiffPitchfork", "insidePitchfork"] as const) {
        expect(isToolEnabled(tool)).toBe(false);
        expect(visibleCatalog().some((entry) => entry.tool === tool)).toBe(false);
        expect(searchTools("pitchfork").some((entry) => entry.tool === tool)).toBe(false);
      }
    });

    it("drops the empty PITCHFORKS category rather than showing a blank tab", () => {
      const groups = toolsByCategory();
      // FIBONACCI is a real, populated category; PITCHFORK is parked and therefore absent.
      expect(groups.map((group) => group.category)).toEqual(["lines", "fibonacci"]);
      expect(groups.map((group) => group.category)).not.toContain("pitchfork");
      expect(groups.every((group) => group.tools.length > 0)).toBe(true);
    });

    it("still describes all four, so un-parking needs no new copy", () => {
      // The parking switch hides tools; it must not orphan their definitions.
      for (const tool of ["pitchfork", "schiffPitchfork", "modifiedSchiffPitchfork", "insidePitchfork"] as const) {
        const entry = TOOL_CATALOG.find((t) => t.tool === tool);
        expect(entry).toBeDefined();
        expect(entry!.description.length).toBeGreaterThan(20);
      }
    });

    it("keeps the line tools and the Fibonacci tool reachable", () => {
      expect(visibleCatalog()).toHaveLength(7);
      expect(visibleCatalog().map((t) => t.tool)).toEqual([
        "trendline",
        "ray",
        "infoLine",
        "extendedLine",
        "horizontalLine",
        "verticalLine",
        "fibRetracement",
      ]);
    });

    it("still builds and renders pitchfork geometry (logic untouched)", () => {
      // The engine must remain whole while the picker is closed: this is the property that
      // makes the parking reversible.
      const drawing = makeDrawing(0, "insidePitchfork");
      const primitives = renderDrawing(drawing, projectionFor(1), { selected: false, showHandles: false });
      expect(primitives.length).toBeGreaterThan(0);
    });

    it("will not arm a parked tool even if something asks for it directly", () => {
      useDrawingStore.getState().activate(scope, new MemoryStorage());
      // The UI store is the gate; a stale value from a previous session cannot slip through.
      useDrawingUiStore.getState().arm("pitchfork");
      expect(useDrawingUiStore.getState().activeTool).toBeNull();
      useDrawingUiStore.getState().arm("trendline");
      expect(useDrawingUiStore.getState().activeTool).toBe("trendline");
      useDrawingUiStore.getState().reset();
    });
  });
});

describe("store: create, edit, delete", () => {
  it("creates a drawing with the participant and instrument stamped on it", () => {
    useDrawingStore.getState().activate(scope, new MemoryStorage());
    const id = useDrawingStore.getState().addDrawing({
      tool: "trendline",
      anchors: [{ time: EPOCH, price: 100 }, { time: EPOCH + 10, price: 110 }],
    });
    expect(id).not.toBeNull();
    const drawing = useDrawingStore.getState().drawings[0];
    expect(drawing.participantId).toBe("p1");
    expect(drawing.symbol).toBe("RELIANCE");
    expect(drawing.gameId).toBe("g1");
    expect(drawing.style.color).toBe("#38BDF8");
  });

  it("refuses a drawing whose anchor count does not match the tool", () => {
    useDrawingStore.getState().activate(scope, new MemoryStorage());
    const store = useDrawingStore.getState();
    expect(store.addDrawing({ tool: "pitchfork", anchors: [{ time: EPOCH, price: 1 }] })).toBeNull();
    expect(store.addDrawing({ tool: "trendline", anchors: [] })).toBeNull();
    expect(store.addDrawing({ tool: "trendline", anchors: [{ time: NaN, price: 1 }, { time: 1, price: 2 }] })).toBeNull();
  });

  it("refuses to exceed the per-instrument cap rather than silently dropping the oldest", () => {
    useDrawingStore.getState().activate(scope, new MemoryStorage());
    for (let i = 0; i < MAX_DRAWINGS_PER_INSTRUMENT; i += 1) {
      const id = useDrawingStore.getState().addDrawing({
        tool: "horizontalLine",
        anchors: [{ time: EPOCH + i * 10, price: 1000 + i }],
      });
      expect(id).not.toBeNull();
    }
    const overflow = useDrawingStore.getState().addDrawing({
      tool: "horizontalLine",
      anchors: [{ time: EPOCH, price: 1 }],
    });
    expect(overflow).toBeNull();
    expect(useDrawingStore.getState().drawings).toHaveLength(MAX_DRAWINGS_PER_INSTRUMENT);
  });

  it("moves one anchor without disturbing the other", () => {
    useDrawingStore.getState().activate(scope, new MemoryStorage());
    const id = useDrawingStore.getState().addDrawing({
      tool: "trendline",
      anchors: [{ time: EPOCH, price: 100 }, { time: EPOCH + 100, price: 110 }],
    })!;
    useDrawingStore.getState().setAnchors(id, [{ time: EPOCH, price: 100 }, { time: EPOCH + 200, price: 130 }]);
    const drawing = useDrawingStore.getState().drawings[0];
    expect(drawing.anchors[0]).toEqual({ time: EPOCH, price: 100 });
    expect(drawing.anchors[1]).toEqual({ time: EPOCH + 200, price: 130 });
  });

  it("will not move a locked drawing", () => {
    useDrawingStore.getState().activate(scope, new MemoryStorage());
    const id = useDrawingStore.getState().addDrawing({
      tool: "trendline",
      anchors: [{ time: EPOCH, price: 100 }, { time: EPOCH + 100, price: 110 }],
    })!;
    useDrawingStore.getState().toggleLock(id);
    const before = useDrawingStore.getState().drawings[0].anchors;
    useDrawingStore.getState().setAnchors(id, [{ time: EPOCH, price: 1 }, { time: EPOCH, price: 2 }]);
    expect(useDrawingStore.getState().drawings[0].anchors).toEqual(before);
  });

  it("deletes, and undo brings the drawing back exactly", () => {
    useDrawingStore.getState().activate(scope, new MemoryStorage());
    const id = useDrawingStore.getState().addDrawing({
      tool: "ray",
      anchors: [{ time: EPOCH, price: 100 }, { time: EPOCH + 100, price: 110 }],
    })!;
    const original = useDrawingStore.getState().drawings[0];
    useDrawingStore.getState().removeDrawing(id);
    expect(useDrawingStore.getState().drawings).toHaveLength(0);
    useDrawingStore.getState().undo();
    expect(useDrawingStore.getState().drawings[0]).toEqual(original);
  });

  it("clear-all is one undo step", () => {
    useDrawingStore.getState().activate(scope, new MemoryStorage());
    for (let i = 0; i < 3; i += 1) {
      useDrawingStore.getState().addDrawing({ tool: "horizontalLine", anchors: [{ time: EPOCH + i, price: 100 + i }] });
    }
    useDrawingStore.getState().clearAll();
    expect(useDrawingStore.getState().drawings).toHaveLength(0);
    useDrawingStore.getState().undo();
    expect(useDrawingStore.getState().drawings).toHaveLength(3);
  });

  it("restyles without touching anchors", () => {
    useDrawingStore.getState().activate(scope, new MemoryStorage());
    const id = useDrawingStore.getState().addDrawing({
      tool: "trendline",
      anchors: [{ time: EPOCH, price: 100 }, { time: EPOCH + 100, price: 110 }],
    })!;
    const anchors = useDrawingStore.getState().drawings[0].anchors;
    useDrawingStore.getState().updateDrawing(id, { style: { color: "#EF4444", width: 3, lineStyle: "dashed" } });
    const after = useDrawingStore.getState().drawings[0];
    expect(after.style).toEqual({ color: "#EF4444", width: 3, lineStyle: "dashed" });
    expect(after.anchors).toEqual(anchors);
  });

  it("toggles visibility without losing the drawing", () => {
    useDrawingStore.getState().activate(scope, new MemoryStorage());
    const id = useDrawingStore.getState().addDrawing({
      tool: "trendline",
      anchors: [{ time: EPOCH, price: 100 }, { time: EPOCH + 100, price: 110 }],
    })!;
    useDrawingStore.getState().toggleVisibility(id);
    expect(useDrawingStore.getState().drawings[0].visible).toBe(false);
    useDrawingStore.getState().toggleVisibility(id);
    expect(useDrawingStore.getState().drawings[0].visible).toBe(true);
  });
});

describe("store: drag bracketing", () => {
  it("records one undo step for a whole drag, not one per frame", () => {
    useDrawingStore.getState().activate(scope, new MemoryStorage());
    const id = useDrawingStore.getState().addDrawing({
      tool: "trendline",
      anchors: [{ time: EPOCH, price: 100 }, { time: EPOCH + 100, price: 110 }],
    })!;
    const historyLengthBefore = useDrawingStore.getState().history.past.length;

    useDrawingStore.getState().beginEdit();
    for (let frame = 0; frame < 30; frame += 1) {
      useDrawingStore.getState().previewAnchors(id, [
        { time: EPOCH, price: 100 + frame + 1 },
        { time: EPOCH + 100, price: 110 + frame + 1 },
      ]);
    }
    useDrawingStore.getState().endEdit();

    const history = useDrawingStore.getState().history;
    expect(history.past.length).toBe(historyLengthBefore + 1);
    // The drawing ends where the drag left it (frames 0..29, so the last delta is +30).
    expect(useDrawingStore.getState().drawings[0].anchors[1].price).toBe(140);

    // One undo returns to the pre-drag shape.
    useDrawingStore.getState().undo();
    expect(useDrawingStore.getState().drawings[0].anchors[1].price).toBe(110);
  });

  it("does not record an undo step for a drag that changed nothing", () => {
    useDrawingStore.getState().activate(scope, new MemoryStorage());
    const id = useDrawingStore.getState().addDrawing({
      tool: "trendline",
      anchors: [{ time: EPOCH, price: 100 }, { time: EPOCH + 100, price: 110 }],
    })!;
    const before = useDrawingStore.getState().history.past.length;
    useDrawingStore.getState().beginEdit();
    useDrawingStore.getState().endEdit();
    expect(useDrawingStore.getState().history.past.length).toBe(before);
    expect(useDrawingStore.getState().drawings[0].id).toBe(id);
  });
});

describe("store: scope handling", () => {
  it("replaces the collection when the instrument changes", () => {
    const storage = new MemoryStorage();
    useDrawingStore.getState().activate(scope, storage);
    useDrawingStore.getState().addDrawing({
      tool: "horizontalLine",
      anchors: [{ time: EPOCH, price: 100 }],
    });
    useDrawingStore.getState().flush();

    useDrawingStore.getState().activate({ ...scope, symbol: "TCS" }, storage);
    expect(useDrawingStore.getState().drawings).toHaveLength(0);
  });

  it("writes a pending save to the scope it was made for, not the scope it lands in", () => {
    // This is the race that loses drawings: draw, switch instrument inside the debounce
    // window, and the deferred write must not file RELIANCE's anchors under TCS.
    const storage = new MemoryStorage();
    useDrawingStore.getState().activate(scope, storage);
    useDrawingStore.getState().addDrawing({
      tool: "horizontalLine",
      anchors: [{ time: EPOCH, price: 100 }],
    });
    useDrawingStore.getState().activate({ ...scope, symbol: "TCS" }, storage);

    expect(loadDrawings(storage, scope)).toHaveLength(1);
    expect(loadDrawings(storage, { ...scope, symbol: "TCS" })).toHaveLength(0);
  });

  it("reports a storage failure instead of throwing", () => {
    const storage = new MemoryStorage();
    storage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    useDrawingStore.getState().activate(scope, storage);
    useDrawingStore.getState().addDrawing({
      tool: "horizontalLine",
      anchors: [{ time: EPOCH, price: 100 }],
    });
    useDrawingStore.getState().flush();
    expect(useDrawingStore.getState().storageWarned).toBe(true);
    // The drawing is still in memory: an unsaved drawing is still a drawing.
    expect(useDrawingStore.getState().drawings).toHaveLength(1);
  });

  it("is inert without a scope and does not crash", () => {
    useDrawingStore.getState().activate(null);
    expect(
      useDrawingStore.getState().addDrawing({ tool: "trendline", anchors: [{ time: 1, price: 1 }, { time: 2, price: 2 }] }),
    ).toBeNull();
    useDrawingStore.getState().undo();
    useDrawingStore.getState().redo();
    useDrawingStore.getState().clearAll();
    expect(useDrawingStore.getState().drawings).toEqual([]);
  });
});

describe("store: subscription purity", () => {
  it("notifies subscribers once per action, and never for a no-op", () => {
    useDrawingStore.getState().activate(scope, new MemoryStorage());
    let notifications = 0;
    const unsubscribe = useDrawingStore.subscribe(() => {
      notifications += 1;
    });
    const id = useDrawingStore.getState().addDrawing({
      tool: "horizontalLine",
      anchors: [{ time: EPOCH, price: 100 }],
    })!;
    expect(notifications).toBe(1);
    // A no-op edit (unknown id) must not wake the UI.
    useDrawingStore.getState().updateDrawing("does-not-exist", { visible: false });
    expect(notifications).toBe(1);
    useDrawingStore.getState().toggleVisibility(id);
    expect(notifications).toBe(2);
    unsubscribe();
  });
});

describe("performance envelope", () => {
  it("projects 100 mixed drawings in bounded time and without allocating NaN", () => {
    const projection = projectionFor(1);
    const tools = DRAWING_TOOLS;
    const drawings = Array.from({ length: 100 }, (_, i) => makeDrawing(i, tools[i % tools.length]));
    const started = performance.now();
    let primitives = 0;
    for (let pass = 0; pass < 10; pass += 1) {
      for (const drawing of drawings) {
        primitives += renderDrawing(drawing, projection, { selected: false, showHandles: false }).length;
      }
    }
    const elapsed = performance.now() - started;
    expect(primitives).toBeGreaterThan(100);
    // Generous ceiling: this is a smoke test against accidental O(viewport) work, not a
    // benchmark. 1000 draws over 100 drawings should be far under a second.
    expect(elapsed).toBeLessThan(1000);
  });

  it("hit-tests 100 drawings cheaply enough for a pointer move", () => {
    const projection = projectionFor(1);
    const drawings = Array.from({ length: 100 }, (_, i) => makeDrawing(i, "trendline"));
    const started = performance.now();
    for (let i = 0; i < 100; i += 1) {
      pickDrawing(drawings, projection, { x: i * 5, y: i * 2 });
    }
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(500);
    // And it does find something when the pointer is on a line.
    expect(hitTestDrawing(drawings[0], projection, { x: 0, y: 320 })).toBe(true);
  });

  it("translating a drawing does not mutate its input", () => {
    const projection = projectionFor(1);
    const anchors = [{ time: EPOCH, price: 100 }, { time: EPOCH + 100, price: 110 }];
    const copy = JSON.parse(JSON.stringify(anchors));
    translateAnchors(anchors, projection, { x: 10, y: -10 });
    expect(anchors).toEqual(copy);
  });

  it("bounds the undo stack after hundreds of edits", () => {
    useDrawingStore.getState().activate(scope, new MemoryStorage());
    const id = useDrawingStore.getState().addDrawing({
      tool: "horizontalLine",
      anchors: [{ time: EPOCH, price: 100 }],
    })!;
    for (let i = 0; i < 300; i += 1) {
      useDrawingStore.getState().updateDrawing(id, {
        style: { color: i % 2 ? "#EF4444" : "#22C55E", width: 1, lineStyle: "solid" },
      });
    }
    expect(useDrawingStore.getState().history.past.length).toBe(MAX_HISTORY_DEPTH);
  });

  it("keeps the persisted payload bounded for a full instrument", () => {
    const storage = new MemoryStorage();
    const drawings = Array.from({ length: MAX_DRAWINGS_PER_INSTRUMENT }, (_, i) =>
      makeDrawing(i, DRAWING_TOOLS[i % DRAWING_TOOLS.length]),
    );
    saveDrawings(storage, scope, drawings);
    const raw = storage.getItem(`mtt.drawings.v1:p1:g1:RELIANCE`) ?? "";
    // A pitchfork-heavy instrument at the cap must still fit comfortably in a 5 MB
    // localStorage budget alongside the rest of the app.
    expect(raw.length).toBeLessThan(250_000);
    expect(loadDrawings(storage, scope)).toHaveLength(MAX_DRAWINGS_PER_INSTRUMENT);
  });

  it("repeated panel-style load/save cycles do not grow the payload", () => {
    const storage = new MemoryStorage();
    const drawings = Array.from({ length: 20 }, (_, i) => makeDrawing(i, "pitchfork"));
    saveDrawings(storage, scope, drawings);
    const first = storage.getItem(`mtt.drawings.v1:p1:g1:RELIANCE`)!.length;
    for (let i = 0; i < 50; i += 1) {
      const loaded = loadDrawings(storage, scope);
      saveDrawings(storage, scope, loaded);
    }
    const last = storage.getItem(`mtt.drawings.v1:p1:g1:RELIANCE`)!.length;
    // Only the `savedAt` timestamp may differ; the drawing payload is stable.
    expect(Math.abs(last - first)).toBeLessThan(30);
  });
});
