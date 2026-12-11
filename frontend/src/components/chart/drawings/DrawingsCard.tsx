"use client";

/**
 * `DrawingsCard` — the drawing panel as a standalone card.
 *
 * WHY THERE ARE TWO ENTRY POINTS
 * ------------------------------
 * The panel is reachable from the chart's own toolbar (`DrawingSurface`), which is the
 * natural place while the participant is looking at candles. That toolbar, however, sits
 * on a 355 px-tall chart in a six-of-twelve-column layout, which on a phone is a very
 * narrow strip. This card renders the same panel in the right-hand column of the
 * terminal, so a touch user always has a full-width tap target for every tool.
 *
 * Both entry points share ONE store, so a drawing made from either appears everywhere
 * immediately; there is no duplicated state to reconcile.
 */

import React from "react";
import { DrawingPanel } from "./DrawingPanel";
import { useDrawings } from "./useDrawings";
import { useDrawingUiStore } from "@/store/drawingUiStore";

export function DrawingsCard() {
  const controller = useDrawings();
  const activeTool = useDrawingUiStore((s) => s.activeTool);
  const selectedId = useDrawingUiStore((s) => s.selectedId);
  const arm = useDrawingUiStore((s) => s.arm);
  const select = useDrawingUiStore((s) => s.select);

  return (
    <div className="relative bg-terminal-panel border border-terminal-border rounded overflow-hidden" data-testid="drawings-card">
      <div className="flex items-center justify-between px-3 py-2 border-b border-terminal-border">
        <h2 className="text-[11px] font-bold uppercase tracking-wider text-white">Chart drawings</h2>
        <span className="font-mono text-[10px] text-terminal-muted">
          {controller.summary.total} on this instrument
        </span>
      </div>
      {controller.unavailableReason && (
        <p className="px-3 py-2 text-[11px] text-amber-300">{controller.unavailableReason}</p>
      )}
      <div className="relative h-[380px] flex flex-col bg-[#0B0F17]" style={{ position: "relative" }}>
        {/* The panel's desktop chrome is a right-hand sheet; in this card it is simply the
            card body, so it is rendered with `open` and no absolute positioning context. */}
        <div className="relative flex-1 overflow-hidden">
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
            onClose={() => undefined}
          />
        </div>
      </div>
      {controller.storageWarned && (
        <p className="px-3 py-1.5 text-[10px] text-amber-300 border-t border-amber-500/30 bg-amber-500/10">
          This browser refused the save. Drawings are kept for this session only.
        </p>
      )}
    </div>
  );
}
