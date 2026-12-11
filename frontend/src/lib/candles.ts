import type { CandleBar } from "@/types/exchange";

/**
 * Chart-data merge helpers. The terminal must update the chart incrementally:
 * one websocket frame touches at most one candle record, so the series is never
 * reloaded wholesale on a tick.
 */
export function mergeCandle(existing: CandleBar[], incoming: CandleBar): CandleBar[] {
  // Incremental by construction: the series is kept sorted, so the forming candle
  // (or a newly opened one) is always at the tail and a tick never requires an
  // O(n log n) rebuild of the whole array.
  if (existing.length === 0) return [incoming];
  const last = existing[existing.length - 1];
  if (incoming.time === last.time) {
    const merged = existing.slice(0, -1);
    merged.push({ ...last, ...incoming });
    return merged;
  }
  if (incoming.time > last.time) {
    return [...existing, incoming];
  }
  const byTime = new Map(existing.map((item) => [item.time, item]));
  byTime.set(incoming.time, { ...byTime.get(incoming.time), ...incoming });
  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

/** A completed record outranks a provisional one for the same candle. */
function isFinal(candle: CandleBar): boolean {
  return candle.is_final === true;
}

/**
 * Fold one streamed candle into a per-timestamp buffer.
 *
 * The buffer is keyed by candle time, so the many updates of one forming candle
 * coalesce while every distinct record of a catch-up burst is retained. Finality
 * is monotonic: once a timestamp holds a completed record, a stale provisional
 * tick for the same timestamp is discarded instead of downgrading it.
 */
export function bufferCandle(buffer: Map<number, CandleBar>, candle: CandleBar): void {
  const previous = buffer.get(candle.time);
  if (previous && isFinal(previous) && !isFinal(candle)) return;
  buffer.set(candle.time, previous ? { ...previous, ...candle } : candle);
}

/**
 * Merge a batch of buffered records into the series in one pass.
 *
 * The normal tick keeps the tail fast path (identity of every earlier record is
 * preserved, so the chart appends instead of re-rendering), and the batch stays
 * sorted and unique either way. As in `bufferCandle`, a completed record is never
 * replaced by a provisional one — including across flush boundaries.
 */
export function mergeCandles(existing: CandleBar[], incoming: CandleBar[]): CandleBar[] {
  if (!incoming.length) return existing;
  const sorted = incoming.length > 1 ? [...incoming].sort((a, b) => a.time - b.time) : incoming;
  const tail = existing[existing.length - 1];

  if (!tail || sorted[0].time >= tail.time) {
    // Everything touches the tail: keep the head untouched and only rewrite the
    // records the batch actually mentions (a batch may contain several new rows).
    const body: CandleBar[] = [];
    let tailPlaced = false;
    const placeTail = () => {
      body.push(tail);
      tailPlaced = true;
    };
    for (const candle of sorted) {
      // The batch never reaches behind the tail, so an untouched tail is simply the
      // first record of this region; `existing` is sorted, so it cannot go last.
      if (tail && !tailPlaced && candle.time > tail.time) placeTail();
      if (tail && candle.time === tail.time) {
        placeTail();
        // A provisional record never overwrites a completed one.
        if (isFinal(tail) && !isFinal(candle)) body[body.length - 1] = tail;
        else body[body.length - 1] = { ...tail, ...candle };
      } else {
        body.push(candle);
      }
    }
    if (tail && !tailPlaced) placeTail();
    return existing.slice(0, tail ? -1 : 0).concat(body);
  }

  // Out-of-order or backfilled records: rebuild keyed by timestamp so the series
  // keeps one row per candle and stays sorted.
  const byTime = new Map<number, CandleBar>();
  for (const candle of existing) byTime.set(candle.time, candle);
  for (const candle of sorted) {
    const previous = byTime.get(candle.time);
    if (previous && isFinal(previous) && !isFinal(candle)) continue;
    byTime.set(candle.time, previous ? { ...previous, ...candle } : candle);
  }
  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

/** Merge a reconnect snapshot into a live series without gaps or duplicates. */
export function mergeSeries(existing: CandleBar[], incoming: CandleBar[]): CandleBar[] {
  if (!incoming.length) return existing;
  const byTime = new Map(existing.map((item) => [item.time, item]));
  for (const candle of incoming) byTime.set(candle.time, { ...byTime.get(candle.time), ...candle });
  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

/**
 * Server clock offset in milliseconds. The backend is the time authority; the
 * browser only interpolates between server frames using this measured offset.
 * An unusable timestamp yields 0 rather than a fabricated clock.
 */
export function clockOffset(serverIso: string | undefined): number {
  if (!serverIso) return 0;
  const parsed = Date.parse(serverIso);
  return Number.isFinite(parsed) ? parsed - Date.now() : 0;
}

/** Seconds remaining until a server phase deadline, given the measured offset. */
export function remainingFromDeadline(
  phaseEndsAt: string | null | undefined,
  serverOffsetMs: number,
  fallbackSec: number
): number {
  if (!phaseEndsAt) return fallbackSec;
  const deadline = Date.parse(phaseEndsAt);
  if (!Number.isFinite(deadline)) return fallbackSec;
  return Math.max(0, Math.ceil((deadline - (Date.now() + serverOffsetMs)) / 1000));
}
