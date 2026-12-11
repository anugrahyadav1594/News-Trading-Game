"use client";

/**
 * `DrawingsSidebar` — the drawing tools panel, docked in the terminal's LEFT column.
 *
 * WHY IT MOVED
 * ------------
 * The panel used to open *beside the candles*, inside the chart card: the chart
 * yielded 320 px of its own width (`md:pr-[320px]`) and on a narrow window that was
 * roughly half of the plotting area. Positioning a line accurately needs horizontal
 * room — losing half of it is the worst possible moment to take it away — so the
 * panel now lives in the left column, under the market watch, where it costs the
 * chart nothing.
 *
 * It is the SAME panel and the SAME stores as before: `useDrawings` for the data,
 * `drawingUiStore` for the armed tool / selection / open flag. The chart's own
 * "Draw" button still toggles it, from the other side of the screen, because both
 * read `panelOpen` from that one store. Nothing about drawing state, persistence or
 * the undo history changed.
 *
 * The chart keeps its full width in every case: the chart card no longer renders a
 * panel or reserves any padding for one.
 */

import React from "react";
import { PenLine, X } from "lucide-react";
import { DrawingPanel } from "./DrawingPanel";
import { useDrawings } from "./useDrawings";
import { useDrawingUiStore } from "@/store/drawingUiStore";
import { definitionFor } from "@/lib/drawings/catalog";

export function DrawingsSidebar() {
  const controller = useDrawings();
  const panelOpen = useDrawingUiStore((s) => s.panelOpen);
  const activeTool = useDrawingUiStore((s) => s.activeTool);
  const selectedId = useDrawingUiStore((s) => s.selectedId);
  const arm = useDrawingUiStore((s) => s.arm);
  const select = useDrawingUiStore((s) => s.select);
  const openPanel = useDrawingUiStore((s) => s.openPanel);

  const activeLabel = activeTool ? definitionFor(activeTool)?.label ?? activeTool : null;

  // Collapsed: a single row that says what is armed and offers the panel. This is
  // what the participant sees by default, so it stays one line tall.
  if (!panelOpen) {
    return (
      <section
        className="relative bg-terminal-panel border border-terminal-border rounded overflow-hidden"
        data-testid="drawings-sidebar-collapsed"
        aria-label="Chart drawings"
      >
        <button
          type="button"
          onClick={() => openPanel(true)}
          className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-white/[0.02] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-terminal-orange"
        >
          <span className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-white">
            <PenLine className="h-3 w-3 text-terminal-orange" /> Chart drawings
          </span>
          <span className="font-mono text-[10px] text-terminal-muted">
            {activeLabel ? (
              <span className="text-terminal-orange font-bold">{activeLabel} armed</span>
            ) : (
              `${controller.summary.total} on this instrument`
            )}
          </span>
        </button>
        {controller.unavailableReason && (
          <p className="px-3 pb-2 text-[11px] text-amber-300">{controller.unavailableReason}</p>
        )}
      </section>
    );
  }

  return (
    <section
      className="relative bg-terminal-panel border border-terminal-border rounded overflow-hidden"
      data-testid="drawings-sidebar"
      aria-label="Chart drawings"
    >
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-terminal-border">
        <h2 className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-white">
          <PenLine className="h-3 w-3 text-terminal-orange" /> Chart drawings
        </h2>
        <div className="flex items-center gap-2">
          <span className="font-mono text-[10px] text-terminal-muted">
            {controller.summary.total} on this instrument
          </span>
          <button
            type="button"
            onClick={() => openPanel(false)}
            aria-label="Close drawing tools"
            className="w-6 h-6 rounded border border-terminal-border text-terminal-muted hover:text-white text-xs leading-none"
          >
            <X className="h-3 w-3 mx-auto" />
          </button>
        </div>
      </div>
      {controller.unavailableReason && (
        <p className="px-3 py-2 text-[11px] text-amber-300">{controller.unavailableReason}</p>
      )}
      {/*
        A fixed, generously tall body. The column it lives in scrolls (the page
        scrolls), so the panel does not need to be internally scrollable to be
        usable — but it does need a stable height, or the tool grid would reflow the
        market watch above it every time a category tab changed.
      */}
      <div className="relative h-[360px] flex flex-col bg-[#0B0F17]">
        <DrawingPanel
          open
          inline
          drawings={controller.drawings}
          selectedId={selectedId}
          activeTool={activeTool}
          onPickTool={(tool) => arm(activeTool === tool ? null : tool)}
          onSelectDrawing={(id) => select(id === selectedId ? null : id)}
          onDeleteDrawing={(id) => controller.remove(id)}
          onToggleVisibility={(id) => controller.toggleVisibility(id)}
          onStyleChange={(id, patch) => controller.setStyle(id, patch)}
          onClose={() => openPanel(false)}
        />
      </div>
      {controller.storageWarned && (
        <p className="px-3 py-1.5 text-[10px] text-amber-300 border-t border-amber-500/30 bg-amber-500/10">
          This browser refused the save. Drawings are kept for this session only.
        </p>
      )}
    </section>
  );
}
