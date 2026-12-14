# Task 9 — Unified Market Price Consistency + Real-Time Performance: final report

**Branch:** `arena/acf763d9-news-trading-game` · **State at start of Task 9:** `bc9f922` · **Final commit:** see §10.

This is the closing report for the task. Parts A and B were implemented across `82cb41c`, `540e613`, `7c1b867`, `0cd8d69`; Part C was measured at 25 / 50 / 100 participants (`docs/LOAD_TEST_RESULTS.md`); Part D's 12 correctness tests are in place; Part A.1's explainer is `docs/PRICE_MODEL_EXPLAINER.md`. The SELL LIMIT hotfix (`0ba5fb4`, `437d369`, `7f63736`) landed mid-task and is reported separately; it touched the same execution code and is included in the regression counts below.

---

## 1. What the task asked for

A price shown anywhere in the terminal must be the same quantity at the same instant, without rewriting history or fabricating a trade; and the live engine must stay on its 1 s cadence as participants scale, measured rather than claimed. Explicit constraints: no rewriting historical OHLC into a close, no fabricated LTP, no reduced update frequency, no polling storms, the CDA engine's rules/idempotency/locks/invariants preserved, no participant count claimed that was not tested, and *do not mark complete merely because the UI looks correct*.

## 2. The price model, in one table

| Field | Meaning | Writer | Surface |
|---|---|---|---|
| `source_final_ohlc` (candles) | immutable historical record | ingestion, once | chart candles; **never** rewritten |
| `fundamental_ref_price` | tape reference at "now" | `playback_stock` (tick) | Historical ref |
| `live_simulated_price` | reference + executed-flow impact (bounded) | `playback_stock` from fills only | impact readouts |
| `official_mtm_price` | **the mark** — the one valuation price | tick | chart header Live, overlay line, watchlist, account valuation, bid/ask anchor |
| `last_traded_price` | last real execution | fills only | LTP slot, or `NO TRADE` when `has_trades` is false |

Full explanation, writers and per-surface table: `docs/PRICE_MODEL_EXPLAINER.md`.

## 3. Root causes fixed (Part A)

1. **Account snapshots valued at the previous tick's mark.** The tick built `price_map_override` before `playback_stock` wrote the new mark, and the override wins; every snapshot was one tick stale, widest on fill ticks. Fixed in `82cb41c`; pinned by `test_authoritative_price_map.py`.
2. **A partial/empty override valued omitted instruments at zero**, wiping market value, P&L, net worth share and margin contribution; a settled game could also lose `final_settlement_price`. The override now refines a committed baseline.
3. **The replay ledger reported every healthy tick as an engine defect** (`PRICE_MISMATCH` compared the served price against the *provisional* forming candle, firing 9 of every 10 ticks) — fixed to compare against `source_final_ohlc`, and the diagnostic rows are sampled 1-in-10 (defects/gaps always written).
4. **Chart/reference precedence.** The chart header now reads `official_mtm_price` first (fallback `market_price`); this task also aligned the watchlist, stock-detail, mobile ticket and ticket anchor onto the same precedence so all surfaces read the mark.

## 4. Performance work (Part B/C)

### Measured, not claimed — `docs/LOAD_TEST_RESULTS.md` (25 / 50 / 100 seats, 20 ticks)

| seats | tick work p50 ms (baseline → now) | tick work p95 ms (baseline → now) | SQL stmts/tick (baseline → now) | SQL ms/tick (baseline → now) |
|---|---|---|---|---|
| 25 | 131.9 → 85.7 | 214.9 → 174.0 | 206.2 → 107.2 | 61.5 → 46.3 |
| 50 | 183.3 → 73.0 | 213.8 → 97.8 | 305.2 → 107.0 | 79.7 → 32.6 |
| 100 | 297.7 → 87.0 | 336.1 → 157.1 | 507.5 → 106.2 | 133.5 → 41.9 |

**Headline:** baseline tick cost scaled with participant count (206 / 305 / 507 statements); now flat (~107). Overruns 0 at every size; accounting invariants PASS at every size; 0 failed orders (filled/resting 25/25, 50/50, 100/100). New columns in this report: p99, skipped-recent, Redis p99, WS delivery p95.

**What changed** (`540e613`, `7c1b867`, `82cb41c`): one-statement `FOR UPDATE` reads replacing per-row locks; resting-order matching batched; per-instrument recompute loop removed (the scaling cause); `lock_held=True` avoids a no-op advisory-lock round trip per instrument; diagnostic sampling; account-sync published from an outbox instead of a REST fan-out per fill.

### New telemetry (Part B gaps closed)

* **p99** on tick period, tick work, every phase, broadcast, WS delivery and Redis operations.
* **Nearest-rank percentile** (`ceil(q·n)`), not interpolated `round(q·(n−1))`: on a 60-sample window the old formula could never surface a single bad tick in p99.
* **WebSocket delivery latency** — offer → written to socket, per connection and fleet-wide (`hub.py`), including p99 and high-water max.
* **Redis latency** — per operation (publish / rate_limit / next_seq / current_seq), with error counts, exposed at `/api/v1/health/metrics` under `redis` (`redis_bus.py`).
* **Skipped ticks in a rolling 60-tick window** (`skipped_ticks_recent`) alongside the lifetime counter, so a recovery is visible.
* **Broadcast duration window** (p50/p95/p99).
* The 30 s metrics log line now prints period/work p99, skipped-recent, WS delivery p95 and Redis p99.
* `test_telemetry_signals.py` (10 tests) pins all of it, including a slow socket measuring larger delivery latency than a fast one and failed Redis calls being timed and counted.

