# Restoring the original desktop Trading Floor

A UI restoration on branch `arena/acf763d9-news-trading-game`. **No backend file is
touched** (`git diff --stat -- backend` is empty): no matching rule, limit/market
execution, dealer pricing, playback, candle source, WebSocket contract, reservation,
margin, position accounting, square-off path, lifecycle logic, model or migration was
changed. **No mobile component's rendered output changed** — verified by capture, not by
claim (§7).

The reference screenshot (`Screenshot 2026-12-12 005210(1).webp`) was **not present in
this environment** — I searched the workspace and the filesystem and it is not there. The
restoration was therefore driven by the written specification (which enumerates every
region, panel, tab, column and label) plus the actual pre-consolidation code in Git
history, which is the more reliable source anyway: it is the code that produced the
screenshot. Where the spec and that code disagreed, the spec won.

---

## 1. Files

| File | Change |
|---|---|
| `frontend/src/app/terminal/page.tsx` | Mounts the two desktop header bands; restores the `STOCK_DETAIL` branch; three-column workspace with the chart and the docked workspace as siblings; removes the standalone positions table |
| `frontend/src/components/desktop/DesktopHeaderBands.tsx` | **new** — desktop-only tournament banner + five-metric account strip |
| `frontend/src/components/views/StockDetailView.tsx` | **new** — the Stock Profile screen, rebuilt from real server fields |
| `frontend/src/components/BottomBlotter.tsx` | Restores all three tabs: Order Book / Order History, Positions, Trade Book |
| `frontend/src/components/TopCommandBar.tsx` | Desktop nav regains Stock Profile (five destinations) |
| `frontend/src/components/MobileTabBar.tsx` | Decouples the phone rail from the desktop nav array (render output identical) |
| `frontend/src/store/terminalStore.ts` | `PlayerTab` regains `STOCK_DETAIL` |
| `frontend/src/components/desktop/OpenPositionsTable.tsx` | **deleted** — superseded by the Positions tab |
| `frontend/src/__tests__/desktop_trading_floor.dom.test.tsx` | Rewritten: 28 tests pin the restored structure |
| `frontend/src/__tests__/four_screen_architecture.dom.test.tsx` | Retargeted: pins five desktop destinations **and** four mobile tabs |

## 2. What was restored, region by region

**Top header.** Two new desktop-only bands above the status rail:

* *Tournament banner* — "Tournament Simulation" indicator, tournament name and round,
  organiser, the simulated-market disclaimer, and the stream-status pill.
* *Account metrics* — Net Worth, Total P&L (with return %), Open P&L (MTM), Available Cash,
  Short Margin + POC, plus Unfunded Debt when non-zero, in one horizontal strip.

Both read live state: the metrics come from `useAccountValuation`, the same derivation the
Account Summary screen uses, so they re-value on every quote instead of freezing at the
last fill (the old header read `portfolio.net_worth` straight from the snapshot and did
exactly that). The tournament identity comes from the active game (`name`,
`tournament_code`, `participant_count`) — nothing is hardcoded to the screenshot's text.

**The banner is state-driven, not screenshot-copied.** The reference happens to show a
completed tournament. Every state has its own label, asserted in the suite:
`SCHEDULED`, `MAIN_TRADING`, `SHORT_SETTLEMENT`, `PAUSED`, `COMPLETED · FINAL SETTLEMENT
LOCKED`, `LOBBY`.

**Navigation.** Five desktop destinations — Lobby, Trading Floor, **Stock Profile**,
Account Summary, Order History. Stock Profile is a real screen again: an instrument
selector, a 380 px chart, the full quote readout, the borrow pool with utilisation, the L2
book and the ticket. It reuses the existing store selection, so picking an instrument there
moves the chart on the floor.

> One deliberate omission: the old screen's "Macro & Sector Factor Sensitivities" matrix
> is **not** restored. It read `stock.exposure_profile`, and grepping `backend/` for
> `exposure_profile` returns nothing — the field has not been emitted since the scenario
> rewrite, so that matrix rendered ten zeros and a fake beta bar for every instrument.
> Restoring it would have restored a fabricated readout. Every number on the restored
> screen comes from a field the server actually sends.

