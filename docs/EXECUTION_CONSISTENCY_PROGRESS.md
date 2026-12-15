# Execution consistency hardening — progress report

**Incomplete. Not a release or capacity certification.** Baseline and issue inventory: `EXECUTION_CONSISTENCY_INVENTORY.md`. Baseline branch HEAD `10444176d41f44a9bdc678fa4f7f0a8a86a9b2bd`. Work in this report is uncommitted unless separately stated.

## Changes and status

| File | Change / participant consequence | Status |
|---|---|---|
| `backend/app/modules/matching/replay_pricing.py` | Invalid side, non-positive/non-finite replay and invalid limit are ineligible; BUY/SELL exact-limit policy remains unchanged. | FIXED AND TESTED at helper level; route coverage incomplete. |
| `backend/app/modules/scenarios/exchange.py` | Scenario submission, resting pass, and dealer top-up delegate trigger decisions to canonical replay policy; duplicate settlement and invalid tape identity/sequence are refused before dealer settlement. | PARTIALLY FIXED; real database duplicate test passes; other routes and quote freshness need further coverage. |
| `backend/app/modules/matching/service.py` | Dealer top-up receives the same replay snapshot already captured by regular matching; P2P refuses empty quantities and invalid replay context before settlement. | PARTIALLY FIXED; square-off still captures again inside order placement. |
| `backend/tests/test_replay_execution_rules.py` | Invalid replay/side, scenario trigger equivalence and real-DB repeated dealer execution tests added. The duplicate test verifies execution-row count and filled quantity, not a full ledger reconciliation. | Tests pass; not a substitute for all-route end-to-end testing. |
| `frontend/src/components/SquareOffDialog.tsx` | Network/server failures no longer assert the position is unchanged; the dialog says the outcome is unknown and requests authoritative account refresh. Definite HTTP 4xx responses are labelled rejected. | FIXED AND TESTED for a simulated mobile network timeout; full timeout/retry reconciliation and partial residual behavior remain unverified. |
| `frontend/src/__tests__/mobile_square_off.dom.test.tsx` | Exercises unknown timeout outcome and refresh through the shared dialog. | FIXED AND TESTED in jsdom, not a real network timeout. |
| `docs/EXECUTION_CONSISTENCY_INVENTORY.md`, this report | Baseline, scope, outstanding risks and measured evidence. | In progress. |

No prior tests were deleted or old expectations changed in this pass. Existing passing tests were retained.

## Regression tests

| Suite | Before | After |
|---|---:|---:|
| Targeted backend selection (15 files, listed in inventory context) | 126 passed | 135 passed, 4 warnings |
| Full frontend Vitest | 56 files, 1058 passed | 56 files, 1059 passed |
| TypeScript `npx tsc --noEmit` | not rerun as baseline | passed |
| `test_historical_replay_and_impact.py` | collection error: removed `IMPACT_WINDOW_SEC` import | not fixed |
| `test_resting_limit_tick_matching.py -x` | fails: expected touch, actual exact limit | not fixed |
| `test_square_off.py -x` | fails: expected bid, preview reports replay | not fixed |
| `test_short_selling_and_settlement.py -x` | 1 passed, forced-liquidation assertion failed after direct reference-row mutation | not fixed; root cause not established |

## Execution-route matrix: intended contract and verification gaps

| Route | Eligibility | Execution | Status |
|---|---|---|---|
| BUY/SELL MARKET | valid replay context, additional route and liquidity rules | replay forming close | regular/dealer targeted tests pass; complete matrix outstanding |
| BUY LIMIT | replay <= submitted limit | submitted limit | canonical helper and targeted replay tests pass; old route tests need controlled replay fixtures |
| SELL LIMIT | replay >= submitted limit | submitted limit | same; reservations require broader scenario/concurrency reconciliation |
| P2P | both eligible and required prices equal | common exact price | helper covered; more database route/ledger tests needed |
| Square-off | close policy and available position | replay MARKET execution | concurrency smoke tests pass; capture boundary and partial retry unresolved |
| Forced liquidation | margin policy and close execution conditions | replay MARKET execution | failing historical regression requires investigation |

## Load test / recommendation

No new load stages were run because the requested prerequisite—understanding and resolving the relevant backend regression failures and critical financial behavior—has not been met. `LOAD_TEST_REPLAY_CORRECTION.md` is an older pre-final-edit run with client concurrency capped at 25, not 25/50/100/250/500 concurrent clients. It does not measure this requested workload or square-off latency. Do not infer capacity from its participant counts.

| Concurrent clients | Order p95 | Square-off p95 | Square-off p99 | Orders/s | Error rate | Integrity |
|---|---|---|---|---|---|---|
| 25 / 50 / 100 / 250 / 500 in requested mixed workload | not measured | not measured | not measured | not measured | not measured | not verified |

A 30-minute soak was not run. Database pool/lock-wait breakdown, actual API clients and concurrent replay/account-sync measurements remain to be built and measured. Existing test evidence does not establish that 500 clients are supported, nor that square-off latency is acceptable. The 2/25/50/100 simultaneous duplicate-close service test proves only that specific duplicate-call scenario, not independent concurrent tournament clients.

**Recommendation:** do not proceed to a participant test or claim a verified concurrent-client capacity on this evidence. Resolve the remaining financial regressions, partial close/retry semantics, replay capture boundary, stale quote behavior and cross-surface reconciliation first; then run the progressive and soak tests with complete integrity checks.
