# Mobile chart navigation: horizontal history on every chart surface

**Task 7 — final mobile chart navigation repair.**
Branch `arena/acf763d9-news-trading-game`. Preceded by `docs/MOBILE_SCROLLING.md` (task 6), whose
vertical-scroll and sheet fixes are preserved untouched.

**Reported defect:** a mobile participant could not navigate historical candles — neither on the
main price chart nor on the lower record charts.

Two independent causes, plus one architecture check that came back clean.

---

## 1. Why horizontal navigation failed on the main price chart

**Confirmed, and it was not the library.**

The cause is that the drawing overlay was a full-surface pointer target sitting *above* the
library's canvas. The mechanism, precisely:

1. `MarketLineChart` renders the canvas host and then `{drawingSurface.overlay}` inside the same
   `position: relative` box — so the overlay is a **sibling above** the chart, not an ancestor.
2. The library binds its gesture listeners to **its own top canvas element**, not to the container
   the project passes in:
   ```js
   this._private__mouseEventHandler = new MouseEventHandler(
     this._private__topCanvasBinding.canvasElement, handler, { … });
   ```
   (`lightweight-charts` 4.2.3 dist, line 9910 / 10390 — `touchstart`, `touchmove`, `mousedown`.)
3. A pointer event is delivered to **the topmost element under the finger**. It does not sink to a
   sibling.
4. The overlay's `<svg>` was `pointer-events: auto` over the whole chart. So a press anywhere over
   the candles targeted the **SVG**, and the canvas the library was listening on never received it.

Why this went unnoticed, and why it looked touch-specific: the overlay calls `stopPropagation()`
only when it *acts* (it selects a drawing, places an anchor, or is mid-drag) and returns
immediately on a miss. For the **mouse** that was enough — the canvas's `mousedown` is bound *below*
the overlay, and a mouse event that bubbles up through the overlay still reaches it in the
ancestor chain. **Touch is not so forgiving.** The horizontal pan is driven from `touchstart` on
the canvas element, and a touch whose target is the SVG never reaches the canvas at all. So
desktop panning worked and phone panning did not, from the very same overlay.

The old comment in `DrawingLayer` claimed the empty SVG "does not swallow clicks aimed at a
candle". It does, and it must — that comment described the intent, not the DOM's behaviour.

## 2. Why horizontal navigation failed on the lower record charts

**Confirmed, and it was a one-word mismatch.** `BASE_OPTIONS` in `useIndicatorCharts.ts`:

```ts
handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: false, vertTouchDrag: false }
```

while the price chart above it had `horzTouchDrag: true`. The two surfaces are synchronised in
both directions, so the panes were **not** frozen in what they displayed — they were simply unable
to *originate* a pan. A participant dragging on Volume/RSI/ADX/DMI/ATR got nothing, which on a
phone is indistinguishable from frozen.

Fixed to `horzTouchDrag: true`, `vertTouchDrag: false` — the same policy as the price chart, and
the same policy `MOBILE_CHART_TOUCH_ACTION` (`pan-y pinch-zoom`) already declared at the CSS level
for the same elements. The option and the CSS now agree: horizontal is the chart's, vertical is the
page's.

## 3. Was the overlay intercepting gestures?

**Yes — on every surface above the candles, which is the whole chart.** Fixed by changing *what is
a pointer target*, not by forwarding events.

**The rule:**

| State | SVG surface | Shape group | Consequence |
| --- | --- | --- | --- |
| Cursor mode, nothing drawn | `pointer-events: none` | `auto`, but empty | every press reaches the canvas natively |
| Cursor mode, drawings present | `pointer-events: none` | `auto` | a press on a drawing targets it; a press on empty chart reaches the canvas |
| A drag is in flight | `auto` | — | the drag keeps its pointer |
| Tool armed / drawing mode | `auto` | `none` | every press is an anchor, including empty space; `touch-action: none` holds the page still |

The SVG is the element under the finger, so `pointer-events` is set on the **SVG**, not only on the
group: an SVG with `pointer-events: none` is not a target for anything, and clicks fall through to
the canvas. When it is `auto`, the group's children are the only painted geometry, so *they* decide,
which keeps drawings clickable.

**Why not decide per gesture.** I first built the alternative — a capture-phase `pointerdown` on the
host that inspected the point and flipped `pointer-events` so the press would re-target — and
discarded it: **the browser resolves an event's target *before* dispatch**, so a change made inside
a `pointerdown` handler applies to the *next* event. The pan it was supposed to rescue would be
lost. There is no race in the declarative version because the browser performs the hit test itself,
once, per event.

