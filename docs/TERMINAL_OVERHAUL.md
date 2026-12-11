# Terminal overhaul: redundant UI, drawing panel, line tools, live P&L

Four changes to the terminal frontend. Nothing in the backend, the matching engine,
order execution, the margin model, the market simulator or any API contract was
modified; every change is presentation or client-side derivation, layered on the
stores and the WebSocket stream that were already there.

---

## 1. Summary of changes

### 1.1 Removed the redundant "Keyboard Entry" panel (behaviour kept)

The right-hand column carried a card that held **no keyboard handling of its own**.
F1/F2, `L`, `M`, `Enter` and `Escape` have always been read by the shared shortcut
table and handled by the centred overlay. The card was only a launcher — a button that
did what a key already did — occupying a permanent slot in a three-of-twelve column.

* `components/Trading/KeyboardOrderEntry.tsx` → **deleted**, replaced by
  `components/Trading/KeyboardShortcutHost.tsx`.
* `useKeyboardShortcuts`, the digit/decimal/Backspace capture listener, the keyboard
  latch, the single-submission guard, the Escape handling, the POST, the toasts and the
  post-fill refreshes are **unchanged** — only the launcher branch changed to
  `if (!overlayUp) return null;`.
* Because the card was the only on-screen signpost that the keys exist, a one-line
  non-interactive hint now lives in the chart's header strip
  (`data-testid="keyboard-shortcut-hint"`, "Orders: F1 buy / F2 sell · Esc cancel").

### 1.2 Removed the standalone "Chart Drawings" card (state kept)

`components/chart/drawings/DrawingsCard.tsx` → **deleted**. It was a second rendering
of `DrawingPanel` reading the *same* `drawingUiStore` and the same `useDrawings`
controller; the chart's own toolbar already opened the panel. Removing it deleted a
duplicate surface, not a feature.

* Drawing data, persistence (`lib/drawings/persistence.ts`), undo/redo, styling,
  locking and every chart interaction handler are untouched.
* `DrawingSurface` now returns `{ panel: null, panelOpen: false, … }`, so the chart
  card has no panel node to position and no width to reserve.

The right column is now `OrderBookLadder` → `OrderTicket` (inert while the keyboard
overlay is open, so the two order surfaces cannot compete for clicks).

### 1.3 Moved the drawing tools panel into the left column

New `components/chart/drawings/DrawingsSidebar.tsx`, mounted in the terminal's
`lg:col-span-3` left column directly under the market watch:

* collapsed state is **one row** (`data-testid="drawings-sidebar-collapsed"`) showing how
  many drawings exist on this instrument, or which tool is armed;
* open state (`data-testid="drawings-sidebar"`) renders the **existing** `DrawingPanel`
  in `inline` mode in a stable `h-[360px]` body, so changing category tabs never reflows
  the market watch above it;
* it reads `drawingUiStore.panelOpen`, the same flag the chart's Draw button toggles, so
  one store, two places on screen, no duplicated state;
* the panel has no fixed width and `overflow-hidden`, and its category strip scrolls
  horizontally — no horizontal overflow on a phone.

`MarketLineChart` no longer applies `md:pr-[320px]`: the chart wrapper is always
`w-full`, so opening drawings **never** changes the chart's width or height, and the
chart's `createChart` instance, candles and viewport are never re-created.

### 1.4 Fixed Horizontal Line and Vertical Line

Two real defects, both in coordinate handling rather than styling:

**(a) The vertical line was a stub.** The overlay derived its drawing box from
`timeScale().height()`. In Lightweight Charts that is the height of the **time-axis
strip** (the ~28 px ruler under the pane), *not* the chart or the plot. Every vertical
line was therefore clipped to ~28 px at the very top of the chart. The projection now
computes the plot as `host height − axis-strip height`, treating an implausible strip
value (0, or more than half the chart) as "no axis yet" rather than subtracting it.

**(b) The horizontal line's label had no relationship to the plot.** It was placed at
`bounds.width − 2` with a fixed 50 px box and no clamp. It now:

* spans exactly `[left, right]` of the **plot** — `left` being the first visible bar,
  `right` the pane's right edge (the price scale sits to its right);
* carries its price tag pinned 2 px inside the right edge, vertically centred on the
  line, and clamped so a level near the top/bottom of the visible range still shows a
  complete, readable tag;
* sizes its tag from the text, so a six-figure price is not clipped;
* draws **nothing** when its level is outside the visible price range, so an off-screen
  line cannot be hit-tested by accident.

