# Reliability upgrade — work in progress

**Not complete. Do not deploy or treat as tournament-ready.** This records the partial implementation in the working tree, not completion of the directive.

## Starting point

Fetched active branch `arena/acf763d9-news-trading-game` at `dbc398f95f38025daf098d1f434743ff3c831650`; remote and local matched and the working tree was clean.

## Changes in progress

- `matching/replay_snapshot.py` introduces an immutable snapshot of game, stock, Decimal forming close, replay sequence, UTC capture time, clock position and available dataset/source provenance. Capture fails when replay reports not started or exhausted. It uses the existing deterministic playback, not participant trades or quote prices.
- `matching/service.py`, `scenarios/exchange.py` and `matching/square_off.py` pass the captured snapshot through regular/scenario order entry and square-off dealer top-up. A real-DB test verifies one capture for a simple long square-off. The resting worker and forced-liquidation paths have **not** yet been fully migrated to this abstraction.
- `models/order.py` and migration `20261215_0015` add nullable capture timestamp, dataset ID and source sequence to trades and executions. Existing rows remain null. History includes these fields. Pytest's embedded database applies Alembic on startup; a populated-database downgrade/upgrade round trip has not been tested.
- Square-off wraps order creation/settlement in a nested transaction and refuses a result that is not fully filled. A failure-injection test runs a real financial execution, makes its result appear incomplete, and checks rollback of cash, shares, order/execution and ledger row counts even when the caller catches the exception. This is **not** a test of an actual partial P2P plus failed dealer fill, full short collateral rollback, or all failure points after the savepoint.

## Verification actually run

- `cd backend && /tmp/bvenv/bin/python -m pytest tests/test_replay_execution_snapshot.py tests/test_replay_execution_rules.py tests/test_csv_tape_is_price_source.py tests/test_market_clock_sync.py tests/test_authoritative_price_map.py tests/test_close_liquidity_policy.py tests/test_square_off_hotfix.py tests/test_square_off_concurrent_replay.py tests/test_lock_order_and_partial_close.py tests/test_unified_sell.py tests/test_unified_sell_http.py tests/test_replay_exactness.py tests/test_replay_diagnostics.py tests/test_replay_audit_payload.py tests/test_order_path_cost.py tests/test_player_market_acceptance.py -q --disable-warnings`: 138 passed, 4 warnings. This was before the final added exhaustion test.
- `cd backend && /tmp/bvenv/bin/python -m pytest tests/test_replay_execution_snapshot.py -q --disable-warnings`: 4 passed, 2 warnings after adding the exhaustion test.
- No full backend sweep or frontend suite was run in this pass. Existing known failures/collection errors are described in `EXECUTION_CONSISTENCY_INVENTORY.md` and remain unresolved.

## Critical unfinished items

1. Migrate the resting worker and forced liquidation to the shared immutable context without introducing lock inversion; do not independently recapture when a context is supplied. Establish replay-backed margin decisions and deterministic partial cover/retry behavior.
2. Centralize and test quote identity, freshness, version and sequence checks. Existing quote data does not currently provide all requested provenance; do not invent a sequence or weaken fail-closed requirements.
3. Finish all-or-nothing square-off, including real P2P plus dealer-failure rollback, historical/failed operation identity, durable failure receipt/retrieval, post-savepoint failure handling, short collateral/borrow reconciliation and no residual worker order. Current lifecycle order identity is not the requested durable operation-state mechanism.
4. Migrate old historical/impact, resting-limit, square-off and forced-liquidation tests rather than removing them. Validate replay independence against another participant's valuation and complete the cross-surface audit.
5. Validate migration against populated data, run complete regression and concurrency suites, and measure performance only after financial invariants pass. No new 500-client or soak test has been run.

No release or capacity recommendation can be made from the targeted tests. The work must not be represented as a complete atomic execution upgrade.

## Continuation

The worker now reuses the published playback result for resting matching and
passes a sealed replay context to tick-driven margin evaluation/forced order
entry. A real partial P2P square-off followed by unavailable dealer completion
was observed and rolled back, including both participants' balances, shares,
order/execution/trade and ledger row counts. Square-off receipts now expose
captured replay price, sequence and timestamp, including successful replays.
These additions do not complete the earlier outstanding requirements; see
`RELIABILITY_UPGRADE_REPORT.md` for the latest results and blockers.
