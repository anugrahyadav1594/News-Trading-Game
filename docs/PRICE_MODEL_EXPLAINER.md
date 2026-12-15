# Replay price and execution model

**Status: correction in progress; do not deploy until the remaining backend
regressions and concurrent square-off tests are complete.**

## Market price

The authoritative market price is the current forming replay candle's `close`,
exposed as `market_price`. Its `source_final_ohlc` is the immutable imported
record the candle will eventually form into; its final close is not the current
price while the candle is forming. The worker publishes the replay mark to
`fundamental_ref_price` and `official_mtm_price`. Participant orders and fills do
not move that mark. `last_traded_price` is the last actual execution and is not a
substitute for a market price.

## Execution

* A MARKET order uses the replay price captured under the instrument matching lock.
* A LIMIT BUY is eligible only when replay <= submitted limit; a LIMIT SELL only
  when replay >= submitted limit. An eligible LIMIT executes at its exact limit.
* The dealer quote is a validity gate, not the execution price. Missing quotes,
  quotes crossed by more than one tick, and selected-side quotes more than 5%
  away from replay are refused. `EMERGENCY_DISABLE_SELL_LIMIT` remains available.
* A P2P trade has one price for both legs. If the two orders' required exact
  prices differ, a balanced direct trade is impossible; it is not matched. Dealer
  liquidity can handle eligible orders separately. This avoids creating cash to
  bridge different submitted limits.
* Close previews use replay and are indicative. Execution resolves replay again
  under lock; a stale promised price cannot override it.

New `trades` and `order_executions` rows record `replay_price` and
`replay_sequence_no`. Migration `20261214_0014` leaves historical values null;
settlement records that are not replay executions can also be null.

## Reservations and concurrency

A SELL against a long position reserves shares, not cash or short margin. A second
SELL cannot use already-reserved long shares as a new short; it is refused until
the reserved shares are released. A genuinely flat position can open a short.

Submit and square-off take the game lock before the per-stock advisory lock and
stock row; the worker takes the game lock before its instrument locks. The
square-off key uses the ledger identity of the latest zero-to-positive position
transition, not the current quantity or the most recent top-up. Account-sync
outbox events for a square-off are written in its transaction and published after
commit. Duplicate square-off calls were tested with 2, 25, 50 and 100 concurrent
connections; mixed tick/order stress and pre-upgrade idempotency still need review.

## Verification status

Targeted replay, SELL reservation, square-off, outbox rollback, lock-order and
frontend tests have been run. The frontend Vitest suite passes. Several historical
backend tests still assert the removed touch/impact model, and some need fixture
redesign to move the actual replay clock rather than write reference rows directly.
A per-file sweep is therefore **not yet green**; see `notes-correction-plan.md`.
The measured load run is in `LOAD_TEST_REPLAY_CORRECTION.md` and was taken before
the final incremental edits in this working tree; it is not a final release test.
