"use client";

/**
 * `IndicatorsPanel` — the Indicators section of the LEFT sidebar, directly below Chart
 * Drawings.
 *
 * It is a sidebar section, not a modal and not an overlay: nothing is portalled, nothing
 * covers the candles, and the chart keeps its full width because this lives in a column the
 * chart does not occupy. The column around it scrolls, so expanding the panel can never
 * push Market Watch or Chart Drawings out of reach.
 *
 * The panel is desktop-only by MOUNT POSITION — it is rendered by
 * `DesktopIndicatorSidebar` in the terminal's `hidden lg:grid` column and nowhere else. No
 * breakpoint, mobile class or shared component was changed to achieve that.
 */

import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Eye, EyeOff, Plus, Settings2, Trash2, TrendingUp } from "lucide-react";
import {
  CATEGORY_LABELS,
  CATEGORY_ORDER,
  INDICATOR_CATALOG,
  definitionFor,
  describeParameters,
  type IndicatorCategory,
  type IndicatorConfig,
  type IndicatorInstance,
  type IndicatorKind,
} from "@/lib/indicators/types";
import { useIndicatorStore } from "@/store/indicatorStore";
import { PRECISION_NOTE } from "@/lib/indicators/volumeProfile";

/** The four default periods the brief asks for, offered as one-click presets. */
const MA_PRESETS = [20, 50, 100, 200];

/**
 * How the panel is presented. `inline` is the desktop sidebar section, unchanged. `sheet`
 * is the phone's bottom sheet: same catalogue, same store, same settings forms — only the
 * things that do not survive a small touch screen are different (see the notes at each use
 * below). No second catalogue and no second settings form exist.
 */
export type IndicatorsPanelVariant = "inline" | "sheet";

