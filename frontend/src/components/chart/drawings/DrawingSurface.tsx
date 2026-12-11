"use client";

/**
 * `DrawingSurface` — everything the chart host needs, in one component.
 *
 * It owns the *view* state (panel open, armed tool, selection), renders the toolbar,
 * the panel, and the overlay, and talks to the store itself. The chart host therefore
 * gains exactly two things: a `<DrawingSurface>` above the candles and a `<DrawingLayer>`
 * inside the chart container, both driven by refs it already owns. The host's chart
 * effect is untouched.
 *
 * The separation matters for the acceptance criteria: this component re-renders when a
 * tool is picked or a drawing moves, but because the Lightweight Charts instance lives
 * in the host's effect (keyed on `[height]`), none of that can reach it.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IChartApi, ISeriesApi } from "lightweight-charts";
import { DrawingToolbar } from "./DrawingToolbar";
import { DrawingLayer, type DrawingLayerHandle } from "./DrawingLayer";
import { useDrawings } from "./useDrawings";
import { useDrawingUiStore } from "@/store/drawingUiStore";
import type { Drawing, DrawingTool } from "@/lib/drawings/types";
import { definitionFor } from "@/lib/drawings/catalog";

export interface DrawingSurfaceProps {
  chart: IChartApi | null;
  series: ISeriesApi<"Candlestick"> | null;
  /** Chart height, so the overlay and the mobile sheet can size themselves. */
  height: number;
  intervalSec?: number;
}

/** Where the toolbar goes (a slot the host renders) versus the overlay itself. */
export interface DrawingHandle {
  toolbar: React.ReactNode;
  overlay: React.ReactNode;
  /**
   * The panel node. Always `null` now: the drawing panel is docked in the terminal's
   * left column (`DrawingsSidebar`) rather than beside the candles.
   *
   * `panel` and `panelOpen` are kept in the handle so the chart's JSX does not have to
   * change shape, and so nothing that reads them breaks. The chart no longer reserves
   * width for the panel — that width was being taken off the plotting area at exactly
   * the moment a participant needed it to place a line.
   */
  panel: React.ReactNode;
  /** Retained for compatibility; always `false`. The chart is never resized by this. */
  panelOpen: boolean;
  /** True while a drawing tool owns the pointer, so the host can stop its own handlers. */
  drawingMode: boolean;
}

/**
 * Hook form so the host can place the toolbar and the overlay in different parts of its
 * own layout without this module dictating the host's JSX.
 */