## 5. Part D — the 12 correctness tests

**8** in `frontend/src/__tests__/unified_price_model.dom.test.tsx` (chart): mark shown as Live price not the display field; live overlay is a separate series at the mark; historical ref visible and distinct; no candle close rewritten; OHLC invariants hold; LTP `NO TRADE` without trades; real LTP distinct from mark; a later quote revision moves readout and overlay without moving candles.

**4** in `frontend/src/__tests__/unified_price_cross_surface.dom.test.tsx` (surfaces): watchlist shows the mark not `market_price`; watchlist shows `LTP —` before any trade and still shows the mark; account valuation uses the same mark (`long MTM = (mark−entry)·qty`, net worth = cash + mark·qty); an instrument with no quote is flagged unpriced and its mark is never fabricated.

These rendered-DOM tests exercise the real components and pure valuation functions; they are jsdom-level, not a live browser (the environment has no browser).

## 6. Hotfix landed mid-task (separate report already delivered)

SELL LIMIT could print at its own limit (`_fill_price` returned `max(quote, limit)`); fixed in `0ba5fb4` with a universal `assert_limit_integrity` guard before any ledger mutation, dealer executable-quote validation (`dealer_quote_is_executable`), promised-price neutralised for LIMIT orders, side-consistent trigger, structured `DEALER_FILL_ATTEMPT` logging, an emergency backend gate (default **off**) surfaced on `/health` and `/admin`, and 19 new regression tests (`test_sell_limit_exploit.py`).

## 7. Tests run (all after the final change)

**Backend — 43 files / 374 tests, all passed** (per-file sweep; the full suite never completes in this environment). Includes: limit-order acceptance 16, resting-limit tick matching 9, crossed book 2, close-liquidity 18, unified sell 14 + HTTP 7, square-off 9 + hotfix 15, P&L 16 + display-vs-execution 4, account sync/reconciliation 6, exchange core 4, historical replay 18, no-synthetic-path 18, authoritative price map 8, price-moves-only-on-fills 3, CSV tape 4, market clock 4, multiplayer 9, tick races 6, tournament scale 3, scheduler 6, deadlock 9, lock order 13, replay ×3, **telemetry 10**, **sell-limit exploit 19**, market data ingestion 21, playback acceptance 5, gates/formation 11.

**Frontend — 56 files / 1060 tests passed**, `tsc --noEmit` clean, `next build` clean.

**Load harness** — measured at 25 / 50 / 100 seats with the extended harness (SQL counts, p99, Redis, WS delivery).

## 8. Constraints honoured

* Historical OHLC never rewritten (candle close assertions, `test_no_synthetic_market_path.py`).
* No fabricated LTP (`NO TRADE` until a real execution; pinned in DOM tests).
* Update frequency unchanged: 1 s clock/price, 2 s provisional candle, 10 s completion — ticks still drive the same cadence; no polling loop added in the store (`terminalStore.ts` "no polling loop: every state transition arrives over the socket").
* CDA rules/idempotency/locks preserved: lock-order test 13, deadlock test 9, limit-order acceptance 16, partial-fill races 6; the hotfix adds a fail-closed guard without clamping.
* Only 25 / 50 / 100 seats are claimed; no other participant count is asserted anywhere.
* Completion is based on measured tick p50/p95/p99, SQL statements and the invariants — not on the UI looking right.

## 9. Not verified / remaining risk

* **No live browser** in this environment: Part D is jsdom-level DOM tests, not automated driving of a real browser.
* **Multi-replica is still single-process for WS fan-out**: `RealtimeGameHub` fans out to in-process connections and `redis_bus` has no subscriber, so a participant on a second replica would not receive frames. Documented in `PROGRESS.md §8.6`; not implemented (out of scope).
* WS delivery p95 in the tick table is 0.0 because the tick harness runs with no WebSocket clients; the account-sync table measures the same path with real connections (p99 ≤ 1.4 ms at 100 seats).
* Redis latency numbers are from the embedded/FakeRedis fallback in this sandbox; a managed Redis will have different absolute numbers (the instrumentation is what was added, not a latency claim).

## 10. Commits

Final state on `arena/acf763d9-news-trading-game`:

| SHA | Change |
|---|---|
| `bc9f922` | Task 9 baseline (after Tasks 1–8) |
| `82cb41c` | Part A defects: committed marks, partial-override valuation, false defect alarm |
| `540e613` | perf: cut the tick's round trips by a third |
| `7c1b867` | perf: don't re-acquire the advisory lock the tick already holds |
| `0cd8d69` | Part A.2: the live price as its own chart series; 8 DOM tests |
| `0ba5fb4` | hotfix: SELL LIMIT can no longer print outside its limit |
| `437d369` | SELL LIMIT restriction surfaced to ticket and admin |
| `7f63736` | hotfix test hardening (share ledger + fee-aware cash) |
| `7fcb6dc` | Part B telemetry + A.1 explainer + closing report + regenerated load results |
| `95a3e58` | Part D cross-surface tests + unified mark precedence on all display surfaces |
