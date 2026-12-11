/**
 * Drawing persistence — participant-scoped browser storage.
 *
 * WHY LOCAL STORAGE RATHER THAN A BACKEND TABLE
 * --------------------------------------------
 * Drawings are per-participant view state, not market events and not money. They
 * arrive at a rate no backend here needs to absorb, they must survive a refresh,
 * and they must never cost the authoritative tick anything. Two facts in this
 * repository make the local choice the clean one:
 *
 *   1. The product has no authenticated write path for per-viewer UI state, only
 *      for orders. Adding one would mean a new table, a new migration and a new
 *      authorization surface for data with no financial meaning.
 *   2. The market socket is explicitly the wrong channel: the brief forbids sending
 *      drawing updates through it, and it is the one place a drawing save could
 *      ever delay a frame.
 *
 * The limitation this buys (stated in the report and in the panel): drawings are
 * per browser, not per account. They survive refresh, reconnect, logout/login on
 * the same device, and symbol switching; they do not follow a participant to a
 * second device.
 *
 * ISOLATION
 * ---------
 * Keys are namespaced by `(participant, game, symbol)` and every record carries its
 * owning ids, which are re-verified on load. A record whose ids do not match the
 * request is dropped rather than shown — that is what guarantees one participant's
 * drawings can never appear on another's chart even if two accounts share a
 * browser.
 *
 * No credentials are stored. The participant id used in the key is an opaque
 * identifier that is already in the app's own state, never a token.
 */

import {
  DRAWING_SCHEMA_VERSION,
  MAX_DRAWINGS_PER_INSTRUMENT,
  isValidAnchor,
  isValidStyle,
  type Drawing,
  type DrawingTool,
  DRAWING_TOOLS,
} from "./types";

export const STORAGE_PREFIX = "mtt.drawings.v1";

export interface DrawingScope {
  participantId: string;
  gameId: string;
  symbol: string;
}

interface StoredDrawing {
  id: string;
  tool: DrawingTool;
  anchors: Array<{ time: number; price: number }>;
  style: { color: string; width: number; lineStyle: "solid" | "dashed" | "dotted" };
  visible: boolean;
  locked: boolean;
  createdAt: number;
  updatedAt: number;
}

interface StoredEnvelope {
  version: number;
  participantId: string;
  gameId: string;
  symbol: string;
  savedAt: number;
  drawings: StoredDrawing[];
}

/** A minimal storage interface so tests can supply a deterministic fake. */
export interface DrawingStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Browser localStorage when it exists, otherwise a no-op. */
export function defaultStorage(): DrawingStorage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    // Private browsing, a blocked cookie policy, an embedded webview: all of these
    // throw on access. Losing persistence is acceptable; crashing the terminal is
    // not.
    return null;
  }
}

export function storageKey(scope: DrawingScope): string {
  return `${STORAGE_PREFIX}:${scope.participantId}:${scope.gameId}:${scope.symbol}`;
}

function toStored(drawing: Drawing): StoredDrawing {
  return {
    id: drawing.id,
    tool: drawing.tool,
    anchors: drawing.anchors.map((a) => ({ time: a.time, price: a.price })),
    style: { ...drawing.style },
    visible: drawing.visible,
    locked: drawing.locked,
    createdAt: drawing.createdAt,
    updatedAt: drawing.updatedAt,
  };
}

/**
 * Validate one stored record into a Drawing, or reject it.
 *
 * This is the trust boundary: anything may be in localStorage (an older build, a
 * hand-edited value, a partially written record after a crash). A malformed record
 * is dropped individually so one bad drawing cannot take the whole chart down.
 */