**Trading Floor workspace.** Three columns over one `grid-cols-12`: Market Watch + drawing
tools (3), chart + docked workspace (6), L2 book + order entry (3). Market Watch keeps its
symbol/company/price/bid/ask/LTP/change and selection; the drawing panel keeps its count
and tools; the chart keeps its drawing toolbar, cursor/draw/navigate, undo/redo,
delete/clear-all/hide-all/lock, the bullish/bearish legend, historical and live candle
counts, replay status and the 10s Candles / Last 6 / Last 30 / Full Session controls —
**all of which already existed and were left alone.**

**The docked workspace — three tabs, restored.**

| Tab | Contents |
|---|---|
| Order Book / Order History | 12 columns; All/Open/Partially Filled/Filled/Cancelled/Rejected/Expired filters; Modify on working **limit** orders, Cancel on any working order |
| Positions | Side, Symbol, Net Qty, Avg. Price, Mark, P&L (MTM), Margin, Square Off |
| Trade Book | Trade Time, Symbol, Side, Quantity, Execution Price, Trade Value, Order ID |

Positions come from `useAccountValuation` (authoritative snapshot + live marks — no second
calculation, no accounting change). The Trade Book renders `trades` only: a filled order
with no executions produces "No executions yet", which the suite asserts — no row is ever
derived from an order's status.

**No duplicate tables.** The standalone `OpenPositionsTable` from the previous round is
deleted, and the suite asserts the page mounts exactly one `BottomBlotter` and no
standalone positions table. Account Summary and Order History retain their own independent
screens untouched.

## 3. Which components were shared with mobile, and what I did about it

This was the risk surface, so it is stated explicitly.

| Component | Shared? | Action |
|---|---|---|
| `MobileTabBar` | mobile only | Its own `MOBILE_NAV_ITEMS` — see below |
| `TopCommandBar` | **both** | Nav row already `hidden lg:flex`; added Stock Profile to the desktop list only |
| `SimulationBanner` | **both** | **Unchanged** |
| `TerminalStatusBar` | **both** | **Unchanged** |
| `OrderBookLadder`, `OrderTicket` | **both** (mobile trade view) | **Unchanged** |
| `MarketLineChart` | **both** | **Unchanged** |
| `BottomBlotter`, `WatchlistPanel`, `DrawingsSidebar` | desktop only | Changed freely |

**The one coupling that would have broken mobile.** `MobileTabBar` mapped
`NAV_ITEMS` imported from `TopCommandBar`. Adding Stock Profile to the desktop nav would
have silently put a **fifth tab on every phone**. The rail now owns `MOBILE_NAV_ITEMS`
(Lobby / Trade / Account / Orders) and imports nothing from the desktop header. Because
that array produces the same four items with the same labels and icons as before, the
rendered phone markup is byte-identical — and the suite now fails if the coupling is
reintroduced (`does not derive the mobile rail from the desktop nav array`).

No shared responsive breakpoint, media query, mobile CSS class, sheet, modal or
order-entry behaviour was touched. Nothing was solved by editing global CSS.

## 4. Git history recovery

`73811e0` (the commit before the four-screen consolidation `0769ef7`) held the original
floor. What was **reused** from it: the three-tab `BottomBlotter` (tab strip, filter strip,
order table, positions table, trade table), the tournament banner and account-metric
markup, the five-item `NAV_ITEMS`, and the shape of `StockDetailView`.

What was **not** blindly reverted, because unrelated fixes landed after it:

* `BottomBlotter`'s positions were rebuilt by hand from `portfolio.long_holdings` and
  showed `last_traded_price` as the mark. It now derives from `useAccountValuation`, so
  marks and P&L are live and match Account Summary.
* The bars' old P&L read the frozen snapshot; the restored strip derives from the
  valuation.
* The old pages had no mobile layouts at all. Restoring them verbatim would have put a
  12-column grid on a phone.
* `StockDetailView`'s factor matrix depended on a backend field that no longer exists
  (see §2).
* The old code's `type="button"` omissions, and its unguarded Edit affordance on market
  orders, are fixed.

## 5. Existing APIs, stores and data sources reused

No new endpoint, no mock data, no local re-derivation. Everything reads what already
existed:

* `useTerminalStore` — `orders`, `trades`, `portfolio`, `stocks`, `selectedSymbol`,
  `activeGame`, `clock`, `wsStatus`, `activeTab`, `setSelectedSymbol`, `setActiveTab`,
  `refreshPrivateData`, `refreshSymbolData`, `pushToast`, `orderOverlayOpen`.
