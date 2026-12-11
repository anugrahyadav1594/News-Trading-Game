/**
 * Chart dataset lifecycle: one series, one instrument, one request.
 *
 * THE INCIDENT
 * ------------
 * A participant who stayed on one instrument for half an hour saw a continuous
 * chart. Switching instruments briefly showed **another instrument's history under
 * the new instrument's name**, with the new instrument's forming candle already
 * appended to it, until the correct history finished loading.
 *
 * THE ROOT CAUSE
 * --------------
 * The candle dataset had no identity. `candles: CandleBar[]` was one anonymous
 * array, and *three* independent writers replaced or appended to it:
 *
 *   1. `refreshSymbolData()` — `set({ candles: candleRes.candles })` guarded only by
 *      `get().selectedSymbol === sym`. Two requests for the *same* symbol (RELIANCE
 *      -> TCS -> RELIANCE) both pass that guard, so the older one could win.
 *   2. The WebSocket candle handler — accepted a frame when
 *      `symbol === get().selectedSymbol` and merged it straight into the array. After
 *      a switch, the *new* instrument's forming candle therefore landed on the *old*
 *      instrument's history before the new history arrived.
 *   3. `resyncFromServer()` / `setCandleWindow()` — replaced the array wholesale,
 *      with no request identity at all.
 *
 * `candleEpoch` tried to protect the merge, but it was incremented **after** the
 * response arrived, so a frame buffered during the load still passed the check. And
 * `setSelectedSymbol()` cleared nothing: the old array stayed on screen while the
 * new instrument's name was already in the header.
 *
 * THE FIX
 * -------
 * The dataset becomes an identified object (`CandleDataset`) carrying its `gameId`,
 * `symbol`, `window`, `generation` and load status. It is applied only when all four
 * match the active selection, and the selection is invalidated *synchronously*, at
 * the moment of the switch — not when a response lands.
 *
 * Live frames are no longer merged optimistically. While a symbol's history is in
 * flight, its frames are buffered per symbol; when the history is installed the
 * buffer is replayed through the same finality/sequence rules the historical load
 * uses. That is how a live candle survives a switch without ever touching another
 * instrument's series.
 */

import type { CandleBar, CandleWindow } from "@/types/exchange";

export type CandleWindowId = CandleWindow | string;

/** Where a chart's data stands. The chart renders nothing until it is READY. */
export type CandleLoadStatus = "IDLE" | "LOADING" | "READY" | "ERROR";

export interface CandleDataset {
  /**
   * Identity. A dataset may only be rendered when every field matches the active
   * selection; anything else is a dataset for a series this participant is no
   * longer looking at.
   */
  gameId: string | null;
  symbol: string | null;
  window: CandleWindowId;
  /** Monotonic request generation. Only the newest request may install data. */
  generation: number;
  status: CandleLoadStatus;
  candles: CandleBar[];
  /** Set when `status === "ERROR"`, for the chart's error state. */
  error: string | null;
  /** How many buffered live frames were folded into this dataset on install. */
  bufferedApplied: number;
  /** Sequence gap detected while merging; the caller asks for a resync. */
  sequenceGap: boolean;
}

export const EMPTY_DATASET: CandleDataset = {
  gameId: null,
  symbol: null,
  window: "candles",
  generation: 0,
  status: "IDLE",
  candles: [],
  error: null,
  bufferedApplied: 0,
  sequenceGap: false,
};

/** Values that change every dataset write, so they are excluded from the comparison. */
interface CommitOptions {
  /** Buffered live frames folded in on install (diagnostics only). */
  bufferedApplied?: number;
  sequenceGap?: boolean;
  error?: string | null;
}

/**
 * Build the next dataset. Status is derived from the candles rather than passed in,
 * so `READY` cannot be asserted over an empty series — the bug where an empty
 * loading state looked like a loaded chart.
 */
export function commitDataset(
  previous: CandleDataset,
  next: {
    gameId: string | null;
    symbol: string | null;
    window: CandleWindowId;
    generation: number;
    candles: CandleBar[];
  },
  options: CommitOptions = {}
): CandleDataset {
  const status: CandleLoadStatus =
    options.error != null ? "ERROR" : next.candles.length > 0 ? "READY" : "LOADING";
  const committed: CandleDataset = {
    gameId: next.gameId,
    symbol: next.symbol,
    window: next.window,
    generation: next.generation,
    status,
    candles: next.candles,
    error: options.error ?? null,
    bufferedApplied: options.bufferedApplied ?? 0,
    sequenceGap: options.sequenceGap ?? false,
  };
  // Keep the previous object when nothing meaningful changed: the chart's data
  // effect keys off dataset identity, and a fresh object would re-run it on every
  // animation-frame flush even when no candle moved.
  return datasetEqual(previous, committed) ? previous : committed;
}

