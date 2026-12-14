# Technical indicators and Fibonacci retracement — implementation report

Branch `arena/acf763d9-news-trading-game`. Commits `33a4bb2` and `515be44`, on top of
`d94ced7` (the desktop floor restoration).

This report states what was built, what was measured, and — in its own section — what could
**not** be verified in this environment. Nothing here is declared complete because a name
appears in the UI.

---

## 1. Files

### Created

| File | Role |
|---|---|
| `lib/indicators/types.ts` | Kind list, categories, `INDICATOR_CATALOG`, config schema, `validateConfig`, `sameIndicator`, `describeParameters`, `definitionFor`, `OhlcvBar`. No formulas. |
| `lib/indicators/math.ts` | Pure maths: `sma`, `ema`, `bollinger`, `vwap`, `volumeHistogram`, `wilderSmooth`, `rsi`, `trueRange`, `atr`, `directionalMovement` (shared by ADX and DMI). |
| `lib/indicators/volumeProfile.ts` | `volumeProfile()`, `PRECISION_NOTE`. Bin distribution, POC, value area. |
| `lib/indicators/calculate.ts` | `calculateIndicator()` — the only place kind→formula is wired. Also `prepareBars`, `seriesSignature`, `calculationKeys`. |
| `store/indicatorStore.ts` | Instances, add/remove/toggle/config, duplicate refusal, `panelOpen`. Deliberately not persisted. |
| `components/chart/indicators/useIndicatorCharts.ts` | Rendering adapters: overlay line series, per-indicator lower pane charts, viewport fan-out, reference price lines, profile primitives. |
| `components/chart/indicators/volumeProfilePrimitive.ts` | `VolumeProfilePrimitive` (native `ISeriesPrimitive`) + pure `profileBarRects`. |
| `components/chart/indicators/IndicatorsPanel.tsx` | `IndicatorsPanel` and `DesktopIndicatorSidebar`: search, categories, presets, active list, inline settings, precision banner. |
| `lib/drawings/fibonacci.ts` | `FIB_RATIOS`, `fibLevels` (signed range), `fibSpan`, `fibLevelColor`. |
| `__tests__/indicators_math.test.ts` | 35 tests. |
| `__tests__/indicators_engine.test.ts` | 22 tests. |
| `__tests__/indicators_profile_and_fib.test.ts` | 23 tests. |
| `__tests__/indicator_fib_integration.test.ts` | 19 tests. |
| `__tests__/indicators_panel.dom.test.tsx` | 15 tests. |
| `__tests__/indicator_chart.dom.test.tsx` | 20 tests. |
| `__tests__/indicators_mobile_fence.dom.test.tsx` | 4 tests. |

### Modified

| File | Change |
|---|---|
| `app/terminal/page.tsx` | `DesktopIndicatorSidebar` mounted in the left column below `DrawingsSidebar`; the column gets an independent desktop-only scroll box. |
| `components/MarketLineChart.tsx` | `indicatorBars` derived from the same `sorted` candles; `useIndicatorCharts`; visible-range tracking; ResizeObserver width; `lowerPanes` sibling block. |
| `components/chart/drawings/DrawingToolbar.tsx` | Indicators button (`onToggleIndicators`, `indicatorsOpen`, `indicatorCount`). |
| `components/chart/drawings/DrawingSurface.tsx` | Reads the indicator store to wire that button. |
| `lib/drawings/types.ts`, `catalog.ts`, `geometry.ts` | `fibRetracement` tool, `fibonacci` category, `TOOL_CATALOG` entry, `renderFibonacci`. |
| `__tests__/drawing_store_and_perf.test.ts`, `drawing_panel_responsive.dom.test.tsx` | Catalog totals and the "level" search now reflect the eleventh tool. |

---

## 2. Architecture

Four layers, and the boundary between them is enforced by import direction, not convention:

