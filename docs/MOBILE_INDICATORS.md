# Mobile indicators panel

Desktop is untouched; see [§6](#6-desktop-regression-checks) for the evidence rather than the
claim.

---

## 1. Root cause of the non-opening button

**There was no mobile Indicators surface, and the button that existed was wired to a flag
nothing on a phone renders.**

The Indicators button the participant was pressing is the *shared chart toolbar's*, rendered
by `MarketLineChart` → `DrawingSurface`. Its handler was:

```ts
const toggleIndicators = useIndicatorStore((s) => s.togglePanel);
```

`togglePanel` sets `indicatorStore.panelOpen`, which means **"expand the Indicators section of
the left sidebar"**. That section is `DesktopIndicatorSidebar`, mounted inside the terminal
page's `hidden lg:grid` column — a column that is not in the tree below `lg`. So a tap on a
phone wrote `panelOpen: true` to a store, re-rendered a sidebar that did not exist, and
produced **no observable change of any kind**. A button bound to a state variable no phone
surface reads.

Two things were therefore missing, and both had to exist for the feature to work:

1. a phone surface that renders the panel — a `MobileSheet` holding the real `IndicatorsPanel`;
2. a button that opens *that*, rather than flipping the desktop's flag.

`MobileTradeView` in fact had no Indicators button at all; the only one reachable on a phone
was the toolbar's. Drawing Tools worked because it had already been given both halves: a sheet
in `MobileTradeView` **and** a shared `drawingUiStore.panelOpen` that the phone mirrors.

---

## 2. Files modified

| File | Change |
| --- | --- |
| `frontend/src/store/mobileIndicatorsStore.ts` | **New.** One boolean: is the phone's sheet up. No indicator data. |
| `frontend/src/hooks/useIsDesktopViewport.ts` | **New.** Reads the existing `lg` query so the shared toolbar button knows which presentation to open. Unknown ⇒ desktop. |
| `frontend/src/components/mobile/MobileTradeView.tsx` | The `mobile-open-indicators` button, the Indicators sheet, and one `openSheet()` helper that makes sheets mutually exclusive. |
| `frontend/src/components/chart/indicators/IndicatorsPanel.tsx` | Optional `variant?: "inline" \| "sheet"`. Default `inline`; the desktop branch is unchanged. |
| `frontend/src/components/chart/indicators/useIndicatorCharts.ts` | Optional `paneHeight`; `PANE_HEIGHT`/`MOBILE_PANE_HEIGHT` exported. Height re-applied to existing panes. |
| `frontend/src/components/MarketLineChart.tsx` | Optional `paneHeight` and `mobileTouchScroll` props. Both off by default. |
| `frontend/src/components/chart/drawings/DrawingSurface.tsx` | The toolbar's Indicators button picks its presentation from the viewport. |
| `frontend/src/__tests__/mobile_indicators_sheet.dom.test.tsx` | **New.** 35 tests. |
| `frontend/src/__tests__/mobile_indicators_rendering.dom.test.tsx` | **New.** 18 tests, real `MarketLineChart`. |
| `frontend/src/__tests__/indicators_panel.dom.test.tsx` | +4 tests pinning the desktop variant. |

Not modified: backend (empty diff), `app/terminal/page.tsx`, `MobileTabBar.tsx`, any mobile
drawing surface, any indicator formula, any calculation engine.

---

## 3. Mobile sheet integration

```
tap mobile-open-indicators
  → useMobileIndicatorsStore.open()
  → <MobileSheet open title="Indicators" meta={selectedSymbol}>
       <IndicatorsPanel variant="sheet" />
```

The existing `MobileSheet` supplies everything it already owns and is already tested for:
backdrop / ✕ / Escape dismissal, focus restoration, `document.body` scroll locking, `92dvh`
max height (so the on-screen keyboard shrinks the sheet instead of hiding its controls),
`overscroll-contain`, and `env(safe-area-inset-bottom)` padding. No second modal primitive.

`IndicatorsPanel` gained one optional prop rather than a mobile copy, so there is exactly one
catalogue, one settings form and one set of actions. The `sheet` variant differs only where a
phone genuinely demands it:

| | desktop `inline` | phone `sheet` |
| --- | --- | --- |
| Catalogue scroll | own `max-h-[280px]` box | none — the sheet body scrolls (a nested scroller traps a finger's flick) |
| Search field | 11 px | 16 px + 40 px tall — below 16 px iOS Safari zooms the page on focus |
| Row / add / preset targets | `p-1` | ≥ 36–44 px |
| Number & select fields | 10 px | 16 px + 40 px |
| Labels | 10 px | 12 px |
| Clear-all | 10 px text link | 36 px button with a visible armed state |

### State: one flag for the data, a separate flag for the presentation

`indicatorStore` keeps `instances`, `add`, `addPreset`, `remove`, `toggleVisible`,
`updateConfig`, `settingsFor`, `openSettings`, `clearAll` — used unchanged. The phone adds
**no** instances of its own.

`panelOpen` is *not* reused as the sheet flag. It is the desktop sidebar section's expansion
state, and the brief's warning is real in both directions: sharing it means expanding the
desktop section pops a sheet over the chart the moment the window narrows, and raising the
phone's sheet leaves a sidebar "expanded" off-screen. `mobileIndicatorsStore` is one boolean of
presentation state, so closing the sheet cannot discard an indicator and opening it cannot
reset a configuration.

### One sheet at a time

The drawings sheet is driven by **two** flags — the local union and the shared
`drawingUiStore.panelOpen` (so the chart's own Draw button works on a phone). Every entry point
now routes through `openSheet()`, which closes the other sheet's flags in one place. Opening
Indicators clears the drawings flag; opening drawings closes the Indicators sheet. Neither
touches the other's *content*: closing drawings leaves indicators alone, and opening indicators
does not disarm an armed drawing tool (asserted).

---

## 4. Indicator functionality verified

Each of these is driven by a **tap on the sheet**, not by a store call:

- **Add** EMA, SMA, Bollinger Bands, VWAP, Volume, Volume Profile, RSI, ADX, DMI, ATR, plus
  the one-tap 20/50/100/200 presets.
- **Configure** a period through the sheet's own settings form (16 px field, no focus zoom).
- **Hide / show**, with the row struck through so "hidden" is visible, not just stored.
- **Remove** one, leaving the rest.
- **Clear all** through the existing two-tap confirmation.
- **Duplicate refusal** surfacing the store's reason ("already on the chart"), not a silent
  no-op.
- **Search** filtering the catalogue, including the empty state.
- **Active count** in the header button, matching what the chart is drawing.

Cross-layout: an indicator added in the phone sheet renders in the desktop sidebar section, and
a period configured on the desktop appears in the phone's sheet — one list, asserted both ways.
`clearAll` empties the single store, proving there is no mobile mirror.

---

## 5. Chart rendering tests

`mobile_indicators_rendering.dom.test.tsx` mounts the **real** `MarketLineChart` and the real
`useIndicatorCharts`, faking only `lightweight-charts` (it needs a canvas). Every test starts
from a tap on `mobile-open-indicators` and ends at the series that received data.

| Requirement | Result |
| --- | --- |
| EMA, SMA overlays | line series on the price chart, titled `EMA 20` / `SMA 20` |
| Bollinger Bands | 3 bands on the price chart (1 titled `BOLLINGER 20` + 2 anonymous) |
| VWAP | titled `VWAP`, no phantom period |
| Volume / RSI / ADX / DMI / ATR | one pane chart each, with data, in a 132 px container |
| Volume Profile | primitive attached to the **candle** series, no pane, price scale undisturbed; `mode: session` honoured |
| Instrument switch | recalculated — an EMA over TCS's ~2000 prices never holds a RELIANCE ~1000 point |
| Candle window switch | recalculated — point count changes and every timestamp is a live candle's |
| Live candle | strictly increasing, unique timestamps — no duplicated points |
| Five indicators stacked | 1 price chart + 3 panes, no horizontal scroller, price chart never rebuilt |

Data is the same OHLCV the candles are drawn from: `MarketLineChart` derives `indicatorBars`
from the same `sorted` array, and there is no mobile calculation path — the tests assert every
indicator timestamp is a candle timestamp of the current instrument.

### Two genuine bugs found while making the panes mobile-friendly

**Vertical touch scrolling was captured by the chart.** Lightweight Charts v4 defaults to
`handleScroll.vertTouchDrag: true`. On a phone, a chart plus 132 px panes is far taller than
the screen, and every vertical swipe that began on a chart panned the (pinned) price scale — so
the panes below the fold were **unreachable**. The brief forbids "simply hide lower panes to
save space", and this was worse: they were visible but not scrollable to. Fixed with
`mobileTouchScroll`, which sets `vertTouchDrag: false` and keeps `horzTouchDrag` on so
horizontal panning through history still works. Desktop passes nothing and keeps the defaults.

**Pane height was fixed at 110 px.** Kept for the desktop; the phone asks for 132 px via
`paneHeight`, because a page that scrolls has no reason to compress an RSI's 70/50/30 lines.
Applied to already-created panes too, not just new ones.

Also fixed while there: the mobile Indicators button originally **always opened** and never
closed, so tapping it a second time left the participant hunting for the ✕ behind the backdrop.
It now toggles, matching the desktop toolbar button.

---

## 6. Desktop regression checks

- **Only five source files changed**, and every one of them is additive-and-optional on the
  desktop path: `variant` defaults to `inline`, `paneHeight` to `PANE_HEIGHT` (110),
  `mobileTouchScroll` to `false`.
- `app/terminal/page.tsx` and `MobileTabBar.tsx` are **untouched** (`git diff --quiet` clean),
  so the desktop sidebar placement, the desktop grid and the four-item mobile rail are all
  exactly as they were.
- `IndicatorsPanel` desktop output is pinned by four new tests: the default variant is
  `inline`, `<IndicatorsPanel variant="inline" />` is byte-identical to `<IndicatorsPanel />`,
  the 280 px catalogue scroll box and the 11 px search field survive, and
  `DesktopIndicatorSidebar` still yields the inline panel.
- `indicator_chart.dom.test.tsx` (desktop chart + indicator integration) passes unchanged —
  including "the toolbar button and the sidebar section share one store".
- Backend diff empty; no indicator formula or calculation touched.

### One thing this caught

My first `useIsDesktopViewport` assumed **phone** when `matchMedia` was unavailable. The
desktop suite failed immediately, and it was right to: a browser without `matchMedia` would
have lost the sidebar button. The default is now **desktop** — the server's render, the
canonical presentation — and a phone does not depend on that hook at all, because
`MobileTradeView`'s button and sheet are mounted unconditionally. The phone suite now stubs a
phone-sized `matchMedia` explicitly, so it is a phone test rather than one that accidentally
passes.

---

## 7. Remaining limitations

- **No browser in this environment.** Everything below is verified structurally and
  behaviourally in jsdom. The three things jsdom cannot show are called out rather than
  glossed: the virtual keyboard staying up (`activeElement` is the observable proxy, and it is
  asserted), the actual rendered pane pixels, and the feel of touch scrolling (`vertTouchDrag:
  false` is asserted on the options the chart was created with). A real-device pass is worth
  doing on the scroll change specifically.
- `env(safe-area-inset-bottom)` cannot be read back through jsdom's CSS parser, so safe-area
  handling is asserted structurally against the `MobileSheet` that owns it — the sheet is an
  instance of that primitive, not a reimplementation.
- **One sheet at a time** is enforced in `openSheet()`. A future mobile surface must route
  through it; nothing prevents a new caller from setting `sheet` directly.
- Pane heights are a fixed 132 px on the phone. A 4–5 indicator stack scrolls the page rather
  than being visible at once; that is the chosen trade-off (readable panes over a cramped
  fit), not an oversight.
- The indicator store remains **unpersisted** by design (it already was). Active indicators
  survive sheet open/close and layout switches within a session, but not a reload. Changing
  that would be new scope, not a fix.

---

## 8. Completion evidence

```
frontend:  904 passed / 904, 47 files     (was 847 before this change; +57)
           npx tsc --noEmit               clean
           npx next build                 compiled successfully
```

**The regression was proved, not assumed.** Re-wiring the mobile button to the original
`indicatorStore.togglePanel()` — the exact original defect — fails **40** of the new tests.
Restoring the fix returns them all to green.
