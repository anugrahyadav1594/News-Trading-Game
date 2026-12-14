# Mobile scrolling: the Indicators sheet and the chart panes

**Task 6 — critical mobile scrolling repair.**
Branch `arena/acf763d9-news-trading-game`. Preceded by `docs/DESKTOP_SCROLL_LOCK.md` (task 5),
whose lock is reused here unchanged.

Two defects were reported:

1. the **Indicators sheet** on a phone did not scroll its catalogue;
2. the **page** would not scroll when the swipe began over the candles or over a lower
   indicator pane.

They have different causes. Neither was a missing `overflow-y-auto`.

---

## 1. Root cause — the Indicators sheet

`MobileTradeView` rendered:

```tsx
<MobileSheet … bodyClassName="px-1 pt-1 pb-2 overflow-x-hidden" testId="mobile-indicators-sheet">
  <div className="h-[72dvh] flex flex-col" data-testid="mobile-indicators-sheet-body">
    <IndicatorsPanel variant="sheet" />
  </div>
</MobileSheet>
```

`MobileSheet`'s body is already the intended scroll owner — it is
`flex-1 min-h-0 overflow-y-auto overscroll-contain …`, capped by the sheet at `92dvh`. The
wrapper defeated it in two independent ways:

- **`h-[72dvh]` is a fixed height.** The body's content could never exceed the body's own
  visible height, so the body's `overflow-y: auto` was *present and inert*. There was no scroll
  range to create — not a missing class, an impossible geometry.
- **`overflow-hidden` on the panel clipped the catalogue.** As a flex item the panel's automatic
  minimum size is `0` (CSS Flexbox §4.5), so inside that fixed-height column it *shrank* to the
  `72dvh` box and cut the catalogue off. The bottom categories were not merely unscrollable,
  they were not painted.

That distinction is why the bug looked like "the list is truncated" rather than "the list won't
scroll", and why adding `overflow-y-auto` anywhere would not have helped.

Diagnosed by mounting the real `MobileSheet` + `IndicatorsPanel` at 390 px and printing the
computed class chain of every ancestor (temporary probes, since removed).

## 2. Root cause — the chart and the page

Every element a finger can land on over the chart resolved `touch-action` to `auto`, because the
value was **declared nowhere in `src/`** (verified: zero occurrences). That gave the gesture to
the chart, not the page. Two separate mechanisms were needed:

- **The drawing overlay.** `DrawingLayer`'s `<svg>` declares `pointerEvents: "auto"` — it must,
  or a drawing could never be clicked — and it covers the whole chart. With no `touch-action`, a
  drag that started there was consumed by the overlay's pointer handlers.
- **The library's cancel logic.** `handleScroll.vertTouchDrag: false` looks like the fix but is
  not sufficient, and this was checked in the vendored source rather than assumed: the library
  classifies a touch drag with `isVertDrag = yOffset >= xOffset * 0.5`, i.e. it **halves the
  horizontal offset** (`correctedXOffset = xOffset * 0.5`). A diagonal gesture is therefore
  classified *horizontal*, falls through to `processTouchEvent`, and `preventDefault()`s the
  `touchmove` — cancelling the page scroll even though vertical dragging is "disabled". Only an
  explicit CSS `touch-action` takes that decision away from JavaScript.

## 3. Files changed, and why

| File | Change | Why |
| --- | --- | --- |
| `components/mobile/MobileTradeView.tsx` | deleted the `h-[72dvh] flex flex-col` wrapper; the panel is rendered directly in the sheet body | The root cause in §1. The sheet body becomes the single vertical scroll owner; `92dvh` + `flex-1 min-h-0` already give a deterministic height (header visible, body gets the remainder, safe area honoured). |
| `components/chart/indicators/IndicatorsPanel.tsx` | `overflow-hidden` only when `!dense` (desktop); `data-variant`; catalogue `data-scroll-owner` | Removes the clipping that cut the catalogue off *in the sheet only*. Desktop keeps the clipping card and its `max-h-[280px] overflow-y-auto` box, unchanged. |
| `lib/chartTouch.ts` (new) | `MOBILE_CHART_TOUCH_ACTION = "pan-y pinch-zoom"` | One definition for four surfaces, so they cannot drift. It also documents why the obvious `pan-y` is wrong (see below). |
| `components/MarketLineChart.tsx` | applies the value to the canvas host (`data-testid="chart-canvas-host"`, added) and to each lower pane; threads `mobileTouchScroll` into `useDrawingSurface` | The elements under the finger over the candles and over RSI/ADX/DMI/ATR. Each pane is its own chart instance, so each needs it. |
| `components/chart/drawings/DrawingSurface.tsx` | `mobileTouchScroll` threaded through props and `useDrawingSurface` | Pure plumbing to `DrawingLayer`; no behaviour of its own. |
| `components/chart/drawings/DrawingLayer.tsx` | `mobileTouchScroll?: boolean`; `touchAction` on the host **and** the `<svg>`; `data-touch-action`; `"none"` in DRAWING mode | The overlay is the element that was swallowing the gesture. Applied to the `<svg>` as well as the host because the SVG is what is actually under the finger. |

