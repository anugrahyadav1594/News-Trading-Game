# Chart Drawing Tools — Implementation Report

Branch `arena/acf763d9-news-trading-game`. Scope: ten professional drawing tools on the
participant terminal's live chart, in market coordinates, mathematically correct
pitchforks, and a drawing engine that is provably independent of market replay.

Everything below describes code that exists in this branch and results that were actually
run. Where something was not measured or not verified, it says so explicitly.

---

## 1. The three priorities, and how each is satisfied

### 1.1 Market coordinates, not screen coordinates

Every anchor is stored as `{ time, price }` — a candle record coordinate and a price.
No pixel is ever persisted.

Pixels are derived on **every paint** from the chart itself:

```
x ← timeScale().logicalToCoordinate(barIndex(time))     // extrapolates past the data
y ← series.priceToCoordinate(price)                     // linear in price
```

`Projection` (`lib/drawings/geometry.ts`) is a four-function interface
(`toX`, `toY`, `toPrice`, `toTime`) plus the drawable bounds. All geometry consumes it as
an argument, so "zoom changed" is nothing more than calling the same pure functions with a
different projection. There is no cached pixel anywhere, which is why resize, orientation
change, zoom and scroll cannot leave a stale line behind.

One detail worth calling out, because it is the kind of thing that silently breaks:
candle times in this terminal are **synthetic record ordinals**, not epoch seconds
(`CANDLE_RECORD_EPOCH = 946684800`, 10 s per candle). The overlay's bar index is
`round((time − 946684800) / 10)`, and `drawing_geometry.test.ts` pins that mapping against
the chart's own `candleRecordLabel`, so a drawing can never disagree with the tick label
above it.

### 1.2 Independent of market replay

Three separate stores, on purpose:

| Store | Owns | Written by |
| --- | --- | --- |
| `terminalStore` | candles, clock, socket, portfolio | market engine |
| `drawingStore` | drawings, undo/redo, persistence | drawing engine |
| `drawingUiStore` | armed tool, selection, panel open | UI only |

The drawing store imports nothing from the socket client and has no path to it. A test
asserts this behaviourally: after creating a drawing, `candles`, `clock` and
`selectedSymbol` are **reference-identical** to their values before (`drawing_chart_integration.dom.test.tsx`,
"does not touch the market store when a drawing is created"). A new array there would mean
the chart's data effect had re-run.

The chart-creation effect in `MarketLineChart.tsx` keeps its dependency list `[height]`.
The drawing UI is a sibling of the canvas, never a wrapper, so the instance is not
re-created. The integration tests count `createChart` calls across: panel open, panel
close, tool arm, drawing placement, undo, redo, delete, instrument switch and remount. The
count stays at 1 and `removed` stays `false`.

### 1.3 Mathematically accurate pitchforks

The four variants are separate constructions, not one geometry with four labels. Full
derivation and a copy of the implementation table is in §3.

---

## 2. Files created

### Geometry and model — `frontend/src/lib/drawings/` (2 359 lines)

| File | Lines | Responsibility |
| --- | --- | --- |
| `types.ts` | 156 | `DrawingTool` union, anchor counts, `Drawing`/`DrawingAnchor`/`DrawingStyle`, validation, per-instrument cap |
| `pitchfork.ts` | 312 | Andrews/Schiff/Modified Schiff/Inside construction, levels, reflection, point-to-line distance |
| `geometry.ts` | 565 | `Projection`, clipping (segment/ray/line), rendering primitives, hit-testing, info-line measurement, anchor moves |
| `interaction.ts` | 209 | Total state machine (`IDLE`→`DRAWING`→`SELECTED`→`EDITING`/`MOVING`), pointer-capture policy |
| `history.ts` | 78 | Bounded snapshot undo/redo (depth 50) |
| `persistence.ts` | 245 | Versioned, participant/game/symbol-namespaced browser storage with per-record validation |
| `catalog.ts` | 161 | Tool labels, categories, descriptions, search, glyph metadata |

### Store — `frontend/src/store/`

| File | Lines | Responsibility |
| --- | --- | --- |
| `drawingStore.ts` | 348 | Collections, drag bracketing, undo/redo, scope-correct debounced persistence |
| `drawingUiStore.ts` | 55 | Armed tool, selection, panel visibility (shared by both entry points) |

### Components — `frontend/src/components/chart/drawings/` (1 972 lines)

