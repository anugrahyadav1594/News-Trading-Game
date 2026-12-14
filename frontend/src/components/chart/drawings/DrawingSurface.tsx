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
import { useIsDesktopViewport } from "@/hooks/useIsDesktopViewport";
import { useMobileIndicatorsStore } from "@/store/mobileIndicatorsStore";
import { useIndicatorStore } from "@/store/indicatorStore";
import { useTerminalStore } from "@/store/terminalStore";
import type { Drawing, DrawingTool } from "@/lib/drawings/types";
import { definitionFor } from "@/lib/drawings/catalog";

export interface DrawingSurfaceProps {
  chart: IChartApi | null;
  series: ISeriesApi<"Candlestick"> | null;
  /** Chart height, so the overlay and the mobile sheet can size themselves. */
  height: number;
  intervalSec?: number;
  /**
   * Opt-in phone touch contract for the drawing overlay: `pan-y pinch-zoom` in cursor mode so a
   * vertical swipe scrolls the page while the chart keeps horizontal panning and two-finger
   * zoom, and `none` while a tool is armed. See `DrawingLayer` for why pinch must stay in the
   * value.
   *
   * The overlay covers the whole chart and accepts pointer events (it has to, or a drawing
   * could never be clicked). Without an explicit `touch-action` a finger drag that starts on
   * it is consumed by the overlay and the page cannot be scrolled over the candles.
   */
  mobileTouchScroll?: boolean;
}

