/**
 * Drawing store — deliberately NOT part of `terminalStore`.
 *
 * The market store owns candles, the authoritative clock and the socket. This store
 * owns what a participant drew on top of the chart. They are separate for three
 * reasons, and each one is a requirement rather than taste:
 *
 *   1. A drawing edit must not cause a market-state update. If drawings lived in
 *      `terminalStore`, every anchor drag would push a new state object into the same
 *      store that the candle reducer writes to, and any selector keyed on that store
 *      would re-render — including the chart host. Keeping the slices in different
 *      stores makes that class of bug structurally impossible rather than merely
 *      unlikely.
 *   2. Nothing here can reach the socket. There is no import of the market client, so
 *      a drawing save has no path to the high-frequency frame channel.
 *   3. Persistence is per `(participant, game, symbol)`, which is a view concern; the
 *      market store's session shape has nothing to do with it.
 *
 * Undo/redo lives here too, over the drawing collection only.
 */

"use client";

import { create } from "zustand";
import {
  loadDrawings,
  saveDrawings,
  defaultStorage,
  summarizeDrawings,
  type DrawingScope,
  type DrawingStorage,
} from "@/lib/drawings/persistence";
import { canRedo, canUndo, commit, createHistory, redo, undo, type HistoryStack } from "@/lib/drawings/history";
import {
  MAX_DRAWINGS_PER_INSTRUMENT,
  type Drawing,
  type DrawingTool,
  isComplete,
} from "@/lib/drawings/types";

/** Debounce window for writes. Long enough to batch a drag, short enough to survive a tab close. */
const SAVE_DEBOUNCE_MS = 400;

/** Stable empty array: selecting drawings for a scope with none must not re-render. */
const EMPTY: Drawing[] = [];

export interface DrawingStoreState {
  scope: DrawingScope | null;
  drawings: Drawing[];
  history: HistoryStack<Drawing[]>;
  /** Persistence failed at least once for the current scope (quota / private mode). */
  storageWarned: boolean;
  /** id → true for drawings with unsaved in-memory changes (diagnostics only). */
  dirty: boolean;

  /** Point the store at a participant/game/instrument and load its drawings. */
  activate: (scope: DrawingScope | null, storage?: DrawingStorage | null) => void;
  /** Create a drawing from a set of anchors; returns the new id or null if invalid. */
  addDrawing: (input: {
    tool: DrawingTool;
    anchors: Array<{ time: number; price: number }>;
    style?: Partial<Drawing["style"]>;
  }) => string | null;
  /** Replace the anchors of an existing drawing as a single undoable edit. */
  setAnchors: (id: string, anchors: Array<{ time: number; price: number }>) => void;
  /**
   * Begin a pointer-drag edit.
   *
   * A drag produces a new anchor set on every frame. Committing each frame would make
   * undo walk backwards one pixel at a time, so the drag is bracketed: `beginEdit`
   * snapshots the collection, `previewAnchors` moves the drawing without touching
   * history, and `endEdit` records exactly one undo step for the whole gesture.
   */
  beginEdit: () => void;
  previewAnchors: (id: string, anchors: Array<{ time: number; price: number }>) => void;
  endEdit: () => void;
  /** Change style/visibility/lock. */
  updateDrawing: (id: string, patch: Partial<Pick<Drawing, "style" | "visible" | "locked">>) => void;
  removeDrawing: (id: string) => void;
  clearAll: () => void;
  toggleVisibility: (id: string) => void;
  toggleLock: (id: string) => void;
  setAllVisible: (visible: boolean) => void;

  undo: () => void;
  redo: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;