```
lib/indicators/types.ts      identifiers, config, catalog, descriptions   (no maths)
        ↓
lib/indicators/math.ts       formulas on plain arrays                     (no React, no chart)
lib/indicators/volumeProfile.ts
        ↓
lib/indicators/calculate.ts  kind → formula, bar preparation, signatures   (no React, no chart)
        ↓
store/indicatorStore.ts      what is on the chart, and how it is set up
        ↓
components/chart/indicators  rendering adapters + panel UI
```

**No formula exists in a chart component.** `MarketLineChart.tsx` contains exactly one
indicator-related expression — the mapping of its own candle array into `OhlcvBar[]` — and
`useIndicatorCharts.ts` only moves numbers that `calculateIndicator` produced.

### One dataset

`indicatorBars` is built from `sorted`, the same de-duplicated, sorted array the candlestick
series is drawn from:

```ts
const indicatorBars: OhlcvBar[] = useMemo(
  () => sorted.map((bar) => ({ time: bar.time, open: bar.open, high: bar.high,
      low: bar.low, close: bar.close,
      volume: Number.isFinite(bar.volume) ? bar.volume : 0,
      isFinal: bar.is_final, isPreSession: bar.is_pre_session })),
  [sorted],
);
```

There is no second fetch and no second filter, so "the indicator cannot be computed from a
different instrument or session than the candles" is a property of the code rather than a
comment. `isPreSession` carries replay's own session boundary through to VWAP's reset, so the
session logic is not re-invented.

### Recalculation policy

The overlay and pane effects depend on a **data key**, not on array identity:

```
bars.length | first.time | last.time | last.close | last.high | last.low | last.volume
| isFinal | profile length | profile first/last time
```

A forming-candle tick changes `last.close` and recalculates. A tab switch, a panel open, a
colour change or a re-render does not. This is the correctness-first choice: a full
recalculation of the supplied window is O(n) per tick and is trivially correct, whereas an
incremental path would need per-indicator state machines. The window is bounded by what the
chart already loads.

### Provisional candle

`prepareBars` sorts by time and keeps the **last** value for each timestamp, and the
calculation for a series always ends at the last candle. So a mid-candle update **replaces**
the final point; it never appends. A genuinely new candle appends exactly one. Both are
asserted with counts and timestamps, not by eye (`indicators_engine.test.ts`,
`indicator_chart.dom.test.tsx`).

---

## 3. Formulas and defaults

| Indicator | Formula | Defaults |
|---|---|---|
| SMA | mean of the last *n* source prices; nothing emitted until the window is full | 20 / 50 / 100 / 200 presets; source = close |
| EMA | seed = SMA of the first *n*; then `EMAₜ = Pₜ·k + EMAₜ₋₁·(1−k)`, `k = 2/(n+1)` | same presets; source = close |
| Bollinger | middle = SMA(n); upper/lower = middle ± m·σ, σ = **population** deviation over the window | n = 20, m = 2, close |
| VWAP | `TP = (H+L+C)/3`; `VWAP = Σ(TP·V)/ΣV`; resets at the session boundary | source = hlc3 |
| Volume | one histogram point per candle, its real volume, coloured by candle direction | — |
| RSI | Wilder: seed average of the first *n* gains/losses, then `avg = (avg·(n−1) + x)/n`; `RSI = 100 − 100/(1+RS)` | n = 14, upper 70, lower 30, close |
| ATR | `TR = max(H−L, |H−C₋₁|, |L−C₋₁|)`, Wilder-smoothed; the first bar uses `H−L` | n = 14 |
| ±DI | `+DI = 100·smoothed(+DM)/smoothed(TR)`, mirrored for −DI | n = 14 |
| DX/ADX | `DX = 100·|+DI − −DI|/(+DI + −DI)`; ADX = Wilder-smoothed DX | n = 14, refs 25 / 20 |
| Volume Profile | see §4 | bins 24, VA 70%, mode = visible |