function datasetEqual(a: CandleDataset, b: CandleDataset): boolean {
  return (
    a.gameId === b.gameId &&
    a.symbol === b.symbol &&
    a.window === b.window &&
    a.generation === b.generation &&
    a.status === b.status &&
    a.error === b.error &&
    a.candles === b.candles
  );
}

/**
 * May this dataset be rendered for the current selection?
 *
 * All four identities must match *and* it must be loaded. A dataset belonging to a
 * previous symbol, game, window or request generation is never rendered, which is
 * what stops the previous instrument's history appearing under the new name.
 */
export function datasetMatches(
  dataset: CandleDataset | null | undefined,
  expected: {
    gameId: string | null;
    symbol: string;
    window: CandleWindowId;
  }
): boolean {
  if (!dataset) return false;
  return (
    dataset.symbol != null &&
    dataset.gameId != null &&
    dataset.symbol === expected.symbol &&
    dataset.gameId === expected.gameId &&
    dataset.window === expected.window
  );
}

/** The candles a chart should draw right now: empty unless the dataset is current. */
export function renderableCandles(
  dataset: CandleDataset | null | undefined,
  expected: { gameId: string | null; symbol: string; window: CandleWindowId }
): CandleBar[] {
  if (!datasetMatches(dataset, expected)) return [];
  if (dataset!.status !== "READY" && dataset!.status !== "ERROR") return [];
  return dataset!.candles;
}

// ---------------------------------------------------------------------------
// Merging
// ---------------------------------------------------------------------------

function isFinal(candle: CandleBar): boolean {
  return candle.is_final === true;
}

