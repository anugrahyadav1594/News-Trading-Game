import { describe, expect, it } from "vitest";
import {
  EMPTY_DATASET,
  bufferCandle,
  commitDataset,
  datasetMatches,
  firstSequenceGap,
  mergeCandles,
  normalizeSeries,
  renderableCandles,
  summarizeSeries,
  type CandleDataset,
} from "@/lib/chartDataset";
import type { CandleBar } from "@/types/exchange";

const EPOCH = 946684800;

function candle(seq: number, close = 100 + seq, extra: Partial<CandleBar> = {}): CandleBar {
  return {
    time: EPOCH + (seq - 1) * 10,
    bucket_start: null,
    open: close,
    high: close + 1,
    low: close - 1,
    close,
    volume: 1,
    sequence_no: seq,
    is_final: true,
    event_markers: [],
    ...extra,
  } as CandleBar;
}

function dataset(overrides: Partial<CandleDataset> = {}): CandleDataset {
  return {
    ...EMPTY_DATASET,
    gameId: "g1",
    symbol: "TCS",
    window: "candles",
    generation: 3,
    status: "READY",
    candles: [candle(1)],
    ...overrides,
  };
}

describe("dataset identity", () => {
  it("matches only the full game/symbol/window triple", () => {
    const ds = dataset();
    const expected = { gameId: "g1", symbol: "TCS", window: "candles" };
    expect(datasetMatches(ds, expected)).toBe(true);
    expect(datasetMatches(ds, { ...expected, symbol: "RELIANCE" })).toBe(false);
    expect(datasetMatches(ds, { ...expected, gameId: "g2" })).toBe(false);
    expect(datasetMatches(ds, { ...expected, window: "5m" })).toBe(false);
    expect(datasetMatches(null, expected)).toBe(false);
  });

  it("refuses to render a dataset that belongs to another instrument", () => {
    // This is the defect, in one assertion: the RELIANCE series must not be drawable
    // once TCS is selected, whatever the dataset still holds.
    const reliance = dataset({ symbol: "RELIANCE", candles: [candle(1), candle(2)] });
    expect(renderableCandles(reliance, { gameId: "g1", symbol: "TCS", window: "candles" })).toEqual([]);
    expect(
      renderableCandles(reliance, { gameId: "g1", symbol: "RELIANCE", window: "candles" })
    ).toHaveLength(2);
  });

  it("renders nothing while loading, even for the right instrument", () => {
    const loading = dataset({ status: "LOADING", candles: [] });
    expect(renderableCandles(loading, { gameId: "g1", symbol: "TCS", window: "candles" })).toEqual([]);
  });

  it("derives status from the series so an empty load is never READY", () => {
    expect(commitDataset(EMPTY_DATASET, { ...dataset() , candles: [] }).status).toBe("LOADING");
    expect(commitDataset(EMPTY_DATASET, dataset()).status).toBe("READY");
    expect(commitDataset(EMPTY_DATASET, dataset(), { error: "boom" }).status).toBe("ERROR");
  });

  it("keeps the previous object when nothing changed", () => {
    const ds = dataset();
    expect(commitDataset(ds, ds)).toBe(ds);
  });
});

describe("normalizeSeries", () => {
  it("sorts by time and keeps one row per timestamp", () => {
    const series = normalizeSeries([candle(3), candle(1), candle(2)]);
    expect(series.map((c) => c.sequence_no)).toEqual([1, 2, 3]);
  });

  it("never reopens a completed candle with a provisional duplicate", () => {
    const final = candle(1, 105, { is_final: true });
    const provisional = candle(1, 999, { is_final: false });
    const series = normalizeSeries([final, provisional]);
    expect(series).toHaveLength(1);
    expect(series[0].close).toBe(105);
    expect(series[0].is_final).toBe(true);
  });

  it("applies a newer completion over an earlier provisional record", () => {
    const provisional = candle(1, 101, { is_final: false });
    const final = candle(1, 108, { is_final: true });
    const series = normalizeSeries([provisional, final]);
    expect(series[0].close).toBe(108);
    expect(series[0].is_final).toBe(true);
  });

  it("drops records with no usable timestamp", () => {
    const bad = { ...candle(1), time: Number.NaN } as CandleBar;
    expect(normalizeSeries([bad, candle(2)])).toHaveLength(1);
  });
});