Documented warm-up and degenerate cases:

* **EMA/SMA/Bollinger** emit nothing before the window is full — a partial line would imply a
  seed that does not exist. The tests pin 199 bars → empty, 200 bars → exactly one point.
* **RSI** returns 100 when there are no losses, 0 when there are no gains, and **50** when
  both are zero, instead of dividing by a zero average loss.
* **VWAP** skips zero-volume candles entirely rather than dividing by zero; a session with no
  volume produces no points at all.
* **ADX/DMI** share `directionalMovement`, so the two indicators can never disagree about the
  same directional movement. ADX emits only after the *second* smoothing has warmed up.
* **ATR** handles the first candle with no previous close.

---

## 4. Volume Profile: precision and limitations (stated plainly)

**The data does not contain what a volume profile classically needs.**

* The historical CSV has **no volume column**.
* `replay.dataset_volume()` returns a **constant** for synthetic replay volume.
* `ohlc.py` computes a **synthetic** live volume.
* Nothing anywhere records volume *at a price*.

So this is an **approximation**, and it is labelled as one wherever it appears. The rule:

1. Uniform bins across the price range of the profiled candles.
2. Each candle's `[low, high]` is walked bin by bin; every overlapped bin gets a weight equal
   to the overlap length in price.
3. The candle's volume is split across those bins in proportion to the weights, with the
   rounding remainder going to the last touched bin — so **each candle's volume is conserved
   exactly**, and `Σ bins = Σ candle volume`.
4. A zero-range candle puts its whole volume in the single bin containing its price.

Properties that are guaranteed, and tested numerically:

* Conservation — asserted to floating-point precision for multi-candle and single-candle
  cases.
* Determinism — same input, same bins, same POC.
* POC = the highest-volume bin (ties resolve to the lower price); reported as the bin's
  midpoint.
* Value area = grown outward from the POC until it holds `valueAreaPct` of the total,
  default 70%.

`PRECISION_NOTE` is surfaced **in the panel** whenever a Volume Profile is active, not buried
in a comment:

> "Volume Profile is approximated from candle ranges: the dataset has no trade-level volume at
> price, so each candle's volume is spread across the bins its high–low range covers. Totals
> are conserved; individual bin heights are estimates, not tick data."

**Rendering:** the horizontal bars are a **series primitive**, not a custom series. A custom
series would join the price scale and stretch it to fit the widest bar; a primitive draws into
the pane without touching the scale, so the candles' autoscale is unchanged. Bars are
right-aligned to the plot edge and capped at 32 % of its width, so they never cover candles on
the price axis. POC / VAH / VAL are also drawn as native price lines on the candle series.

---

## 5. Panes

`lightweight-charts` **4.2.3** was inspected first: it has `createChart`, `addCandlestick/
Line/Area/Histogram/CustomSeries`, `attachPrimitive` and `createPriceLine`, but **no
`addPane` and no `panes()`** (both were verified absent before any code was written). A v5
upgrade would have risked the whole chart, so it was not attempted.

The pane implementation is therefore: **one `createChart` per lower indicator**, rendered into
sibling `div`s under the price chart, all driven by the same time coordinate.

* Overlays (EMA, SMA, Bollinger, VWAP) are line series **on the price chart**, so they share
  the candles' scale and are readable against them.
* Volume, RSI, ADX, DMI and ATR each get their own pane chart at 110 px, labelled, with
  `autoScale: false` and fixed scale margins so an RSI near 50 is never read against a ₹1,005
  candle.
* RSI reference levels 70 / 50 / 30 and ADX 25 / 20 are **price lines** on the pane's own
  series, re-created only when the configured levels change.

### Viewport sync — one fan-out, one guard

The first implementation was wrong and the tests caught it: each pane was bound *to* the price
chart, so panning a **pane** moved the price chart but left the other panes behind. The
current design:

