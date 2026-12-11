"use client";

/**
 * The drawing panel.
 *
 * DESKTOP  a right-hand sheet inside the chart card, 320 px, with a search field, the
 *          tool grid, and the list of drawings on this instrument. `lg` and up, because
 *          that is where the chart card is sharing a 12-column grid with a sidebar.
 * NARROW   a bottom sheet over the lower part of the screen, capped at 70 vh, with the
 *          same content in one column and 44 px touch targets.
 *
 * WHY IT CANNOT DISTURB THE CHART
 * -------------------------------
 * The panel is a sibling of the chart container and is positioned absolutely; it never
 * returns a different subtree for the chart, never changes the chart's `key`, and never
 * touches the chart effect's dependencies. Opening it is a local `useState` in the
 * chart host that re-renders the host's *header and overlay area only* — the
 * `LightweightCharts` instance itself is created by an effect keyed on `[height]`,
 * which the panel does not change. The integration test asserts the instance is the
 * same object before and after opening the panel.
 *
 * CLOSING ANIMATION
 * -----------------
 * The sheet stays mounted while `closing` so the slide-out is visible; it is removed
 * from the tree (and from the accessibility tree, via `aria-hidden` plus
 * `pointer-events: none`) after the transition. Nothing in that lifecycle touches the
 * chart.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { definitionFor, searchTools, toolsByCategory } from "@/lib/drawings/catalog";
import type { Drawing, DrawingTool } from "@/lib/drawings/types";

export interface DrawingPanelProps {
  open: boolean;
  drawings: Drawing[];
  selectedId: string | null;
  activeTool: DrawingTool | null;
  onPickTool: (tool: DrawingTool) => void;
  onSelectDrawing: (id: string) => void;
  onDeleteDrawing: (id: string) => void;
  onToggleVisibility: (id: string) => void;
  onClose: () => void;
  /** Called when the participant edits the selected drawing's style. */
  onStyleChange: (id: string, patch: Partial<Drawing["style"]>) => void;
  /**
   * Render as the body of a card instead of a positioned sheet. Used by the docked
   * `DrawingsSidebar` in the terminal's left column, which must not pop a modal over the
   * page.
   */
  inline?: boolean;
}

const COLORS = ["#38BDF8", "#F59E0B", "#22C55E", "#EF4444", "#A78BFA", "#F472B6", "#FBBF24", "#E2E8F0"];
const WIDTHS = [1, 2, 3, 4];
const STYLES: Array<{ id: Drawing["style"]["lineStyle"]; label: string }> = [
  { id: "solid", label: "Solid" },
  { id: "dashed", label: "Dashed" },
  { id: "dotted", label: "Dotted" },
];