**Nothing was forwarded or synthesised.** No `dispatchEvent`, no synthetic `TouchEvent`, no
`preventDefault`, no `stopPropagation` added — a test asserts the absence of all of them. Panning
works because the overlay *declines* to be a target, which is the one thing that cannot go wrong.

## 4. Files changed

| File | Change | Why |
| --- | --- | --- |
| `components/chart/drawings/DrawingLayer.tsx` | cursor mode: SVG surface `pointer-events: none`, shape group `auto`; armed mode: surface `auto`, group `none`; hidden drawings no longer painted; `data-pointer-events` / `data-target-shapes` for observability; the two earlier contract attempts recorded as history | §1 and §3 |
| `components/chart/indicators/useIndicatorCharts.ts` | `horzTouchDrag: true` in `BASE_OPTIONS` | §2. One word; the sync architecture, `syncingRef`, fan-out and cleanup are untouched |
| `__tests__/mobile_chart_touch_scroll.dom.test.tsx` | +13 tests: gesture ownership, navigation policy, viewport no-snap-back | §6 |
| `__tests__/mobile_pane_viewport_sync.dom.test.tsx` | **new**, 7 tests: the pane → price → siblings chain driven end to end | §6 |
| `__tests__/drawing_pointer_input.dom.test.tsx`, `drawing_selection_editing.dom.test.tsx`, `drawing_chart_integration.dom.test.tsx` | 5 assertions updated (see §4a) | the recorded contract changed |

**No production file outside those two was touched.** Indicator calculations, the indicator state
model, Volume Profile, crosshair sync, resize handling, drawing geometry, the order ticket, the
mobile sheet and the backend are unchanged.

### 4a. The five updated tests, and why this is not weakening anything

The previous task's suites pinned `svg.style.pointerEvents === "auto"` in cursor mode, with a
comment recording a *real* past regression: at one point the overlay was `none`, so no click could
ever reach a drawing and selection was impossible.

The property those tests exist to protect is **"a drawing can be clicked"**, not **"the surface
accepts every press"**. Those differ, and the difference *is* this defect. Each was updated to assert
the real property — and in three cases made **stronger**:

- `drawing_pointer_input` — now asserts the surface is `none`, the **shape group is `auto`**, and
  seeds an actual drawing so the shapes exist. The behavioural proof ("selects a drawing on a real
  click without a hover happening first") was already there and still passes untouched.
- `drawing_selection_editing` — now asserts reachability lives on the shapes, plus a new assertion
  that with no drawings the shape group paints **nothing** (`path, circle, rect, text` count `0`),
  which is what makes `auto` on an empty group harmless.
- `drawing_chart_integration` — now asserts the full cycle: cursor `none` → armed `auto` → disarmed
  `none`, i.e. navigation is restored *immediately* on disarm.

No test was deleted. No assertion was relaxed; each was redirected to the property it was really
about.

## 5. Final touch and scroll configuration, per surface

| Surface | Element | `touch-action` | `pointer-events` | `handleScroll` |
| --- | --- | --- | --- | --- |
| Price candles | `div[data-testid=chart-canvas-host]` (mobile) | `pan-y pinch-zoom` | `auto` | `horzTouchDrag:true`, `vertTouchDrag:false`, `mouseWheel:true`, `pressedMouseMove:true`, `kineticScroll:{mouse:false,touch:true}` |
| Lower panes (Volume/RSI/ADX/DMI/ATR) | `div[data-testid=indicator-pane-*]` | `pan-y pinch-zoom` | `auto` | `horzTouchDrag:true`, `vertTouchDrag:false`, `mouseWheel:true`, `pressedMouseMove:true` |
| Drawing overlay, cursor | `svg` / shape group | `pan-y pinch-zoom` | svg `none`, shapes `auto` | — (declines, so the canvas receives) |
| Drawing overlay, armed | `svg` | `none` | svg `auto`, shapes `none` | — |
| Desktop, all of the above | — | `auto` (undeclared) | unchanged | library defaults; `MobileLineChart height={355}` passes no mobile prop |

`pinch-zoom` is retained and mandatory: the library's zoom is its own non-passive `touchmove`
handler, so plain `pan-y` would silently break it (see `lib/chartTouch.ts`).

## 6. Viewport synchronisation test results

`src/__tests__/mobile_pane_viewport_sync.dom.test.tsx` (new, 7 tests) drives the real chain with a
fake that dispatches range events **synchronously to every subscriber**, exactly as the library
does — the property that makes an unguarded two-way binding recurse.

- pane pan → **price chart receives the range** ✔
- pane pan → **sibling panes receive the same range** (RSI + ATR, both checked) ✔
- **no echo**: one gesture produces ≤2 writes per chart. An unguarded loop would recurse to the
  stack limit, so the bound is meaningful rather than cosmetic ✔
- **both directions**: back through history, then forward again ✔
- **price → panes** also propagates (the other direction) ✔
- each pane is **constructed** with `horzTouchDrag:true`, `vertTouchDrag:false`,
  `pressedMouseMove:true` — read from the recorded `createChart` initialiser, not from source ✔
- price chart and panes agree on the policy ✔

**The tests were proved able to fail.** Reintroducing `horzTouchDrag: false` fails 2 tests;
reverting the overlay to surface-wide `auto` fails 3. Both were reverted immediately.

**Full gate:** `tsc --noEmit` clean · `next build` clean · **1037/1037 tests in 52 files pass**
(1030 before this task). No linter exists in this repository (no script, no config, no binary —
pre-existing, checked against `9747fc3`), so `npm run lint` cannot be run.

## 7. Real-browser test results

**NOT PERFORMED. No browser is available in this environment.** Verified again for this task:
`node_modules` has no Playwright or Puppeteer, `~/.cache/ms-playwright` does not exist, and there is
no `chromium`, `chromium-browser`, `google-chrome` or `firefox` on `PATH`. Earlier attempts to
obtain one (npm, pip, direct CDN fetches) all failed because non-registry egress is blocked.

**Therefore tests A–E from the brief are NOT marked as passed.** Concretely, none of the following
was performed:

- **A** (main chart: drag right-to-left, confirm the range changes, opposite direction, no snap-back)
- **B** (Volume + RSI + ATR: drag each pane, confirm all charts receive the range)
- **C** (overlay: pan in cursor mode, select, move, place, disarm, navigate again)
- **D** (vertical swipe over chart and over a pane scrolls the page)
- **E** (two-finger pinch in/out on the chart and on a pane, all charts stay synchronised)

No viewport was exercised in a browser — 360×800, 390×844 and 430×932 were **not** opened in one.

What *is* established, and why it is not nothing: the browser's own gesture arbitration is the thing
under test, and its inputs are now verified — `pointer-events` on the exact element under the finger
(the bug), `touch-action` on the same element, and the library's `handleScroll` per surface. The
hidden-forwarding approach was rejected precisely because it could not be verified without a browser;
the chosen architecture depends only on the event target, which is deterministic and specified.

## 8. Desktop behaviour intact

- No global CSS, no breakpoint, no `touch-action` on desktop (the props are absent there, so
  the values resolve to `auto`).
- `MarketLineChart height={355}` on the desktop page passes no mobile prop: the mobile
  `handleScroll` block is not spread at all, so the library defaults apply.
- The lower-pane change only *enables* a finger drag; `pressedMouseMove: true` was already on, so
  mouse panning, wheel, trackpad and pinch on desktop are untouched.
- On desktop the overlay now declines presses on empty chart in cursor mode. That is the behaviour
  the mouse already experienced in practice (the canvas's `mousedown` was reached by bubbling, and
  a press on empty chart did nothing in the overlay anyway — its handler returned immediately on a
  miss). Deselect-on-empty-click still works through the shape group and the existing hit test.
- Existing desktop suites (desktop floor, desktop scroll lock, chart switch lifecycle, indicator
  charts, drawing suites) all pass unchanged.

## 9. Remaining limitations

1. **No real-browser or real-device verification** (§7). The fix is unverified at the level the
   defect lives at. **One manual pass on iOS Safari and Android Chrome is still required** before
   this is called done, even now that all tests pass.
2. **`pointer-events: none` on the SVG surface in cursor mode** relies on the browser hit-testing
   through to the canvas beneath, which is standard and is exactly what the property is for — but
   it is a behavioural claim that only a browser can confirm on-device.
3. **jsdom cannot perform touch gestures.** The sync tests drive the *library's* range API directly
   (`setVisibleLogicalRange`), which is the same entry point a real pan uses, but it is not a
   gesture. Pinch is verified only as wiring.
4. **The shape group uses `clip-path: inset(0)`** so a drawing scrolled out of the visible range is
   not grabbable outside the plot. CSS `clip-path` clips painting, not hit testing, hence the
   explicit property; Safari's handling of `clip-path` + `pointer-events` on SVG groups is one of the
   things a device pass should confirm.
5. **Landscape phones and very short viewports** were not measured.
6. **Drawing ids are not yet attached to the DOM shapes.** `paint` records `drawingId` on each
   primitive so a shape could be identified later, but it is not currently rendered as a
   `data-drawing-id`. It is available for a future hover/preview feature; nothing depends on it
   today, and adding it would be new surface area without a requirement.
