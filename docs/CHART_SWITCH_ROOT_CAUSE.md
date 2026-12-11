# Chart instrument-switch race — root cause and fix

**Status:** fixed and verified by tests; **browser verification with rapid switching is still
outstanding** (see §7). Nothing in the backend replay engine, the CSV source data or the
OHLC pipeline was changed.

---

## 1. The defect

After switching a stock, the chart briefly showed **another stock's history under the new
stock's ticker**, with the new stock's forming candle appended to it, until the correct
history finished loading. Reports of "random-looking series", "old history under a new
name" and "a new candle on top of the previous stock's candles" are all the same bug.

It was not reproducible on a single instrument: staying on RELIANCE for half an hour was
always correct. It needed a switch, or a switch racing a switch, which is why it looked
intermittent.

## 2. Root cause

**The candle dataset had no identity.** `candles: CandleBar[]` was one anonymous array in
the store, and three independent writers replaced or appended to it:

| # | Writer | Guard it had | Why that was insufficient |
|---|--------|--------------|---------------------------|
| 1 | `refreshSymbolData()` (REST) | `get().selectedSymbol === sym` | Two requests for the **same** symbol (RELIANCE → TCS → RELIANCE) both pass, so the **older** response can land last and win. Symbol equality says nothing about *which request* the response belongs to. |
| 2 | WebSocket candle handler | `symbol === get().selectedSymbol` | It merged the frame straight into whatever array was on screen. After a switch the array was still the **previous** instrument's, so the new instrument's forming candle was drawn on the old instrument's history. |
| 3 | `resyncFromServer()` / `setCandleWindow()` | none | Replaced the array wholesale, and `candles ?? s.candles` kept the previous stock's series whenever the payload had nothing for the active symbol. |

Two aggravating details:

* `candleEpoch` (which guarded the merge) was incremented **after** the response arrived,
  so frames buffered *during* a load still passed the check and merged into the wrong array.
* `setSelectedSymbol()` cleared **nothing**. It set the new name and started the fetch, so
  the old array stayed renderable under the new ticker for the whole duration of the load.

So the invariant "the series on screen belongs to the selected instrument" was never
represented anywhere in the code — only implied by the order in which responses happened to
arrive.

## 3. The fix, in one paragraph

The dataset became an identified object. `CandleDataset` carries `gameId`, `symbol`,
`window`, `generation`, `status`, `candles`, `error`, `bufferedApplied` and `sequenceGap`;
it is installed only when its identity matches the active selection **and** its request
generation is still the newest. The selection is invalidated **synchronously**, at the
moment of the switch (new generation, epoch bump, flush cancelled, old buffer dropped,
series emptied, order book cleared, status `LOADING`), so there is no window in which the
old series is renderable. Live frames are no longer merged optimistically: while a symbol's
history is in flight they are buffered per `(game, symbol)`, and on install the snapshot is
merged with that buffer under the same finality/sequence rules. A hole in the sequence
triggers an authoritative resync instead of a fabricated row.

## 4. Changed files

| File | Change |
|------|--------|
| `frontend/src/lib/chartDataset.ts` | **New.** Single authority for dataset identity: `CandleDataset`, `commitDataset`, `datasetMatches`, `renderableCandles`, `normalizeSeries`, `bufferCandle`, `mergeCandles`, `firstSequenceGap`, `summarizeSeries`, and the dev-only `reportChartSync` / `reportStaleResponse`. |
| `frontend/src/store/terminalStore.ts` | `chartDataset` state (with `candles` kept as a `@deprecated` lock-step mirror for existing readers); module-level `chartGeneration`, `chartLoadingSymbol`, `chartAbort`, `pendingCandlesBySymbol`; `setSelectedSymbol` / `setCandleWindow` invalidate synchronously; `refreshSymbolData(symbol?, mode)` validates game+symbol+window+generation on completion and replays the buffer; `resyncChartDataset`; `resyncFromServer` installs only the active symbol's series and falls back to a normal load; `selectGame` / `refreshAllData` invalidate; the WS flush routes each frame to merge / buffer / drop by epoch + symbol + dataset readiness. |
| `frontend/src/components/MarketLineChart.tsx` | Renders `chartDataset` through `renderableCandles(...)`, so a dataset that does not match the selection draws nothing; clears the series (`setData([])`) when no dataset is current; `setData()` + **one** fit on a genuinely new series, `update()` only afterwards; LOADING overlay and ERROR overlay with a working Retry; identity refs `loadedSymbol/Window/Generation/Game`. One chart instance, drawings untouched. |
| `frontend/src/lib/api.ts` | `signal?: AbortSignal` threaded through `getCandles` and `getStockDetailAndBook` (cancellation is an optimisation; the generation check is the guarantee). |
| `frontend/src/__tests__/chart_dataset.test.ts` | **New.** 22 unit tests for identity, ordering, finality, buffering, gaps. |
| `frontend/src/__tests__/chart_dataset_lifecycle.test.ts` | **New.** 16 store-level race tests with deferred promises resolved out of order. |
| `frontend/src/__tests__/chart_switch_lifecycle.dom.test.tsx` | **New.** 9 chart-level tests on a fake `lightweight-charts` (series contents, loading state, `setData`/`update` discipline, instance stability, drawings). |
| `frontend/src/__tests__/terminal_store_candle_buffer.test.ts` | Fixtures now declare dataset identity (buffer/flush semantics unchanged). |
| `frontend/src/__tests__/drawing_chart_integration.dom.test.tsx` | `seedStore` / `setCandles` write the dataset as well as the mirror. |