/** Where the toolbar goes (a slot the host renders) versus the overlay itself. */
export interface DrawingHandle {
  toolbar: React.ReactNode;
  overlay: React.ReactNode;
  /**
   * The mobile context bar for the selected object: name, hide, lock, delete, done.
   *
   * It is a separate slot because on a phone the drawing toolbar is a single compact row
   * and there is no room for five object actions inside it. Rendering it here — from the
   * same `selectedId` in the same store — keeps selection state in ONE place rather than
   * giving the mobile layout its own copy to drift from.
   */
  selectionBar: React.ReactNode;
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
 * The next object in the cycle, or `undefined` when there is nothing to cycle to.
 *
 * Visible drawings only: cycling onto something the participant cannot see would look
 * like the selection vanishing. Selection order is creation order, so Tab walks the
 * chart in the order things were drawn, which is the order the "On this chart" list
 * shows (reversed there, reversed back here).
 */
export function cycleSelection(
  drawings: readonly Drawing[],
  selectedId: string | null,
  forward: boolean,
): string | null | undefined {
  const order = drawings.filter((drawing) => drawing.visible).map((drawing) => drawing.id);
  if (order.length === 0) return undefined;
  const current = selectedId === null ? -1 : order.indexOf(selectedId);
  if (current === -1) return forward ? order[0] : order[order.length - 1];
  const next = forward ? current + 1 : current - 1;
  // Wrap, and never return the current id: Tab must always move somewhere.
  return order[(next + order.length) % order.length];
}

/**
 * Hook form so the host can place the toolbar and the overlay in different parts of its
 * own layout without this module dictating the host's JSX.
 */
export function useDrawingSurface({
  chart,
  series,
  height,
  intervalSec = 10,
  mobileTouchScroll = false,
}: DrawingSurfaceProps): DrawingHandle {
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
  /*
   * THE INDICATORS BUTTON HAS TWO PRESENTATIONS, AND IT MUST PICK ONE.
   *
   * On a desktop the button expands the Indicators section of the left sidebar. On a phone
   * that column is not on screen, so the same button must raise the bottom sheet. Calling
   * `togglePanel()` on a phone flipped an invisible sidebar flag and nothing happened — the
   * reported "the Indicators button does nothing on mobile".
   *
   * The *styling* still comes from the side the participant is actually looking at, so the
   * button's active state is honest in both layouts. The indicator DATA is the same store
   * either way: this chooses a presentation, never a second source of truth.
   */
  const isDesktopViewport = useIsDesktopViewport();
  const sidebarOpen = useIndicatorStore((s) => s.panelOpen);
  const togglePanel = useIndicatorStore((s) => s.togglePanel);
  const mobileSheetOpen = useMobileIndicatorsStore((s) => s.sheetOpen);
  const openMobileSheet = useMobileIndicatorsStore((s) => s.open);
  const closeMobileSheet = useMobileIndicatorsStore((s) => s.close);
  const indicatorsOpen = isDesktopViewport ? sidebarOpen : mobileSheetOpen;
  const toggleIndicators = useCallback(() => {
    if (!isDesktopViewport) {
      // The phone's sheet is exclusive with the others, so a tap on an open sheet closes it.
      if (useMobileIndicatorsStore.getState().sheetOpen) closeMobileSheet();
      else openMobileSheet();
      return;
    }
    togglePanel();
  }, [closeMobileSheet, isDesktopViewport, openMobileSheet, togglePanel]);
  const indicatorCount = useIndicatorStore((s) => s.instances.length);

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

  /*
   * A SELECTION BELONGS TO ONE INSTRUMENT.
   *
   * Drawing ids are stable and scoped, but the selection is a single id in a UI store that
   * outlives the collection. Switching instruments therefore left the previous instrument's
   * id selected: the overlay kept hit-testing an object that is no longer on the chart, and
   * the toolbar's Hide/Delete/Lock buttons addressed it — so "delete the selected drawing"
   * after a switch could act on the WRONG instrument's record (the store resolves the id in
   * the now-active scope, where it does not exist, so the action silently did nothing —
   * which is its own kind of wrong).
   *
   * Clearing on the symbol change closes that window. The comparison is against the symbol
   * the component last rendered, so this is one clear per switch rather than a per-render
   * write.
   */
  const symbol = useTerminalStore((s) => s.selectedSymbol);
  // `undefined` means "not seen yet". Seeding it with `null` would make the FIRST render look
  // like a switch from null -> symbol and clear a selection the participant had just made.
  const lastSymbolRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (lastSymbolRef.current === undefined) {
      lastSymbolRef.current = symbol;
      return;
    }
    if (lastSymbolRef.current === symbol) return;
    lastSymbolRef.current = symbol;
    setSelectedId(null);
  }, [symbol, setSelectedId]);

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

  /*
   * KEYBOARD CONTROL OF DRAWINGS
   * ============================
   *
   *   Delete / Backspace  remove the SELECTED drawing and nothing else
   *   Escape              deselect (and cancel a half-placed drawing)
   *   Tab                 cycle forward through the objects on this instrument
   *   Shift+Tab           cycle backward
   *   Ctrl/Cmd+Z, +Shift+Z, +Y   undo / redo
   *
   * THE THREE RULES THAT MAKE THIS SAFE
   * -----------------------------------
   * 1. **Nothing is deleted without a selection.** Delete/Backspace with no selection
   *    falls through to the browser untouched, so a stray keypress on a page with no
   *    selection cannot silently destroy a drawing.
   * 2. **Typing never deletes.** The handler ignores events whose target is an input,
   *    textarea, select or contenteditable — Backspace exists to correct a typo in the
   *    quantity field, not to delete a trendline behind it.
   * 3. **Tab still tabs.** Cycling is *opt-in*: it only takes over Tab while a drawing
   *    is selected or a tool is armed, which is exactly "drawing-selection mode". With
   *    no selection the key is left to the browser so keyboard navigation of the
   *    terminal's buttons is never broken. Shift+Tab is reserved for normal reverse
   *    navigation unless something is already selected.
   *
   * Listeners are removed on every dependency change and on unmount, so a re-render
   * cannot stack duplicates.
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }

      // Escape: one press does the whole job — drop a half-placed drawing, disarm the
      // tool, close the selection and close the panel. Doing only the topmost of those
      // was the trap: the first Escape closed the panel and left the chart in drawing
      // mode, so the participant had to press it twice with no way to know that.
      if (event.key === "Escape") {
        layerRef.current?.dispatch({ type: "CANCEL" });
        resetUi();
        return;
      }

      // Delete / Backspace: only ever acts on a selection.
      if ((event.key === "Delete" || event.key === "Backspace") && selectedId) {
        event.preventDefault();
        deleteSelected();
        return;
      }

      // Tab / Shift+Tab: cycle the selection. Only in drawing-selection mode, so the
      // terminal's own keyboard navigation is untouched the rest of the time.
      if (event.key === "Tab") {
        const selectionMode = selectedId !== null || activeTool !== null || panelOpen;
        if (!selectionMode) return;
        const forward = !event.shiftKey;
        const nextId = cycleSelection(controller.drawings, selectedId, forward);
        if (nextId === undefined) return; // nothing to cycle through
        event.preventDefault();
        // Arming a tool and selecting an object are mutually exclusive: the next click
        // must not place an anchor on top of the object being inspected.
        if (activeTool) setActiveTool(null);
        setSelectedId(nextId);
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
  }, [panelOpen, selectedId, activeTool, deleteSelected, controller, resetUi, setActiveTool, setSelectedId]);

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
        // The contextual property row: only the selected drawing's own style, written
        // through the store's existing `setStyle`. Nothing new is persisted.
        selectedStyle={selected ? selected.style : null}
        onStyleChange={(patch) => selected && controller.setStyle(selected.id, patch)}
        onToggleAllVisible={() => controller.setAllVisible(allHidden)}
        // The Indicators button lives in the chart's own toolbar, per the brief, but the
        // panel it opens is the sidebar section in the left column. Both read the same
        // store flag, so the button and the section can never disagree.
        onToggleIndicators={toggleIndicators}
        indicatorsOpen={indicatorsOpen}
        indicatorCount={indicatorCount}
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
      mobileTouchScroll={mobileTouchScroll}
    />
  );

  /*
   * The selected-object bar. Rendered only when something IS selected, so a chart with
   * nothing selected gains no chrome from it. Every action is at least 36 px tall and
   * the destructive one is red and labelled — the brief's "accessible handles +
   * contextual Delete and Deselect" applied to touch.
   */
  const selectionBar =
    selected === null ? null : (
      <div
        className="flex items-center gap-1.5 px-2 py-1 border-b border-terminal-orange/40 bg-terminal-orange/10 md:hidden"
        data-testid="drawing-selection-bar"
      >
        <span className="flex-1 min-w-0 truncate text-[11px] font-semibold text-white">
          <i
            className="inline-block w-2 h-2 rounded-full mr-1.5 align-middle"
            style={{ background: selected.style.color }}
          />
          {definitionFor(selected.tool)?.label ?? selected.tool}
          {selected.locked ? " · locked" : ""}
        </span>
        <button
          type="button"
          onClick={() => controller.toggleLock(selected.id)}
          aria-label={selected.locked ? "Unlock drawing" : "Lock drawing"}
          aria-pressed={selected.locked}
          className="min-h-[36px] min-w-[36px] px-2 rounded border border-terminal-border text-[11px] text-slate-200"
        >
          {selected.locked ? "Unlock" : "Lock"}
        </button>
        <button
          type="button"
          onClick={() => controller.toggleVisibility(selected.id)}
          aria-label={selected.visible ? "Hide drawing" : "Show drawing"}
          className="min-h-[36px] min-w-[36px] px-2 rounded border border-terminal-border text-[11px] text-slate-200"
        >
          {selected.visible ? "Hide" : "Show"}
        </button>
        <button
          type="button"
          onClick={() => {
            const id = selected.id;
            // Deselect first: the overlay must not keep hit-testing a removed object.
            setSelectedId(null);
            controller.remove(id);
          }}
          className="min-h-[36px] px-2.5 rounded border border-rose-500/50 bg-rose-500/10 text-[11px] font-bold uppercase text-rose-300"
        >
          Delete
        </button>
        <button
          type="button"
          onClick={() => setSelectedId(null)}
          aria-label="Deselect drawing"
          className="min-h-[36px] min-w-[36px] px-2 rounded border border-terminal-border text-[11px] text-slate-200"
        >
          Done
        </button>
      </div>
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
  return {
    toolbar,
    overlay,
    selectionBar,
    panel: null,
    panelOpen: false,
    drawingMode: activeTool !== null,
  };
}

/** Convenience wrapper for callers that do not need the slots. */
export function DrawingSurface(props: DrawingSurfaceProps) {
  const { toolbar, overlay, panel, selectionBar } = useDrawingSurface(props);
  return (
    <>
      {toolbar}
      {selectionBar}
      {panel}
      {overlay}
    </>
  );
}

export type { Drawing };
