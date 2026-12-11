/**
 * Interaction, history and persistence for the drawing engine.
 *
 * These are model-level tests: they replay the exact event sequences a pointer and a
 * keyboard produce, so the "select a tool, place anchors, Escape, undo, restore"
 * behaviour is verified without a browser. The DOM-level wiring (that a click on the
 * overlay actually reaches this reducer) is covered separately in
 * `drawing_overlay.dom.test.tsx` and `drawing_chart_integration.test.tsx`.
 */

import { describe, expect, it } from "vitest";
import {
  initialInteraction,
  instructionFor,
  reduceInteraction,
  shouldCapturePointer,
  type InteractionEvent,
  type InteractionState,
} from "../lib/drawings/interaction";
import {
  canRedo,
  canUndo,
  commit,
  createHistory,
  MAX_HISTORY_DEPTH,
  redo,
  undo,
} from "../lib/drawings/history";
import {
  clearDrawings,
  fromStored,
  loadDrawings,
  saveDrawings,
  storageKey,
  summarizeDrawings,
  type DrawingScope,
  type DrawingStorage,
} from "../lib/drawings/persistence";
import { defaultStyleFor, type Drawing, type DrawingTool } from "../lib/drawings/types";

const anchor = (time: number, price: number) => ({ time, price });

function drawing(tool: DrawingTool, anchors: Array<{ time: number; price: number }>, overrides: Partial<Drawing> = {}): Drawing {
  return {
    id: overrides.id ?? `id-${tool}-${anchors.length}`,
    participantId: "p1",
    gameId: "g1",
    symbol: "RELIANCE",
    tool,
    anchors,
    style: defaultStyleFor(tool),
    visible: true,
    locked: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function run(events: InteractionEvent[], from: InteractionState = initialInteraction): InteractionState {
  return events.reduce(reduceInteraction, from);
}

describe("drawing interaction state machine", () => {
  it("starts idle with no tool armed", () => {
    expect(initialInteraction.mode).toBe("IDLE");
    expect(initialInteraction.activeTool).toBeNull();
    expect(shouldCapturePointer(initialInteraction, false, false)).toBe(false);
  });

  it("selecting a tool arms drawing mode and captures the pointer", () => {
    const state = run([{ type: "TOOL_SELECTED", tool: "trendline" }]);
    expect(state.mode).toBe("DRAWING");
    expect(state.activeTool).toBe("trendline");
    expect(state.draftAnchors).toEqual([]);
    // The chart must not pan while a tool is armed.
    expect(shouldCapturePointer(state, false, false)).toBe(true);
  });

  it("collects the anchors a two-point tool needs", () => {
    const afterFirst = run([
      { type: "TOOL_SELECTED", tool: "trendline" },
      { type: "ANCHOR_PLACED", anchor: anchor(1000, 100) },
    ]);
    expect(afterFirst.mode).toBe("DRAWING");
    expect(afterFirst.draftAnchors).toHaveLength(1);

    const afterSecond = reduceInteraction(afterFirst, { type: "ANCHOR_PLACED", anchor: anchor(1010, 110) });
    expect(afterSecond.mode).toBe("IDLE");
    expect(afterSecond.activeTool).toBeNull();
    expect(afterSecond.draftAnchors).toEqual([]);
    // Pointer custody returns to the chart once the drawing is complete.
    expect(shouldCapturePointer(afterSecond, false, false)).toBe(false);
  });

  it("collects three anchors for a pitchfork and stops there", () => {
    let state = run([{ type: "TOOL_SELECTED", tool: "pitchfork" }]);
    state = reduceInteraction(state, { type: "ANCHOR_PLACED", anchor: anchor(1, 10) });
    state = reduceInteraction(state, { type: "ANCHOR_PLACED", anchor: anchor(2, 20) });
    expect(state.mode).toBe("DRAWING");
    state = reduceInteraction(state, { type: "ANCHOR_PLACED", anchor: anchor(3, 15) });
    expect(state.mode).toBe("IDLE");
    expect(state.draftAnchors).toHaveLength(0);
  });

  it("completes a one-anchor tool on a single click", () => {
    const state = run([
      { type: "TOOL_SELECTED", tool: "horizontalLine" },
      { type: "ANCHOR_PLACED", anchor: anchor(1000, 250) },
    ]);
    expect(state.mode).toBe("IDLE");
  });

  it("ignores anchors when no tool is armed (a stray click draws nothing)", () => {
    const state = run([
      { type: "TOOL_SELECTED", tool: "trendline" },
      { type: "CANCEL" }, // keep tool, clear draft
      { type: "SELECT_MODE" },
      { type: "ANCHOR_PLACED", anchor: anchor(1, 1) },
    ]);
    expect(state.mode).toBe("IDLE");
    expect(state.draftAnchors).toEqual([]);
  });

  it("Escape clears an unfinished drawing but keeps the tool armed", () => {
    const state = run([
      { type: "TOOL_SELECTED", tool: "pitchfork" },
      { type: "ANCHOR_PLACED", anchor: anchor(1, 10) },
      { type: "ANCHOR_PLACED", anchor: anchor(2, 20) },
      { type: "CANCEL" },
    ]);
    expect(state.draftAnchors).toEqual([]);
    expect(state.activeTool).toBe("pitchfork");
    expect(state.mode).toBe("DRAWING");
  });

  it("Escape with nothing pending exits drawing mode entirely", () => {
    // With no draft to discard there is nothing to cancel but the mode itself, so
    // one press must be enough to get the cursor back.
    const state = run([
      { type: "TOOL_SELECTED", tool: "ray" },
      { type: "CANCEL" },
    ]);
    expect(state.mode).toBe("IDLE");
    expect(state.activeTool).toBeNull();
    expect(shouldCapturePointer(state, false, false)).toBe(false);
  });

  it("Escape after a draft is discarded exits on the second press", () => {
    const state = run([
      { type: "TOOL_SELECTED", tool: "ray" },
      { type: "ANCHOR_PLACED", anchor: anchor(1, 10) },
      { type: "CANCEL" },
      { type: "CANCEL" },
    ]);
    expect(state.mode).toBe("IDLE");
    expect(state.activeTool).toBeNull();
  });

  it("clicking empty space while drawing does not cancel the tool", () => {
    const state = run([
      { type: "TOOL_SELECTED", tool: "trendline" },
      { type: "ANCHOR_PLACED", anchor: anchor(1, 10) },
      { type: "CLEARED" },
    ]);
    expect(state.mode).toBe("DRAWING");
    expect(state.draftAnchors).toHaveLength(1);
  });

  it("selecting a drawing shows handles and stops capturing empty space", () => {
    const state = run([{ type: "DRAWING_SELECTED", id: "abc" }]);
    expect(state.mode).toBe("SELECTED");
    expect(state.selectedId).toBe("abc");
    // Only a handle or the drawing body steals the pointer, so panning still works.
    expect(shouldCapturePointer(state, false, false)).toBe(false);
    expect(shouldCapturePointer(state, true, false)).toBe(true);
    expect(shouldCapturePointer(state, false, true)).toBe(true);
  });

  it("grabs an anchor, drags it, and returns to selected on release", () => {
    let state = run([{ type: "DRAWING_SELECTED", id: "abc" }]);
    state = reduceInteraction(state, { type: "ANCHOR_GRAB", index: 1 });
    expect(state.mode).toBe("EDITING");
    expect(state.editingAnchor).toBe(1);
    expect(shouldCapturePointer(state, false, false)).toBe(true);
    state = reduceInteraction(state, { type: "POINTER_UP" });
    expect(state.mode).toBe("SELECTED");
    expect(state.editingAnchor).toBeNull();
  });

  it("moves the whole drawing after dragging its body", () => {
    let state = run([{ type: "DRAWING_SELECTED", id: "abc" }]);
    state = reduceInteraction(state, { type: "MOVE_START" });
    expect(state.mode).toBe("MOVING");
    state = reduceInteraction(state, { type: "POINTER_UP" });
    expect(state.mode).toBe("SELECTED");
    expect(state.selectedId).toBe("abc");
  });

  it("cannot grab or move an anchor when nothing is selected", () => {
    expect(reduceInteraction(initialInteraction, { type: "ANCHOR_GRAB", index: 0 }).mode).toBe("IDLE");
    expect(reduceInteraction(initialInteraction, { type: "MOVE_START" }).mode).toBe("IDLE");
  });

  it("deleting the selection clears the selection", () => {
    const state = run([
      { type: "DRAWING_SELECTED", id: "abc" },
      { type: "DELETE_SELECTED" },
    ]);
    expect(state.mode).toBe("IDLE");
    expect(state.selectedId).toBeNull();
  });

  it("switching tools discards the previous draft and never leaves a selection armed", () => {
    const state = run([
      { type: "TOOL_SELECTED", tool: "trendline" },
      { type: "ANCHOR_PLACED", anchor: anchor(1, 10) },
      { type: "TOOL_SELECTED", tool: "schiffPitchfork" },
    ]);
    expect(state.activeTool).toBe("schiffPitchfork");
    expect(state.draftAnchors).toEqual([]);
    expect(state.selectedId).toBeNull();
  });

  it("switching back to cursor mode disarms the tool", () => {
    const state = run([
      { type: "TOOL_SELECTED", tool: "infoLine" },
      { type: "SELECT_MODE" },
    ]);
    expect(state.activeTool).toBeNull();
    expect(shouldCapturePointer(state, false, false)).toBe(false);
  });

  it("returns the same state for unknown events", () => {
    const state = run([{ type: "TOOL_SELECTED", tool: "trendline" }]);
    expect(reduceInteraction(state, { type: "NOPE" } as unknown as InteractionEvent)).toBe(state);
  });
});

describe("drawing instructions", () => {
  it("counts down the pivots still needed", () => {
    expect(instructionFor("pitchfork", 0)).toMatch(/three pivots/);
    expect(instructionFor("pitchfork", 1)).toBe("Select 2 more pivots.");
    expect(instructionFor("pitchfork", 2)).toBe("Select 1 more pivot.");
    expect(instructionFor("trendline", 0)).toMatch(/two points/);
    expect(instructionFor("trendline", 1)).toBe("Select the second point.");
    expect(instructionFor("horizontalLine", 0)).toMatch(/price level/);
    expect(instructionFor("verticalLine", 0)).toMatch(/candle/);
    expect(instructionFor(null, 0)).toBe("");
  });
});

describe("undo / redo", () => {
  const a = [drawing("trendline", [anchor(1, 10), anchor(2, 20)], { id: "a" })];
  const b = [...a, drawing("ray", [anchor(3, 10), anchor(4, 20)], { id: "b" })];

  it("starts with nothing to undo or redo", () => {
    const history = createHistory(a);
    expect(canUndo(history)).toBe(false);
    expect(canRedo(history)).toBe(false);
  });

  it("undoes a commit and redoes it", () => {
    let history = commit(createHistory<Drawing[]>(a), b);
    expect(history.present).toBe(b);
    expect(canUndo(history)).toBe(true);

    history = undo(history);
    expect(history.present).toBe(a);
    expect(canRedo(history)).toBe(true);

    history = redo(history);
    expect(history.present).toBe(b);
    expect(canRedo(history)).toBe(false);
  });

  it("drops the redo branch when a new edit follows an undo", () => {
    let history = commit(createHistory<Drawing[]>(a), b);
    history = undo(history);
    const c = [drawing("infoLine", [anchor(5, 1), anchor(6, 2)], { id: "c" })];
    history = commit(history, c);
    expect(history.present).toBe(c);
    expect(canRedo(history)).toBe(false);
  });

  it("ignores a commit of the identical state", () => {
    const history = createHistory<Drawing[]>(a);
    expect(commit(history, a)).toBe(history);
  });

  it("undo/redo on an empty stack is a no-op", () => {
    const history = createHistory<Drawing[]>(a);
    expect(undo(history)).toBe(history);
    expect(redo(history)).toBe(history);
  });

  it("bounds the stack so it cannot grow without limit", () => {
    let history = createHistory<Drawing[]>([]);
    for (let i = 0; i < MAX_HISTORY_DEPTH + 20; i += 1) {
      history = commit(history, [drawing("trendline", [anchor(i, 1), anchor(i + 1, 2)], { id: `x${i}` })]);
    }
    expect(history.past.length).toBe(MAX_HISTORY_DEPTH);
  });

  it("survives an undo to the empty collection", () => {
    let history = commit(createHistory<Drawing[]>([]), a);
    history = undo(history);
    expect(history.present).toEqual([]);
  });
});

/** An in-memory stand-in for localStorage, including a quota failure mode. */
class FakeStorage implements DrawingStorage {
  readonly map = new Map<string, string>();
  failWrites = false;
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    if (this.failWrites) throw new Error("QuotaExceededError");
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

const scope: DrawingScope = { participantId: "p1", gameId: "g1", symbol: "RELIANCE" };

describe("drawing persistence", () => {
  it("namespaces the key by participant, game and symbol", () => {
    const key = storageKey(scope);
    expect(key).toContain("p1");
    expect(key).toContain("g1");
    expect(key).toContain("RELIANCE");
    expect(storageKey({ ...scope, symbol: "TCS" })).not.toBe(key);
    expect(storageKey({ ...scope, participantId: "p2" })).not.toBe(key);
  });

  it("round-trips drawings for its own scope", () => {
    const storage = new FakeStorage();
    const saved = [drawing("trendline", [anchor(1000, 250.5), anchor(1010, 260)])];
    expect(saveDrawings(storage, scope, saved)).toBe(true);
    const loaded = loadDrawings(storage, scope);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].tool).toBe("trendline");
    expect(loaded[0].anchors).toEqual([{ time: 1000, price: 250.5 }, { time: 1010, price: 260 }]);
    expect(loaded[0].style).toEqual(saved[0].style);
  });

  it("keeps participants isolated even when keys collide on disk", () => {
    const storage = new FakeStorage();
    saveDrawings(storage, scope, [drawing("trendline", [anchor(1, 1), anchor(2, 2)])]);
    // Another participant's scope must see nothing...
    expect(loadDrawings(storage, { ...scope, participantId: "p2" })).toEqual([]);
    // ...and a hand-copied payload under the wrong key must be rejected, not shown.
    const key = storageKey({ ...scope, participantId: "p2" });
    storage.map.set(key, storage.getItem(storageKey(scope))!);
    expect(loadDrawings(storage, { ...scope, participantId: "p2" })).toEqual([]);
  });

  it("keeps instruments isolated", () => {
    const storage = new FakeStorage();
    saveDrawings(storage, scope, [drawing("trendline", [anchor(1, 1), anchor(2, 2)])]);
    expect(loadDrawings(storage, { ...scope, symbol: "TCS" })).toEqual([]);
  });

  it("keeps games isolated", () => {
    const storage = new FakeStorage();
    saveDrawings(storage, scope, [drawing("trendline", [anchor(1, 1), anchor(2, 2)])]);
    expect(loadDrawings(storage, { ...scope, gameId: "g2" })).toEqual([]);
  });

  it("persists a deletion (saving an empty collection leaves nothing behind)", () => {
    const storage = new FakeStorage();
    saveDrawings(storage, scope, [drawing("trendline", [anchor(1, 1), anchor(2, 2)])]);
    expect(loadDrawings(storage, scope)).toHaveLength(1);
    saveDrawings(storage, scope, []);
    expect(loadDrawings(storage, scope)).toEqual([]);
    clearDrawings(storage, scope);
    expect(storage.getItem(storageKey(scope))).toBeNull();
  });

  it("returns an empty collection for corrupt JSON instead of throwing", () => {
    const storage = new FakeStorage();
    storage.map.set(storageKey(scope), "{not json");
    expect(loadDrawings(storage, scope)).toEqual([]);
  });

  it("rejects an unknown schema version", () => {
    const storage = new FakeStorage();
    storage.map.set(
      storageKey(scope),
      JSON.stringify({ version: 999, participantId: "p1", gameId: "g1", symbol: "RELIANCE", drawings: [] }),
    );
    expect(loadDrawings(storage, scope)).toEqual([]);
  });

  it("drops one malformed record without losing the good ones", () => {
    const storage = new FakeStorage();
    const good = drawing("trendline", [anchor(1, 1), anchor(2, 2)], { id: "good" });
    saveDrawings(storage, scope, [good]);
    const envelope = JSON.parse(storage.getItem(storageKey(scope))!);
    envelope.drawings.push({ id: "bad", tool: "nonexistent", anchors: [{ time: 1, price: 1 }] });
    envelope.drawings.push({ id: "bad2", tool: "trendline", anchors: [{ time: "x", price: 1 }] });
    storage.map.set(storageKey(scope), JSON.stringify(envelope));
    const loaded = loadDrawings(storage, scope);
    expect(loaded.map((d) => d.id)).toEqual(["good"]);
  });

  it("rejects an invalid colour or width rather than painting garbage", () => {
    expect(fromStored({ id: "x", tool: "trendline", anchors: [anchor(1, 1), anchor(2, 2)], style: { color: "red", width: 1, lineStyle: "solid" } }, scope)).toBeNull();
    expect(fromStored({ id: "x", tool: "trendline", anchors: [anchor(1, 1), anchor(2, 2)], style: { color: "#ffffff", width: 99, lineStyle: "solid" } }, scope)).toBeNull();
    expect(fromStored({ id: "x", tool: "trendline", anchors: [], style: { color: "#ffffff", width: 1, lineStyle: "solid" } }, scope)).toBeNull();
  });

  it("caps the number of drawings it stores per instrument", () => {
    const storage = new FakeStorage();
    const many: Drawing[] = [];
    for (let i = 0; i < 400; i += 1) {
      many.push(drawing("horizontalLine", [anchor(i, 100 + i)], { id: `h${i}` }));
    }
    saveDrawings(storage, scope, many);
    const loaded = loadDrawings(storage, scope);
    expect(loaded).toHaveLength(300);
    // Keeps the newest, which are the ones a participant just drew.
    expect(loaded[loaded.length - 1].id).toBe("h399");
  });

  it("reports a failed write instead of throwing, so the session keeps its drawings", () => {
    const storage = new FakeStorage();
    storage.failWrites = true;
    expect(saveDrawings(storage, scope, [drawing("trendline", [anchor(1, 1), anchor(2, 2)])])).toBe(false);
  });

  it("tolerates storage being unavailable entirely", () => {
    expect(loadDrawings(null, scope)).toEqual([]);
    expect(saveDrawings(null, scope, [])).toBe(false);
    expect(clearDrawings(null, scope)).toBe(false);
  });

  it("does not persist anything resembling a credential", () => {
    const storage = new FakeStorage();
    saveDrawings(storage, scope, [drawing("trendline", [anchor(1, 1), anchor(2, 2)])]);
    const raw = storage.getItem(storageKey(scope))!.toLowerCase();
    for (const forbidden of ["token", "password", "secret", "authorization", "bearer"]) {
      expect(raw).not.toContain(forbidden);
    }
  });

  it("survives a reload: write, read back, keep drawing on top", () => {
    const storage = new FakeStorage();
    saveDrawings(storage, scope, [drawing("trendline", [anchor(1, 1), anchor(2, 2)], { id: "a" })]);
    // "Reload"
    const restored = loadDrawings(storage, scope);
    restored.push(drawing("ray", [anchor(3, 3), anchor(4, 4)], { id: "b" }));
    saveDrawings(storage, scope, restored);
    expect(loadDrawings(storage, scope).map((d) => d.id)).toEqual(["a", "b"]);
  });
});

describe("drawing summary", () => {
  it("counts by tool and visibility", () => {
    const summary = summarizeDrawings([
      drawing("trendline", [anchor(1, 1), anchor(2, 2)]),
      drawing("trendline", [anchor(3, 3), anchor(4, 4)], { id: "b" }),
      drawing("ray", [anchor(5, 5), anchor(6, 6)], { id: "c", visible: false }),
    ]);
    expect(summary.total).toBe(3);
    expect(summary.visible).toBe(2);
    expect(summary.byTool.trendline).toBe(2);
    expect(summary.byTool.ray).toBe(1);
  });
});
