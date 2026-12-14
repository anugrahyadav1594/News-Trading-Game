"use client";

/**
 * The drawing toolbar: one row of controls, always visible, never in the way.
 *
 * It sits above the chart in the existing header strip rather than floating over the
 * candles, so it cannot obscure price action and it cannot shift the chart's layout
 * when it appears. Everything here is a button with an accessible name — no icon-only
 * mystery meat.
 */

import React from "react";
import type { DrawingStyle, DrawingTool, LineStyleName } from "@/lib/drawings/types";
import { definitionFor } from "@/lib/drawings/catalog";

export interface DrawingToolbarProps {
  /** Number of drawings stored for this instrument. */
  count: number;
  visibleCount: number;
  /** Armed tool, or null for cursor mode. */
  activeTool: DrawingTool | null;
  selectedId: string | null;
  selectedLocked: boolean;
  selectedVisible: boolean;
  canUndo: boolean;
  canRedo: boolean;
  /** True when every drawing is currently hidden. */
  allHidden: boolean;
  /** Storage refused a write (quota, private mode). */
  storageWarned: boolean;
  onCursor: () => void;
  onOpenPanel: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onDeleteSelected: () => void;
  onClearAll: () => void;
  onToggleVisibility: () => void;
  onToggleLock: () => void;
  /**
   * The selected drawing, when there is one. Present so the toolbar can show a compact
   * property editor for it; absent means "nothing selected", which is also what disables
   * the object-specific buttons.
   */
  selectedStyle?: { color: string; width: number; lineStyle: LineStyleName } | null;
  /** Restyle the selected drawing. Reuses the drawing store's existing style path. */
  onStyleChange?: (patch: Partial<DrawingStyle>) => void;
  /** Opens/closes the Indicators sidebar section. */
  onToggleIndicators: () => void;
  indicatorsOpen: boolean;
  indicatorCount: number;
  onToggleAllVisible: () => void;
}

/** The same eight colours the panel's style editor offers, so the two agree by construction. */
const PALETTE = ["#38BDF8", "#F59E0B", "#34D399", "#F472B6", "#A78BFA", "#FBBF24", "#F87171", "#F8FAFC"];

const BUTTON =
  "inline-flex items-center justify-center gap-1 min-w-[28px] h-7 px-2 rounded border text-[10px] font-bold uppercase tracking-wide transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-terminal-orange disabled:opacity-40 disabled:cursor-not-allowed";
const IDLE = "border-terminal-border bg-terminal-elevated text-terminal-muted hover:text-white hover:border-slate-500";
const ACTIVE = "border-terminal-orange bg-terminal-orange/15 text-terminal-orange";