export function IndicatorsPanel({ variant = "inline" }: { variant?: IndicatorsPanelVariant } = {}) {
  const dense = variant === "sheet";
  const instances = useIndicatorStore((s) => s.instances);
  const add = useIndicatorStore((s) => s.add);
  const addPreset = useIndicatorStore((s) => s.addPreset);
  const remove = useIndicatorStore((s) => s.remove);
  const toggleVisible = useIndicatorStore((s) => s.toggleVisible);
  const updateConfig = useIndicatorStore((s) => s.updateConfig);
  const settingsFor = useIndicatorStore((s) => s.settingsFor);
  const openSettings = useIndicatorStore((s) => s.openSettings);
  const clearAll = useIndicatorStore((s) => s.clearAll);

  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = INDICATOR_CATALOG.filter((definition) => {
      if (!q) return true;
      return [definition.label, definition.description, ...definition.keywords]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
    const byCategory = new Map<IndicatorCategory, typeof INDICATOR_CATALOG>();
    for (const definition of matches) {
      const list = byCategory.get(definition.category) ?? [];
      list.push(definition);
      byCategory.set(definition.category, list);
    }
    return CATEGORY_ORDER.filter((category) => byCategory.has(category)).map((category) => ({
      category,
      label: CATEGORY_LABELS[category],
      items: byCategory.get(category)!,
    }));
  }, [query]);

  const tryAdd = (kind: IndicatorKind, period?: number) => {
    const id = period != null ? addPreset(kind, period) : add(kind);
    if (id) {
      setError(null);
    } else {
      const definition = definitionFor(kind);
      setError(
        `${period != null ? `${definition.label} ${period}` : definition.label} is already on the chart.`,
      );
    }
  };

  const hasProfile = instances.some((instance) => instance.kind === "VOLUME_PROFILE");

  return (
    <section
      /*
       * `overflow-hidden` here is what gives this section an automatic minimum size of ZERO as
       * a flex item (CSS Flexbox §4.5), so in a flex column it shrinks and clips its content.
       * On the desk that is fine and intentional: the section is a bounded card whose
       * catalogue has its own 280 px scroll box. In the SHEET there is nothing to clip — the
       * body is the scroller — so the clipping is dropped there and the content grows to its
       * natural height, letting the participant scroll past the active list into every
       * category.
       */
      className={`relative bg-terminal-panel border border-terminal-border rounded ${
        dense ? "" : "overflow-hidden"
      }`}
      data-testid="indicators-panel"
      data-variant={variant}
      aria-label="Indicators"
    >
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-terminal-border">
        <h2 className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-white">
          <TrendingUp className="h-3 w-3 text-terminal-orange" /> Indicators
          <span className="text-terminal-muted">({instances.length})</span>
        </h2>
        {instances.length > 0 && (
          <button
            type="button"
            onClick={() => {
              if (!confirmClear) {
                setConfirmClear(true);
                setTimeout(() => setConfirmClear(false), 4000);
                return;
              }
              clearAll();
              setConfirmClear(false);
            }}
            className={
              dense
                ? "min-h-[36px] px-2 rounded border border-terminal-border text-[11px] font-mono uppercase tracking-wide text-terminal-muted active:text-rose-300"
                : "text-[10px] font-mono uppercase tracking-wide text-terminal-muted hover:text-rose-300"
            }
            style={dense && confirmClear ? { borderColor: "rgba(244,63,94,0.6)", color: "#FDA4AF" } : undefined}
            title="Remove every active indicator"
          >
            {confirmClear ? "Click again to clear" : "Clear all"}
          </button>
        )}
      </div>

      {/* ---------------------------------------------------------- search */}
      <div className="px-2.5 py-2 border-b border-terminal-border/70">
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search indicators…"
          aria-label="Search indicators"
          data-testid="indicator-search"
          className={
            dense
              ? // 16px, because iOS Safari zooms the whole page when a focused field is
                // smaller than that, which leaves the sheet misaligned under the keyboard.
                "w-full min-h-[40px] bg-[#070A10] border border-terminal-border rounded px-3 py-2 font-mono text-base text-white placeholder:text-terminal-muted focus:outline-none focus:border-terminal-orange"
              : "w-full bg-[#070A10] border border-terminal-border rounded px-2 py-1 font-mono text-[11px] text-white placeholder:text-terminal-muted focus:outline-none focus:border-terminal-orange"
          }
        />
      </div>

      {/* ------------------------------------------------------- active list */}
      {instances.length > 0 && (
        <div className="border-b border-terminal-border/70" data-testid="indicator-active-list">
          <div className="px-2.5 pt-1.5 pb-1 text-[10px] font-bold uppercase tracking-wider text-terminal-muted">
            Active
          </div>
          <ul className="pb-1">
            {instances.map((instance) => (
              <ActiveIndicatorRow
                key={instance.id}
                dense={dense}
                instance={instance}
                expanded={settingsFor === instance.id}
                onToggle={() => toggleVisible(instance.id)}
                onRemove={() => remove(instance.id)}
                onSettings={() => openSettings(settingsFor === instance.id ? null : instance.id)}
                onChange={(patch) => {
                  const result = updateConfig(instance.id, patch);
                  setError(result.ok ? null : result.reason ?? "That setting was refused");
                }}
              />
            ))}
          </ul>
        </div>
      )}

      {error && (
        <p className="px-2.5 py-1.5 text-[10px] text-amber-300 border-b border-amber-500/30 bg-amber-500/10" role="status">
          {error}
        </p>
      )}

      {/* ------------------------------------------------------ the catalogue */}
      {/*
        On the desk the catalogue gets its own 280 px scroll box, because the sidebar column
        also holds Market Watch and Chart Drawings. In the sheet the BODY is the scroller:
        nesting a second scroll region inside it would trap a finger's flick in the smaller
        one and make the active list feel unreachable.
      */}
      {/*
        Desktop: a bounded 280 px scroll box, because the sidebar column also holds Market
        Watch and Chart Drawings and the column must not grow without limit.
        Sheet: NO scroll box and NO max-height — the catalogue grows to its full natural
        height inside the sheet body, which is the single vertical scroll owner. Nesting a
        second scroller here would trap a finger's flick in the catalogue and leave the active
        list feeling unreachable.
      */}
      <div
        className={dense ? "" : "max-h-[280px] overflow-y-auto"}
        data-testid="indicator-catalogue"
        data-scroll-owner={dense ? "sheet-body" : "self"}
      >
        {groups.length === 0 && (
          <p className="px-2.5 py-4 text-center text-[11px] text-terminal-muted">No indicator matches “{query}”.</p>
        )}
        {groups.map((group) => (
          <div key={group.category}>
            <div className="px-2.5 pt-2 pb-1 text-[10px] font-bold uppercase tracking-wider text-terminal-muted bg-white/[0.02]">
              {group.label}
            </div>
            {group.items.map((definition) => (
              <div key={definition.kind} className="px-2.5 py-1.5 border-t border-terminal-border/40">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className={`font-bold text-white ${dense ? "text-[12px]" : "text-[11px]"}`}>
                      {definition.label}
                    </div>
                    <p className={`leading-snug text-terminal-muted ${dense ? "text-[11px]" : "text-[10px]"}`}>
                      {definition.description}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => tryAdd(definition.kind)}
                    aria-label={`Add ${definition.label}`}
                    title={`Add ${definition.label}`}
                    className={
                      dense
                        ? "shrink-0 min-h-[40px] min-w-[40px] flex items-center justify-center rounded border border-terminal-border text-terminal-muted active:text-terminal-orange active:border-terminal-orange"
                        : "shrink-0 p-1 rounded border border-terminal-border text-terminal-muted hover:text-terminal-orange hover:border-terminal-orange"
                    }
                  >
                    <Plus className={dense ? "h-4 w-4" : "h-3 w-3"} />
                  </button>
                </div>

                {/* The four default MA periods are one click each, which is how a
                    participant usually wants them; the plain + adds the current default. */}
                {(definition.kind === "EMA" || definition.kind === "SMA") && (
                  <div className={`flex items-center gap-1 mt-1 font-mono ${dense ? "text-[12px]" : "text-[10px]"}`}>
                    {MA_PRESETS.map((period) => (
                      <button
                        key={period}
                        type="button"
                        onClick={() => tryAdd(definition.kind, period)}
                        // Four bare numbers are ambiguous to a screen reader (and to the
                        // tests): the period means nothing without the indicator it belongs to.
                        aria-label={`Add ${definition.label} ${period}`}
                        title={`Add ${definition.label} ${period}`}
                        className={
                          dense
                            ? "min-h-[36px] min-w-[44px] rounded border border-terminal-border text-terminal-muted active:text-white active:border-slate-500"
                            : "px-1.5 py-0.5 rounded border border-terminal-border text-terminal-muted hover:text-white hover:border-slate-500"
                        }
                      >
                        {period}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>

      {hasProfile && (
        <p className="px-2.5 py-1.5 text-[10px] leading-snug text-amber-200/80 border-t border-amber-500/30 bg-amber-500/[0.07]">
          {PRECISION_NOTE}
        </p>
      )}
    </section>
  );
}

function ActiveIndicatorRow({
  instance,
  expanded,
  dense,
  onToggle,
  onRemove,
  onSettings,
  onChange,
}: {
  instance: IndicatorInstance;
  expanded: boolean;
  /** Sheet presentation: bigger targets, larger type. */
  dense: boolean;
  onToggle: () => void;
  onRemove: () => void;
  onSettings: () => void;
  onChange: (patch: Partial<IndicatorConfig>) => void;
}) {
  const definition = definitionFor(instance.kind);
  const parameters = describeParameters(instance.kind, instance.config);

  return (
    <li className={dense ? "px-3 py-1" : "px-2.5 py-1"} data-testid={`indicator-row-${instance.id}`}>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={onSettings}
          aria-expanded={expanded}
          aria-label={`${instance.kind} settings`}
          className={
            dense
              ? "min-h-[40px] min-w-[36px] text-terminal-muted active:text-white shrink-0 flex items-center justify-center"
              : "text-terminal-muted hover:text-white shrink-0"
          }
        >
          {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        </button>
        {/* `truncate` + `min-w-0`: a long parameter description must wrap-free fit the
            sheet width rather than pushing the eye/settings/remove controls off-screen. */}
        <span
          className={`min-w-0 truncate font-bold ${
            dense ? "text-[12px]" : "text-[11px]"
          } ${instance.visible ? "text-white" : "text-terminal-muted line-through"}`}
        >
          {parameters || definition.label}
        </span>
        <span className="shrink-0 text-[9px] uppercase tracking-wide text-terminal-muted">{definition.label}</span>
        <div className="ml-auto flex items-center gap-0.5">
          <button
            type="button"
            onClick={onToggle}
            aria-pressed={instance.visible}
            aria-label={instance.visible ? `Hide ${instance.kind}` : `Show ${instance.kind}`}
            title={instance.visible ? "Hide this indicator" : "Show this indicator"}
            className={
              dense
                ? `min-h-[40px] min-w-[36px] flex items-center justify-center ${
                    instance.visible ? "text-slate-200" : "text-terminal-muted"
                  }`
                : `p-1 ${instance.visible ? "text-slate-200" : "text-terminal-muted"}`
            }
          >
            {instance.visible ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
          </button>
          <button
            type="button"
            onClick={onSettings}
            aria-label={`Configure ${instance.kind}`}
            title="Settings"
            className={
              dense
                ? "min-h-[40px] min-w-[36px] flex items-center justify-center text-terminal-muted active:text-white"
                : "p-1 text-terminal-muted hover:text-white"
            }
          >
            <Settings2 className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={onRemove}
            aria-label={`Remove ${instance.kind}`}
            title="Remove"
            className={dense ? "min-h-[40px] min-w-[36px] flex items-center justify-center text-rose-400" : "p-1 text-rose-400"}
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>
      </div>

      {expanded && <SettingsForm instance={instance} dense={dense} onChange={onChange} />}
    </li>
  );
}

/** A compact settings form: only the fields this definition actually honours. */
function SettingsForm({
  instance,
  dense,
  onChange,
}: {
  instance: IndicatorInstance;
  /** Sheet presentation: taller fields, larger type, no iOS focus zoom. */
  dense: boolean;
  onChange: (patch: Partial<IndicatorConfig>) => void;
}) {
  const definition = definitionFor(instance.kind);
  const config = instance.config;
  const shows = (key: keyof IndicatorConfig) => definition.sensitive.includes(key);

  const numberInput = (
    key: keyof IndicatorConfig,
    label: string,
    opts: { min?: number; max?: number; step?: number } = {},
  ) => (
    <label className="flex items-center justify-between gap-2">
      <span className={dense ? "text-[12px] text-terminal-muted" : "text-[10px] text-terminal-muted"}>{label}</span>
      <input
        type="number"
        min={opts.min ?? 1}
        max={opts.max}
        step={opts.step ?? 1}
        value={String(config[key] ?? "")}
        onChange={(event) => onChange({ [key]: Number(event.target.value) } as Partial<IndicatorConfig>)}
        aria-label={`${instance.kind} ${label}`}
        className={
          dense
            ? "w-20 min-h-[40px] bg-[#070A10] border border-terminal-border rounded px-2 py-1 font-mono text-base text-white"
            : "w-16 bg-[#070A10] border border-terminal-border rounded px-1.5 py-0.5 font-mono text-[10px] text-white"
        }
      />
    </label>
  );

  return (
    <div className="mt-1.5 ml-4 space-y-1 border-l border-terminal-border/70 pl-2">
      {shows("period") && numberInput("period", "Period", { min: 1, max: 400 })}
      {shows("stdDev") && numberInput("stdDev", "Std dev", { min: 0.1, max: 10, step: 0.1 })}
      {shows("source") && (
        <label className="flex items-center justify-between gap-2">
          <span className={dense ? "text-[12px] text-terminal-muted" : "text-[10px] text-terminal-muted"}>Source</span>
          <select
            value={config.source}
            onChange={(event) => onChange({ source: event.target.value as IndicatorConfig["source"] })}
            aria-label={`${instance.kind} source`}
            className={
              dense
                ? "min-h-[40px] bg-[#070A10] border border-terminal-border rounded px-2 py-1 font-mono text-base text-white"
                : "bg-[#070A10] border border-terminal-border rounded px-1 py-0.5 font-mono text-[10px] text-white"
            }
          >
            {["close", "open", "high", "low", "hl2", "hlc3", "ohlc4"].map((source) => (
              <option key={source} value={source}>
                {source}
              </option>
            ))}
          </select>
        </label>
      )}
      {shows("upperLevel") && numberInput("upperLevel", "Upper level", { min: 1, max: 100 })}
      {shows("lowerLevel") && numberInput("lowerLevel", "Lower level", { min: 0, max: 99 })}
      {shows("referenceLevel") && numberInput("referenceLevel", "Second level", { min: 1, max: 100 })}
      {shows("bins") && numberInput("bins", "Bins", { min: 4, max: 100 })}
      {shows("valueAreaPct") && numberInput("valueAreaPct", "Value area %", { min: 1, max: 100 })}
      {shows("mode") && (
        <label className="flex items-center justify-between gap-2">
          <span className={dense ? "text-[12px] text-terminal-muted" : "text-[10px] text-terminal-muted"}>Range</span>
          <select
            value={config.mode}
            onChange={(event) => onChange({ mode: event.target.value as IndicatorConfig["mode"] })}
            aria-label={`${instance.kind} range mode`}
            className={
              dense
                ? "min-h-[40px] bg-[#070A10] border border-terminal-border rounded px-2 py-1 font-mono text-base text-white"
                : "bg-[#070A10] border border-terminal-border rounded px-1 py-0.5 font-mono text-[10px] text-white"
            }
          >
            <option value="visible">Visible range</option>
            <option value="session">Full session</option>
          </select>
        </label>
      )}
      {shows("showPoc") && (
        <label className="flex items-center justify-between gap-2">
          <span className={dense ? "text-[12px] text-terminal-muted" : "text-[10px] text-terminal-muted"}>Show POC</span>
          <input
            type="checkbox"
            checked={config.showPoc}
            onChange={(event) => onChange({ showPoc: event.target.checked })}
            aria-label={`${instance.kind} show POC`}
            className={dense ? "h-5 w-5" : undefined}
          />
        </label>
      )}
      {shows("showValueArea") && (
        <label className="flex items-center justify-between gap-2">
          <span className={dense ? "text-[12px] text-terminal-muted" : "text-[10px] text-terminal-muted"}>Show VAH / VAL</span>
          <input
            type="checkbox"
            checked={config.showValueArea}
            onChange={(event) => onChange({ showValueArea: event.target.checked })}
            aria-label={`${instance.kind} show value area`}
            className={dense ? "h-5 w-5" : undefined}
          />
        </label>
      )}
      {shows("color") && (
        <label className="flex items-center justify-between gap-2">
          <span className={dense ? "text-[12px] text-terminal-muted" : "text-[10px] text-terminal-muted"}>Colour</span>
          <input
            type="color"
            value={config.color}
            onChange={(event) => onChange({ color: event.target.value })}
            aria-label={`${instance.kind} colour`}
            className="h-5 w-8 bg-transparent border border-terminal-border rounded"
          />
        </label>
      )}
    </div>
  );
}

/**
 * The sidebar section's collapsed state, and its place in the column.
 *
 * Collapsed it is one row, so Market Watch and Chart Drawings keep their positions and the
 * column does not grow until the participant asks for indicators.
 */
export function DesktopIndicatorSidebar() {
  const panelOpen = useIndicatorStore((s) => s.panelOpen);
  const togglePanel = useIndicatorStore((s) => s.togglePanel);
  const count = useIndicatorStore((s) => s.instances.length);

  if (panelOpen) return <IndicatorsPanel />;

  return (
    <section
      className="bg-terminal-panel border border-terminal-border rounded overflow-hidden"
      data-testid="indicators-sidebar-collapsed"
      aria-label="Indicators"
    >
      <button
        type="button"
        onClick={() => togglePanel()}
        className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-white/[0.02] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-terminal-orange"
      >
        <span className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-white">
          <TrendingUp className="h-3 w-3 text-terminal-orange" /> Indicators
        </span>
        <span className="font-mono text-[10px] text-terminal-muted">
          {count === 0 ? "none active" : `${count} active`}
        </span>
      </button>
    </section>
  );
}