Nothing else changed. The indicator engine, the indicator state model, `indicatorStore`,
`mobileIndicatorsStore`, replay, the drawing model, `MobileSheet`'s lock and the backend are
untouched.

## 4. CSS / layout / gesture changes

**Layout.** One `div` deleted; one `overflow-hidden` made conditional. No new scroll containers,
no fixed heights, no new breakpoints, no global CSS, nothing added to a `globals.css`.

**Gesture.** `touch-action: pan-y pinch-zoom` on mobile chart surfaces only:

- **`pan-y`** reserves the *vertical single-finger* axis for the page.
- **`pinch-zoom` is mandatory, not decoration.** Lightweight Charts does not use native
  pinch-zoom: its pinch is its own non-passive `touchmove` listener, `{passive:false}`, that
  calls `preventDefault()` and scales by finger distance (confirmed in the vendored source). Under
  plain `pan-y` the browser would treat a two-finger gesture as a disallowed native pinch and
  consume it at the compositor, so the library's handler would never run and **zoom would silently
  break**. `pinch-zoom` keeps two-finger gestures deliverable and cancelable.
- **Not `manipulation`**, which is `pan-x pan-y pinch-zoom` and would hand horizontal page
  scrolling back, fighting the chart's own history panning. `pan-x` stays the chart's.
- **`none` while a drawing tool is armed**, and only then: every gesture is an anchor, so the page
  must not scroll mid-stroke. Disarming returns to the `pan-y pinch-zoom` contract immediately —
  it is not a permanent opt-out. The candles themselves keep the page contract even while a tool
  is armed, so scrolling still works outside the stroke.
- **Desktop declares nothing** (`undefined` → `auto`), so its wheel, drag, cursor and zoom wiring
  are byte-for-byte what they were.

**No `preventDefault` was added anywhere, and none was removed.** The overlay's existing
`preventDefault` calls (only when a gesture actually acts: an anchor placed, a hit selected, a drag
in flight; early-return on a miss) are unchanged — a test asserts no blanket handler was
introduced.

## 5. Tests added, and results