```
price chart  --(one subscription)-->  fan-out --> every pane
pane         --(on its own pan)----->  price chart --> fan-out --> siblings
```

`syncingRef` is a single guard across all directions, because `setVisibleLogicalRange`
dispatches its range event synchronously — without it the fan-out re-enters forever. The
test drives a real pan through the time scale, asserts the siblings agree, and then asserts
ten gestures produce a **bounded** number of writes rather than an exploding one.

### Height and width

The price chart stays at its restored height (355 px in the page). Panes are fixed at 110 px
and each is a separate chart with its own `ResizeObserver`-derived width, so they stay correct
at different desktop widths without resizing the price chart.

---

## 6. Fibonacci retracement

Implemented as a **drawing**, not as an indicator, because the brief requires it to reuse the
existing drawing system's select / move / delete / hide / clear / undo-redo / persistence.

* **Levels** 0, 23.6, 38.2, 50, 61.8, 78.6, 100.
* **Orientation.** The range is **signed**, so 0 % always sits on the *second* anchor:

  ```ts
  const range = b.price - a.price;      // signed
  const price = b.price - range * ratio;
  ```

  Low → high (100 → 200): 0 % at 200, 100 % at 100.
  High → low (200 → 100): 0 % at 100, 100 % at 200.
  Both directions are pinned with hand-computed prices in the tests, and the down-move is
  asserted to be the exact mirror of the up-move.
* **Span.** Horizontal lines run from one anchor's time to the other, in either click order
  (`fibSpan` normalises).
* **Labels.** Percentage at the left end, price at the right end as a price tag — the same
  convention the other tools use. Distinct dark-theme colours per level; the 0 % and 100 %
  boundaries are dashed and muted so seven lines stay legible.
* **Anchors** are visible when selected, so a drag shows what it will carry.
* **Persistence** is the existing one: `lib/drawings/persistence.ts` validates `tool` against
  `DRAWING_TOOLS`, which now includes `fibRetracement`. **No separate storage, no new schema,
  no Extensions.** Asserted: save → load round trip through a real in-memory `DrawingStorage`,
  per-instrument isolation, and one corrupt record being dropped individually rather than
  taking the list with it.

### A real bug this work surfaced

`renderFibonacci` built its clip box with `top: 0, bottom: plotColumn().bottom`; the vertical
extent was fine, but the initial version I wrote during this task reduced it to a zero-height
rectangle and every level clipped away to nothing — seven levels, no pixels. The final code
is explicit that the box is the anchor span horizontally and **the whole plot column**
vertically, with a comment recording the failure.

---

## 7. Tests executed and results

```
npx tsc --noEmit                      clean
npx vitest run                        43 files / 796 tests passed
npx next build                        ✓ compiled, /terminal 130 kB (245 kB first load)
```

Baseline before this task was **37 files / 659 tests**; this work adds **6 files / 137
tests**, and 3 existing tests were updated because the eleventh drawing tool changes their
totals (not weakened — the totals are still pinned, the expected contents now include
Fibonacci).

What the numbers actually check:

* **Maths, against hand-worked values.** The textbook Wilder RSI example (70.4641…), the
  population-deviation Bollinger example (mean 5, σ 2, bands 1/9), a hand-solved EMA recursion,
  a hand-built ADX/DMI series whose expected ±DI, DX and ADX are re-derived from the
  definitions inside the test. These are literals, not values captured from a run.
* **Volume Profile conservation**, bin assignment, POC, value-area growth, changed VA %, and
  the precision note's presence.
* **Provisional candle**: point count unchanged on a tick, values changed; exactly one point
  added on a new candle; earlier points byte-identical.
* **Store behaviour**: duplicate refusal on add *and* on edit, invalid parameters rejected, one
  indicator removed without disturbing the others, hide/show, clear-all.
