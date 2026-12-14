/**
 * Indicator state: which indicators are on the chart, how each is configured, and whether
 * the panel is open.
 *
 * A separate store, for the same reasons `drawingUiStore` is separate: this is UI +
 * configuration state, not market state. Writing here must never touch candles, the clock
 * or the account, and therefore must never re-render anything that subscribes to them.
 *
 * PERSISTENCE: deliberately none. Indicators are view configuration, not participant data;
 * drawings are persisted because they are a record of the participant's analysis, whereas a
 * re-opened chart legitimately starts clean. Nothing is written to the backend, so no
 * schema, migration or API is involved.
 */

"use client";

import { create } from "zustand";
import {
  definitionFor,
  describeParameters,
  sameIndicator,
  validateConfig,
  type IndicatorConfig,
  type IndicatorInstance,
  type IndicatorKind,
} from "@/lib/indicators/types";

export interface IndicatorState {
  instances: IndicatorInstance[];
  /** Whether the Indicators section in the left sidebar is expanded. */
  panelOpen: boolean;
  /** Id of the instance whose settings form is expanded, or null. */
  settingsFor: string | null;

  openPanel: (open: boolean) => void;
  togglePanel: () => void;
  /**
   * Adds an indicator. Returns the new id, or `null` when the request was refused as a
   * duplicate — the caller shows the reason rather than silently doing nothing.
   */
  add: (kind: IndicatorKind, patch?: Partial<IndicatorConfig>) => string | null;
  addPreset: (kind: IndicatorKind, period: number) => string | null;
  remove: (id: string) => void;
  toggleVisible: (id: string) => void;
  /** Applies a config change. Returns a reason when it was refused (invalid or duplicate). */
  updateConfig: (id: string, patch: Partial<IndicatorConfig>) => { ok: boolean; reason?: string };
  openSettings: (id: string | null) => void;
  clearAll: () => void;
  /** Test seam and logout reset. */
  reset: () => void;
}

let counter = 0;
const nextId = (kind: IndicatorKind) => `ind-${kind.toLowerCase()}-${(counter += 1)}`;

/** Whether an indicator of this kind with these parameters is already present. */
export function isDuplicate(
  instances: readonly IndicatorInstance[],
  kind: IndicatorKind,
  config: IndicatorConfig,
  ignoreId?: string,
): boolean {
  return instances.some(
    (instance) => instance.id !== ignoreId && sameIndicator(instance, { kind, config }),
  );
}

export const useIndicatorStore = create<IndicatorState>((set, get) => ({
  instances: [],
  panelOpen: false,
  settingsFor: null,

  openPanel: (open) => set({ panelOpen: open }),
  togglePanel: () => set({ panelOpen: !get().panelOpen }),

  add: (kind, patch) => {
    const definition = definitionFor(kind);
    const validation = validateConfig(kind, patch ?? {});
    if (!validation.ok) return null;
    if (isDuplicate(get().instances, kind, validation.config)) return null;
    const instance: IndicatorInstance = {
      id: nextId(kind),
      kind,
      config: { ...definition.defaults, ...validation.config, colors: { ...definition.defaults.colors } },
      visible: true,
    };
    set({ instances: [...get().instances, instance] });
    return instance.id;
  },

  addPreset: (kind, period) => get().add(kind, { period }),

  remove: (id) =>
    set({
      instances: get().instances.filter((instance) => instance.id !== id),
      settingsFor: get().settingsFor === id ? null : get().settingsFor,
    }),

  toggleVisible: (id) =>
    set({
      instances: get().instances.map((instance) =>
        instance.id === id ? { ...instance, visible: !instance.visible } : instance,
      ),
    }),

  updateConfig: (id, patch) => {
    const current = get().instances.find((instance) => instance.id === id);
    if (!current) return { ok: false, reason: "Indicator no longer exists" };
    const validation = validateConfig(current.kind, { ...current.config, ...patch });
    if (!validation.ok) return { ok: false, reason: validation.reason };
    // Refuse a change that would make two instances pixel-identical: that is the same
    // duplicate the add path blocks, reached by editing instead of adding.
    if (isDuplicate(get().instances, current.kind, validation.config, id)) {
      return { ok: false, reason: `${describeParameters(current.kind, validation.config)} already exists` };
    }
    set({
      instances: get().instances.map((instance) =>
        instance.id === id ? { ...instance, config: validation.config } : instance,
      ),
    });
    return { ok: true };
  },

  openSettings: (id) => set({ settingsFor: id }),

  clearAll: () => set({ instances: [], settingsFor: null }),

  reset: () => {
    counter = 0;
    set({ instances: [], panelOpen: false, settingsFor: null });
  },
}));