describe("mergeCandles", () => {
  it("appends a new candle without re-sorting the whole series", () => {
    const existing = [candle(1), candle(2)];
    const merged = mergeCandles(existing, [candle(3)]);
    expect(merged.map((c) => c.sequence_no)).toEqual([1, 2, 3]);
    // The untouched head is the same object reference, so a chart update stays cheap.
    expect(merged[0]).toBe(existing[0]);
  });

  it("updates the forming candle in place rather than appending a duplicate", () => {
    const existing = [candle(1), candle(2, 102, { is_final: false })];
    const merged = mergeCandles(existing, [candle(2, 109, { is_final: false })]);
    expect(merged).toHaveLength(2);
    expect(merged[1].close).toBe(109);
  });

  it("does not let a provisional tick overwrite a completed candle", () => {
    const existing = [candle(1), candle(2, 102)];
    const merged = mergeCandles(existing, [candle(2, 1, { is_final: false })]);
    expect(merged[1].close).toBe(102);
    expect(merged[1].is_final).toBe(true);
  });

  it("inserts an older record in the right place", () => {
    const existing = [candle(2), candle(3)];
    const merged = mergeCandles(existing, [candle(1)]);
    expect(merged.map((c) => c.sequence_no)).toEqual([1, 2, 3]);
  });

  it("keeps duplicates out of a catch-up burst", () => {
    const burst = [candle(3, 103), candle(3, 104), candle(4, 105)];
    const merged = mergeCandles([candle(1), candle(2)], burst);
    expect(merged.map((c) => c.sequence_no)).toEqual([1, 2, 3, 4]);
    expect(new Set(merged.map((c) => c.time)).size).toBe(4);
    expect(merged[2].close).toBe(104);
  });

  it("returns the same array when there is nothing to merge", () => {
    const existing = [candle(1)];
    expect(mergeCandles(existing, [])).toBe(existing);
  });
});

describe("bufferCandle", () => {
  it("coalesces repeated updates of one forming candle", () => {
    const buffer = new Map<number, CandleBar>();
    bufferCandle(buffer, candle(1, 100, { is_final: false }));
    bufferCandle(buffer, candle(1, 104, { is_final: false }));
    expect(buffer.size).toBe(1);
    expect(buffer.get(EPOCH)!.close).toBe(104);
  });

  it("keeps the completion and refuses a later provisional tick", () => {
    const buffer = new Map<number, CandleBar>();
    bufferCandle(buffer, candle(1, 100));
    bufferCandle(buffer, candle(1, 999, { is_final: false }));
    expect(buffer.get(EPOCH)!.close).toBe(100);
    expect(buffer.get(EPOCH)!.is_final).toBe(true);
  });
});

describe("firstSequenceGap", () => {
  it("accepts a contiguous series and an empty one", () => {
    expect(firstSequenceGap([])).toBeNull();
    expect(firstSequenceGap([candle(1), candle(2), candle(3)])).toBeNull();
  });

  it("reports the first skipped sequence", () => {
    expect(firstSequenceGap([candle(1), candle(3), candle(4)])).toBe(3);
  });

  it("does not treat a series that starts mid-history as a gap", () => {
    // A symbol joined later starts at a higher sequence; that is not a hole.
    expect(firstSequenceGap([candle(500), candle(501)])).toBeNull();
  });

  it("ignores records without a sequence number", () => {
    const anonymous = { ...candle(9), sequence_no: undefined } as unknown as CandleBar;
    expect(firstSequenceGap([candle(1), anonymous, candle(2)])).toBeNull();
  });
});

describe("summarizeSeries", () => {
  it("separates completed candles from the forming one", () => {
    const summary = summarizeSeries([candle(1), candle(2), candle(3, 103, { is_final: false })]);
    expect(summary).toMatchObject({
      count: 3,
      firstSeq: 1,
      lastSeq: 3,
      finalized: 2,
      forming: 1,
    });
  });
});
