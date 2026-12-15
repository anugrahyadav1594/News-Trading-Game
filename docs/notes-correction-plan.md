# Critical Trading Engine Correction — working plan

Status: in progress. Branch `arena/acf763d9-news-trading-game`, base `a891f46`.

## Decisions (from ask_user)
- `exec_price` = **exact_limit**: MARKET and square-off fill at the authoritative
  replay price; LIMIT executes at its submitted limit price when the replay price
  is eligible (BUY: replay <= limit; SELL: replay >= limit). P2P/dealer fills
  collapse to the same rule (touch/price-improvement/P2P-resting-price removed).
- `dealer_gate` = **keep_gate**: keep `EMERGENCY_DISABLE_SELL_LIMIT`, adapt
  `dealer_quote_is_executable` / 5 % stale tolerance / 1-tick crossed guard /
  `assert_limit_integrity` to the replay-price authority.

## Seal decisions
- Authoritative price = the **forming candle close** (`current["close"]`)
  published by playback (`market_price` = forming close). No seqlock: worker is
  single writer and the tick's `published_prices` override is authoritative for
  account snapshots.
- `market_price` becomes the forming close. `close` != `market_price` no longer
  (they are one price). `source_final_ohlc` stays; `reference_price`/`live_price`/
  `impact` removed from active payloads. Audit keeps `reference_price` field for
  the classifier: it is the source close (not impact), so
  `IMPACT_WITHOUT_FILL` renames to `PRICE_DIVERGED_FROM_SOURCE`. Keep the old
  constant name as alias for tests that patch it? No — update tests.
- `compute_live_price` removed from the tradable/valuation path. Module stays as
  a tombstone or is deleted with its unit tests rewritten to assert the absence.
  -> Delete the overlay calls from playback + worker; keep `impact.py` pure
  functions untouched? Task says "remove obsolete `live_price`/`impact` from active
  API/WS/frontend, no hidden fallback". We'll remove the calls and payload fields,
  and rewrite the impact tests to assert the authoritative price.
- `Trade` / `OrderExecution` gain `replay_sequence_no` + `replay_price` columns
  (migration needed) and price events carry `sequence_no`.
- `snapshot_payload` / watchlist / WS carry `market_price` (forming close),
  `sequence_no`, `formation_elapsed_sec`, `is_final`, `timestamp`.

## Workstreams
1. WS1 — OHLC sole authoritative price (playback, worker, API, WS, snapshot).
2. WS2 — execution price = replay price; exact-limit policy; universal pre-mutation guard.
3. WS3 — concurrent square-off: narrow locks, idempotency, partial close, outbox publish.
4. WS4 — SELL_LONG never blocks cash (verified correct; add tests both engines + probe cleanup).
5. WS5 — frontend cleanup.
6. WS6 — tests + load test.

## Latest implementation and remaining verification

- In progress: forming close authority, replay provenance migration, exact-limit
  dealer and conserved P2P pricing, market-priced square-off, lifecycle ledger
  anchor, matching lock order and transactional square-off outbox.
- P2P exact-limit caveat: incompatible leg prices are not matched; the dealer can
  independently execute eligible orders. A single balanced trade cannot have two
  different prices.
- Frontend Vitest: 56 files / 1058 tests passed; TypeScript and Next build passed.
- Load run: see `LOAD_TEST_REPLAY_CORRECTION.md`; measured before the last incremental
  source edits, so rerun before release.
- Backend sweep is not green. The following need expectation/fixture review, not
  blind deletion: `test_crossed_book_no_invented_liquidity.py`,
  `test_exchange_core.py`, `test_historical_replay_and_impact.py`,
  `test_limit_order_acceptance.py`, `test_multiplayer_regression.py`,
  `test_pnl_accounting_regressions.py`, `test_pnl_display_vs_execution.py`,
  `test_price_moves_only_on_fills.py`, `test_resting_limit_tick_matching.py`,
  `test_sell_limit_exploit.py`, `test_short_selling_and_settlement.py`,
  `test_square_off.py`, `test_tick_partial_fill_and_races.py`,
  `test_worker_fill_sync.py`, and the timed-out `test_tournament_scale_simulation.py`.
  Several mutate a reference row while a replay-backed resolver now ignores it;
  use an actual dataset and clock to exercise price movement instead.
- Real multi-connection duplicate square-off stress passed for 2/25/50/100
  concurrent calls: one order and execution per lifecycle. Still inspect
  partial-close/retry and pre-upgrade idempotency keys. The worker
  now takes the game lock before book locks to avoid an ABBA cycle; verify the
  contention impact under simultaneous ticks and order submissions.
