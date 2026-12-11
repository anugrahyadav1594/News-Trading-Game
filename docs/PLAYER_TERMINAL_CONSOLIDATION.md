# Player terminal consolidation — four screens, one status rail, a real phone layout

This round is a presentation change to the participant application. It does not touch the
backend: no model, migration, endpoint, matching-engine rule, margin formula, accounting
invariant, replay contract or API response was modified, and `backend/` is unchanged in
this diff. Everything below is either a React component, a Tailwind class, a store union
member, or a test.

The work is split across two commits on branch `arena/acf763d9-news-trading-game`:

```
0769ef7  Terminal: four player screens, one status rail, mobile trade/account/history views
74e2a5e  Terminal: switch phone and desktop layouts at the same breakpoint
```

---

## 1. What the participant sees now

| | before | after |
|---|---|---|
| Destinations in the nav | 5 (Lobby, Trading Floor, **Stock Profile**, Account Summary, Order History) | **4** (Lobby, Trading Floor, Account Summary, Order History) |
| Global header | branding, 5 live money readouts, phase badge, countdown, WS pill, logout, nav | branding, tournament selector, identity, logout, nav — **no money** |
| Status treatments | 3 (WS pill in the top strip, phase badge in the header, full-width Phase-B/Completed banner) | **1** (`TerminalStatusBar`) |
| Trading Floor, ≥1024 px | 12-column grid, chart + blotter + book + ticket | unchanged shape, minus the duplicate tables |
| Trading Floor, <1024 px | same 12-column grid squeezed to one column | **separate screen**: chip rail → stock header → chart → positions → pinned BUY/SELL |
| Account Summary, <1024 px | 8-cell metric band + 11-column table | **separate screen**: Balance / Performance / Portfolio groups + position cards |
| Order History, <1024 px | two wide tables | **separate screen**: record cards + the same filters |

---

## 2. Stock Profile is deleted, not hidden

`components/views/StockDetailView.tsx` is **removed from the tree**, and `PlayerTab` no
longer has a `STOCK_DETAIL` member:

```ts
export type PlayerTab = "LOBBY" | "TERMINAL" | "PORTFOLIO" | "HISTORY";
```

It was a fifth destination that re-rendered the chart, the order book, the ticket and the
borrow pool for whichever instrument was already selected — four panels that exist on the
Trading Floor — plus a factor-sensitivity matrix whose frontend keys did not match what
the backend emits, so it displayed zeros for every factor. Nothing replaced it: the
instrument is chosen in Market Watch / the mobile chip rail, and every panel it held is
one screen or one sheet away.

**What was deliberately kept:** the backend `CompanyProfile` model, the
`factor_exposures` it feeds into pricing, and the `/stocks/{symbol}` payload. The screen
was redundant; the data is not. Outside the tests that guard its removal, `grep -rn
"STOCK_DETAIL\|StockDetailView" src/` now returns only the explanatory comment in
`terminalStore.ts`.

---

## 3. One status rail instead of three treatments

New `components/TerminalStatusBar.tsx`, mounted once in `app/terminal/page.tsx` between
the header and `<main>`. It renders a single 28 px row:

| state | what it says |
|---|---|
| `MAIN_TRADING` | `PHASE A · MAIN TRADING` + live countdown |
| `SHORT_SETTLEMENT` | `PHASE B · SHORT SETTLEMENT` + countdown + the operational consequence: *"New shorts and new spec longs locked — close with SQUARE OFF"* |
| `PAUSED` | `CIRCUIT BREAKER · PAUSED` + *"Trading is halted by the exchange"* |
| `COMPLETED` | `COMPLETED · READ-ONLY` + *"Shorts settled at official final prices; standings locked"* |
| `LOBBY` / `CONFIGURED` | `PRE-GAME · LOBBY` + *"Join from the Lobby to initialise your seat"* |
| WS not `LIVE` | `STREAM SYNCING` (amber) or `STREAM OFFLINE` (rose, with a tooltip explaining that prices are not updating) |

A healthy stream says **nothing** — it no longer occupies space to report that everything
is fine. The row never wraps: on a phone it scrolls horizontally rather than pushing the
chart down.

Removed as duplicates: the WS pill and the long disclaimer in `SimulationBanner.tsx`
(the strip now carries only the simulation identity and the toast stack), and the phase
badge / countdown that used to sit in `TopCommandBar`.

---

## 4. The header carries identity, not money

`TopCommandBar` is rewritten around four things: MTT branding, the tournament selector,
the signed-in participant, and the navigation. The five financial readouts it used to
hold — net worth, total P&L, open MTM P&L, available cash, short margin — are **gone
from the header**.

They were not deleted from the product. Each one is live and re-valued on every market
frame in **Account Summary**, through the same `useAccountValuation` derivation, and
available cash is additionally shown contextually inside Order Entry where it is needed
while sizing an order. This is asserted, not just intended:
`live_pnl_wiring.dom.test.tsx` includes *"keeps live financial telemetry OUT of the
global header"*.

Why it mattered: the header's numbers and Account Summary's numbers were the same numbers
in two type sizes, with no way for the participant to tell which was authoritative, and
the header owned the top third of every window narrower than 1440 px.