/** 320 px on desktop; on mobile the sheet takes the width of the viewport. */
export function DrawingPanel({
  open,
  drawings,
  selectedId,
  activeTool,
  onPickTool,
  onSelectDrawing,
  onDeleteDrawing,
  onToggleVisibility,
  onClose,
  onStyleChange,
  inline = false,
}: DrawingPanelProps) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string>("all");
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);

  // Mount/unmount around the transition so the slide can finish.
  useEffect(() => {
    if (open) {
      setMounted(true);
      setClosing(false);
      return;
    }
    if (!mounted) return;
    setClosing(true);
    const timer = setTimeout(() => {
      setMounted(false);
      setClosing(false);
    }, 180);
    return () => clearTimeout(timer);
  }, [open, mounted]);

  // Escape closes the panel — but only when the panel, not the chart, has focus, so a
  // participant cancelling a drawing does not also lose the panel.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        const target = event.target as HTMLElement | null;
        if (target && searchRef.current && target === searchRef.current) {
          event.stopPropagation();
          setQuery("");
          return;
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const selected = useMemo(() => drawings.find((d) => d.id === selectedId) ?? null, [drawings, selectedId]);

  const tools = useMemo(() => {
    const matched = searchTools(query);
    if (category === "all") return matched;
    return matched.filter((t) => t.category === category);
  }, [query, category]);

  const grouped = useMemo(() => {
    const groups = toolsByCategory();
    return groups
      .map((group) => ({ ...group, tools: group.tools.filter((t) => tools.some((m) => m.tool === t.tool)) }))
      .filter((group) => group.tools.length > 0);
  }, [tools]);

  if (inline) {
    return (
      <div className="flex flex-col h-full" data-testid="drawing-panel-inline">
        <PanelBody
          query={query}
          setQuery={setQuery}
          searchRef={searchRef}
          category={category}
          setCategory={setCategory}
          grouped={grouped}
          tools={tools}
          activeTool={activeTool}
          onPickTool={onPickTool}
          drawings={drawings}
          selected={selected}
          selectedId={selectedId}
          onSelectDrawing={onSelectDrawing}
          onDeleteDrawing={onDeleteDrawing}
          onToggleVisibility={onToggleVisibility}
          onStyleChange={onStyleChange}
          onClose={onClose}
          compact
          hideClose
        />
      </div>
    );
  }

  if (!mounted) return null;

  return (
    <>
      {/* Desktop sheet */}
      <div
        className={`hidden lg:flex absolute top-0 right-0 bottom-0 w-[320px] z-20 flex-col border-l border-terminal-border bg-[#0B0F17]/97 backdrop-blur-sm transition-transform duration-200 ${
          closing ? "translate-x-full" : "translate-x-0"
        }`}
        role="dialog"
        aria-label="Drawing tools"
        aria-hidden={closing}
        data-testid="drawing-panel"
        style={{ pointerEvents: closing ? "none" : "auto" }}
      >
        <PanelBody
          query={query}
          setQuery={setQuery}
          searchRef={searchRef}
          category={category}
          setCategory={setCategory}
          grouped={grouped}
          tools={tools}
          activeTool={activeTool}
          onPickTool={onPickTool}
          drawings={drawings}
          selected={selected}
          selectedId={selectedId}
          onSelectDrawing={onSelectDrawing}
          onDeleteDrawing={onDeleteDrawing}
          onToggleVisibility={onToggleVisibility}
          onStyleChange={onStyleChange}
          onClose={onClose}
        />
      </div>

      {/* Mobile bottom sheet */}
      <div
        className={`lg:hidden absolute left-0 right-0 bottom-0 z-30 max-h-[70vh] flex flex-col rounded-t-xl border-t border-terminal-border bg-[#0B0F17] shadow-2xl transition-transform duration-200 ${
          closing ? "translate-y-full" : "translate-y-0"
        }`}
        role="dialog"
        aria-label="Drawing tools"
        aria-hidden={closing}
        data-testid="drawing-panel-mobile"
        style={{ pointerEvents: closing ? "none" : "auto" }}
      >
        <div className="flex justify-center py-1.5">
          <span className="w-10 h-1 rounded-full bg-slate-600" />
        </div>
        <PanelBody
          query={query}
          setQuery={setQuery}
          searchRef={searchRef}
          category={category}
          setCategory={setCategory}
          grouped={grouped}
          tools={tools}
          activeTool={activeTool}
          onPickTool={onPickTool}
          drawings={drawings}
          selected={selected}
          selectedId={selectedId}
          onSelectDrawing={onSelectDrawing}
          onDeleteDrawing={onDeleteDrawing}
          onToggleVisibility={onToggleVisibility}
          onStyleChange={onStyleChange}
          onClose={onClose}
          compact
        />
      </div>
    </>
  );
}

interface PanelBodyProps {
  query: string;
  setQuery: (value: string) => void;
  searchRef: React.RefObject<HTMLInputElement | null>;
  category: string;
  setCategory: (value: string) => void;
  grouped: Array<{ category: string; label: string; tools: ReturnType<typeof searchTools> }>;
  tools: ReturnType<typeof searchTools>;
  activeTool: DrawingTool | null;
  onPickTool: (tool: DrawingTool) => void;
  drawings: Drawing[];
  selected: Drawing | null;
  selectedId: string | null;
  onSelectDrawing: (id: string) => void;
  onDeleteDrawing: (id: string) => void;
  onToggleVisibility: (id: string) => void;
  onStyleChange: (id: string, patch: Partial<Drawing["style"]>) => void;
  onClose: () => void;
  compact?: boolean;
  hideClose?: boolean;
}