Both tools now derive their geometry from the anchor alone (a horizontal line has one
degree of freedom — its price; a vertical line one — its candle) through the chart's own
scales, so zoom, pan, resize, instrument switch and persistence/restore all keep them
correct. Anchor placement is not snapped on the way in: the line stays on the exact level
that was clicked. A vertical line also stops drawing once its candle scrolls out of view.

Trend Line, Ray, Extended Line, Horizontal Ray, channels, pitchforks and the rest are
untouched and pinned by the pre-existing `drawing_geometry.test.ts` cases.

### 1.5 Live P&L and open positions (the critical one)

**The bug.** Every display read a *snapshot* field. The snapshot
(`PORTFOLIO_SYNC`) is only published when the **ledger changes** — a fill, a cancel, a
settlement step. Between fills the mark, the market value, the unrealised P&L and
therefore net worth were frozen at the price of the last fill, while the watchlist and
the chart updated every second. A participant holding 100 shares at ₹950 who watched the
mark reach ₹960 still saw +₹0.

**The fix.** One derivation, fed by the existing market-data stream, read by every
display:

* `lib/accountValuation.ts` (new) — pure `valueAccount(portfolio, quotes, {feeBps, nowMs})`
  → `{ rows, totals, liveRows, unpricedSymbols }`.
* `lib/useAccountValuation.ts` (new) — a memo over `portfolio`, `useStableStocks()` and
  the game's fee rate. **No new subscription and no timer**: `useStableStocks()` hands
  back a new array only when a quote the participant can see has actually moved, so the
  hook recomputes on the frames the socket already delivers.
* `TopCommandBar`, `PortfolioView` and `BottomBlotter` all call the hook. Net worth, total
  P&L, return %, the summary band, the positions table and the blotter cannot disagree,
  because there is one derivation behind all of them.

---

## 2. How live P&L syncs

```
worker (app/workers/runtime.py)
  ref.official_mtm_price = live_price or market_price      # the MTM convention
        │
        ▼  1 Hz  MARKET_TICK / MARKET_PRICE_UPDATE   (existing broadcast)
socket ───────────────────────────────────────────────▶ terminalStore.flushPendingStream
                                                           │
                                     stocks: [ … quote rows, identity-preserved … ]
                                                           │
                                                           ▼
                                              selectors.useStableStocks()
                                     (new array only when a visible price moved)
                                                           ▼
                                       lib/useAccountValuation → valueAccount()
                                                           │
              ┌────────────────────┬───────────────────────┴──────────────┐
              ▼                    ▼                                      ▼
        TopCommandBar        PortfolioView summary               BottomBlotter positions
```

* **One render path.** The command bar, the summary band and the positions table all read
  `useAccountValuation()`; there is no second mark source to drift from.
* **No polling.** The transport is the socket that already exists. The per-tick
  `PORTFOLIO_SYNC` was deliberately *not* enabled: that would do ledger work on every
  tick and would be exactly the new polling mechanism the brief forbids. The client
  re-marks from market frames instead.
* **No stale overwrite.** `shouldApplyPortfolio` still refuses any snapshot with an older
  `portfolio_version`, so a late REST response cannot resurrect a closed book. A *newer*
  quote always wins over a snapshot mark; a snapshot never pretends to be live.

### What a tick may and may not change

| Field | Source | Moves on a price tick? |
| --- | --- | --- |
| `markPrice`, market value, unrealised P&L, `netWorth`, `netPnl`, `returnPct` | live quote | **yes** |
| quantity, average/basis, `realizedPnl` | snapshot (ledger) | no |
| `available_cash`, `order_reserved_cash`, `short_proceeds_locked`, `short_margin_locked`, `unfunded_settlement_debt` | snapshot (ledger) | no |

### Formulas (identical to the backend's `compute_participant_valuation`)

```
long  unrealised  = (mark − avg_entry)   × qty
short unrealised  = (avg_short − mark)   × qty
netWorth = cash + order_reserved_cash + short_proceeds_locked + short_margin_locked
           + longValue − shortLiability − unfunded_settlement_debt
netPnl   = netWorth − starting_net_worth
```

* The brief's example — 100 shares bought at ₹950, mark ₹960 — yields **+₹1,000**. MTM
  P&L carries **no fee**; the close estimate (executable side, after fees) is a separate
  figure and the two are never summed.
* **Closed books** (quantity 0) are skipped: the payload keeps them so "closed" is
  distinguishable from "never held", but they contribute no P&L and cannot be revived by
  a price move.
* **Partly closed books** use the snapshot's remaining quantity; the client never nets
  quantities itself.