---

## 5. The phone layout is a separate screen, not a compressed grid

Three new components, all under `components/mobile/`:

**`MobileTradeView`** — one vertical column with one job per band: a horizontal rail of
the five instruments, the selected stock's header (mark, change, LTP), the chart at full
width, open positions with live MTM P&L, and a pinned BUY/SELL rail. It shares
`selectedSymbol` with the desktop; there is no second selection state.

**`MobileAccountView`** — the same numbers as `PortfolioView`, regrouped into the three
questions an account summary answers (Balance / Performance / Portfolio), with each
position as a card that puts its own P&L top-right and the justifying figures underneath.

**`MobileHistoryView`** — orders and trades as record cards, with the same status filter
and the same order/trade switch as the desktop tables.

**`MobileSheet`** — the one bottom-sheet primitive used by the order ticket, the L2 book
and the drawing tools. It concentrates the details a sheet has to get right:
`max-height: 92dvh` (dynamic viewport — `vh` on iOS is measured *without* the keyboard),
an internal scroll area, `env(safe-area-inset-bottom)` padding, backdrop/✕/Escape to
close (Escape consumed in the capture phase so it cannot also fire a drawing or trading
shortcut), body scroll locked while open, and focus moved in on open and restored on
close.

What is *not* re-implemented anywhere in these files: order submission (`OrderTicket`),
the order book (`OrderBookLadder`), the drawing panel (`DrawingPanel`), the market stream,
the store, the valuation. `MobileTradeView` renders `OrderTicket` exactly once and
contains no `exchangeApi` call, no `<form>` and no `placeOrder` — asserted in
`mobile_contract.dom.test.tsx`.

`OrderTicket` gained two optional props to make reuse possible without forking it:
`initialAction` (the phone's BUY/SELL button seeds the side, and the participant can still
switch inside the ticket) and `bare` (the sheet supplies its own chrome). Numeric inputs
also gained `inputMode="numeric"` / `enterKeyHint`, so a phone opens the numeric keypad.

---

## 6. The bottom navigation, and the breakpoint bug found while writing this up

New `components/MobileTabBar.tsx`: a fixed bottom rail with the four destinations, 56 px
minimum touch targets, `env(safe-area-inset-bottom)` padding, `aria-current="page"` on the
active item, and **the same `activeTab`** as the desktop nav — there is no second
navigation store, and both navs mark the same destination.

> **Defect found and fixed in this round.** The mobile screens hid themselves at `md`
> while the desktop grid only appeared at `lg`. Between 768 and 1023 px — an iPad in
> portrait, a half-screen desktop window — the page rendered the header, the status bar
> and the bottom navigation over **an empty main area** on the Trading Floor, Account and
> Orders tabs. The drawing panel had the same split and would have thrown its 320 px
> sheet into a two-column layout. Everything now switches at `lg`, and
> `mobile_contract.dom.test.tsx` contains an explicit regression test — *"has NO
> breakpoint at which neither layout is on screen"* — that fails if any side of the
> switch drifts back to `md`.

`<main>` carries `pb-[calc(56px+env(safe-area-inset-bottom))] lg:pb-0`, so the fixed rail
can never cover the BUY/SELL buttons, the last position card or the last order in a list.

---

## 7. Two tables that were showing the same rows

**`BottomBlotter`** (Trading Floor) kept three tabs: Positions, Open Orders, Trade Book.
It now shows **open orders only** — the working book, its status filter, and Modify /
Cancel per row. POSITIONS relocated to Account Summary, where the same rows carry live
MTM P&L, margin state and the square-off action; TRADE_BOOK relocated to Order History,
which is the historical record. The square-off dialog and every import it needed left with
them (`SquareOffDialog` itself is untouched and still owned by `PortfolioView`).

**`LobbyView`'s universe table** dropped `Live Ref Px` and `Borrow Pool Rem` from seven
columns to five. The header now says *"Simulated Tournament Universe · 5 companies · setup
facts only"* with a sub-line pointing at the Trading Floor for live prices and borrow
availability. The Lobby is where a game is joined, not a second, stale quote board.

---

## 8. Drawing selection now has a keyboard

`DrawingSurface` gained keyboard control over the selection, plus one exported helper:

```
Delete / Backspace   delete the SELECTED drawing and nothing else
Escape               deselect; also cancel a half-placed drawing, disarm the tool, close the panel
Tab / Shift+Tab      cycle the selection through the visible objects on this instrument
Ctrl/Cmd+Z, +Shift+Z, Ctrl/Cmd+Y   undo / redo
```

Three rules make it safe, and each is pinned by a test in
`drawing_selection_keyboard.dom.test.tsx`:

1. **Nothing is deleted without a selection.** With no selection the key falls through to
   the browser untouched, so a stray keypress cannot destroy a drawing.
2. **Typing never deletes.** Events whose target is an `input`, `textarea`, `select` or
   contenteditable are ignored, so Backspace in the quantity field corrects a typo instead
   of deleting the trendline behind it.
3. **Tab still tabs.** Cycling only takes over Tab while something is selected or a tool
   is armed — never otherwise, so keyboard navigation of the terminal's buttons is intact.

