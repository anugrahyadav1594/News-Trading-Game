# Restoring the three tables on the desktop Trading Floor

Scope: **desktop presentation only.** No backend file is modified in this diff — no model,
migration, endpoint, matching rule, margin formula, accounting invariant or API response.
No mobile component is modified either: the four narrow-layout screens are byte-identical
after the change (proved in §6). What changed is the desktop Trading Floor's composition
and one new desktop-only table component.

---

## 1. What was actually missing

Three tables were asked for: Market Watch, L2 Order Book, Open Positions.

Market Watch and the L2 book were already on the desktop floor — in the left and right
columns, exactly where the previous layout had put them. **Open Positions was the one that
was gone.** It had been removed on purpose in `0769ef7` along with the Positions and Trade
Book tabs of the bottom blotter, on the argument that Account Summary owns positions and
Order History owns executions:

```ts
// BottomBlotter.tsx, before this change:
type BlotterTab = "ORDER_BOOK" | "POSITIONS" | "TRADE_BOOK";
```

The positions table survived, in a longer form, on the Account Summary screen
(`components/views/PortfolioView.tsx`, eleven columns). So the floor lost the table but the
capability did not disappear. This round restores the table **to the floor**, without
duplicating the Account Summary screen onto it.

## 2. What was restored, and where

```
┌──────────────┬────────────────────────────┬──────────────┐
│ 1  Market    │                            │ 2  L2 Order  │
│    Watch     │      Chart (355 px)        │    Book      │
│    (5)       │                            │  (8×8 depth) │
│              ├────────────────────────────┤              │
│    Drawing   │   Open Orders blotter      │  Order       │
│    tools     │   (working orders)         │  Ticket      │
├──────────────┴────────────────────────────┴──────────────┤
│ 3  Open Positions — full width, 12 of 12 columns          │
└──────────────────────────────────────────────────────────┘
```

* **One `grid-cols-12`** holds everything, including the new bottom row. The alignment is
  literal: the bottom table starts on column line 1 and ends on line 13, so its edges line
  up with the outer edges of the watchlist and the order ticket above it.
  `items-start` keeps each panel at its natural height instead of stretching a short book
  to match a tall neighbour.
* **Nothing else moved.** The chart, the working-order blotter, the drawing tools and the
  order ticket keep the exact positions they already had. The first draft of this change
  put the blotter above the chart; that is a redesign the brief did not ask for, so it was
  reverted before committing.
* **Open Positions is full width on purpose.** At `lg` (1024 px) a third-column slot is
  ~220 px wide, which is narrower than the table's own minimum. Full width keeps all seven
  columns — including the Square Off action — visible without a horizontal scroll on a
  1024 px laptop, and it grows with the window up to a 1920 px monitor.

## 3. The new component: `components/desktop/OpenPositionsTable.tsx`

Desktop-only by construction, in three independent ways:

1. It lives under `components/desktop/` and imports nothing from `components/mobile`.
2. It is mounted only inside the `hidden lg:grid` desktop block of `app/terminal/page.tsx`.
3. No mobile module imports it (asserted in the test suite).

**It is not a second source of truth.** Rows come from `useAccountValuation()` — the same
derivation `PortfolioView` uses — so quantity, cost and cash stay server-authoritative and
the mark is re-derived from the latest published quote on every market frame. The same
inputs produce the same rows on both screens; they cannot disagree.

Columns on the floor are the tight working set: `Side · Symbol · Net Qty · Avg. Price ·
Mark · P&L (MTM) · Actions`. The longer set on Account Summary (executable close price,
market value, estimated net close, quote-freshness dot) stays there: the floor is for
watching a book while trading, Account Summary is for examining it. Every action is the
same call the Account Summary table already makes — the same `SquareOffDialog`, keyed by
`position_id`, gated by `isSquareOffPermittedInStatus` — and selection writes the shared
`selectedSymbol`, so clicking a row charts that instrument.

## 4. Two supporting changes

* **`WatchlistPanel`: the list scrolls inside its own panel** (`max-h-[260px]
  overflow-y-auto`). The panel used to grow with the number of instruments, which made its
  height — and therefore the alignment of everything beside it — drift. Bounding it keeps
  the three tables aligned at every resolution. This panel is not mounted on the narrow
  layout at all.
* **`table[aria-label="Open Positions"]`.** The table is now addressable by accessible name
  rather than by matching a substring of its row text, which is what the new test suite
  uses to select it.

`OrderBookLadder` is **unchanged**, deliberately: it is shared with `MobileTradeView`, so
editing it would have been a shared-component change with mobile blast radius. The test
suite pins its markup shape so a future change notices.

## 5. Why the three tables are still usable at different resolutions

The table heights ("bounds each table's height") and the column arithmetic are asserted as
numbers in the suite, because jsdom has no layout engine:

| viewport | 12-col slot for Open Positions | table's own `min-w` |
|---|---|---|
| 1024 px (`lg`) | 1004 px | 620 px |
| 1280 px | 1260 px | 620 px |
| 1920 px | 1900 px | 620 px |

For contrast, at 1024 px a **6-column** slot is 492 px and a **3-column** slot is 220 px —
both narrower than the table's minimum. That is the measurement behind the full-width
decision, not a preference.

Every table carries its own scroll container (`overflow-x-auto`, and `max-h` on the two
tallest), so a long book scrolls inside its panel instead of pushing the page.

## 6. Mobile is unchanged — the proof, not the claim

A throwaway capture harness rendered `MobileTradeView`, `MobileAccountView`,
`MobileHistoryView` and `MobileTabBar` against identical seeded state **before** the change
and **after** it, and wrote each component's `innerHTML` to disk:

```
IDENTICAL  tabbar
IDENTICAL  trade
IDENTICAL  account
IDENTICAL  history
```

Byte-for-byte equal. The narrow layout's behaviour is also still covered by the untouched
suites: `mobile_contract`, `mobile_open_order_management`, `mobile_sheet_focus_lifecycle`,
`mobile_square_off`, `order_permission_and_mobile_rail`.

## 7. Verification

| Check | Result |
|---|---|
| `npx tsc --noEmit` | clean |
| `npx vitest run` | **642 passed / 37 files** (601 baseline + 26 from round 9 + 15 new) |
| `npx next build` | OK, `/terminal` 231 kB |
| Mobile markup before vs after | **identical**, 4/4 components |
| `backend/` | **unchanged** (`git diff --stat -- backend` empty) |

The new suite — `src/__tests__/desktop_trading_floor.dom.test.tsx`, 15 tests — renders the
real components and asserts: all three tables present in one render pass; the positions
table's exact column set; one 12-column grid with `col-span` children; a scroll container
around every table; a watchlist click moving the shared selection; live depth prices and
sizes from the store; a ladder click pricing the ticket rather than re-selecting; positions
following an authoritative snapshot (the book disappears when the server closes it); the MTM
column re-valuing on a market frame; row click selecting the instrument; and four guards
that the desktop table and the mobile modules cannot reach each other.

**Not verified here:** no browser or Playwright is available in this environment, so the
layout is confirmed by structure plus the arithmetic above, not by a screenshot. The
"compare mobile before and after" step was done by DOM capture rather than by eye.