| File | Lines | Responsibility |
| --- | --- | --- |
| `DrawingLayer.tsx` | 706 | The SVG overlay: projection, painting, pointer events, viewport polling |
| `DrawingPanel.tsx` | 561 | Desktop sheet + mobile bottom sheet + inline card body; search, tabs, 3-column grid, style editor |
| `DrawingSurface.tsx` | 272 | Glue hook: toolbar + panel + overlay, keyboard shortcuts, confirm-clear, flush-on-hide |
| `DrawingToolbar.tsx` | 202 | Cursor/draw, active-tool indicator, undo/redo/delete/clear-all, visibility, lock, count |
| `useDrawings.ts` | 156 | Binds the store to `(participant, game, symbol)`; narrow market-store selectors |
| `DrawingsCard.tsx` | 67 | Docked panel for the terminal's right column (second entry point) |

### Tests — `frontend/src/__tests__/` (2 901 lines)

`drawing_geometry.test.ts` (52), `drawing_interaction.test.ts` (42),
`drawing_store_and_perf.test.ts` (25), `drawing_pointer_input.dom.test.tsx` (12),
`drawing_panel_responsive.dom.test.tsx` (17), `drawing_chart_integration.dom.test.tsx` (17),
plus `helpers/fakeChart.ts` (linear fake of the two axes).

**Total new code: 4 085 product lines, 2 901 test lines.**

## 3. Files modified

| File | Change | Risk |
| --- | --- | --- |
| `frontend/src/components/MarketLineChart.tsx` | +42/−2 net → toolbar slot, overlay + panel siblings, `chartHandle` state published from the init effect, visible-range preservation in the resize observer | The init effect's dependency array is unchanged (`[height]`). |
| `frontend/src/app/terminal/page.tsx` | +6 → mount `DrawingsCard` in the right column | Additive JSX only. |

No file in `backend/` was touched. No migration was added. No API endpoint changed.

### The two non-obvious edits in `MarketLineChart.tsx`

**(a) `chartHandle` state.** `chartRef` is a ref; setting it does not re-render, so an
overlay consuming it would mount with `null` and never learn the chart exists. The init
effect now calls `setChartHandle({ chart, series })` after creating them. This adds nothing
to the effect's dependency list — the effect still runs only on `[height]`.

**(b) Visible-range preservation.** `lockVisibleTimeRangeOnResize: true` keeps *bar
spacing*, so when the desktop panel takes 320 px the chart shows fewer bars and the candles
appear to slide. The resize observer now reads `getVisibleLogicalRange()` before
`applyOptions({ width })` and restores it after, marking the move with the existing
`applyingRangeRef` so the range-change handler does not read it as the participant panning
into history and flip the badge to `PAUSED`. Candles keep their positions; the zoom tightens
slightly. This is a behaviour change in a file the brief told me not to disturb, so it is
flagged here and covered by test: the panel-open path asserts `createChart` is not called
again and the instance is not removed.

The chart container itself is untouched: same ref, same `className`, same height. It is now
wrapped in one extra `<div>` that carries the panel's right padding. That wrapper changes
only *width*, which the observer already handled.

---

## 4. Tools implemented

All ten are functional — no placeholders. Anchor counts are enforced by the store, so a
half-placed drawing can never be committed.

| Tool | Anchors | Geometry |
| --- | --- | --- |
| Trend Line | 2 | Segment, clipped to its own anchors (`ClipMode: "segment"`) |
| Ray | 2 | From anchor 1, forward indefinitely (`"ray"`) |
| Extended Line | 2 | Both directions through both anchors (`"line"`) |
| Info Line | 2 | Segment plus live readout (see §6) |
| Horizontal Line | 1 | Full visible width at a price, with a price tag in the gutter |
| Vertical Line | 1 | Full height at a candle, labelled `REC n` |
| Pitchfork | 3 | Andrews' original — **parked from the picker, see §16** |
| Schiff Pitchfork | 3 | Price-shifted handle — **parked, see §16** |
| Modified Schiff | 3 | Price+time-shifted handle — **parked, see §16** |
| Inside Pitchfork | 3 | Different assembly (median through P3, mirrored tine) — **parked, see §16** |

Each stroke is painted twice: an opaque `#0B0F17` halo at `width + 3`, then the coloured
line. Without the halo a thin line is invisible against a wick.

---

## 5. Geometry algorithms

### 5.1 The four pitchforks

This is the part that had to be *correct*, so it is derived rather than transcribed. Points
are `{x: recordTime, y: price}`. `P1`, `P2`, `P3` are the three pivots in chronological
order; `M = midpoint(P2, P3)`.

| Variant | Handle origin `O` | Median | Tines |
| --- | --- | --- | --- |
| Original | `P1` | `O → M` | parallels through `P2` and `P3` |
| Schiff | `(P1.x, (P1.y + P2.y)/2)` | `O → M` | parallels through `P2` and `P3` |
| Modified Schiff | `midpoint(P1, P2)` | `O → M` | parallels through `P2` and `P3` |
| Inside | `midpoint(P1, P2)` | `O → P3` | parallel through `P2`, and its **mirror across the median** |

