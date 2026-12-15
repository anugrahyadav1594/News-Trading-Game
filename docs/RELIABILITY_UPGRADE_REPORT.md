# Trading reliability upgrade — partial implementation report

**Status: INCOMPLETE. Do not deploy or use for a controlled tournament test.** The required backend regression suite is not green. This work does not establish 500-client capacity or complete atomic square-off, quote freshness, forced liquidation or idempotency guarantees.

## Scope and implementation

The branch was fetched at `dbc398f95f38025daf098d1f434743ff3c831650`; local and remote matched before these changes. The following changes are being delivered as work in progress, not as a completed release:

| File | Change and intended effect | Status |
|---|---|---|
| `backend/app/modules/matching/replay_snapshot.py` | Immutable Decimal-valued replay context captures game/instrument, forming close, sequence, UTC capture time, clock position and available dataset/source sequence. Rejects invalid, not-started and exhausted playback. | PARTIALLY VERIFIED; resting tick and ordinary submission paths covered, not every risk/settlement path. |
| `backend/app/modules/matching/service.py` | Uses a supplied replay snapshot or captures one under the instrument lock; dealer and P2P use it for execution and provenance. | PARTIALLY VERIFIED; more P2P and liquidation tests remain. |
| `backend/app/modules/scenarios/exchange.py` | Scenario order and dealer settlement use the captured context; resting matching can seal the worker's existing playback without rereading. Exhausted playback prevents fills while expiry remains possible. | PARTIALLY VERIFIED; quote freshness/sequence validation remains incomplete. |
| `backend/app/workers/runtime.py` | Passes its existing playback result to resting matching and provides tick snapshots to margin evaluation, without altering the published-price map. | PARTIALLY VERIFIED; mixed workload and contention not measured. |
| `backend/app/modules/shorting/service.py` | When called by the worker, margin evaluation and forced order use its captured replay mark; missing valid snapshot skips tick-driven liquidation. | PARTIALLY FIXED; direct calls still read official MTM, partial-cover/idempotency and the failing margin regression remain unresolved. |
| `backend/app/modules/matching/square_off.py` | Carries one snapshot into order placement, rolls back incomplete order settlement using a savepoint, and includes replay price/sequence/capture time in receipts and successful receipt replays. | PARTIALLY FIXED; durable failure-operation identity, replayed historical partials, full failure scope and short/P2P/dealer concurrency require more work. |
| `backend/app/models/order.py`, `backend/alembic/versions/20261215_0015_replay_capture_provenance.py` | Adds nullable replay capture timestamp, dataset ID, source sequence on trade and execution records. Historic rows remain NULL; no backfill. | Fresh embedded test database applied migration. Populated upgrade/downgrade and production migration state not verified. |
| `backend/app/api/v1/orders.py` | Trade-history execution payload adds capture time, dataset and source sequence. | Additive API change; frontend tests pass. |
| `backend/tests/test_replay_execution_snapshot.py` | Tests immutability, fixed-clock provenance, replay exhaustion, one-capture square-off, receipt replay, injected failure rollback and actual partial P2P rollback of both participants' balances, shares and ledger/order/execution/trade counts. | PASS on embedded PostgreSQL. It does not prove all failure paths or short collateral rollback. |
| `docs/RELIABILITY_UPGRADE_WORK_IN_PROGRESS.md`, this report | Records implementation progress, results and blockers. | Current, not a release certificate. |

No old tests were deleted or modified in this change. The old impact and touch-price tests still need careful migration to controlled replay; their failures are not being hidden or automatically classified as harmless.

## Test results

The backend was swept **per file** using `timeout 25 /tmp/bvenv/bin/python -m pytest "$f" -x -q --disable-warnings` for each `tests/test_*.py` (46 files; before the last additive receipt/identity adjustments). Results: **31 files passed, 13 failed, 1 collection error, 1 timed out**. `-x` stops at the first failure in each file, so this is not a full count of failing tests. Raw logs were written to `/tmp/qra-final-sweep/` in this sandbox and are not a durable project artifact.

Failed files: `test_crossed_book_no_invented_liquidity`, `test_exchange_core`, `test_limit_order_acceptance`, `test_multiplayer_regression`, `test_pnl_accounting_regressions`, `test_pnl_display_vs_execution`, `test_price_moves_only_on_fills`, `test_resting_limit_tick_matching`, `test_sell_limit_exploit`, `test_short_selling_and_settlement`, `test_square_off`, `test_tick_partial_fill_and_races`, and `test_worker_fill_sync`. `test_historical_replay_and_impact` failed collection due to removed `IMPACT_WINDOW_SEC`; `test_tournament_scale_simulation` exceeded the 25-second per-file bound. Several first failures assert the superseded touch/impact behavior, while others—including forced liquidation and the P&L fixture—require investigation and must not be dismissed.

After the receipt/identity changes, ran:

- `cd backend && /tmp/bvenv/bin/python -m pytest tests/test_replay_execution_snapshot.py tests/test_replay_execution_rules.py tests/test_market_clock_sync.py tests/test_square_off_hotfix.py tests/test_square_off_concurrent_replay.py tests/test_unified_sell.py tests/test_unified_sell_http.py tests/test_authoritative_price_map.py -q --disable-warnings` — **76 passed, 0 failed, 0 skipped, 3 warnings**.
- `cd frontend && npx vitest run --reporter=dot` — **56 files, 1059 passed, 0 failed**. Run before the last backend-only context identity check; no frontend source changed in this pass.
- `cd frontend && npx tsc --noEmit` — **passed**.
- `git diff --check` and `python -m compileall -q backend/app` — **passed** at the recorded checks.

No complete backend pass, frontend Next build, migration round-trip, or production deployment was performed in this pass.

## Unresolved financial and operational blockers

1. Quote identity, quote age, version, spread and replay sequence are not centralized/fully enforced. The existing reference `updated_at` is not a reliable dedicated quote publication timestamp; a safe solution needs an explicit publication contract and migration rather than guessing.
2. Direct margin evaluation still reads `official_mtm_price`; forced-cover partial/retry behavior and financial reconciliation remain unresolved. The failing forced-liquidation test must be migrated using actual replay, not manually pinned marks.
3. Square-off uses the existing order/idempotency infrastructure. It does not yet have the requested durable operation-state/failure receipt and retrieval mechanism. Prior partial orders, short collateral, outbox failure, concurrent mixed traffic, and all post-savepoint failures need proof. Its outer API transaction must be allowed to roll back on failure.
4. Replay-independent participant P&L, cross-surface consistency, all execution routes and obsolete impact suite need additional tests. A captured timestamp is provided on receipts, but the user-visible result is not proof of full lifecycle durability.
5. The existing load report used a maximum of 25 concurrent service tasks, not 500 actual clients. No new progressive concurrent-client traffic or 30-minute soak was run because financial regressions remain. No latency or capacity estimate is supplied.

## Recommendation

**Not safe for another controlled participant test.** Highest verified tournament-client capacity is unknown; 500 concurrent clients were not tested; square-off p95/p99 are not measured; financial invariants have not been established across the whole requested workload. Complete the blockers and rerun full correctness verification before load progression or release.