export function fromStored(raw: unknown, scope: DrawingScope): Drawing | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Partial<StoredDrawing>;
  if (typeof record.id !== "string" || !record.id) return null;
  if (typeof record.tool !== "string" || !DRAWING_TOOLS.includes(record.tool as DrawingTool)) return null;
  if (!Array.isArray(record.anchors) || record.anchors.length === 0) return null;
  if (!record.anchors.every((a) => a && isValidAnchor(a as { time: number; price: number }))) return null;
  const style = record.style;
  if (!style || !isValidStyle(style as Drawing["style"])) return null;
  return {
    id: record.id,
    participantId: scope.participantId,
    gameId: scope.gameId,
    symbol: scope.symbol,
    tool: record.tool as DrawingTool,
    anchors: record.anchors.map((a) => ({ time: Number(a.time), price: Number(a.price) })),
    style: { ...(style as Drawing["style"]) },
    visible: record.visible !== false,
    locked: record.locked === true,
    createdAt: Number.isFinite(record.createdAt) ? Number(record.createdAt) : Date.now(),
    updatedAt: Number.isFinite(record.updatedAt) ? Number(record.updatedAt) : Date.now(),
  };
}

/**
 * Load one scope's drawings.
 *
 * Unknown versions are discarded rather than migrated: there is exactly one
 * version, and a future incompatible shape should be dropped deliberately when it
 * is written, not guessed at now.
 */
export function loadDrawings(
  storage: DrawingStorage | null,
  scope: DrawingScope,
): Drawing[] {
  if (!storage) return [];
  let text: string | null = null;
  try {
    text = storage.getItem(storageKey(scope));
  } catch {
    return [];
  }
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Corrupt payload: treat as no drawings rather than throwing on every render.
    return [];
  }
  const envelope = parsed as Partial<StoredEnvelope>;
  if (!envelope || envelope.version !== DRAWING_SCHEMA_VERSION) return [];
  if (
    envelope.participantId !== scope.participantId ||
    envelope.gameId !== scope.gameId ||
    envelope.symbol !== scope.symbol
  ) {
    // Stored under a key that does not match its contents: never surface it.
    return [];
  }
  if (!Array.isArray(envelope.drawings)) return [];
  const out: Drawing[] = [];
  for (const record of envelope.drawings.slice(0, MAX_DRAWINGS_PER_INSTRUMENT)) {
    const drawing = fromStored(record, scope);
    if (drawing) out.push(drawing);
  }
  return out;
}

/**
 * Save one scope's drawings, newest-first truncated to the per-instrument cap.
 *
 * Returns false when the write failed (quota, private mode). The caller keeps the
 * in-memory collection either way: an unsaved drawing is still a drawing.
 */
export function saveDrawings(
  storage: DrawingStorage | null,
  scope: DrawingScope,
  drawings: readonly Drawing[],
): boolean {
  if (!storage) return false;
  const bounded = drawings.slice(-MAX_DRAWINGS_PER_INSTRUMENT);
  const envelope: StoredEnvelope = {
    version: DRAWING_SCHEMA_VERSION,
    participantId: scope.participantId,
    gameId: scope.gameId,
    symbol: scope.symbol,
    savedAt: Date.now(),
    drawings: bounded.map(toStored),
  };
  try {
    storage.setItem(storageKey(scope), JSON.stringify(envelope));
    return true;
  } catch {
    // QuotaExceededError and friends. Deliberately swallowed *after* the caller has
    // the data: the alternative is losing the edit. The panel surfaces a warning.
    return false;
  }
}

export function clearDrawings(storage: DrawingStorage | null, scope: DrawingScope): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(storageKey(scope));
    return true;
  } catch {
    return false;
  }
}

/**
 * Presentation helper: "12 drawings" for the toolbar badge.
 *
 * Lives here rather than in a component so it can be tested, and so the toolbar
 * does not need to import the whole model to render a number.
 */
export function summarizeDrawings(drawings: readonly Drawing[]): {
  total: number;
  visible: number;
  byTool: Partial<Record<DrawingTool, number>>;
} {
  const byTool: Partial<Record<DrawingTool, number>> = {};
  let visible = 0;
  for (const drawing of drawings) {
    byTool[drawing.tool] = (byTool[drawing.tool] ?? 0) + 1;
    if (drawing.visible) visible += 1;
  }
  return { total: drawings.length, visible, byTool };
}
