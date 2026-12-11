/**
 * Undo / redo over drawing collections.
 *
 * A snapshot stack rather than inverse operations. Drawing edits are small
 * (anchors, a style, a flag) and the collections are bounded per instrument, so a
 * snapshot is cheap, and it is *obviously* correct — an inverse-operation stack has
 * to model "un-delete", "un-style" and "un-move" separately and each one is a place
 * a ledger of drawings could drift out of sync with what the participant sees.
 *
 * The stack is bounded: undo is a convenience, not a version history, and an
 * unbounded array of snapshots is a memory leak with a nice name.
 */

export const MAX_HISTORY_DEPTH = 50;

export interface HistoryStack<T> {
  past: T[];
  present: T;
  future: T[];
}

export function createHistory<T>(initial: T): HistoryStack<T> {
  return { past: [], present: initial, future: [] };
}

/**
 * Record a new state.
 *
 * A no-op edit (the same reference, or an empty collection replaced by an empty
 * collection) does not push a snapshot: the undo button would otherwise appear to
 * do nothing on the first press.
 */
export function commit<T>(history: HistoryStack<T>, next: T): HistoryStack<T> {
  if (next === history.present) return history;
  const past = [...history.past, history.present];
  if (past.length > MAX_HISTORY_DEPTH) past.shift();
  return { past, present: next, future: [] };
}

export function canUndo<T>(history: HistoryStack<T>): boolean {
  return history.past.length > 0;
}

export function canRedo<T>(history: HistoryStack<T>): boolean {
  return history.future.length > 0;
}

export function undo<T>(history: HistoryStack<T>): HistoryStack<T> {
  if (!history.past.length) return history;
  const previous = history.past[history.past.length - 1];
  return {
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future],
  };
}

export function redo<T>(history: HistoryStack<T>): HistoryStack<T> {
  if (!history.future.length) return history;
  const [next, ...rest] = history.future;
  return {
    past: [...history.past, history.present],
    present: next,
    future: rest,
  };
}
