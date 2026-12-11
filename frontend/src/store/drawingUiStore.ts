/**
 * Which drawing tool is armed, what is selected, and whether the panel is open.
 *
 * A third store, on purpose. It is neither market state (it must not touch candles or the
 * clock) nor drawing data (it must not be persisted, and it must not join the undo
 * history — pressing undo should not un-arm a tool). Keeping it separate means:
 *
 *   • the chart host does not own it, so a second entry point (the panel docked in the
 *     terminal's left column) can arm the same tool without prop-drilling through the
 *     layout;
 *   • arming a tool cannot re-render anything that subscribes to drawings or to the market,
 *     because neither store is written when the tool changes.
 */

"use client";

import { create } from "zustand";
import { isToolEnabled } from "@/lib/drawings/catalog";
import type { DrawingTool } from "@/lib/drawings/types";

export interface DrawingUiState {
  /** Armed tool, or null for cursor/navigation mode. */
  activeTool: DrawingTool | null;
  selectedId: string | null;
  /**
   * Whether the drawing tools panel is showing. It is rendered by `DrawingsSidebar` in
   * the terminal's left column; the chart's own Draw button toggles the same flag.
   */
  panelOpen: boolean;
  arm: (tool: DrawingTool | null) => void;
  select: (id: string | null) => void;
  openPanel: (open: boolean) => void;
  /** Escape: drop everything and give the pointer back to the chart. */
  reset: () => void;
}

export const useDrawingUiStore = create<DrawingUiState>((set, get) => ({
  activeTool: null,
  selectedId: null,
  panelOpen: false,

  arm: (tool) => {
    if (get().activeTool === tool) return;
    // A parked tool cannot be armed, whatever asked for it: a keyboard shortcut, a stale
    // value restored from a previous session, or a component that predates the switch. The
    // check lives here rather than in each caller so there is exactly one gate.
    const next = tool && isToolEnabled(tool) ? tool : null;
    // Arming a tool clears the selection: the next click must place an anchor, not move
    // whatever happened to be selected when the tool was chosen.
    set({ activeTool: next, selectedId: next ? null : get().selectedId });
  },

  select: (id) => {
    if (get().selectedId === id) return;
    set({ selectedId: id });
  },

  openPanel: (open) => {
    if (get().panelOpen === open) return;
    set({ panelOpen: open });
  },

  reset: () => {
    if (get().activeTool === null && get().selectedId === null && !get().panelOpen) return;
    set({ activeTool: null, selectedId: null, panelOpen: false });
  },
}));