**Why the Inside fork is assembled differently.** It is the variant most often implemented
as a relabelled Schiff. Here the median runs to `P3` (not to `M`), one tine is the parallel
through `P2`, and the second tine is the reflection of the first across the median. Because
the median passes through `midpoint(P1, P2)` and tine 1 passes through `P2`, the reflected
line necessarily passes through `P1` — the two outer lines run through the first two pivots
and the median bisects them. That is the published "outer line from the midpoint of P1–P2
through P3, the other parallel from P2" construction, expressed symmetrically so it can be
tested to 1e-9 instead of eyeballed.

**Source of truth for the variants.** TradingView's own `Auto Pitchfork` documentation
(`tradingview.com/support/solutions/43000657911-auto-pitchfork/`) states these three
transformations explicitly. Some secondary sources describe Schiff and Modified Schiff the
other way round (Schiff as the 50/50 shift). I followed TradingView and said so in the
module doc comment, because that is the convention a participant arriving from a real
charting platform will expect.

**Invariant that proves correctness.** Both outer pivots are equidistant from the median
(at half the P2–P3 perpendicular separation), for all three variants of the original
family. This is asserted with `distancePointToLine` rather than with pixel coordinates, so
it holds at any zoom by construction.

**Degenerate input.** Two anchors at the same coordinates, or a vertical median, return a
fork flagged `degenerate` with zero-length extensions — never `NaN`. Dragging one anchor
onto another must not break the chart, and a test asserts no `NaN` appears in any direction
vector.

**Full code sketch** (`pitchfork.ts`):

```ts
pitchforkOrigin("original", p1, p2)       → { ...p1 }
pitchforkOrigin("schiff", p1, p2)         → { x: p1.x, y: (p1.y + p2.y) / 2 }
pitchforkOrigin("modifiedSchiff", p1, p2) → midpoint(p1, p2)
pitchforkOrigin("inside", p1, p2)         → midpoint(p1, p2)
```

and for the non-inside family:
`median = lineThrough(O, midpoint(P2,P3)); upper = parallelThrough(median, P2); lower = parallelThrough(median, P3)`.

### 5.2 Clipping

Liang–Barsky, with an explicit `ClipMode`:

- `"segment"` → t ∈ [0, 1] — **a trendline stops at its anchors**
- `"ray"` → t ∈ [0, ∞) — reaches forward only
- `"line"` → t ∈ (−∞, ∞) — both directions

This distinction is not cosmetic. The first implementation clipped everything as an
infinite line, and the test suite caught it immediately (a trendline's second point came
back at x = 4800 instead of 100). That bug would have shipped as "the trend line tool draws
rays", which is exactly the kind of defect that destroys trust in a drawing tool.

### 5.3 Hit-testing and dragging

- Anchors are hit in **pixel space** with a 7 px tolerance (10 px for the selected drawing),
  because the participant aims at what they can see.
- Bodies are hit with point-to-segment distance in pixel space.
- `pickDrawing` returns the **topmost** drawing (last painted wins), matching z-order.
- `moveAnchor` constrains single-anchor tools to their defining axis: dragging a horizontal
  line vertically changes only its price, and dragging a vertical line horizontally changes
  only its candle. Without that constraint, "drag to adjust" is technically possible but
  feels wrong.
- Whole-drawing moves are computed as `delta` from a **fixed base snapshot** taken at
  pointer-down, not by accumulating frame deltas. Accumulation drifts; a base delta cannot.

---

## 6. Info Line

`measureInfoLine(a, b, intervalSec = 10)` returns price delta, percentage change, candle
distance and direction. It is recomputed from the anchors on every paint, so it updates
live while an anchor is dragged — the label moves with the drag rather than appearing after
release.

Rendered as the delta and percentage (`+50.00 (+5.00%)`) in green or red, with the candle
count and direction beneath. Candle distance is a magnitude; direction is reported
separately, because "-12 candles, DOWN" reads as a double negative.

Guards: `null` for any non-finite coordinate, and `pctChange = 0` when the first price is
zero (no division by zero, no `Infinity` in a label).

---

## 7. Persistence

**Approach: participant-scoped, versioned browser storage.** Not a backend table, and
definitely not the market socket.

### Why local storage rather than a new table

1. Drawings are per-viewer UI state, not money and not market events. The product has no
   authenticated write path for that class of data; adding one means a table, a migration
   and an authorization surface for data with no financial meaning.
2. The brief forbids sending drawing updates over the market WebSocket, which is the one
   channel that must never be delayed.
3. Drawings arrive at drag rate. Persisting them through the network would be the only
   path by which a drawing could compete with the tick.

### Key and isolation

```
mtt.drawings.v1:{participantId}:{gameId}:{symbol}
```