* **Shorts** are marked the other way round and their liability falls as the price falls,
  so the balance sheet and the row agree.
* **Missing quotes** fall back to the snapshot's own `mark_price`, flagged `live: false`;
  a symbol with no quote at all is reported in `unpricedSymbols` and the table says
  `NO QUOTE` rather than inventing a price. A *stale* quote is used and flagged `STALE`.

---

## 3. Files modified

### Added

| File | Purpose |
| --- | --- |
| `frontend/src/lib/accountValuation.ts` | Single derivation: live rows, totals, freshness, unpriced symbols. |
| `frontend/src/lib/useAccountValuation.ts` | Hook over `portfolio` + `useStableStocks()` + fee rate. |
| `frontend/src/components/Trading/KeyboardShortcutHost.tsx` | The shortcut host, with the launcher removed. |
| `frontend/src/components/chart/drawings/DrawingsSidebar.tsx` | The drawing panel, docked in the left column. |
| `frontend/src/__tests__/drawing_line_tools.dom.test.tsx` | 12 tests: horizontal/vertical geometry and labels in a real DOM. |
| `frontend/src/__tests__/live_pnl.test.ts` | 11 tests: the valuation arithmetic and its edge cases. |
| `frontend/src/__tests__/live_pnl_wiring.dom.test.tsx` | 3 tests: a store frame moves the bar, the summary and the table. |
| `frontend/src/__tests__/terminal_layout_contract.dom.test.tsx` | 8 tests: what was removed, what moved, one panel, stock switches, no overflow. |

### Modified

| File | Change |
| --- | --- |
| `frontend/src/app/terminal/page.tsx` | Left column gains `DrawingsSidebar`; right column loses the two cards; host mounted above `<main>`. |
| `frontend/src/components/MarketLineChart.tsx` | Wrapper always `w-full` (`md:pr-[320px]` gone); shortcut hint added. |
| `frontend/src/components/chart/drawings/DrawingSurface.tsx` | Returns `panel: null, panelOpen: false`; `DrawingPanel` import dropped. |
| `frontend/src/components/chart/drawings/DrawingLayer.tsx` | Plot box = host height − axis strip; `right`/`top` bounds; text-sized price tag; shared epoch constants; dead `bottomInset` prop removed. |
| `frontend/src/lib/drawings/geometry.ts` | `Projection.bounds` documented as the plot box and gains `right`/`top`; horizontal line clipped to the plot with a clamped right-edge tag; vertical line spans the plot and hides when off-screen. |
| `frontend/src/components/TopCommandBar.tsx` | Net worth / total P&L / return from `useAccountValuation`; new "Open P&L (MTM)" cell. |
| `frontend/src/components/views/PortfolioView.tsx` | Rows **and** totals from the one hook; MTM P&L from live rows; live-mark footnote. |
| `frontend/src/components/BottomBlotter.tsx` | Positions from `account.rows`; "Mark" / "P&L (MTM)" columns; `NO QUOTE`; square-off indicative price = official mark. |
| `frontend/src/store/drawingUiStore.ts` | Comments updated for the panel's new home. |
| `frontend/src/components/chart/drawings/DrawingPanel.tsx` | Comment updated (`DrawingsSidebar`). |
| `frontend/src/components/chart/drawings/useDrawings.ts` | Removed the stale, unused `DrawingUiState` duplicate interface. |
| `frontend/src/__tests__/drawing_chart_integration.dom.test.tsx` | Mounts `DrawingsSidebar` alongside the chart; asserts nothing reserves chart width. |
| `frontend/src/__tests__/drawing_pointer_input.dom.test.tsx` | Gives the tree a real box (jsdom has no layout) now that the overlay sizes its plot from the host. |
| `frontend/src/__tests__/keyboard_overlay.dom.test.ts` | Comment references the renamed host. |

### Deleted

| File | Reason |
| --- | --- |
| `frontend/src/components/Trading/KeyboardOrderEntry.tsx` | Launcher only; replaced by `KeyboardShortcutHost`. |
| `frontend/src/components/chart/drawings/DrawingsCard.tsx` | Duplicate rendering of the same panel from the same store. |

**Not touched:** `app/modules/accounting/*`, `app/workers/runtime.py`,
`app/api/v1/games.py`, order matching, execution, margin, simulation, any API contract
or database migration.

---

## 4. Architectural notes

1. **One derivation per number.** `accountValuation.valueAccount` is the only place a
   mark is applied. `accountSync.liveLongMark/liveShortMark` remain the primitive that
   reads a quote's official mark, but views no longer assemble their own totals from the
   snapshot — that split was the root cause of "the row moved and the summary did not".