`npx tsc --noEmit` clean · `npx next build` succeeds · **1018/1018 tests in 51 files pass**
(959 before this task's files). No test was weakened or deleted; no assertion was relaxed.

**`src/__tests__/mobile_indicators_sheet_scrolling.dom.test.tsx` — 20 tests (§1).**
Single scroll owner at 390×844, 360×800 and 430×932; the sheet body has a *real* scroll range; the
panel is not a fixed-height box; the catalogue grows to its natural height instead of being
clipped; the last catalogue item and every category are reachable with zero, several and a long
list of active indicators; the active list never starves the catalogue; expanded settings produce
no second scroll box; search / add / remove / hide / Clear All still work and survive close+reopen;
the desktop panel keeps its 280 px box and its clipping card; and `MobileTradeView` renders exactly
this composition.

Two of these tests are **negative controls**: the sheet is re-rendered with the *pre-fix*
composition (the `h-[72dvh]` wrapper, and separately the clipping panel) and the measured scroll
range must be **zero**. Without them, a measurement that says "scrollable" about everything would
pass and prove nothing.

**`src/__tests__/mobile_chart_touch_scroll.dom.test.tsx` — 20 tests (§2).**
Only `lightweight-charts` is doubled; `MarketLineChart`, `DrawingLayer` and `MobileTradeView` are
the real components. Asserts the contract's value and why it is not `pan-y`; that it is declared
by exactly one module and hand-rolled nowhere; the exact set of elements carrying it (canvas host,
each pane, overlay host, overlay `<svg>`) and that they all agree; `none` while armed and back
afterwards; the chart's contract surviving an armed tool; desktop declaring nothing; no
unconditional `preventDefault`; horizontal pan and pinch wiring intact; the overlay still
`pointerEvents: "auto"` with its pointer handlers; no body lock while the chart is on screen; and
an end-to-end mount of the phone floor with the value on the real elements — plus the desktop page
mounting the chart with no mobile prop at all.

**`src/__tests__/mobile_page_scroll_architecture.dom.test.tsx` — 19 tests (§3 + §4).**
The floor is a vertical page: no `h-screen` / `h-dvh` / fixed shell, no `overflow-hidden` or
nested vertical scroller on the chart/pane chain, the stock selector still horizontal-only, Open
Positions after the chart in document order, the rail sticky at
`bottom-[calc(56px+env(safe-area-inset-bottom))]`, **nothing** fixed inside the floor (the bottom
nav is the only fixed element and the page renders it as a sibling), the page unlocked, the chart
full width, and 320/360/390/430 px all clean. The lock: one acquire/one release, no per-rerender
stacking (still 1 after three rerenders), the second sheet keeping the page locked, the
before-any-sheet overflow restored in either close order, balanced over 25 cycles, released on
unmount (navigation cannot leave a stale lock), released on a widen and re-armed on a narrow, never
locked on a desktop and no phantom modal there, and focus restored with `preventScroll: true`.
The desktop half of the lock is already covered by the 55 tests in
`desktop_scroll_lock.dom.test.tsx` and is not duplicated.

**Measurement honesty.** jsdom has no layout engine — it returns `0` for `clientHeight` and
`scrollHeight` — and **happy-dom does not either** (probed, returned `0`, reverted). So
`src/__tests__/helpers/boxLayout.ts` is an explicit box model: it reads the *real class tokens* the
components render (`h-`, `max-h-`, `min-h-`, `overflow-*`, `flex`, the spacing scale, text wrapping
at a documented 0.6 em advance) and computes content height, visible height, clipping and scroll
range from them. Its assumptions are documented in the file, its limits are stated, and the
negative controls in §5 keep it from becoming agreeable.

## 6. Browser viewport sizes tested

- **Phone, measured** (box model, real components mounted): **360 × 800**, **390 × 844**,
  **430 × 932**, plus layout checks at 320, 360, 390 and 430 px wide.
- **Desktop, asserted unchanged**: **1024, 1280, 1366, 1920** (`DESKTOP_WIDTHS`) — the desktop
  panel's 280 px box and clipping card, the sidebar, and the desktop chart mount.
- **Real browser: NOT tested.** This environment has no browser and cannot download one
  (Playwright/Chrome CDN unreachable, no system browser, no cached installer — several attempts,
  all recorded as dead ends). This is stated again in §8 rather than glossed over.

## 7. Desktop is unchanged

- Nothing global: no `globals.css` edit, no breakpoint change, and every touch value is behind
  `mobileTouchScroll`, which the desktop never passes.
- `MarketLineChart height={355}` on the desktop page passes no mobile prop, so `touch-action` is
  `undefined` → `auto`, and the library options block (`handleScroll`, `kineticScroll`) is not
  spread at all — the library defaults are untouched.
- `DrawingLayer` defaults `mobileTouchScroll` to `false`, so the desktop overlay is exactly as
  before: same `pointerEvents`, same handlers, no `touch-action`.
- `IndicatorsPanel` keeps `overflow-hidden`, `max-h-[280px] overflow-y-auto` and its styling in
  the desktop/inline variant, still in the left sidebar, at the same dimensions.
- Verified by the desktop assertions in the three new suites plus the 55-test lock suite, and by
  `next build`.

## 8. Remaining limitations and unverified behaviour

1. **No real-device mobile browser test.** This is the one requirement that could not be met
   here, and it is not a formality: the fix's result — *does the page actually move under the
   finger* — depends on the browser's gesture arbitration, which no test in this repo can
   perform. What is verified is its **input**: the computed `touch-action` on the exact element
   under each finger position, which is the spec-defined switch the browser consults before it
   either scrolls the page or delivers the move to a listener. The remaining risk is small but
   real: a device whose browser mishandles `pan-y pinch-zoom` in combination with the library's
   non-passive pinch listener would fail in a way no jsdom test can predict. **This needs one
   manual pass on an iOS Safari and an Android Chrome device before the fix is called done.**
2. **Layout measurements are a model, not a browser.** Text wrapping and the intrinsic heights of
   nested flex content are approximated (documented `0.6 em` advance). The model was validated
   against a negative control (it reports zero scroll range for the pre-fix markup and a positive
   one after), but it is not a layout engine. Where it could matter — off-by-a-few-pixels
   questions like "is the last item *just* reachable" — the tests assert structural reachability
   (the item is inside the single scroll owner and no ancestor clips it) rather than a pixel
   offset.
3. **Pinch zoom** is verified only as *wiring* (the library keeps its own non-passive handler and
   `pan-y pinch-zoom` keeps two-finger gestures deliverable). A real two-finger gesture cannot be
   synthesised here.
4. **`kineticScroll: { mouse: false, touch: true }`** was already present; its momentum behaviour
   on a real device is unchanged by this work and untested here.
5. **Landscape phones / short viewports**: the sheet caps at `92dvh` and the body uses
   `flex-1 min-h-0`, so it should hold at 844–360 px tall; only the phone sizes in §6 were
   measured.
6. **No linter run.** The repository has no lint script, no ESLint config and no ESLint binary —
   pre-existing, checked against `8ba9cba` — so `npm run lint` cannot be run there. `tsc --noEmit`
   and `next build` (which type-checks and lints what Next.js is configured to lint) both pass.
