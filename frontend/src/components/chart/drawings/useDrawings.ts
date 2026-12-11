"use client";

/**
 * The chart host's drawing controller.
 *
 * This hook is the only place that knows both "which participant/game/instrument am I
 * looking at" (market store) and "which drawings exist" (drawing store). Keeping that
 * glue in one small hook means `MarketLineChart` gains a handful of lines rather than a
 * second concern, and the market store never learns that drawings exist.
 *
 * It subscribes to the market store with narrow selectors — `activeGameId` and
 * `selectedSymbol`, both of which change when the participant navigates, not when a
 * candle ticks. Candle updates therefore cannot re-render the drawing UI.
 */

import { useCallback, useEffect, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { useTerminalStore } from "@/store/terminalStore";
import { useDrawingStore } from "@/store/drawingStore";
import { summarizeDrawings } from "@/lib/drawings/persistence";
import { defaultStyleFor, MAX_DRAWINGS_PER_INSTRUMENT, type Drawing, type DrawingStyle, type DrawingTool } from "@/lib/drawings/types";

/**
 * NOTE ON UI STATE
 * ----------------
 * `activeTool`, `selectedId` and `panelOpen` are deliberately NOT in this hook. They
 * are per-view state that must not survive a re-mount or be shared between two chart
 * instances, and — more importantly — keeping them in the consuming component means
 * the store write that creates a drawing is the only store write involved. There is
 * no second source of truth to keep in sync.
 */
export interface DrawingController {
  /** Drawings for the current instrument, in creation order. */
  drawings: Drawing[];
  /** Create a drawing; returns its id, or null when the tool/anchor set was rejected. */
  createFromAnchors: (tool: DrawingTool, anchors: Array<{ time: number; price: number }>) => string | null;
  editStart: () => void;
  previewAnchors: (id: string, anchors: Array<{ time: number; price: number }>) => void;
  editEnd: () => void;
  remove: (id: string) => void;
  clearAll: () => void;
  toggleVisibility: (id: string) => void;
  toggleLock: (id: string) => void;
  setAllVisible: (visible: boolean) => void;
  setStyle: (id: string, patch: Partial<DrawingStyle>) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  storageWarned: boolean;
  /** Force a synchronous save (tab hidden, unmount). Stable identity. */
  flush: () => void;
  summary: ReturnType<typeof summarizeDrawings>;
  /** True when the store is bound to a real participant + game + symbol. */
  ready: boolean;
  /** Why the engine is inert, for the panel's empty state. */
  unavailableReason: string | null;
}

export interface DrawingUiState {
  panelOpen: boolean;
  activeTool: DrawingTool | null;
  selectedId: string | null;
}

/**
 * Bind the drawing store to the current instrument.
 *
 * The scope is `(participant, game, symbol)`. The participant id comes from the
 * portfolio payload the terminal already holds — it is an opaque identifier, never a
 * credential, and it is only ever used as part of a localStorage key.
 */
export function useDrawings(): DrawingController {
  const { gameId, symbol, participantId } = useTerminalStore(
    useShallow((state) => ({
      gameId: state.activeGameId,
      symbol: state.selectedSymbol,
      participantId: state.portfolio?.game_participant_id ?? null,
    })),
  );

  const drawings = useDrawingStore((state) => state.drawings);
  const scope = useDrawingStore((state) => state.scope);
  const storageWarned = useDrawingStore((state) => state.storageWarned);
  const history = useDrawingStore((state) => state.history);

  const ready = Boolean(gameId && symbol && participantId);
  const scopeKey = ready ? `${participantId}|${gameId}|${symbol}` : null;

  // Load on scope change. `activate` is the only way drawings enter memory.
  const activate = useDrawingStore((state) => state.activate);
  const lastScopeRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastScopeRef.current === scopeKey) return;
    lastScopeRef.current = scopeKey;
    if (!scopeKey || !gameId || !symbol || !participantId) {
      activate(null);
      return;
    }
    activate({ participantId, gameId, symbol });
  }, [scopeKey, gameId, symbol, participantId, activate]);

  const unavailableReason = !gameId
    ? "Join a game to save drawings."
    : !symbol
      ? "Select an instrument to save drawings."
      : !participantId
        ? "Join as a participant to save drawings."
        : null;

  // The store's collection always belongs to the active scope; the symbol check is a
  // belt-and-braces guard so a stale render can never show another instrument's lines.
  const scopedDrawings = useMemo(
    () => (scope && symbol && scope.symbol === symbol ? drawings : []),
    [scope, symbol, drawings],
  );

  const summary = useMemo(() => summarizeDrawings(scopedDrawings), [scopedDrawings]);

  /** Create a drawing and return its id, so the caller can select it. */
  const createFromAnchors = useCallback(
    (tool: DrawingTool, anchors: Array<{ time: number; price: number }>): string | null =>
      useDrawingStore.getState().addDrawing({ tool, anchors, style: defaultStyleFor(tool) }),
    [],
  );

  return {
    drawings: scopedDrawings,
    createFromAnchors,
    editStart: () => useDrawingStore.getState().beginEdit(),
    previewAnchors: (id, anchors) => useDrawingStore.getState().previewAnchors(id, anchors),
    editEnd: () => useDrawingStore.getState().endEdit(),
    remove: (id) => useDrawingStore.getState().removeDrawing(id),
    clearAll: () => useDrawingStore.getState().clearAll(),
    toggleVisibility: (id) => useDrawingStore.getState().toggleVisibility(id),
    toggleLock: (id) => useDrawingStore.getState().toggleLock(id),
    setAllVisible: (visible) => useDrawingStore.getState().setAllVisible(visible),
    setStyle: (id, patch) => {
      const drawing = useDrawingStore.getState().drawings.find((d) => d.id === id);
      if (!drawing) return;
      useDrawingStore.getState().updateDrawing(id, { style: { ...drawing.style, ...patch } });
    },
    undo: () => useDrawingStore.getState().undo(),
    redo: () => useDrawingStore.getState().redo(),
    flush: () => useDrawingStore.getState().flush(),
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    storageWarned,
    summary,
    ready,
    unavailableReason,
  };
}

/** The per-instrument cap, exported so the panel can explain a refusal. */
export { MAX_DRAWINGS_PER_INSTRUMENT };