2. **Display fields move, ledger fields do not.** The valuation is explicit about which
   inputs come from a quote and which from the snapshot, so a price tick provably cannot
   move cash, collateral or realised P&L.
3. **The chart is not a victim of its own UI.** The drawing panel lives outside the chart
   card, so no drawing interaction can resize the canvas, re-create the chart or change
   the visible price range.
4. **The plot box is derived, not guessed.** `DrawingLayer` asks the chart for the pane
   width, the axis-strip height and one logical→pixel probe, then reconstructs the axes
   linearly. That is why a resize or a zoom needs no special case.
5. **Reuse over addition.** No new store, no new socket, no new endpoint, no new
   dependency. The only new modules are a pure function, its hook, one presentational
   component, and tests.

---

## 5. Tests run and results

All commands from `frontend/`:

| Command | Result |
| --- | --- |
| `npx tsc --noEmit` | clean |
| `npx vitest run` | **27 files / 454 tests passed** |
| `npx next build` | compiled successfully; `/terminal` 107 kB |
| `npx next lint` | not configured in this repo (prompts to create a config; the build's own type/lint pass is clean) |

Baseline before this work was 23 files / 420 tests, all green. The four new suites add 34
tests; the three modified suites were corrected for the panel's new location and the
overlay's new sizing, not loosened.

New coverage, by requirement:

* **Task 1/2** — `terminal_layout_contract.dom.test.tsx`: the two deleted modules stay
  deleted; the shortcut host still importable; exactly one panel; one store armed from the
  panel; close ≠ disarm; panel and armed tool survive a stock switch; no fixed-width sheet
  and a scrollable tab strip. `drawing_chart_integration.dom.test.tsx`: opening the panel
  creates no chart and takes no width.
* **Task 3** — `drawing_line_tools.dom.test.tsx`: a horizontal line has the same y at both
  ends, at the clicked price, spanning `[0, width]` even when scrolled; its tag ends at
  the plot's right edge, is centred on the line, is clamped at the top, and is wide enough
  for its text; nothing is drawn for an off-range level. A vertical line spans the plot
  (`320 − strip`), is exactly vertical at the clicked candle, adapts to a hidden axis,
  keeps its height through a zoom, hides when scrolled away, and labels its record. Plus a
  trendline regression case.
* **Task 4** — `live_pnl.test.ts`: the ₹950→₹960 example yields +₹1,000 with no fee and
  unchanged cash/realised P&L; shorts invert; MTM ≠ executable close estimate; a stale
  quote is used and flagged; the snapshot mark is used only with no quote; the official
  MTM price beats the last traded price; a newer quote moves net worth by exactly the P&L
  delta; closed books disappear but keep realised P&L; a partly closed book values the
  remaining quantity; the quote map keys by symbol. `live_pnl_wiring.dom.test.tsx` pushes
  a frame through the real store and asserts the command bar's MTM cell, the summary band
  and the positions table all move together — and that cash and realised P&L do not.

---

## 6. Remaining limitations

1. **Drawings are per browser.** They persist across refresh, reconnect and symbol
   switches on the same device (localStorage, namespaced by participant + game + symbol),
   but they do not follow a participant to another device. Fixing that needs a backend
   write path for per-viewer UI state, which the brief did not ask for and which would add
   a table, a migration and an authorization surface for data with no financial meaning.
2. **The live mark is as live as the stream.** If the socket drops, marks stop moving and
   the row is flagged `STALE`/`NO QUOTE` rather than showing a plausible-looking frozen
   number. There is no second transport by design.
3. **`official_mtm_price` is the sole authority for a mark.** If the backend ever publishes
   a mark that disagrees with the trade tape, the client follows the backend — that is the
   valuation convention, and it is what keeps the frontend and backend numbers identical.
4. **Fee is per-tick, not per-fill, for the close estimate.** The estimate uses the game's
   flat `transaction_fee_bps`; a real square-off may differ if the fee model ever becomes
   tiered. The figure is labelled an estimate in the UI, and the server's preview remains
   authoritative on the confirmation dialog.
5. **Layout was verified structurally, not visually.** There is no browser in this
   environment, so responsiveness is asserted through the classes and the DOM the
   participant receives (`w-full`, `overflow-hidden`, `overflow-x-auto`, three-across grid,
   ≥44 px tiles) rather than through pixel measurements at 390 px.
6. **The drawing panel body is a fixed `h-[360px]`.** That is deliberate — it stops a
   category-tab change from reflowing the market watch — but on a very short window it is
   taller than ideal and the page scrolls.
