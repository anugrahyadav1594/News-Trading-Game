import { describe, expect, it } from "vitest";
import {
  candleFormationSec,
  candleRecordLabel,
  CANDLE_RECORD_EPOCH,
} from "../lib/format";
import { clockOffset, mergeCandle, mergeSeries, remainingFromDeadline } from "../lib/candles";
import type { CandleBar } from "../types/exchange";

const candle = (index: number, overrides: Partial<CandleBar> = {}): CandleBar => ({
  time: CANDLE_RECORD_EPOCH + index * 10,
  bucket_start: null,
  open: 100 + index,
  high: 110 + index,
  low: 90 + index,
  close: 105 + index,
  volume: 1000,
  sequence_no: index + 1,
  is_final: false,
  ...overrides,
});

describe("incremental candle merging", () => {
  it("keeps identity and order when the forming candle is updated", () => {
    const series = [candle(0, { is_final: true }), candle(1), candle(2)];
    const merged = mergeCandle(series, candle(2, { close: 999 }));
    expect(merged).toHaveLength(3);
    expect(merged[2].close).toBe(999);
    // Tail-only update: everything before the last record is untouched.
    expect(merged[0]).toBe(series[0]);
    expect(merged[1]).toBe(series[1]);
  });

  it("appends a newly opened candle at the tail", () => {
    const series = [candle(0, { is_final: true }), candle(1)];
    const merged = mergeCandle(series, candle(2));
    expect(merged.map((c) => c.time)).toEqual([series[0].time, series[1].time, CANDLE_RECORD_EPOCH + 20]);
  });

  it("still repairs out-of-order or missing records (reconnect resync)", () => {
    const series = [candle(0), candle(2)];
    const merged = mergeCandle(series, candle(1));
    expect(merged.map((c) => c.time)).toEqual([
      CANDLE_RECORD_EPOCH,
      CANDLE_RECORD_EPOCH + 10,
      CANDLE_RECORD_EPOCH + 20,
    ]);
  });
});

describe("candlestick chart coordinates", () => {
  it("labels candles as source record ordinals, never calendar dates", () => {
    expect(candleRecordLabel(CANDLE_RECORD_EPOCH)).toBe("REC 1");
    expect(candleRecordLabel(CANDLE_RECORD_EPOCH + 10)).toBe("REC 2");
    expect(candleRecordLabel(CANDLE_RECORD_EPOCH + 4770)).toBe("REC 478");
    expect(candleRecordLabel(Number.NaN)).toBe("REC —");
  });

  it("uses the exact 2-second pip schedule inside a 10-second candle", () => {
    expect(candleFormationSec(10, 2)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(candleFormationSec(10, 2).filter((s) => s > 0 && s < 10)).toEqual([2, 4, 6, 8]);
  });
});

describe("incremental candle merging (no full chart reload)", () => {
  it("replaces only the touched record and keeps the series sorted", () => {
    const series = [candle(0, { is_final: true }), candle(1), candle(2)];
    const updated = mergeCandle(series, candle(2, { close: 999, formation_elapsed_sec: 6 }));
    expect(updated).toHaveLength(3);
    expect(updated[2].close).toBe(999);
    expect(updated.map((c) => c.time)).toEqual([...updated.map((c) => c.time)].sort((a, b) => a - b));
  });

  it("never duplicates a completed candle that arrives twice", () => {
    const first = mergeCandle([], candle(0, { is_final: true }));
    const second = mergeCandle(first, candle(0, { is_final: true }));
    expect(second).toHaveLength(1);
    expect(second[0].is_final).toBe(true);
  });

  it("merges a reconnect snapshot without gaps or duplicates", () => {
    const live = [candle(0, { is_final: true }), candle(1)];
    const snapshot = [candle(0, { is_final: true }), candle(1, { close: 250 }), candle(2, { is_final: true })];
    const merged = mergeSeries(live, snapshot);
    expect(merged.map((c) => c.sequence_no)).toEqual([1, 2, 3]);
    expect(merged[1].close).toBe(250);
  });
});

describe("server-anchored timer", () => {
  it("derives the client offset from the server timestamp", () => {
    const now = Date.now();
    const offset = clockOffset(new Date(now - 5000).toISOString());
    expect(offset).toBeLessThan(-4000);
    expect(offset).toBeGreaterThan(-6000);
  });

  it("ignores unusable timestamps instead of inventing a clock", () => {
    expect(clockOffset(undefined)).toBe(0);
    expect(clockOffset("not-a-date")).toBe(0);
  });

  it("counts down from the server deadline, once per second", () => {
    const deadline = new Date(Date.now() + 12_000).toISOString();
    const remaining = remainingFromDeadline(deadline, 0, 0);
    expect(remaining).toBeGreaterThanOrEqual(11);
    expect(remaining).toBeLessThanOrEqual(12);
    expect(remainingFromDeadline(null, 0, 42)).toBe(42);
    expect(remainingFromDeadline(new Date(Date.now() - 5_000).toISOString(), 0, 0)).toBe(0);
  });
});