export function DrawingToolbar({
  count,
  visibleCount,
  activeTool,
  selectedId,
  selectedLocked,
  selectedVisible,
  canUndo,
  canRedo,
  allHidden,
  storageWarned,
  onCursor,
  onOpenPanel,
  onUndo,
  onRedo,
  onDeleteSelected,
  onClearAll,
  onToggleVisibility,
  onToggleLock,
  onToggleAllVisible,
  selectedStyle,
  onStyleChange,
  onToggleIndicators,
  indicatorsOpen,
  indicatorCount,
}: DrawingToolbarProps) {
  const activeDefinition = activeTool ? definitionFor(activeTool) : undefined;
  const drawingMode = activeTool !== null;

  return (
    <div
      className="flex flex-wrap items-center gap-1 px-3 py-1.5 border-b border-terminal-border font-mono"
      data-testid="drawing-toolbar"
      role="toolbar"
      aria-label="Drawing tools"
    >
      <button
        type="button"
        onClick={onCursor}
        aria-pressed={!drawingMode}
        title="Cursor / navigation mode (Esc)"
        className={`${BUTTON} ${!drawingMode ? ACTIVE : IDLE}`}
        data-testid="drawing-cursor-toggle"
      >
        <CursorIcon /> Cursor
      </button>

      <button
        type="button"
        onClick={onOpenPanel}
        aria-pressed={drawingMode}
        title="Open the drawing panel"
        className={`${BUTTON} ${drawingMode ? ACTIVE : IDLE}`}
        data-testid="drawing-panel-open"
      >
        <PenIcon /> Draw
      </button>

      {/*
        INDICATORS — opens the Indicators section in the LEFT sidebar, under Chart
        Drawings. It is a sidebar section rather than a modal or an overlay on purpose: a
        dialog over the candles would cover the very data the indicator is about, and an
        overlay would intercept pans and crosshair moves.
      */}
      <button
        type="button"
        onClick={onToggleIndicators}
        aria-pressed={indicatorsOpen}
        aria-expanded={indicatorsOpen}
        title="Indicators — opens the panel below Chart Drawings"
        className={`${BUTTON} ${indicatorsOpen ? ACTIVE : IDLE}`}
        data-testid="chart-indicators-button"
      >
        <IndicatorIcon /> Indicators
        {indicatorCount > 0 && (
          <span className="ml-1 text-[9px] text-terminal-orange font-bold">{indicatorCount}</span>
        )}
      </button>

      {/* Active-tool indicator: the participant must always be able to see which tool
          is armed without hunting for a highlighted tile. */}
      <span
        className="inline-flex items-center gap-1 h-7 px-2 rounded border border-terminal-border text-[10px] uppercase tracking-wide text-terminal-muted min-w-[90px]"
        data-testid="drawing-active-tool"
        aria-live="polite"
      >
        {activeDefinition ? (
          <>
            <i className="w-1.5 h-1.5 rounded-full bg-terminal-orange" />
            <span className="text-terminal-orange font-bold truncate">{activeDefinition.label}</span>
          </>
        ) : (
          <>
            <i className="w-1.5 h-1.5 rounded-full bg-slate-600" />
            <span className="truncate">Navigate</span>
          </>
        )}
      </span>

      <span className="w-px h-5 bg-terminal-border" />

      <button type="button" onClick={onUndo} disabled={!canUndo} title="Undo (Ctrl+Z)" className={`${BUTTON} ${IDLE}`} data-testid="drawing-undo">
        Undo
      </button>
      <button type="button" onClick={onRedo} disabled={!canRedo} title="Redo (Ctrl+Shift+Z)" className={`${BUTTON} ${IDLE}`} data-testid="drawing-redo">
        Redo
      </button>
      <button
        type="button"
        onClick={onDeleteSelected}
        disabled={!selectedId}
        title="Delete the selected drawing (Del)"
        className={`${BUTTON} ${IDLE}`}
        data-testid="drawing-delete"
      >
        Delete
      </button>
      <button
        type="button"
        onClick={onClearAll}
        disabled={count === 0}
        title="Remove every drawing on this instrument"
        className={`${BUTTON} ${IDLE} hover:!border-red-500 hover:!text-red-400`}
        data-testid="drawing-clear-all"
      >
        Clear all
      </button>

      <span className="w-px h-5 bg-terminal-border" />

      <button
        type="button"
        onClick={selectedId ? onToggleVisibility : onToggleAllVisible}
        aria-pressed={selectedId ? selectedVisible : !allHidden}
        title={selectedId ? "Show or hide the selected drawing" : "Show or hide every drawing"}
        className={`${BUTTON} ${selectedId && !selectedVisible ? ACTIVE : IDLE}`}
        data-testid="drawing-visibility"
      >
        {selectedId ? (selectedVisible ? "Hide" : "Show") : allHidden ? "Show all" : "Hide all"}
      </button>
      <button
        type="button"
        onClick={onToggleLock}
        disabled={!selectedId}
        aria-pressed={selectedLocked}
        title={selectedId ? "Lock the selected drawing so it cannot be moved" : "Select a drawing to lock it"}
        className={`${BUTTON} ${selectedLocked ? ACTIVE : IDLE}`}
        data-testid="drawing-lock"
      >
        {selectedLocked ? "Locked" : "Unlocked"}
      </button>

      {/*
        CONTEXTUAL PROPERTIES — only rendered when something is selected, and only the
        things that apply to a drawing. This is a compact row, not a second settings
        system: it writes through the SAME `setStyle` path the panel's editor uses, with
        the same palette and the same width range, so a colour chosen here and a colour
        chosen in the panel are indistinguishable in the saved drawing.
      */}
      {selectedId && selectedStyle && onStyleChange && (
        <span className="inline-flex items-center gap-1.5 pl-1.5 border-l border-terminal-border" data-testid="drawing-contextual-props">
          <span className="text-[10px] uppercase tracking-wide text-terminal-muted">Colour</span>
          <span className="inline-flex items-center gap-0.5">
            {PALETTE.map((color) => (
              <button
                key={color}
                type="button"
                onClick={() => onStyleChange({ color })}
                aria-label={`Set drawing colour ${color}`}
                aria-pressed={selectedStyle.color.toLowerCase() === color.toLowerCase()}
                title={color}
                data-testid={`drawing-color-${color.slice(1)}`}
                className={`h-4 w-4 rounded-full border ${
                  selectedStyle.color.toLowerCase() === color.toLowerCase() ? "border-white" : "border-transparent"
                }`}
                style={{ background: color }}
              />
            ))}
          </span>
          <span className="text-[10px] uppercase tracking-wide text-terminal-muted ml-1">Width</span>
          <span className="inline-flex items-center gap-0.5">
            {[1, 2, 3, 4].map((width) => (
              <button
                key={width}
                type="button"
                onClick={() => onStyleChange({ width })}
                aria-label={`Set drawing width ${width}`}
                aria-pressed={selectedStyle.width === width}
                data-testid={`drawing-width-${width}`}
                className={`h-5 w-4 rounded border flex items-center justify-center ${
                  selectedStyle.width === width ? "border-terminal-orange" : "border-terminal-border"
                }`}
              >
                <i className="block rounded bg-slate-300" style={{ height: width, width: 10 }} />
              </button>
            ))}
          </span>
        </span>
      )}

      <span className="ml-auto inline-flex items-center gap-2 text-[10px] text-terminal-muted">
        {storageWarned && (
          <span className="text-amber-300" title="This browser refused the save; drawings are kept for this session only">
            NOT SAVED
          </span>
        )}
        <span data-testid="drawing-count" title={`${visibleCount} visible of ${count} on this instrument`}>
          {count} {count === 1 ? "drawing" : "drawings"}
        </span>
      </span>
    </div>
  );
}

function CursorIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M3 2l9 6-4 .6L6.4 13z" strokeLinejoin="round" />
    </svg>
  );
}

/** A small rising-line glyph, matching the weight of the other toolbar icons. */
function IndicatorIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M1 12l4-4 3 2 6-7" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M10 3h4v4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function PenIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M2 14l1-3 7-7 2 2-7 7z" strokeLinejoin="round" />
      <path d="M10 3l2-1 2 2-1 2" strokeLinejoin="round" />
    </svg>
  );
}