  /** Force a synchronous flush (used before unload and in tests). */
  flush: () => void;
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** Pre-drag snapshot for the bracket described on `beginEdit`. */
let editBase: Drawing[] | null = null;
const MAX_HISTORY_DEPTH_LOCAL = 50;

function makeId(): string {
  // No crypto dependency beyond the platform's own: `randomUUID` in modern browsers
  // and Node 19+, with a fallback that is still collision-safe in practice.
  const globalCrypto = typeof globalThis !== "undefined" ? (globalThis.crypto as Crypto | undefined) : undefined;
  if (globalCrypto && typeof globalCrypto.randomUUID === "function") return globalCrypto.randomUUID();
  return `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export const useDrawingStore = create<DrawingStoreState>((set, get) => {
  /**
   * Persist a collection for a scope, debounced.
   *
   * The scope is captured at SCHEDULE time, not at fire time. Without that, this
   * sequence corrupts data: draw on RELIANCE, switch to TCS within the debounce
   * window, and the pending write would fire while the store already points at TCS
   * and save RELIANCE's anchors under TCS's key. Capturing the scope makes the write
   * land where the drawing was made.
   */
  const scheduleSave = (storage?: DrawingStorage | null) => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    const scheduledScope = get().scope;
    const scheduledDrawings = get().history.present;
    const write = (targetScope: DrawingScope | null, drawings: readonly Drawing[], target?: DrawingStorage | null) => {
      if (!targetScope) return;
      const ok = saveDrawings(target ?? storage ?? defaultStorage(), targetScope, drawings);
      if (!ok) set({ storageWarned: true });
    };
    const run = () => {
      saveTimer = null;
      // If the scope changed while the timer was pending, write the snapshot the timer
      // was created for, not whatever the store points at now.
      const current = get();
      const sameScope =
        current.scope &&
        scheduledScope &&
        current.scope.participantId === scheduledScope.participantId &&
        current.scope.gameId === scheduledScope.gameId &&
        current.scope.symbol === scheduledScope.symbol;
      write(scheduledScope ?? current.scope, sameScope ? current.history.present : scheduledDrawings, storage);
    };
    // Tests and unload paths need a synchronous write; everyone else gets the debounce.
    if (storage === null) {
      run();
      return;
    }
    saveTimer = setTimeout(run, SAVE_DEBOUNCE_MS);
  };

  return {
    scope: null,
    drawings: EMPTY,
    history: createHistory<Drawing[]>(EMPTY),
    storageWarned: false,
    dirty: false,

    activate: (scope, storage) => {
      // Flush the outgoing scope before re-binding, otherwise a debounced write for the
      // instrument we are leaving is simply dropped.
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
        const outgoing = get().scope;
        if (outgoing) {
          const ok = saveDrawings(storage ?? defaultStorage(), outgoing, get().history.present);
          if (!ok) set({ storageWarned: true });
        }
      }
      if (!scope) {
        set({ scope: null, drawings: EMPTY, history: createHistory<Drawing[]>(EMPTY), storageWarned: false, dirty: false });
        return;
      }
      const loaded = loadDrawings(storage ?? defaultStorage(), scope);
      set({
        scope,
        drawings: loaded,
        history: createHistory<Drawing[]>(loaded),
        storageWarned: false,
        dirty: false,
      });
    },

    addDrawing: ({ tool, anchors, style }) => {
      const scope = get().scope;
      if (!scope) return null;
      const now = Date.now();
      const candidate: Drawing = {
        id: makeId(),
        participantId: scope.participantId,
        gameId: scope.gameId,
        symbol: scope.symbol,
        tool,
        anchors: anchors.map((a) => ({ time: a.time, price: a.price })),
        style: {
          color: "#38BDF8",
          width: 1,
          lineStyle: "solid",
          ...(style ?? {}),
        },
        visible: true,
        locked: false,
        createdAt: now,
        updatedAt: now,
      };
      if (!isComplete(candidate)) return null;
      const present = get().history.present;
      if (present.length >= MAX_DRAWINGS_PER_INSTRUMENT) {
        // Silently exceeding the cap would make the oldest drawing vanish on the next
        // reload, which looks like data loss. Refuse instead, and let the UI say why.
        return null;
      }
      const next = [...present, candidate];
      set({ history: commit(get().history, next), drawings: next, dirty: true });
      scheduleSave();
      return candidate.id;
    },

    setAnchors: (id, anchors) => {
      const present = get().history.present;
      const index = present.findIndex((d) => d.id === id);
      if (index < 0) return;
      if (!anchors.every((a) => Number.isFinite(a.time) && Number.isFinite(a.price))) return;
      // A locked drawing is immutable until it is unlocked; this is enforced here as
      // well as in the UI so a stray pointer can never move it.
      if (present[index].locked) return;
      const next = [...present];
      next[index] = {
        ...next[index],
        anchors: anchors.map((a) => ({ time: a.time, price: a.price })),
        updatedAt: Date.now(),
      };
      set({ history: commit(get().history, next), drawings: next, dirty: true });
      scheduleSave();
    },

    beginEdit: () => {
      editBase = get().history.present;
    },

    previewAnchors: (id, anchors) => {
      const present = get().history.present;
      const index = present.findIndex((d) => d.id === id);
      if (index < 0) return;
      if (!anchors.every((a) => Number.isFinite(a.time) && Number.isFinite(a.price))) return;
      if (present[index].locked) return;
      const next = [...present];
      next[index] = { ...next[index], anchors: anchors.map((a) => ({ ...a })), updatedAt: Date.now() };
      // History's `present` is advanced too, so `endEdit` can diff against the base.
      set({ history: { ...get().history, present: next }, drawings: next, dirty: true });
    },

    endEdit: () => {
      const base = editBase;
      editBase = null;
      const current = get().history.present;
      if (!base || base === current) {
        scheduleSave();
        return;
      }
      // One undo step for the whole drag: put the pre-drag collection on the stack and
      // keep the dragged result as the present.
      const past = [...get().history.past, base];
      while (past.length > MAX_HISTORY_DEPTH_LOCAL) past.shift();
      set({ history: { past, present: current, future: [] }, drawings: current, dirty: true });
      scheduleSave();
    },

    updateDrawing: (id, patch) => {
      const present = get().history.present;
      const index = present.findIndex((d) => d.id === id);
      if (index < 0) return;
      const next = [...present];
      next[index] = { ...next[index], ...patch, updatedAt: Date.now() };
      set({ history: commit(get().history, next), drawings: next, dirty: true });
      scheduleSave();
    },

    removeDrawing: (id) => {
      const present = get().history.present;
      const next = present.filter((d) => d.id !== id);
      if (next.length === present.length) return;
      set({ history: commit(get().history, next), drawings: next, dirty: true });
      scheduleSave();
    },

    clearAll: () => {
      const present = get().history.present;
      if (!present.length) return;
      const next: Drawing[] = [];
      set({ history: commit(get().history, next), drawings: next, dirty: true });
      scheduleSave();
    },

    toggleVisibility: (id) => {
      const drawing = get().history.present.find((d) => d.id === id);
      if (!drawing) return;
      get().updateDrawing(id, { visible: !drawing.visible });
    },

    toggleLock: (id) => {
      const drawing = get().history.present.find((d) => d.id === id);
      if (!drawing) return;
      get().updateDrawing(id, { locked: !drawing.locked });
    },

    setAllVisible: (visible) => {
      const present = get().history.present;
      if (present.every((d) => d.visible === visible)) return;
      const next = present.map((d) => ({ ...d, visible, updatedAt: Date.now() }));
      set({ history: commit(get().history, next), drawings: next, dirty: true });
      scheduleSave();
    },

    undo: () => {
      const history = get().history;
      if (!canUndo(history)) return;
      const next = undo(history);
      set({ history: next, drawings: next.present, dirty: true });
      scheduleSave();
    },

    redo: () => {
      const history = get().history;
      if (!canRedo(history)) return;
      const next = redo(history);
      set({ history: next, drawings: next.present, dirty: true });
      scheduleSave();
    },

    canUndo: () => canUndo(get().history),
    canRedo: () => canRedo(get().history),

    flush: () => scheduleSave(null),
  };
});

/** True when the store is bound and safe to write to. */
export function drawingStoreReady(): boolean {
  return useDrawingStore.getState().scope !== null;
}

/** Selectors. Undefined scope → the stable empty array, so no re-render storms. */
export function selectDrawingsForSymbol(state: DrawingStoreState, symbol: string | null): Drawing[] {
  if (!symbol || state.scope?.symbol !== symbol) return EMPTY;
  return state.drawings;
}

export function selectSummary(state: DrawingStoreState) {
  return summarizeDrawings(state.drawings);
}