* **Chart integration**: `createChart` is called exactly once while indicators are added,
  hidden, reconfigured and removed — the property that matters most, because a recreated chart
  would reload candles and reset the viewport. Overlays land on the price chart with the
  candles' own timestamps; each lower indicator gets its own pane; panning any pane moves the
  price chart and its siblings and terminates; a stock switch does not carry a series across.
* **Panel**: the section sits below Chart Drawings inside the desktop grid, is not a dialog,
  filters by keyword, adds, refuses duplicates with a reason, toggles, opens inline settings,
  removes one, and clears all only after a confirmation.
* **Wiring end to end**: the chart's Indicators button and the left-column section are mounted
  together against the real components; clicking the button opens the section, `aria-expanded`
  follows, and the canvas is neither replaced nor covered.
* **Fibonacci**: both orientations, labels, span in either click order, hit-testing, anchor
  drag, whole-drawing translation preserving every level's offset, and persistence.

---

## 8. Desktop regression

* The desktop floor from `d94ced7` is intact: Market Watch → Chart Drawings → **Indicators** on
  the left, chart + tabbed workspace centre, L2 + ticket right, one `grid-cols-12`.
* The chart keeps its full 6-column width. The indicators section is in the left column, so it
  cannot cover candles or intercept pans.
* Existing suites still pass, including `desktop_trading_floor.dom.test.tsx`,
  `four_screen_architecture.dom.test.tsx`, `chart_switch_lifecycle.dom.test.tsx`,
  `drawing_chart_integration.dom.test.tsx` and `terminal_layout_contract.dom.test.tsx`.
* No order or position table was added.

---

## 9. Mobile — explicitly unchanged

Confirmed by measurement, not by intention:

1. **No file under `components/mobile/`, and no `MobileTabBar.tsx`, was modified.** Verified
   with `git diff --quiet` against the base commit → **IDENTICAL**.
2. **No shared responsive surface was modified**: no change to `globals.css`, the Tailwind
   config, any `lg:`/`md:` breakpoint, `OrderTicket`, `OrderBookLadder`, `SimulationBanner` or
   `TerminalStatusBar`.
3. **The backend diff is empty** — no matching, playback, execution, accounting, lifecycle,
   model or migration was touched.
4. **`indicators_mobile_fence.dom.test.tsx` asserts the property directly:** the indicators
   section is mounted inside the `hidden lg:grid` wrapper and after the mobile sibling; the
   chart — and therefore the new toolbar button — is inside that same grid; the mobile rail is
   still exactly four tabs (`Lobby, Trade, Account, Orders`) in a `grid-cols-4`; and a
   structural fingerprint of the mobile chrome is **identical** before and after filling the
   indicator store with three indicators and opening the panel.
5. `MobileTabBar` and all `components/mobile/*` files are byte-identical to the pre-change
   commit.

**Honest limit:** there is no browser or canvas in this sandbox, so "mobile looks the same" is
established structurally (same components, same markup, same classes) rather than by pixel
comparison.

---

## 10. Limitations, stated rather than hidden

* **Volume is not real traded volume.** Historical data has none; replay volume is constant;
  live volume is synthetic. Volume bars show the dataset's volume, and the Volume Profile
  banner says the price distribution is an estimate. No volume is invented: a candle with no
  volume contributes nothing and is not drawn as a zero bar.
* **Panes are separate chart instances**, because the installed library has no pane API. They
  are synced, not unified; a future v5 upgrade could collapse them.
* **Indicator settings are not persisted.** This is deliberate: indicators are view
  configuration, whereas drawings record the participant's analysis. Nothing is written to the
  backend.
* **Full recalculation per data change**, not incremental. Correct, and bounded by the loaded
  window; an incremental path would add state machines for marginal gain.
* **No pixel verification.** jsdom has no layout engine and the sandbox has no browser, so
  every visual claim is pinned as structure plus arithmetic. The volume-profile bar rectangles
  are the exception — they are a pure function and are tested numerically.
