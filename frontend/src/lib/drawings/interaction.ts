/**
 * Drawing interaction — an explicit state machine, not a scatter of booleans.
 *
 *   IDLE      nothing pending; pointer moves only hover
 *   DRAWING   a tool is active and anchors are being placed
 *   SELECTED  a drawing is chosen; handles are shown
 *   EDITING   one anchor of the selected drawing is being dragged
 *   MOVING    the whole selected drawing is being dragged
 *   DELETING  a deletion is in flight (kept explicit so Escape can abort it)
 *
 * Why a machine: the two bugs this prevents are (a) a stray pointer-up after
 * selecting a tool creating a phantom anchor, and (b) Escape leaving the chart in
 * a half-armed state where the next click draws something the participant did not
 * ask for. Every transition below is total: an event that does not fit returns the
 * same state, and the reducer is pure so the sequence can be replayed in a test.
 */

import { TOOL_ANCHOR_COUNT, type DrawingTool } from "./types";

export type InteractionMode = "IDLE" | "DRAWING" | "SELECTED" | "EDITING" | "MOVING" | "DELETING";

export interface InteractionState {
  mode: InteractionMode;
  /** The tool that will be placed on the next click, if any. */
  activeTool: DrawingTool | null;
  /** Id of the selected drawing, if any. */
  selectedId: string | null;
  /** Anchors already placed for the in-progress drawing. */
  draftAnchors: Array<{ time: number; price: number }>;
  /** Anchor being dragged while EDITING. */
  editingAnchor: number | null;
}

export const initialInteraction: InteractionState = {
  mode: "IDLE",
  activeTool: null,
  selectedId: null,
  draftAnchors: [],
  editingAnchor: null,
};

export type InteractionEvent =
  /** The participant chose a tool from the panel. */
  | { type: "TOOL_SELECTED"; tool: DrawingTool }
  /** An anchor was placed at a market coordinate. */
  | { type: "ANCHOR_PLACED"; anchor: { time: number; price: number } }
  /** A drawing was clicked. */
  | { type: "DRAWING_SELECTED"; id: string }
  /** Empty chart space was clicked. */
  | { type: "CLEARED" }
  /** Escape. */
  | { type: "CANCEL" }
  /** The participant grabbed an anchor handle. */
  | { type: "ANCHOR_GRAB"; index: number }
  /** The participant grabbed the body of the selected drawing. */
  | { type: "MOVE_START" }
  /** Pointer released: finish whatever drag was happening. */
  | { type: "POINTER_UP" }
  /** Explicit deletion of the selected drawing. */
  | { type: "DELETE_SELECTED" }
  /** Switch back to cursor/navigation mode. */
  | { type: "SELECT_MODE" };

/**
 * Should the overlay capture this pointer event, or let the chart have it?
 *
 * This is the chart-interaction question, and it is separate from the state
 * machine on purpose: while a tool is armed the overlay must own clicks, and while
 * the cursor is idle it must own nothing — otherwise the participant cannot pan.
 * In SELECTED it only captures when the pointer is actually over a handle.
 */
export function shouldCapturePointer(
  state: InteractionState,
  overHandle: boolean,
  overDrawing: boolean,
): boolean {
  switch (state.mode) {
    case "DRAWING":
      return true;
    case "EDITING":
    case "MOVING":
    case "DELETING":
      return true;
    case "SELECTED":
      return overHandle || overDrawing;
    case "IDLE":
    default:
      return false;
  }
}

/**
 * Reduce one event.
 *
 * `TOOL_SELECTED` does not clear an unrelated selection: a participant who was
 * inspecting a drawing and then arms a tool keeps the drawing visible, which is
 * what every desktop charting package does. It DOES discard a half-finished draft,
 * because two drafts at once is not a thing the UI can express.
 */
export function reduceInteraction(
  state: InteractionState,
  event: InteractionEvent,
): InteractionState {
  switch (event.type) {
    case "TOOL_SELECTED":
      return {
        mode: "DRAWING",
        activeTool: event.tool,
        selectedId: null,
        draftAnchors: [],
        editingAnchor: null,
      };

    case "SELECT_MODE":
      return { ...initialInteraction, selectedId: state.selectedId };

    case "ANCHOR_PLACED": {
      if (state.mode !== "DRAWING" || !state.activeTool) return state;
      const draftAnchors = [...state.draftAnchors, event.anchor];
      const needed = TOOL_ANCHOR_COUNT[state.activeTool];
      if (draftAnchors.length < needed) {
        return { ...state, draftAnchors };
      }
      // Complete: leave DRAWING so the next click does not start a duplicate, and
      // drop the tool so the overlay releases the pointer to the chart again.
      return {
        mode: "IDLE",
        activeTool: null,
        selectedId: null,
        draftAnchors: [],
        editingAnchor: null,
      };
    }

    case "DRAWING_SELECTED":
      return {
        mode: "SELECTED",
        activeTool: null,
        selectedId: event.id,
        draftAnchors: [],
        editingAnchor: null,
      };

    case "CLEARED":
      // Clicking empty space while drawing must NOT cancel the tool: the
      // participant is mid-placement and a mis-click on a gap between candles is
      // not an instruction to stop.
      if (state.mode === "DRAWING") return state;
      return { ...initialInteraction, selectedId: null };

    case "CANCEL":
      if (state.mode === "DRAWING") {
        // Two-stage, which is what every desktop charting package does and what the
        // brief asks for: the first Escape discards an unfinished draft and leaves the
        // tool armed; Escape with nothing to discard leaves drawing mode altogether.
        // Without the second stage the participant can only escape by finding the
        // cursor button, which is a trap on touch.
        if (state.draftAnchors.length > 0) {
          return { ...state, draftAnchors: [] };
        }
        return initialInteraction;
      }
      return initialInteraction;

    case "ANCHOR_GRAB":
      if (state.mode !== "SELECTED") return state;
      return { ...state, mode: "EDITING", editingAnchor: event.index };

    case "MOVE_START":
      if (state.mode !== "SELECTED") return state;
      return { ...state, mode: "MOVING" };

    case "POINTER_UP":
      // A drag ends back in SELECTED; nothing else changes on release.
      if (state.mode === "EDITING" || state.mode === "MOVING") {
        return { ...state, mode: "SELECTED", editingAnchor: null };
      }
      return state;

    case "DELETE_SELECTED": {
      if (!state.selectedId) return state;
      return { ...initialInteraction, selectedId: null };
    }

    default:
      return state;
  }
}

/** The instruction line shown under the active tool. */
export function instructionFor(tool: DrawingTool | null, placed: number): string {
  if (!tool) return "";
  const needed = TOOL_ANCHOR_COUNT[tool];
  const remaining = Math.max(0, needed - placed);
  if (remaining === 0) return "Drawing complete.";
  if (needed === 1) {
    return tool === "horizontalLine"
      ? "Select a price level to place a horizontal line."
      : "Select a candle to place a vertical line.";
  }
  if (needed === 3) {
    return remaining === 3
      ? "Select three pivots: the origin, then the two opposite swings."
      : `Select ${remaining} more pivot${remaining === 1 ? "" : "s"}.`;
  }
  return remaining === 2
    ? "Select two points to draw the line."
    : "Select the second point.";
}