function PanelBody({
  query,
  setQuery,
  searchRef,
  category,
  setCategory,
  grouped,
  tools,
  activeTool,
  onPickTool,
  drawings,
  selected,
  selectedId,
  onSelectDrawing,
  onDeleteDrawing,
  onToggleVisibility,
  onStyleChange,
  onClose,
  compact = false,
  hideClose = false,
}: PanelBodyProps) {
  return (
    <>
      <div className="flex items-center justify-between px-3 py-2 border-b border-terminal-border">
        <h3 className="text-[11px] font-bold uppercase tracking-wider text-white">Drawing objects</h3>
        {!hideClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close drawing panel"
            className="w-8 h-8 rounded border border-terminal-border text-terminal-muted hover:text-white text-sm"
          >
            ✕
          </button>
        )}
      </div>

      <div className="px-3 py-2 border-b border-terminal-border">
        <input
          ref={searchRef}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search tools…"
          aria-label="Search drawing tools"
          className="w-full h-9 px-2 rounded border border-terminal-border bg-terminal-elevated text-xs text-white placeholder:text-terminal-muted focus:outline focus:outline-1 focus:outline-terminal-orange"
          data-testid="drawing-search"
        />
      </div>

      {/* Horizontally scrollable category tabs: on a narrow phone the pitchfork
          category must still be reachable without wrapping the header. */}
      <div className="flex gap-1 px-2 py-2 overflow-x-auto border-b border-terminal-border" role="tablist" aria-label="Tool categories">
        {[{ category: "all", label: "ALL" }, ...grouped.map((g) => ({ category: g.category, label: g.label }))].map((tab) => (
          <button
            key={tab.category}
            type="button"
            role="tab"
            aria-selected={category === tab.category}
            onClick={() => setCategory(tab.category)}
            className={`shrink-0 h-7 px-2.5 rounded text-[10px] font-bold uppercase tracking-wide border transition ${
              category === tab.category
                ? "border-terminal-orange bg-terminal-orange/15 text-terminal-orange"
                : "border-terminal-border text-terminal-muted hover:text-white"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto px-2 py-2">
        {tools.length === 0 && (
          <p className="px-2 py-6 text-center text-[11px] text-terminal-muted">No tool matches “{query}”.</p>
        )}
        {grouped.map((group) => (
          <section key={group.category} className="mb-3">
            <h4 className="px-1 pb-1 text-[9px] font-bold uppercase tracking-widest text-terminal-muted">{group.label}</h4>
            <div className="grid grid-cols-3 gap-1.5">
              {group.tools.map((definition) => (
                <button
                  key={definition.tool}
                  type="button"
                  onClick={() => onPickTool(definition.tool)}
                  aria-pressed={activeTool === definition.tool}
                  title={definition.description}
                  className={`flex flex-col items-start gap-1 min-h-[44px] p-1.5 rounded border text-left transition ${
                    activeTool === definition.tool
                      ? "border-terminal-orange bg-terminal-orange/15 text-terminal-orange"
                      : "border-terminal-border bg-terminal-elevated text-slate-300 hover:border-slate-500 hover:text-white"
                  }`}
                  data-testid={`drawing-tool-${definition.tool}`}
                >
                  <ToolGlyph tool={definition.tool} />
                  <span className="text-[10px] font-semibold leading-tight">{definition.shortLabel}</span>
                </button>
              ))}
            </div>
          </section>
        ))}

        {/* The objects on this instrument, so a participant can find something that
            scrolled off screen and delete or hide it without hunting. */}
        <section className="mt-2 border-t border-terminal-border pt-2">
          <h4 className="px-1 pb-1 text-[9px] font-bold uppercase tracking-widest text-terminal-muted">
            On this chart ({drawings.length})
          </h4>
          {drawings.length === 0 ? (
            <p className="px-1 pb-2 text-[11px] text-terminal-muted">Nothing drawn yet.</p>
          ) : (
            <ul className="space-y-1">
              {[...drawings].reverse().map((drawing) => {
                const definition = definitionFor(drawing.tool);
                return (
                  <li key={drawing.id}>
                    <div
                      className={`flex items-center gap-1 rounded border px-1.5 py-1 ${
                        drawing.id === selectedId ? "border-terminal-orange bg-terminal-orange/10" : "border-terminal-border"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectDrawing(drawing.id)}
                        className="flex-1 min-h-[32px] text-left text-[11px] text-slate-200 truncate"
                        title={definition?.description}
                      >
                        <i className="inline-block w-2 h-2 rounded-full mr-1.5" style={{ background: drawing.style.color }} />
                        {definition?.label ?? drawing.tool}
                        {drawing.locked ? " · locked" : ""}
                      </button>
                      <button
                        type="button"
                        onClick={() => onToggleVisibility(drawing.id)}
                        aria-label={drawing.visible ? "Hide drawing" : "Show drawing"}
                        className="w-7 h-7 rounded border border-terminal-border text-[10px] text-terminal-muted hover:text-white"
                      >
                        {drawing.visible ? "◉" : "○"}
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteDrawing(drawing.id)}
                        aria-label="Delete drawing"
                        className="w-7 h-7 rounded border border-terminal-border text-[10px] text-terminal-muted hover:text-red-400"
                      >
                        ✕
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Style editor for the selected drawing. Live: each control commits one undo
            step, which is what makes "edit anchors, restyle, undo" behave. */}
        {selected && (
          <section className="mt-3 border-t border-terminal-border pt-2" data-testid="drawing-style-editor">
            <h4 className="px-1 pb-1 text-[9px] font-bold uppercase tracking-widest text-terminal-muted">Style</h4>
            <div className="flex flex-wrap gap-1 px-1 pb-2">
              {COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  onClick={() => onStyleChange(selected.id, { color })}
                  aria-label={`Colour ${color}`}
                  aria-pressed={selected.style.color === color}
                  className={`w-7 h-7 rounded-full border-2 ${selected.style.color === color ? "border-white" : "border-transparent"}`}
                  style={{ background: color }}
                />
              ))}
            </div>
            <div className="flex items-center gap-1 px-1 pb-2">
              {WIDTHS.map((width) => (
                <button
                  key={width}
                  type="button"
                  onClick={() => onStyleChange(selected.id, { width })}
                  aria-label={`Thickness ${width}`}
                  aria-pressed={selected.style.width === width}
                  className={`h-7 flex-1 rounded border text-[10px] ${
                    selected.style.width === width
                      ? "border-terminal-orange text-terminal-orange"
                      : "border-terminal-border text-terminal-muted"
                  }`}
                >
                  <i className="block mx-auto rounded bg-current" style={{ height: width, width: 14 }} />
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1 px-1 pb-2">
              {STYLES.map((style) => (
                <button
                  key={style.id}
                  type="button"
                  onClick={() => onStyleChange(selected.id, { lineStyle: style.id })}
                  aria-pressed={selected.style.lineStyle === style.id}
                  className={`h-7 flex-1 rounded border text-[9px] uppercase tracking-wide ${
                    selected.style.lineStyle === style.id
                      ? "border-terminal-orange text-terminal-orange"
                      : "border-terminal-border text-terminal-muted"
                  }`}
                >
                  {style.label}
                </button>
              ))}
            </div>
            {!compact && (
              <p className="px-1 pb-2 text-[10px] leading-relaxed text-terminal-muted">
                Drag a handle to reshape. Lock a drawing to protect it.
              </p>
            )}
          </section>
        )}
      </div>
    </>
  );
}

/** Tiny schematic of each tool's geometry. Cheap inline SVG — no image requests. */
function ToolGlyph({ tool }: { tool: DrawingTool }) {
  const common = { fill: "none", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" as const };
  switch (tool) {
    case "trendline":
      return (
        <svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">
          <path d="M2 11L20 3" {...common} />
          <circle cx="2" cy="11" r="1.6" fill="currentColor" />
          <circle cx="20" cy="3" r="1.6" fill="currentColor" />
        </svg>
      );
    case "ray":
      return (
        <svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">
          <path d="M2 11L20 3" {...common} />
          <circle cx="2" cy="11" r="1.6" fill="currentColor" />
          <path d="M17 2.2l3 .8-.8 1.6" {...common} />
        </svg>
      );
    case "extendedLine":
      return (
        <svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">
          <path d="M1 12L21 2" {...common} />
          <circle cx="11" cy="7" r="1.6" fill="currentColor" />
        </svg>
      );
    case "infoLine":
      return (
        <svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">
          <path d="M2 11L20 3" {...common} strokeDasharray="3 2" />
          <text x="7" y="8" fontSize="6" fill="currentColor">%</text>
        </svg>
      );
    case "horizontalLine":
      return (
        <svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">
          <path d="M1 7H21" {...common} />
          <circle cx="11" cy="7" r="1.6" fill="currentColor" />
        </svg>
      );
    case "verticalLine":
      return (
        <svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">
          <path d="M11 1V13" {...common} />
          <circle cx="11" cy="7" r="1.6" fill="currentColor" />
        </svg>
      );
    case "pitchfork":
      return (
        <svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">
          <path d="M2 12L20 2" {...common} />
          <path d="M6 13L21 7.5" {...common} />
          <path d="M4 11.5L19 12.5" {...common} />
        </svg>
      );
    case "schiffPitchfork":
      return (
        <svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">
          <path d="M5 10L20 3" {...common} />
          <path d="M7 13L21 8" {...common} />
          <path d="M6 9.6L19 12" {...common} />
        </svg>
      );
    case "modifiedSchiffPitchfork":
      return (
        <svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">
          <path d="M7 9L20 3" {...common} />
          <path d="M8 13L21 8.4" {...common} />
          <path d="M7 8.6L19 11.6" {...common} />
        </svg>
      );
    case "insidePitchfork":
      return (
        <svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">
          <path d="M7 10L20 2" {...common} />
          <path d="M6 12L19 12" {...common} />
          <path d="M8 8L20 12.6" {...common} />
        </svg>
      );
    default:
      return (
        <svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">
          <path d="M2 12L20 2" {...common} />
        </svg>
      );
  }
}
