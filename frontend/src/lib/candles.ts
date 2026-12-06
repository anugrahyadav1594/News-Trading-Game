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