export function useDrawingSurface({ chart, series, height, intervalSec = 10 }: DrawingSurfaceProps): DrawingHandle {
  const controller = useDrawings();
  /*
   * Tool / selection / panel visibility live in a dedicated UI store, not here: the
   * docked panel in the terminal's left column has to arm the same tool, and passing
   * callbacks down through the page layout to reach it would be worse than a 40-line
   * store. It is deliberately separate from both the market store and the drawing store,
   * so toggling a tool re-renders nothing else.
   */
  const activeTool = useDrawingUiStore((s) => s.activeTool);
  const selectedId = useDrawingUiStore((s) => s.selectedId);
  const panelOpen = useDrawingUiStore((s) => s.panelOpen);
  const armTool = useDrawingUiStore((s) => s.arm);
  const selectDrawing = useDrawingUiStore((s) => s.select);
  const openPanel = useDrawingUiStore((s) => s.openPanel);
  const resetUi = useDrawingUiStore((s) => s.reset);
  const [confirmClear, setConfirmClear] = useState(false);

  const setActiveTool = useCallback((tool: DrawingTool | null) => armTool(tool), [armTool]);
  const setSelectedId = useCallback((id: string | null) => selectDrawing(id), [selectDrawing]);
  const setPanelOpen = useCallback((value: boolean | ((open: boolean) => boolean)) => {
    openPanel(typeof value === "function" ? value(useDrawingUiStore.getState().panelOpen) : value);
  }, [openPanel]);
  const layerRef = useRef<DrawingLayerHandle | null>(null);

  const selected = useMemo(
    () => controller.drawings.find((d) => d.id === selectedId) ?? null,
    [controller.drawings, selectedId],
  );

  // A drawing deleted elsewhere (undo, clear-all) must not stay "selected": the toolbar
  // would otherwise offer to restyle something that no longer exists.
  useEffect(() => {
    if (selectedId && !controller.drawings.some((d) => d.id === selectedId)) setSelectedId(null);
  }, [controller.drawings, selectedId]);

  const pickTool = useCallback((tool: DrawingTool | null) => {
    setActiveTool(tool);
    if (tool) setSelectedId(null);
  }, []);

  const onCreated = useCallback(
    (tool: DrawingTool, anchors: Array<{ time: number; price: number }>) => {
      const id = controller.createFromAnchors(tool, anchors);
      if (id !== null) setSelectedId(id);
      // The tool disarms after a completed drawing: drawing five trendlines must not be
      // the only way to draw one, and an armed tool that silently stays armed is how a
      // participant ends up with drawings they did not mean to place.
      setActiveTool(null);
    },
    [controller],
  );

  const onToolConsumed = useCallback(() => setActiveTool(null), []);

  const deleteSelected = useCallback(() => {
    if (!selectedId) return;
    controller.remove(selectedId);
    setSelectedId(null);
  }, [controller, selectedId]);

  const clearAll = useCallback(() => {
    if (!confirmClear) {
      setConfirmClear(true);
      // A confirm that never expires is a trap; two seconds is long enough to be
      // deliberate and short enough not to surprise.
      setTimeout(() => setConfirmClear(false), 4000);
      return;
    }
    controller.clearAll();
    setSelectedId(null);
    setConfirmClear(false);
  }, [controller, confirmClear]);

  // Keyboard: Escape cancels/exits, Delete removes, Ctrl+Z / Ctrl+Shift+Z undo/redo.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inField =
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (inField) return;

      if (event.key === "Escape") {
        // ONE press does the whole job: drop any half-placed drawing, disarm the tool,
        // close the selection, and close the panel. Doing only the topmost of those was
        // the trap — with the panel open, the first Escape closed it and left the chart
        // in drawing mode, so the participant had to press Escape twice to get their
        // cursor back and had no way to know that. The overlay's machine is told too,
        // because it owns the pointer while it believes it is in DRAWING.
        layerRef.current?.dispatch({ type: "CANCEL" });
        resetUi();
        return;
      }
      if ((event.key === "Delete" || event.key === "Backspace") && selectedId) {
        event.preventDefault();
        deleteSelected();
        return;
      }
      if (event.key.toLowerCase() === "z" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        if (event.shiftKey) controller.redo();
        else controller.undo();
        return;
      }
      if (event.key === "y" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        controller.redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panelOpen, selectedId, deleteSelected, controller, resetUi]);

  // Flush pending writes when the tab goes away, so a drawing made seconds before a
  // refresh is not lost to the debounce window.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") controller.flush();
    };
    window.addEventListener("visibilitychange", onHide);
    window.addEventListener("beforeunload", controller.flush);
    return () => {
      window.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("beforeunload", controller.flush);
    };
  }, [controller]);

  const allHidden = controller.drawings.length > 0 && controller.drawings.every((d) => !d.visible);

  const toolbar = (
    <>
      <DrawingToolbar
        count={controller.summary.total}
        visibleCount={controller.summary.visible}
        activeTool={activeTool}
        selectedId={selectedId}
        selectedLocked={selected?.locked ?? false}
        selectedVisible={selected?.visible ?? true}
        canUndo={controller.canUndo}
        canRedo={controller.canRedo}
        allHidden={allHidden}
        storageWarned={controller.storageWarned}
        onCursor={() => pickTool(null)}
        onOpenPanel={() => setPanelOpen((open) => !open)}
        onUndo={controller.undo}
        onRedo={controller.redo}
        onDeleteSelected={deleteSelected}
        onClearAll={clearAll}
        onToggleVisibility={() => {
          if (selectedId) controller.toggleVisibility(selectedId);
          else controller.setAllVisible(allHidden);
        }}
        onToggleLock={() => selectedId && controller.toggleLock(selectedId)}
        onToggleAllVisible={() => controller.setAllVisible(allHidden)}
      />
      {confirmClear && (
        <div className="px-3 py-1 text-[10px] font-mono text-amber-300 bg-amber-500/10 border-b border-amber-500/30" role="alert">
          Press “Clear all” again to remove {controller.summary.total} drawings on this instrument.
        </div>
      )}
    </>
  );

  const overlay = (
    <DrawingLayer
      ref={layerRef}
      chart={chart}
      series={series}
      drawings={controller.drawings}
      activeTool={activeTool}
      selectedId={selectedId}
      intervalSec={intervalSec}
      onSelectDrawing={setSelectedId}
      onCreated={onCreated}
      onEditStart={controller.editStart}
      onAnchorsPreview={controller.previewAnchors}
      onEditEnd={controller.editEnd}
      onToolConsumed={onToolConsumed}
    />
  );

  /*
   * NO PANEL HERE.
   *
   * `panelOpen` still drives the toolbar's Draw button (and the Escape handler), but the
   * panel itself is rendered by `DrawingsSidebar` in the terminal's left column. Both
   * read the same `drawingUiStore`, so the chart's icon still toggles the panel — it is
   * simply on the other side of the screen, where opening it costs the chart nothing.
   *
   * Returning `null` (and `panelOpen: false`) is what guarantees the chart never
   * shrinks: the host has no panel node to position and no width to reserve.
   */
  return { toolbar, overlay, panel: null, panelOpen: false, drawingMode: activeTool !== null };
}

/** Convenience wrapper for callers that do not need the slots. */
export function DrawingSurface(props: DrawingSurfaceProps) {
  const { toolbar, overlay, panel } = useDrawingSurface(props);
  return (
    <>
      {toolbar}
      {panel}
      {overlay}
    </>
  );
}

export type { Drawing };