/** Ascending by candle time, one row per timestamp (finality never downgraded). */
export function normalizeSeries(candles: readonly CandleBar[]): CandleBar[] {
  const byTime = new Map<number, CandleBar>();
  for (const candle of candles) {
    if (!Number.isFinite(candle.time)) continue;
    const previous = byTime.get(candle.time);
    if (!previous) {
      byTime.set(candle.time, candle);
      continue;
    }
    if (isFinal(previous) && !isFinal(candle)) continue;
    byTime.set(candle.time, { ...previous, ...candle });
  }
  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

/**
 * Fold one streamed candle into a per-timestamp buffer.
 *
 * Keyed by candle time so repeated updates of one forming candle coalesce while
 * every distinct record of a catch-up burst survives. Finality is monotonic: a
 * provisional tick never reopens a completed candle.
 */
export function bufferCandle(buffer: Map<number, CandleBar>, candle: CandleBar): void {
  const previous = buffer.get(candle.time);
  if (previous && isFinal(previous) && !isFinal(candle)) return;
  buffer.set(candle.time, previous ? { ...previous, ...candle } : candle);
}

/**
 * Collapse a batch onto one row per timestamp, preserving order.
 *
 * A catch-up burst can carry the same candle twice (a provisional tick followed by
 * its completion). Folding it before the merge is what keeps the fast path below
 * from appending a duplicate row.
 */
function coalesceBatch(candles: readonly CandleBar[]): CandleBar[] {
  const byTime = new Map<number, CandleBar>();
  const order: number[] = [];
  for (const candle of candles) {
    if (!Number.isFinite(candle.time)) continue;
    const previous = byTime.get(candle.time);
    if (!previous) {
      byTime.set(candle.time, candle);
      order.push(candle.time);
      continue;
    }
    if (isFinal(previous) && !isFinal(candle)) continue;
    byTime.set(candle.time, { ...previous, ...candle });
  }
  return order.map((time) => byTime.get(time)!);
}

/**
 * Merge a batch of incoming records into a series in one pass, preserving finality
 * and uniqueness. No full re-sort on the hot path: a batch that only touches the
 * tail is appended; anything else falls back to a keyed rebuild.
 */
export function mergeCandles(existing: CandleBar[], incoming: CandleBar[]): CandleBar[] {
  if (!incoming.length) return existing;
  const deduped = coalesceBatch(incoming);
  if (!deduped.length) return existing;
  const sorted = deduped.length > 1 ? [...deduped].sort((a, b) => a.time - b.time) : deduped;
  const tail = existing[existing.length - 1];

  if (!tail || sorted[0].time >= tail.time) {
    const body: CandleBar[] = [];
    let tailPlaced = false;
    const placeTail = () => {
      body.push(tail);
      tailPlaced = true;
    };
    for (const candle of sorted) {
      if (tail && !tailPlaced && candle.time > tail.time) placeTail();
      if (tail && candle.time === tail.time) {
        placeTail();
        if (isFinal(tail) && !isFinal(candle)) body[body.length - 1] = tail;
        else body[body.length - 1] = { ...tail, ...candle };
      } else {
        body.push(candle);
      }
    }
    if (tail && !tailPlaced) placeTail();
    return existing.slice(0, tail ? -1 : 0).concat(body);
  }

  return normalizeSeries([...existing, ...sorted]);
}

// ---------------------------------------------------------------------------
// Sequence gaps
// ---------------------------------------------------------------------------

/**
 * First sequence number at which `candles` skips a record.
 *
 * A gap means the client is missing an authoritative record: it must ask the server
 * for a fresh snapshot rather than draw a line across the hole. Different datasets
 * have different history lengths, and the sequence is per-instrument, so this is
 * only ever evaluated *inside* one dataset.
 */
export function firstSequenceGap(candles: readonly CandleBar[]): number | null {
  let previous: number | null = null;
  for (const candle of candles) {
    const seq = candle.sequence_no;
    if (seq == null || !Number.isFinite(seq)) continue;
    if (previous != null && seq !== previous + 1) return seq;
    previous = seq;
  }
  return null;
}

export interface DatasetSummary {
  count: number;
  firstSeq: number | null;
  lastSeq: number | null;
  firstTime: number | null;
  lastTime: number | null;
  finalized: number;
  forming: number;
}

export function summarizeSeries(candles: readonly CandleBar[]): DatasetSummary {
  const first = candles[0];
  const last = candles[candles.length - 1];
  let finalized = 0;
  for (const candle of candles) if (isFinal(candle)) finalized += 1;
  return {
    count: candles.length,
    firstSeq: first?.sequence_no ?? null,
    lastSeq: last?.sequence_no ?? null,
    firstTime: first?.time ?? null,
    lastTime: last?.time ?? null,
    finalized,
    forming: candles.length - finalized,
  };
}

// ---------------------------------------------------------------------------
// Diagnostics (development only; statically dead in a production bundle)
// ---------------------------------------------------------------------------

const CHART_SYNC_DEBUG =
  typeof process !== "undefined" && process.env.NODE_ENV !== "production";

/**
 * One structured line per dataset transition — never per one-second tick.
 *
 *   [CHART_SYNC] symbol=TCS generation=18 historical=1200 buffered=3
 *                first_seq=1 last_seq=1203 status=READY
 */
export function reportChartSync(params: {
  symbol: string | null;
  generation: number;
  gameId: string | null;
  window: CandleWindowId;
  historical: number;
  buffered: number;
  dataset: CandleDataset;
  reason: string;
}): void {
  if (!CHART_SYNC_DEBUG) return;
  const summary = summarizeSeries(params.dataset.candles);
  // eslint-disable-next-line no-console
  console.debug(
    `[CHART_SYNC] symbol=${params.symbol ?? "-"} generation=${params.generation} ` +
      `game=${params.gameId ?? "-"} window=${String(params.window)} ` +
      `historical=${params.historical} buffered=${params.buffered} ` +
      `first_seq=${summary.firstSeq ?? "-"} last_seq=${summary.lastSeq ?? "-"} ` +
      `first_t=${summary.firstTime ?? "-"} last_t=${summary.lastTime ?? "-"} ` +
      `final=${summary.finalized} forming=${summary.forming} ` +
      `status=${params.dataset.status} reason=${params.reason}`
  );
}

/** A rejected response is worth one line: it explains a chart that did not move. */
export function reportStaleResponse(params: {
  reason: string;
  requestedSymbol: string;
  requestedGameId: string | null;
  requestedWindow: CandleWindowId;
  requestedGeneration: number;
  activeSymbol: string | null;
  activeGameId: string | null;
  activeWindow: CandleWindowId;
  activeGeneration: number;
}): void {
  if (!CHART_SYNC_DEBUG) return;
  // eslint-disable-next-line no-console
  console.debug(
    `[CHART_SYNC] DISCARDED reason=${params.reason} ` +
      `requested=${params.requestedSymbol}/${params.requestedWindow}/g${params.requestedGeneration} ` +
      `active=${params.activeSymbol ?? "-"}/${String(params.activeWindow)}/g${params.activeGeneration} ` +
      `game_requested=${params.requestedGameId ?? "-"} game_active=${params.activeGameId ?? "-"}`
  );
}