`cycleSelection()` skips hidden drawings and always moves (it never returns the current
id). `MarketLineChart` also gained a `selectionBar` slot between the toolbar and the
overlay, so the Delete / Deselect affordances are visible to touch users too.

---

## 9. Files

**New**

| file | |
|---|---|
| `src/components/TerminalStatusBar.tsx` | the one status rail |
| `src/components/MobileTabBar.tsx` | fixed bottom navigation, 4 destinations, shared `activeTab` |
| `src/components/mobile/MobileSheet.tsx` | the one bottom-sheet primitive |
| `src/components/mobile/MobileTradeView.tsx` | phone Trading Floor |
| `src/components/mobile/MobileAccountView.tsx` | phone Account Summary |
| `src/components/mobile/MobileHistoryView.tsx` | phone Order History |

**Deleted**

| file | why |
|---|---|
| `src/components/views/StockDetailView.tsx` | redundant fifth screen; its four panels already exist |

**Modified**

`app/terminal/page.tsx` (status rail, tab branches, mobile/desktop split, breakpoint
switch) · `components/TopCommandBar.tsx` (rewritten: 4 `NAV_ITEMS`, no money) ·
`components/SimulationBanner.tsx` (WS pill + disclaimer removed) ·
`components/BottomBlotter.tsx` (open orders only) · `components/views/LobbyView.tsx`
(5 columns) · `components/OrderTicket.tsx` (`initialAction`, `bare`, input hints) ·
`components/chart/drawings/DrawingPanel.tsx` (sheet breakpoint matches the layout) ·
`components/chart/drawings/DrawingSurface.tsx` (keyboard, `cycleSelection`,
`selectionBar`) · `components/MarketLineChart.tsx` (renders `selectionBar`) ·
`store/terminalStore.ts` (`PlayerTab` union).

Net: **23 files, +2540 / −791** since the previous round's tip.

---

## 10. Verification

| gate | result |
|---|---|
| `npx tsc --noEmit` | clean, 0 errors |
| `npx vitest run` | **500 passed, 30 files** (was 455 / 27 at the start of this round) |
| `npx next build` | compiled; `/terminal` 110 kB route / **225 kB** first-load JS |
| `git diff --stat backend/` | empty — no backend change |

New and changed test suites:

* `four_screen_architecture.dom.test.tsx` — **15 tests.** Exactly four nav items and no
  Stock Profile; four desktop buttons and four mobile tabs in the same order; two
  `aria-current="page"` elements (one per nav) driven by **one** `activeTab`; the view
  module is gone from disk; the header carries identity and no money; one status
  treatment, with Phase A, Phase B, read-only, quiet-when-healthy and loud-when-down.
* `mobile_contract.dom.test.tsx` — **17 tests.** One instrument selection shared with the
  desktop; the rail follows the store rather than owning state; one order form, inside the
  sheet, seeded with the tapped side, with no order-submitting code in the layout; the
  chart keeps the full width at the specified height; panels are sheets; Escape closes a
  sheet without touching the store; no declared width exceeds 320 px; wide regions are
  explicit scrollers; no desktop `<table>` on a phone; the bottom padding matches the
  rail; and the no-dead-zone breakpoint regression.
* `drawing_selection_keyboard.dom.test.tsx` — **13 tests.** Real pointer and keyboard
  events through the real `DrawingLayer` and the real drawing stores: horizontal /
  vertical / trendline-by-its-middle selection, deselect on empty space, hidden objects
  are not selectable, `<Tab>` forward/backward with wrap and hidden-skip, Delete, Escape.
* `live_pnl_wiring.dom.test.tsx` — rewritten (4 tests). The financial telemetry moved, so
  the assertions moved with it: `PortfolioView` and `MobileAccountView` both move on one
  market frame, and neither number appears in the global header.
* `no_news_or_scenario_surface.test.ts` — the "no news wire" check follows the deleted
  view: it now scans every module in `components/views` instead of one hard-coded file.
* `drawing_panel_responsive.dom.test.tsx` — the sheet breakpoint assertions follow §6.

---

## 11. Limitations — what this round does *not* claim

1. **No browser was used.** No browser can be installed in this sandbox, so "works at
   320 px" is asserted structurally — declared widths, scroller classes, one breakpoint on
   both sides — not by measuring `offsetWidth` in a real viewport. jsdom has no layout
   engine and would report 0 for everything. The pixel-level result should be confirmed on
   a device before release.
2. **No ESLint pass.** This repository has no ESLint configuration, so `tsc` is the static
   check that actually ran.
3. **`next build` verifies compilation, not rendering.** The `/terminal` route is a client
   component that redirects without a session, so the build proves the bundle compiles and
   the page prerenders; it does not exercise the four screens.
4. **Touch gestures are unchanged.** Pinch-zoom on the chart, swipe-to-close on the drawing
   sheet and long-press behaviours were not added or altered in this round.
5. **The backend was read, not changed.** `CompanyProfile`, `factor_exposures` and the
   `/stocks/{symbol}` payload still exist and are still used for pricing; only the frontend
   screen that displayed them is gone.