The envelope also carries `version`, `participantId`, `gameId`, `symbol`, `savedAt` and the
array of drawings. On load, **the envelope's ids are re-verified against the requested
scope** and the record is dropped on mismatch. That is what makes it impossible for one
participant's drawings to appear on another's chart even if two accounts share a browser,
and a test copies a payload under the wrong key to prove the rejection works.

`participantId` is the opaque `game_participant_id` the terminal already holds. It is an
identifier, never a credential, and the test asserts the persisted string contains none of
`token`, `password`, `secret`, `authorization`, `bearer`.

### Robustness

- Per-record validation; **one malformed drawing is dropped, the rest survive** (tested by
  injecting two bad records beside a good one).
- Unknown schema version → discard, rather than guess at a migration.
- Corrupt JSON → empty collection, never a throw on every render.
- Write failure (quota, private mode) → returns `false`, sets `storageWarned`, and the
  toolbar shows `NOT SAVED`. **The in-memory drawing is kept**: an unsaved drawing is still
  a drawing.
- Bounded: 300 drawings per instrument, oldest trimmed on write. At the cap, new drawings
  are **refused** rather than accepted-and-silently-dropped, because a drawing that
  vanishes on reload looks like data loss.

### Scope-correct debouncing

Writes are debounced 400 ms and flushed on `visibilitychange` / `beforeunload`. The scope is
captured at **schedule** time, not at fire time. Without that, this sequence corrupts data:
draw on RELIANCE, switch to TCS inside the debounce window, and the pending write fires
while the store points at TCS — filing RELIANCE's anchors under TCS's key. `activate()` also
flushes the outgoing scope before re-binding, so a write in flight is never dropped. Both
behaviours have dedicated tests.

### Stated limitation

Drawings are **per browser, not per account**. They survive refresh, reconnect,
logout/login on the same device, symbol switches and game switches; they do not follow a
participant to a second device or another browser. This is the accepted cost of not opening
a write path for view state, and it is written into the panel's own copy as well as this
report.

---

## 8. Chart integration

```
<card>
  {toolbar}                                  ← header strip, never over the candles
  {instrument header}
  {status bar}
  <div class="relative" style=height>
      <div class="w-full md:pr-[320px] when panel open">
          <div ref={containerRef} />         ← Lightweight Charts, untouched
      </div>
      {overlay}                              ← absolute SVG, sibling of the canvas
      {panel}                                ← desktop sheet / mobile bottom sheet
  </div>
</card>
```

**Why an SVG overlay and not a custom series primitive.** Lightweight Charts 4.2.3 supports
custom primitives, but they are designed for series-attached drawing and would have meant
porting pitchfork geometry into the library's pane coordinate system. A synced SVG overlay
keeps all the maths in pure, unit-tested functions and keeps the library at its stock
version — no replacement, no fork, no new dependency.

**Future-index projection.** `logicalToCoordinate` accepts any integer without a bounds
check (`dist/lightweight-charts.development.mjs:6839`), so rays, extended lines and
pitchfork tines can be projected past the newest candle. This is why none of those tools
needs a custom primitive to extend into empty space.

**Repainting.** 4.2.3 exposes `subscribeVisibleTimeRangeChange` for the time axis but **no
subscription at all for the price scale** — dragging the price axis produces no event. The
overlay therefore keeps a rolling animation-frame check of a cheap geometry signature
(`width × height | x(index) , x(index+1) | y(referencePrice)`), and repaints only when that
string changes. Settled state costs three library calls per frame and zero React work;
during an axis drag it repaints at frame rate. Both `ResizeObserver` and `requestAnimationFrame`
have explicit fallbacks, so an embedded webview without them degrades instead of crashing
(this was found by a test, not by inspection).

**Pointer custody.** `shouldCapturePointer` decides, per state: while a tool is armed the
overlay owns clicks (`pointer-events: auto`, `cursor: crosshair`); in cursor mode it owns
nothing (`pointer-events: none`) so panning and zooming are untouched; in `SELECTED` it
captures only over a handle or the drawing body. The chart can never be left permanently
non-interactive, and a test asserts `pointerEvents` returns to `none` when the tool is
disarmed.

---

## 9. Interaction and keyboard

State machine (`interaction.ts`), total: an event that does not fit returns the same state.

- **Escape** does the whole job in one press: drops a half-placed drawing, disarms the tool,
  clears the selection, closes the panel. The first implementation closed only the topmost
  item, which left the chart in drawing mode with no visible reason — the test caught it.
- **Delete/Backspace** removes the selected drawing.
- **Ctrl/⌘+Z**, **Ctrl/⌘+Shift+Z**, **Ctrl/⌘+Y** undo/redo the drawing collection.
- Keyboard handling is skipped while an `<input>` has focus, so typing in search does not
  trigger shortcuts.