* `useAccountValuation` — the single account derivation (rows + totals).
* `exchangeApi.cancelOrder` / `exchangeApi.modifyOrder`, `SquareOffDialog`,
  `isSquareOffPermittedInStatus`, `formatINR` / `formatPrice` / `formatQty` /
  `formatSignedINR` / `formatSignedPct` / `formatCountdown`.
* `useStableStocks`, `normalizePortfolio`.

## 6. Desktop tests performed

`frontend/src/__tests__/desktop_trading_floor.dom.test.tsx` — **28 tests**, real
components, real `react-dom`:

* every panel renders at once; Market Watch rows carry symbol, bid/ask, LTP, change;
* exactly three tabs in order; switching a tab does not change `activeTab` (no
  navigation);
* **the chart is not remounted across all three tab switches** (identity checked);
* filters appear only on the order tab and actually filter;
* the order table's 12 columns; Edit+Cancel on a working limit order, neither once filled;
* Positions columns, snapshot-follows (book disappears), live mark/P&L re-valuation, row
  click selects the instrument;
* Trade Book columns, one row per fill, an empty book for a filled order with no
  executions, and a source guard that the tab reads `trades` and not `orders`;
* header bands: identity/organiser/disclaimer/stream pill, all five metrics, the
  open-MTM figure moving on a market frame, six game states, and both bands carrying
  `hidden lg:flex` on their own root;
* no duplicate tables (module deleted; one blotter; one 12-column grid);
* mobile guards (no mobile module imports desktop code or `BottomBlotter`; the rail has
  four tabs and no `STOCK_DETAIL`).

`four_screen_architecture.dom.test.tsx` — retargeted to the new contract: five desktop
destinations in order, five desktop nav buttons, four mobile tabs, no
`mobile-tab-stock_detail`, the decoupling guard, and Stock Profile reachable and gated.

| Gate | Result |
|---|---|
| `npx tsc --noEmit` | clean |
| `npx vitest run` | **659 passed / 37 files** (642 before) |
| `npx next build` | OK, `/terminal` 234 kB |
| `backend/` | unchanged |

## 7. Mobile regression checks — performed, with the method

A throwaway capture harness rendered each surface against identical seeded state
**before** the change and **after** it, writing `innerHTML` to disk:

```
IDENTICAL  tabbar     (MobileTabBar)
IDENTICAL  trade      (MobileTradeView)
IDENTICAL  account    (MobileAccountView)
IDENTICAL  history    (MobileHistoryView)
IDENTICAL  ticket     (OrderTicket  — shared with mobile)
IDENTICAL  ladder     (OrderBookLadder — shared with mobile)
```

Byte-for-byte equal, all six. The harness was deleted afterwards; the lasting regression
guard is the structural assertions in §6.

Shell-level gating was also checked mechanically: every element this change adds to the
shell is behind `hidden lg:*` — the two header bands hide themselves on their own root,
the Stock Profile branch is wrapped in `hidden lg:block`, and the workspace grid is
`hidden lg:grid` (the same single `lg` breakpoint the phone views hide at). The narrow
layout therefore receives no new markup and no new pixels.

## 8. Confirmation

No mobile component was modified in a way that changes its rendered output. The only
mobile-file edit is `MobileTabBar`'s source of its item list, which produces the identical
four tabs — proven by the byte-identical capture above. No mobile layout, navigation,
component, interaction, responsive behaviour, styling or functionality changed.

## 9. Known limits of this verification

* **No browser or Playwright** exists in this environment, so nothing is confirmed by
  screenshot. Layout is pinned structurally plus the height arithmetic below.
* **The reference screenshot was unavailable** (see the note at the top). The structure
  follows the written specification and the original code.
* **Vertical fit, stated honestly.** Restoring two header bands costs ~70 px. With a
  355 px chart and a dock under it, the visible page needs roughly 890 px at full dock
  height, so a 1366×768 laptop (~660 px of viewport) requires scrolling for the last rows
  of the docked table. The tab strip itself lands on screen at every laptop height. The
  dock now compresses on short screens (`max-h-[clamp(190px,32vh,280px)]`, pure CSS,
  desktop-only) rather than pushing the workspace off screen entirely — but a
  minimize-the-header / maximize-the-workspace control is a design decision I did not take
  unilaterally, and remains the natural next step if the dock feels cramped.
