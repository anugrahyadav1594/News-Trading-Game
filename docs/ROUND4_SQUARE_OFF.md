# Round 4 — Two-button Order Entry + Instantaneous SQUARE OFF

Branch: `arena/acf763d9-news-trading-game` · Commit: `3a7c6ae` (pushed) · `main` untouched.

## 1. What changed conceptually

Closing was never an *order you compose* — it's a state change on a position you already
hold. So order entry is now exactly **BUY** and **SHORT SELL**, and every close goes
through a **SQUARE OFF** action on the open-position rows, which derives side, quantity
and MARKET execution on the server.

## 2. Files modified

Backend (`backend/`)
| File | Change |
|---|---|
| `alembic/versions/20261206_0008_order_remark_square_off.py` | **new** — adds `orders.remark` |
| `app/models/order.py` | `remark: String(32) nullable` |
| `app/models/enums.py` | `ExecutionKind.SIMULATED_LIQUIDITY_TRADE` |
| `app/modules/matching/square_off.py` | **new** ~470 lines — preview + execute engine, 120 s replay-on-flat, portfolio snapshot, realized P&L |
| `app/modules/matching/schemas.py` | `OrderResponse.remark`, `SquareOffRequest{note?, expected_side?}` |
| `app/modules/matching/service.py` | seller-leg skip for non-long/short intents; `serialize_order` emits `remark` |
| `app/api/v1/orders.py` | 2 routes; `GET /trades` now returns `remark` (outer-join to `orders`) |
| `app/modules/accounting/reconcile.py` | signed simulator terms for `SIMULATED_LIQUIDITY_TRADE` |
| `tests/test_square_off.py` | **new** — 9 tests (6 service, 3 HTTP) |

Frontend (`frontend/src/`)
| File | Change |
|---|---|
| `components/OrderTicket.tsx` | rewritten: 2 intents, closing controls/presets/auto-switch **deleted** |
| `components/SquareOffDialog.tsx` | **new** — read-only confirmation dialog |
| `components/BottomBlotter.tsx` | `Actions` column + SQUARE OFF, `square off` Trade Book sub-label |
| `components/views/PortfolioView.tsx` | `Actions` column + SQUARE OFF |
| `lib/api.ts` | `previewSquareOff`, `squareOff`, `remark` on orders & trades |
| `lib/format.ts` | `isIntentPermittedInStatus` (MAIN_TRADING only) + `isSquareOffPermittedInStatus` |
| `types/exchange.ts` | `SquareOffPreview`, `SquareOffResult`, `OrderRecord.remark`, `TradeRecord.intent/remark` |
| `components/OrderBookLadder.tsx`, `TopCommandBar.tsx`, `views/LobbyView.tsx`, `store/terminalStore.ts` | copy/behaviour retargeted to BUY + SQUARE OFF |
| `__tests__/format_and_margin.test.ts` | phase matrix + square-off-permitted assertions |
| `docs/PROGRESS.md` | round-4 section |

## 3. Endpoints created / modified

**Created** (seat-scoped, both 422 outside `MAIN_TRADING` / `SHORT_SETTLEMENT`):

- `GET /api/v1/games/{game_id}/positions/{symbol}/square-off` → preview
  `{symbol, side, quantity, closing_side, intent, estimated_price, estimated_proceeds,
  best_bid, best_ask, spread, unrealized_pnl, net_position_quantity,
  execution:"MARKET (IMMEDIATE)", remark:"SQUARE OFF", price_is_indicative:true}`
  — 422 `No open <SYMBOL> position to square off.` when flat.
- `POST /api/v1/games/{game_id}/positions/{symbol}/square-off`
  body `{note?, expected_side?}` →
  `{…status, requested_quantity, filled_quantity, remaining_quantity, average_price,
  filled_notional, realized_pnl, net_position_quantity, fully_closed,
  idempotent_replay, warnings[], order_id, client_order_id, sequence_num,
  executed_at, portfolio{…}}`

**Modified**: `GET /games/{id}/trades` — added `remark`.

## 4. Database changes

One nullable column, no new tables: migration `20261206_0008` → `orders.remark VARCHAR(32)`.
Applied live (`0007 → 0008` logged on startup). `remark = "SQUARE OFF"` is the audit label;
it is the *only* new persisted state.

## 5. Frontend changes

- **OrderTicket** — two buttons only. SELL LONG / BUY COVER, their MAX / COVER-ALL presets
  and the phase auto-switch are removed from the code, not hidden. A cash-shortfall note
  and a pointer to SQUARE OFF replace the old closing UX.