- Clicking empty space while drawing does **not** cancel the tool — a mis-click between two
  candles is not an instruction to stop.

Drags are bracketed (`beginEdit` / `previewAnchors` / `endEdit`): a 30-frame drag produces
**one** undo step, not thirty. A drag that changes nothing produces none.

---

## 10. Panel and responsiveness

- **Desktop**: 320 px right-hand sheet inside the chart card. The chart **yields** the width
  instead of being covered, so no candle is ever hidden behind the panel.
- **Mobile**: bottom sheet, `max-h-[70vh]`, rounded top, drag handle, same content.
- Both surfaces are always mounted while open (so the slide can play) and removed after the
  transition; the closing surface is `aria-hidden` and `pointer-events: none`.
- Search filters on name, description and synonyms ("schiff", "level", "measure").
- Category tabs (`ALL / LINES / PITCHFORKS`) scroll horizontally rather than wrapping.
- Tool grid is 3 columns with `min-h-[44px]` tiles — thumb-sized.
- Style editor appears only for a selection: 8 colours, 4 widths, 3 line styles, one undo
  step per control.
- A **second entry point** (`DrawingsCard`, docked in the terminal's right column) shares
  the same `drawingUiStore`, because six-of-twelve columns on a phone is a narrow strip for
  a touch target. Arming a tool from either place arms the tool the chart uses; a test
  drives the chart from the docked card end to end.

---

## 11. Tests added, and results actually observed

All commands run in `frontend/`.

| Suite | Tests | Status |
| --- | --- | --- |
| `drawing_geometry.test.ts` | 52 | pass |
| `drawing_interaction.test.ts` | 42 | pass |
| `drawing_store_and_perf.test.ts` | 25 | pass |
| `drawing_pointer_input.dom.test.tsx` | 12 | pass |
| `drawing_panel_responsive.dom.test.tsx` | 17 | pass |
| `drawing_chart_integration.dom.test.tsx` | 17 | pass |
| **New drawing total** | **165** | **pass** |
| Existing frontend suites (11 files) | 143 | pass |
| **Full frontend suite** | **308 passed / 17 files / 13.88 s** | **pass** |

```
$ npx tsc --noEmit          → clean (no output)
$ npx vitest run            → Test Files 17 passed (17) | Tests 308 passed (308)
$ npx next build            → ✓ Compiled successfully in 4.7s
                              ✓ Generating static pages (7/7)
                              /terminal  101 kB, First Load JS 215 kB
```

Backend, unchanged and re-run to prove no regression:

```
$ cd backend && rm -rf /tmp/mtt_pg_pytest_*
$ USE_EMBEDDED_POSTGRES=true AUTO_SEED_DEMO=false USE_FAKE_REDIS_FALLBACK=true \
  /tmp/venv/bin/python -m pytest -q
→ 280 passed, 4 warnings in 172.25 s (0:02:52)
```

Exactly the pre-existing baseline of 280. No backend file was modified.

### What the tests actually cover

**Geometry (52).** All ten tools. Pitchfork handle origins for all four variants; median
through `M` for the original family and through `P3` for inside; tines through `P2`/`P3`
(or `P2`/`P1` for inside); the equidistance invariant; slopes checked against hand-computed
values (`80/150`, `30/150`, `30/100`); inside explicitly *not* equal to Schiff or Modified
Schiff; degenerate anchors producing no `NaN`; quartile levels; reflection; channel width;
clipping in all three modes; ray vs trendline vs extended line extents; market-coordinate
stability under a 2× zoom; no painting when the chart has no data (no `NaN` paths); move
constraints per tool; info-line arithmetic including the zero-price guard; hit-testing and
topmost-pick; translation immutability; and the record-epoch ↔ bar-index mapping against
`candleRecordLabel`.

**Interaction (42).** Tool arming, anchor collection for 1/2/3-anchor tools, completion,
Escape (both stages), stray clicks, selection, anchor grab/drag/release, whole-drawing move,
delete, tool switching, cursor mode, pointer-capture policy, instruction copy, undo/redo
including branch dropping and depth bounding, persistence round-trip, participant/game/
symbol isolation, rejection of a mis-filed payload, corrupt JSON, unknown version, per-record
salvage, style validation, the 300 cap, failed writes, unavailable storage, and the absence
of credential-shaped strings.

**Store and performance (25).** Catalogue completeness (every tool described, no orphans),
synonym search, creation stamping, anchor-count refusal, cap refusal, single-anchor moves,
lock enforcement, delete + undo restoring the *exact* object, clear-all as one step,
restyling without touching anchors, visibility toggling, **one undo step per 30-frame drag**,
no step for a no-op drag, scope replacement, the mis-filed-write race, storage failure
handling, inertness without a scope, subscriber purity (one notification per action, none
for a no-op), and the bounded-payload assertions (see §12).

**Pointer input (12).** Placement at hand-checkable coordinates (`x=500` → bar 5 →
`EPOCH+50`; `y=192` → price 1400), one-anchor tools, three-anchor pitchforks, right-click
ignored, capture on/off, halo + line paths, hidden drawings painting nothing, handles only
when selected, price labels, and pointer-type independence.

**Panel (17).** Both surfaces present with the correct breakpoint classes, `role="dialog"`
with a name, transform-based open/close with `aria-hidden` while closing, all ten tools as
buttons with `min-h-[44px]` and descriptions, 3-column grid, armed-tool marking, pick
emission, horizontally scrolling tabs, search filtering and empty state, the object list
with per-row hide/delete, and one patch per style control.

**Integration (17).** `createChart` called exactly once; not re-created by panel
open/close, tool arming, placement, undo/redo or delete; panel width reserved rather than
overlaid; provisional candle still updating while drawing; completed candles retained;
**market store reference-identical after a drawing**; anchors unchanged across zoom and
resize; per-symbol isolation and restoration on switch back; pointer custody in each mode;
Escape; the shared-tool contract between the docked card and the chart; and restoration
after a simulated remount (draw → flush → unmount → mount → drawing present).

---

## 12. Performance observations

Measured on this sandbox (Node 20, single core, `vitest` in-band). **These are
observations, not guarantees** — a CI runner will differ, which is why the committed tests
assert bounded *work*, not wall-clock.

| Operation | 100 drawings | Per frame |
| --- | --- | --- |
| Project + build primitives (mixed tools) | 0.443 ms | — |
| Same, with one drawing selected (handles) | 0.170 ms | — |
| Pitchfork construction alone | 0.0002 ms each | — |
| Hit-test all 100 drawings (pointer move) | 9.5 ms | — |

Primitives produced for 100 mixed drawings: 350.

Reading these honestly:

- **Painting is cheap.** 0.44 ms per full repaint of a hundred drawings is well inside a
  16.7 ms frame. There is no need to cache projections.
- **Hit-testing at 100 is the weak point at 9.5 ms.** It re-projects every drawing to test
  it. Still inside a frame, but it is the number that would grow first. A spatial index is
  the obvious next step if the cap ever rises; at 300 drawings it would be ~28 ms, which is
  visible. **Not done.** Documented as a limitation.
- The settled-state animation-frame poll is three library calls and a string compare per
  frame, with no React work and no allocation of primitives unless the signature changed.

Structural guarantees that replace timing claims:

- **No full-tree re-render.** Candle updates write `terminalStore`, which the drawing
  components do not subscribe to. `useDrawings` selects only `activeGameId`,
  `selectedSymbol` and `participantId`, which change on navigation, not on ticks.
- **Memoized projections.** `renderDrawing` runs only from the paint effect, whose inputs are
  the drawings array, the selection and the pointer.
- **Bounded memory.** Undo depth 50, 300 drawings per instrument, persisted payload capped.
- **Cleanup.** The rAF loop, `ResizeObserver`, `window` keydown, `visibilitychange`,
  `beforeunload` and pointer capture are all released in effect cleanups.
- **Persistence never blocks the tick.** Writes are debounced, per-scope, and on a store the
  market engine does not touch.

Bounded payload, asserted: 300 mixed drawings (a mix including pitchforks) serialise to
under 250 kB and re-parse intact; 50 load/save cycles change the stored size by < 30 bytes
(the `savedAt` timestamp only).

---

## 13. Regression protection

Untouched, and verified rather than assumed:

| Area | Status |
| --- | --- |
| CSV replay / exact source OHLC | `test_csv_tape_is_price_source.py` — pass |
| Authoritative clock | `test_market_clock_sync.py` — pass |
| 1 s updates, 10 s candles, formation | `test_market_gates_and_formation.py` — pass (in the 280) |
| Sequence handling, snapshot reconciliation | `test_market_clock_sync.py` reconnection case — pass |
| Market/limit orders, long/short, square-off | `test_exchange_core.py`, `test_square_off*.py` — pass |
| Order book, order/trade history, portfolio | frontend `order_*` suites — pass |
| Keyboard order entry | `keyboard_shortcuts.dom.test.ts`, `keyboard_overlay.dom.test.ts` — pass |
| Admin controls | `test_admin_bootstrap.py` — pass |
| No news/scenario surface reintroduced | `no_news_or_scenario_surface.test.ts` — pass (scans the new files too) |

**No financial calculation, order path or settlement code was modified.** The backend diff
is empty.

Live smoke check (production build, embedded Postgres, seeded demo): backend `/health/live`
→ 200; `next build` output served `/terminal` → 200; the drawing bundle is present in
`app/terminal/page-*.js`. The sandbox has **no browser**, so no screenshot-based or
real-pointer verification was performed — see §14.

---

## 14. Known limitations and unfinished functionality

Stated plainly, because the brief asks for it and because a feature that is only "UI-complete"
is not complete.

1. **No real-browser verification.** The sandbox has no browser and no Playwright. Every DOM
   assertion uses jsdom with synthetic `MouseEvent`s. That proves lifecycle, state and
   coordinate arithmetic; it does **not** prove that pixels land where a human sees them, that
   the CSS breakpoints behave at a real viewport width, or that touch gestures feel right on
   a device. On a real device, treat Phase-1 verification as outstanding.
2. **Hit-testing is O(drawings)**, ~9.5 ms at 100 and ~28 ms at the 300 cap. Inside a frame at
   the cap, but the first thing that would need a spatial index.
3. **Persistence is per browser, not per account** (§7). No cross-device sync, no server copy,
   no export/import. If a participant clears site data, the drawings are gone — deliberately:
   that is what the data is.
4. **No touch pinch-vs-draw disambiguation beyond mode switching.** A pinch while a tool is
   armed will place anchors rather than zoom. The cursor button is the escape hatch; a
   long-press-to-zoom gesture was not implemented.
5. **Pitchfork variants follow TradingView's convention, not the other published one.** Some
   sources swap Schiff and Modified Schiff. Documented in the module; if the product's readers
   expect the other convention the tool labels would need to swap.
6. **No alert/notification on line touch.** A drawing is a drawing; crossing alerts were not in
   scope and are not stubbed.
7. **No drawing-level text annotations, Fibonacci retracements, channels or position tools.**
   Out of the specified ten.
8. **`market_price_history` reader is untouched.** `GET /api/v1/games/{id}/stocks/{symbol}/candles`
   still serves it for any `interval_sec ≠ 10`; this work made no backend change at all.
9. **`candleMeta.updateSec = 2`** in the terminal store remains mislabelled against the real
   1 s cadence, as noted in the previous completion report. Not touched by this task.
10. **Undo is per instrument and in-memory only.** Switching instruments and back keeps the
    drawings but not the undo stack. Deleting a drawing, switching away and back cannot be
    undone — the deletion itself is persisted immediately, as required.

---

## 15. Summary

Ten tools, all working, anchored in market coordinates, with four genuinely different
pitchfork constructions derived from their definitions and pinned by 1e-9 assertions.

The drawing engine is a separate store with no import path to the market socket, and the
chart-creation effect was not touched: `createChart` runs once and stays running while the
panel opens, tools arm, anchors drag and drawings are deleted. A drawing edit cannot reset
the clock, restart a candle or re-open the stream, because it cannot reach any of them.

308 frontend tests pass (165 new), `tsc` is clean, `next build` is clean, and the backend
still passes its 280 with an empty diff.

The honest gaps are the four at the top of §14: no real browser was used, hit-testing is
linear, persistence does not follow the account, and pinch-while-armed is not disambiguated.

---

## 16. Follow-up: three product changes (temporary pass)

Three changes were requested after the main implementation. Two are behaviour fixes; one is
a deliberate, reversible feature disable.

### 16.1 Pitchforks disconnected from the view (temporary)

The four pitchfork tools are hidden from every picker. **No pitchfork logic was removed or
altered.** The switch is one constant:

```ts
// src/lib/drawings/catalog.ts
export const PITCHFORKS_ENABLED = false;
```

Everything else still works:
- `pitchfork.ts` still builds all four constructions, and all 52 geometry assertions still run.
- `DrawingLayer` still *renders* pitchfork drawings; a stored one still loads and still paints.
- `TOOL_CATALOG` still describes all four, so re-enabling needs no new copy.

The filter has exactly two effect sites, both of which are gates rather than deletions:
1. `visibleCatalog()` in `catalog.ts` — read by the panel, the search and the category tabs.
   An empty category produces no tab, so there is no blank "PITCHFORKS" header.
2. `arm()` in `drawingUiStore.ts` — refuses to arm a parked tool, so a stale value restored
   from a previous session, a keyboard shortcut or any other caller cannot bypass the switch.

Re-enabling is flipping `PITCHFORKS_ENABLED` to `true`. Covered by five tests in
`drawing_store_and_perf.test.ts` ("parked pitchforks"): hidden from the picker and from
search, no empty tab, all four still described, and the geometry still builds and renders.

The affected tests were updated to use live tools — the assertions about *engine* behaviour
(three-anchor placement, restoration across a remount, escaping a half-placed drawing) did
not change, only which tool they drive.

### 16.2 The chart no longer moves when a candle forms

This was a real bug and the more consequential of the three.

**Cause.** On every appended candle the data effect rebuilt the visible range from the data
length:

```ts
// before
if (appendedBars) applyViewport(viewportActionFor(state, "DATA_APPENDED", ctx, width))
// which produced: liveRange(ctx, min(90, …)) = { dataLength - 1 + 4 - 90 … dataLength - 1 + 4 }
```

Reconstructing a range from the *end* of the data is inherently a jump. It re-anchored the
picture to the newest bar **and** it reset the range to a constant 90 bars, which
`setVisibleLogicalRange` turns into a bar-spacing change. So each candle: a jump right, and a
zoom reset to the default.

**Fix.** The range is now remembered as an *absolute* logical range and the two intents are
expressed with different arithmetic:

- **Staying put** — re-apply the remembered range. But this is never needed on a tick, because
  with `shiftVisibleRangeOnNewBar: false` the library compensates the right offset as bars are
  appended, so an absolute range keeps the same bars under the same pixels on its own.
- **Following the tape** — `advanceForAppendedBars(range, n)` slides the window by exactly `n`
  bars. The width is carried through untouched, so **the zoom survives every candle**. It only
  happens when the participant is at the right edge.
- **A forming candle reaching the edge** — `rightOffset` is reserved at ~60% of the visible
  width after a fit. `applyOptions({ rightOffset })` changes the empty space to the right of
  the data; it writes no range, so it cannot displace a candle. The target is computed from the
  chart's configured default, never from the current value, so it is idempotent and adapts per
  window (switching to `LAST 6` reverts to the small gutter by itself).

**Removed:** the `LIVE`/`PAUSED` state machine, the "Return to live" button, the badge, the
`PAUSED` banner, and the `PINNED_DRIFT` correction that re-applied a range after a resize.
They existed to describe and undo a movement that no longer happens. `reduceViewport` is now a
listener that records the participant's position and decides whether an append slides the
window — it never returns anything that moves the chart.

The only time the chart places itself is a **fresh series** (symbol change or window change),
which is a deliberate "new instrument" fit and happens once.

**Tests.** `chart_viewport.test.ts` was rewritten around the new contract (20 tests): 200
appended candles keep a constant width; 500 candles against a panned viewport produce zero
range writes; a 30-bar zoom survives 1000 candles; a burst append does not jump the zoom; one
fit and then only slides. At the component level, `drawing_chart_integration.dom.test.tsx`
drives 20 real candle ticks and asserts every range write kept the participant's width and that
none re-fitted to 90 bars.

One honest note about the component-level test: under jsdom the component's
`applyingRangeRef` is cleared on a macrotask while React flushes microtasks, so a simulated pan
can be recorded as "still following". The test therefore asserts the property that matters —
no write re-fits the window or returns it to the live edge, and the zoom is preserved — while
the exhaustive "zero writes while paused" assertion lives in the pure model test where React's
scheduling is not involved. This is written into the test's comments rather than papered over.

### 16.3 The simulated price overlay is off the chart

The `LIVE` (simulated price) and `LTP` (last traded price) price lines are no longer created.
They drew two horizontal lines across the price action plus two axis labels that crowded the
price scale.

- Removed: both `createPriceLine` blocks from the data effect.
- Kept: a defensive `removePriceLine` for each ref, so a line created by a stale closure cannot
  survive.
- Unchanged: `stock.live_price` and `stock.last_traded_price` still arrive on every tick, and
  the header still shows them as labelled numbers (`Live price` and `LTP`). Nothing was removed
  from the market engine, the order path or the WebSocket.
- Also removed: the LIVE/PAUSED badge I had put in the header, because it duplicated the
  labelled "Live price" and "LTP" readouts two columns to its left.

Tests: the chart mock counts `createPriceLine` and `removePriceLine`; both must be 0 with a
live price **and** a trade on the tape. A second test asserts the numbers are still present in
the header, so "off the chart" did not become "gone from the product".

### 16.4 Verification for this pass

```
npx tsc --noEmit   clean
npx vitest run     326 passed / 17 files   (was 308; +18, and the viewport suite rewritten)
npx next build     ✓ Compiled successfully in 4.9s, 7/7 static pages
backend pytest     8 passed (market clock + CSV tape), deps reinstalled from pyproject
production bundle  createPriceLine: 0 occurrences; removePriceLine: 2
```

The built bundle containing **no** `createPriceLine` call is the end-to-end confirmation that
the price lines are gone, independent of the unit tests.

**Not verified:** a real browser. The sandbox has none, so "the chart does not move" is proven
by range arithmetic and by the writes the component performs — not by watching pixels. The
`node_modules` tree and the backend venv were both absent at the start of this pass (they are
not persisted) and were reinstalled from `package.json` and `pyproject.toml`.