Backend (`app/api/v1/games.py`, `app/modules/market_data/playback.py`, `ohlc.py`): **reviewed,
not modified.** The candle query is scoped by `game_id` + `stock_id`; `get_market_candle_series`
builds one instrument's rows from that instrument's context (`ctx.history_offset`); the
history offset is per instrument, so different history lengths cannot create a fake gap; no
path returns another stock's candles. No defect was reproduced, so nothing was changed.

## 5. Switch lifecycle — before and after

**Before**

```
click TCS
  selectedSymbol = "TCS"              (name changes)
  candles = RELIANCE's array          (still renderable, still on screen)
  fetch TCS ...
  RELIANCE frames still merged into it (symbol matches? → yes, after the set)
  TCS history arrives  → set({ candles: TCS })
  an older RELIANCE response arrives → passes `selectedSymbol === sym`? no …
                                       but a second RELIANCE selection would pass
```

**After**

```
click TCS                              [synchronous, before any await]
  chartGeneration++                    → every in-flight request is now stale
  candleEpoch++ ; flush cancelled      → a buffered old-symbol batch cannot land
  old symbol's pending buffer dropped
  chartDataset = { TCS, game, LOADING, candles: [] }
  candles = [] ; orderBook = null      → chart clears the series, shows "Loading TCS"
  AbortController.abort()              → the RELIANCE fetch is cancelled (best effort)
  fetch TCS ...
    TCS frames arrive                  → buffered under (game, TCS)
    TCS history arrives
      identity check                   → game/symbol/window/generation all match?
      merge(snapshot, buffer)          → one row per timestamp, finality monotonic
      commitDataset                    → status READY, chart does one setData + one fit
    a late RELIANCE response arrives   → generation mismatch → dropped, logged once (dev)
```

## 6. Test results

Run in `frontend/`:

```
npx tsc --noEmit         clean
npx vitest run           23 files, 420 tests passed
npx next build           compiled successfully
```

Coverage of the scenarios in the brief:

| Scenario | Test |
|----------|------|
| A. Normal switching across five instruments | `chart_switch_lifecycle.dom.test.tsx` › "never lets another instrument's candles into the series" (walks TCS, INFY, HDFC, ICI, RELIANCE and asserts the price band after each install) |
| B. Rapid switching with pending requests | `chart_dataset_lifecycle.test.ts` › "discards a response for a symbol that is no longer selected" |
| C. Same-symbol race, first request completes last | › "rejects the first of two same-symbol requests that resolves last" |
| D. Live events + `CANDLE_COMPLETED` during load | › "buffers the new instrument's frames and merges them on install", "does not regress a completed candle with a provisional buffered tick" |
| E. Delayed old-symbol event during a new selection | › "ignores a delayed frame for the previous instrument" |
| F. Differing history lengths | › "does not flag a gap when an instrument's history is simply shorter" |
| G. Reconnect + symbol switch + full resync | › "installs only the active symbol's series from the full-state resync", "aborts the in-flight request…", "drops every previous game's chart request" |
| Sequence gap | › "flags a hole instead of drawing across it, and asks for a fresh snapshot" |
| Clean switch shows no stale candles | `chart_switch_lifecycle.dom.test.tsx` › "clears the old series the moment a switch begins" |
| Chart instance not recreated, drawings preserved | › "keeps one chart instance and the participant's drawings across a switch"; existing `drawing_chart_integration.dom.test.tsx` (23 tests) still green |

A defect was found *by* these tests while writing them: `mergeCandles` did not coalesce a
duplicate timestamp **inside** one incoming burst (a provisional tick followed by its
completion produced two rows for one candle). Fixed in `chartDataset.ts` with `coalesceBatch`;
regression test: `chart_dataset.test.ts` › "keeps duplicates out of a catch-up burst".

## 7. What is still unverified

**No browser is available in this sandbox.** The chart's rendering is covered by a fake
`lightweight-charts` that models the series API and the axis arithmetic, so the tests prove
*what data the series receives and when*, not that pixels appear on a real canvas. Before
this ships, someone must, in a real browser:

1. switch quickly between RELIANCE → TCS → INFOSYS → HDFC → ICI(I)CI and back, several times,
   watching for any frame in which the header names one stock while the candles belong to
   another;
2. switch while a history request is deliberately delayed (dev-tools throttling) and confirm
   the chart is empty with a "Loading <SYMBOL>" panel, never the previous stock's candles;
3. switch during the forming candle and confirm the forming candle belongs to the new stock's
   price band;
4. reconnect the socket (network offline/online) and confirm the chart repopulates for the
   **selected** stock only;
5. confirm a switch does not reset the participant's drawings and does not recreate the chart
   (no flicker of the whole pane).

## 8. Notes for whoever reads this next

* `candles` is still written alongside `chartDataset` so untouched call sites keep working.
  It is a mirror, not a second source of truth: **read `chartDataset`**.
* `[CHART_SYNC]` lines are emitted only when `NODE_ENV !== "production"`, once per dataset
  transition (never per one-second tick). They are the fastest way to diagnose "the chart
  did not move": either a `DISCARDED` line explains it, or the dataset never transitioned.
* `firstSequenceGap` treats a series that *starts* mid-history as contiguous. That is
  deliberate: instruments join the replay at different offsets and a short history is not a
  hole.