- **SquareOffDialog** — CANCEL / CONFIRM. Read-only: side, quantity (*entire position*),
  "Market order — immediate", indicative price + estimated value, average entry,
  unrealized P&L, bid/ask. Explicit "price is indicative" warning; `PROCESSING` while in
  flight (button disabled → double-click can't fire twice). Success toast: executed qty,
  average price, realized P&L. Failure: real server message + "position unchanged".
- **Positions tables** (`BottomBlotter`, `PortfolioView`) — `Actions` column with
  SQUARE OFF, disabled outside trading/settlement with a reason tooltip, per-row
  `PROCESSING` state, refresh on completion.
- **Audit display** — Order History shows a `SQUARE OFF` badge and `MARKET`;
  Trade Book shows a distinct `square off` sub-label (server `remark`, not a guess).

## 6. Accounting tests

`verify_game_accounting_invariants` extended for `SIMULATED_LIQUIDITY_TRADE` with *signed*
simulator terms (folded into admin settlement it double-counts gross — deliberately not done).

Identities, unchanged:
- shares: `total_long − total_short_open − admin_settled_qty + sim_shares_out == n_players × initial_allocation_shares`
- cash: `total_player_cash + admin_cash_collected + total_fees − sim_net_inflow_to_players == n_players × initial_cash`

Asserted in the service tests after both a long and a short close, and checked on the live
stack via `GET /admin/games/{id}/surveillance` → `accounting_integrity.passed = true`,
`violations: []` after both flows.

## 7. Execution test results

**Automated** — `tests/test_square_off.py` **9 passed**; full backend **62 passed** (64.46 s);
frontend vitest **16 passed**; `tsc --noEmit` clean; `next build` clean
(`/terminal` 76.6 kB, 192 kB first load).

The 9: long close on the bid; short close on the ask with borrow/margin/proceeds zeroed;
wrong `expected_side` → 422; preview 422 when flat; duplicate POST → same `order_id`,
`idempotent_replay=true`, no new order/trade; non-`MAIN_TRADING` → 422; plus service-level
preview/execute/P&L assertions.

**Live end-to-end** (real API, embedded Postgres, simulated market running):

| Step | Result |
|---|---|
| `BUY 40 SUNPHARMA` @ market | FILLED 40 @ 2005.85 (the ask) |
| preview | `LONG`, qty 40, `SELL`, est. 2003.45 (the bid), `MARKET (IMMEDIATE)` |
| POST square-off | **200 in 79 ms**, FILLED 40 @ **2003.25**, `realized_pnl −104.00`, `fully_closed`, `net_position_quantity 0` |
| portfolio | `SUNPHARMA total_shares = 0`, cash 500000 → 499896 (−notional, exact) |
| duplicate POST | same `order_id`, `idempotent_replay=true`, qty 40, **no new order/trade** |
| Order History | `SUNPHARMA SELL MARKET FILLED SQUARE OFF 40 @ 2003.25` |
| Trade Book | `SELL 40 @ 2003.25 intent=SELL_LONG remark=SQUARE OFF` on the close, `remark=None` on the open |

| Step (short) | Result |
|---|---|
| `SHORT SELL 30 TATAMOTORS` | FILLED 30 @ 1296.20; borrowed 30, proceeds 38886, margin 19443 |
| preview | `SHORT`, qty 30, `BUY`, est. 1297.75 (the ask) |
| POST square-off | 200, FILLED 30 @ 1299.05, `realized_pnl −85.50`, `fully_closed`, warnings `[]` |
| after | `borrowed_shares 0`, `sale_proceeds 0`, `margin_collateral 0`, `unrealized_pnl 0`, cash restored |
| Trade Book | `BUY 30 @ 1299.05 intent=BUY_TO_COVER remark=SQUARE OFF` |
| surveillance | `accounting_integrity.passed = true`, `violations: []` |

**Shipped bundle check** — the served `terminal/page.js` contains `SQUARE OFF` (12),
`Square Off` (4), `SHORT SELL` (5), `previewSquareOff` (2), `MAX` (0); the only
`SELL LONG` / `BUY COVER` occurrences are the source comment explaining their removal.

## 8. Remaining issues (honest gaps)

1. **No browser render check.** Chromium cannot be installed in this sandbox, so the dialog
   is verified at type/payload/build level and by inspecting the shipped bundle — not
   pixel-by-pixel, and not by clicking it in a real browser.
2. **Liquidity depth.** The close is exercised on the scenario-liquidity path; a
   pathologically thin book is covered only through the fail-safe branch (position left
   intact, error returned), not by a deliberate partial-fill scenario.
3. **Replay window is time-bounded (120 s).** A duplicate click replays within 120 s;
   after that the position is flat and the API correctly answers 422 rather than
   pretending to trade again. That is by design, but worth knowing.
4. The round-4 flows were validated against the demo/perf game reopened for the test; the
   real 478-row administrator workbook was still not available for a square-off run.
