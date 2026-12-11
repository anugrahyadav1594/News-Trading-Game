# P&L consistency, square-off execution and real-time account sync

Incident: a participant saw a **positive unrealised P&L**, pressed SQUARE OFF, and
received less — sometimes a loss. Balances and positions also lagged behind fills.

This document states what was wrong, what changed, and what was measured. Every
number here was produced by a command in the last section; nothing is projected.

---

## 1. Root causes (three, independent)

The symptom had one visible face and three separate causes. Fixing any two would
have left the complaint reproducible.

### 1.1 Valuation/display — the wrong number was on screen

`unrealized_pnl` was **mark-to-market**: (official mark − cost) × quantity. The
dialog then showed a close estimate that was *also* derived from the mark, so a
position could display `+95` and close for `+90` (or, with a wider spread, display
green and realise red). MTM and executable P&L are different quantities and the UI
presented one as the other.

There was a second, quieter problem: the *same* position was priced from up to
three different quote framings — the watchlist (derived from the live price with a
hardcoded 12 bps), the order path (derived from the tape reference with the
instrument's own spread), and the valuation (published columns). Three sources,
three answers, one screen.

### 1.2 Execution — the price that was promised was not the price that printed

`place_order` **re-published the touch** before filling (`matching/service.py`),
anchored on a different reference from the publisher. So the square-off preview
read bid = 100.95, and then the act of submitting the close moved the quote to
something else and filled there. The realised P&L was arithmetically correct and
did not match the number the dialog had just shown. No amount of UI work fixes this:
the execution path had to stop moving the quote it was about to print against.

### 1.3 Real-time sync — the client could be shown a stale account

`PORTFOLIO_SYNC` carried aggregates and **no position rows** — and the worker's
version of it carried only an execution id. The browser therefore called
`/portfolio` again on every private frame. With two requests in flight, an older
response could land on top of a newer one and resurrect a position that had just
been closed, or restore a pre-close P&L. In a large game this was also one REST
request per fill per participant.

---

## 2. What changed

### 2.1 One quote, one publisher

* `app/modules/pricing/quote.py` — `MarketQuote` carries every price the system
  knows, each labelled with its meaning: `source_price` (immutable replay close),
  `reference_price`, `live_price` (reference + bounded flow impact), `mark_price`
  (official MTM), `best_bid`, `best_ask`, `last_traded_price`. It also carries
  `quote_version`, `quote_timestamp` and a content `fingerprint`.
* `derive_quote()` / `snap_price()` — one framing function, so the worker, the order
  path and the watchlist cannot disagree about where the bid sits.
* The watchlist now **reads the published columns** the worker writes once per tick;
  derivation remains only as a fallback for an instrument that has never ticked.
  (A regression test caught this: the watchlist was still re-deriving its own bid.)

### 2.2 The quote cannot move under a promised close

`app/modules/matching/promised_book.py` holds quote publication for a
`(game_id, stock_id)` while a close is in flight. `place_order` accepts
`promised_price` / `promised_quote_fingerprint` / `hold_quote_publication`, stores
the promise on the order, skips the metrics recompute while held, and resumes after
the dealer block. `square_off_position` passes the promise in instead of writing it
back afterwards. Preview, execution and the dealer fill are now the same number.

### 2.3 MTM and executable P&L are separate, everywhere

Per position: `mark_price`, `best_bid`, `best_ask`, `estimated_close_price`
(bid for a long, ask for a short), `unrealized_pnl` (MTM), `executable_pnl`
(pre-fee, at the executable price), `estimated_close_fee`,
`estimated_net_close_pnl`, `quote_version`, `quote_timestamp`. Absent values are
`null` — never the mark, never zero, never `"1000"`.

### 2.4 Square-off reports the actual fill

One execution authority, long at the bid, short at the ask, tick-rounded; preview
and execution share the policy; cash and share ledgers move from the actual fill;
the receipt carries `average_price`, `filled_quantity`, `remaining_quantity`,
`realized_pnl`, `quoted_price`, `quote_fingerprint`, `price_promised_honoured`,
`fully_closed`, and a `quote` block with the semantics of each price. A partial
close is reported as partial.

### 2.5 One complete, versioned snapshot

`app/modules/accounting/sync.py` + `app/models/sync.py` +
`alembic/versions/20261211_0013_*`:

* **complete** — every cash bucket, unfunded debt, realised and unrealised
  long/short, long MV, short liability, net worth, net P&L, return %, **plus**
  `long_holdings` and `short_positions` rows, all from one valuation;
* **versioned** — `portfolio_version` is the locked portfolio row's monotonic
  counter;
* **post-commit** — a `PortfolioSyncEvent` is recorded inside the financial
  transaction and published by `publish_pending_account_syncs` afterwards.

Both transports use the same builder: `GET /portfolio` and the
`PORTFOLIO_SNAPSHOT` socket frame are the same object.

### 2.6 The client applies it atomically

`frontend/src/lib/accountSync.ts`:

* `shouldApplyPortfolio` — **older versions are refused** (equal is accepted: the
  version counts financial mutations, not ticks, so a re-read of the same version
  must still land or marks freeze at their pre-reconnect values);
* `isCurrentGeneration` — a request-generation token plus the game id, so a
  superseded read and a response issued for another game are both discarded;
* `liveLongMark` / `liveShortMark` — display-only re-derivation of mark value, MTM
  and executable P&L from the latest quote. Missing/stale quotes yield `null` and a
  `STALE`/`NO_QUOTE` badge, never an extrapolated number. Authoritative values
  (cash, quantity, cost basis, collateral, realised P&L) are only ever taken from a
  snapshot.

### 2.7 UI

* `PortfolioView` — two P&L columns: **MTM P&L** (worth on paper) and **Close
  Estimate** (net of fees, at the executable side). The summary band shows
  `MTM P&L` and `Close Estimate (net)` as separate figures, and the close estimate
  is the sum of the rows. Per-row quote freshness dot plus an account-level badge
  (quotes live/stale, account version).
* `SquareOffDialog` — three blocks: what it is worth (MTM at the mark), what you
  would get (executable bid/ask, proceeds, fee, estimated P&L), and after
  confirmation a **receipt** showing the actual print, the fee, realised P&L, and
  an explicit MTM → estimate → realised reconciliation with a note when the quote
  moved.

### 2.8 What did **not** change

Accounting formula (Available Cash + Reserved Cash + Long MV − Short Liabilities −
Unfunded Debt), average-cost basis, cash/share ledgers, idempotency keys, lock
ordering, position identity, short collateral rules, CSVs, OHLC immutability, order
types, keyboard flow and WebSocket security boundaries. No engine rewrite, no
midpoint pricing, no last-traded-as-executable, no per-tick full-portfolio
recomputation.

---

## 3. A reconciled LONG, end to end

Game fee rate 0 for this example (the fee case is covered separately by
`test_fee_bearing_close_charges_the_game_rate_on_cash_and_on_realised_pnl`).
Tick 0.05. Quote: bid 99.95 / ask 100.05, mark 100.00.

| Step | Record |
| --- | --- |
| BUY_LONG 100 @ market | fills at the **ask** `100.0500`, notional 10 005.00 |
| Mark ticks up | bid 100.95 / ask 101.05 / mark 101.00 |
| Valuation row | `avg_entry_price 100.0500`, `mark_price 101.0000`, `unrealized_pnl +95.00` (MTM), `best_bid 100.9500`, `estimated_close_price 100.9500`, `executable_pnl +90.00` |
| Square-off preview | `estimated_price 100.9500`, `unrealized_pnl +95.00`, `executable_pnl +90.00`, `quote_fingerprint 93d086482d53e7a8` |
| Execution | fills at **`100.9500`**, `price_promised_honoured true` |
| Receipt | `realized_pnl +90.00`, `fully_closed true`, `long_position_quantity_after 0` |
| Ledger | cash +10 095.00; `OrderExecution.price = 100.95`; invariants pass |

The 5.00 difference between MTM and realised is exactly the half-spread the
position would pay to exit: (101.00 − 100.95) × 100. It is explained on screen
rather than hidden.

## 4. A reconciled SHORT, end to end

| Step | Record |
| --- | --- |
| SHORT_SELL 100 @ market | fills at the **bid** `99.9500`; proceeds 9 995.00 locked, margin collateral locked |
| Mark falls | bid 97.95 / ask 98.05 / mark 98.00 |
| Valuation row | `avg_short_price 99.9500`, `mark_price 98.0000`, `unrealized_pnl +195.00` (MTM), `best_ask 98.0500`, `estimated_close_price 98.0500`, `executable_pnl +190.00` |
| Execution (BUY_TO_COVER) | fills at **`98.0500`** |
| Receipt | `realized_pnl +190.00`, `net_position_quantity 0` |
| Ledger | `borrowed_shares 0`, `sale_proceeds_locked 0`, `margin_collateral_locked 0`, portfolio `short_proceeds_locked 0`, `short_margin_locked 0`, pool `borrowed_shares −100`; invariants pass |

## 5. Mark, estimate and realised — the relationship

```
                 mark (official MTM)          executable side          actual print
long    MTM P&L = (mark − cost) × qty     executable P&L = (bid − cost) × qty     = (fill − cost) × qty − fee
short   MTM P&L = (proceeds − mark) × qty executable P&L = (proceeds − ask) × qty  = (proceeds − fill) × qty − fee
```

* **invariant, always:** realised = executable when the promise is honoured. That
  is what the publication hold guarantees, and it is asserted in
  `test_every_surface_prices_a_fixed_snapshot_identically`.
* **difference:** `MTM − executable` = the half-spread (× quantity) plus fees. It is
  never zero when a spread exists, and it is never an error.
* **when the quote moves first:** the fill prints at the *new* price and
  `price_promised_honoured` is `false`, with both numbers on the receipt
  (`test_quote_moving_between_preview_and_execution_is_reported_not_hidden`).

---

## 6. Tests actually executed

Backend (`cd backend`):

```
rm -rf /tmp/mtt_pg_pytest_* && \
USE_EMBEDDED_POSTGRES=true AUTO_SEED_DEMO=false USE_FAKE_REDIS_FALLBACK=true \
  /tmp/venv/bin/python -m pytest -q
# 308 passed, 4 warnings in 194.25s
```

New modules and what they pin:

| File | Tests | What it proves |
| --- | --- | --- |
| `tests/test_pnl_display_vs_execution.py` | 4 | the original reproduction: preview = execution = realised |
| `tests/test_pnl_accounting_regressions.py` | 16 | long and short P&L (profit, loss, mark-positive-bid-negative, weighted average, partial), the fee policy on both fill paths, cross-surface price identity, quote-moving-between-preview-and-confirm, live mark updates, snapshot completeness, independent long/short books, invariants after a mixed sequence |
| `tests/test_account_sync_and_reconciliation.py` | 6 | a fill records a sync event and publishes a complete snapshot; version rises on every mutation; duplicate square-off does not execute twice; snapshot realised = execution records; per-seat isolation; publish-budget deferral |
| `tests/test_worker_fill_sync.py` | 2 | the worker/tape fill path publishes the same complete snapshot as the HTTP path |

Frontend (`cd frontend`):

```
npx tsc --noEmit && npx vitest run
# tsc: clean
# Test Files 20 passed (20) · Tests 373 passed (373)
```

| File | Tests | What it proves |
| --- | --- | --- |
| `src/__tests__/account_sync.test.ts` | 23 | version gate (older refused, equal applied), generation/game switching, freshness states, no invented prices, MTM ≠ executable in the table, partial vs closed rows, both books of one stock, normaliser |
| `src/__tests__/account_snapshot_stream.test.ts` | 7 | `PORTFOLIO_SNAPSHOT` applied atomically with no REST read; late older snapshot refused; newer marks on an equal version applied; flat book removed; a stale in-flight REST read cannot overwrite; a response for another game discarded |

## 7. Measured load (100 / 250 / 500 participants)

Full output: [`docs/LOAD_TEST_RESULTS.md`](LOAD_TEST_RESULTS.md). Re-run:

```
cd backend && USE_EMBEDDED_POSTGRES=true /tmp/venv/bin/python scripts/load_test.py \
  --sizes 100 250 500 --per-seat 2 --ticks 3
```

| Participants | Snapshot build p50/p95 ms | WS queue→delivery p95 ms | Frames dropped (healthy client) | Dropped (backed-up client) | REST calls avoided per wave |
| --- | --- | --- | --- | --- | --- |
| 100 | 3.77 / 5.24 | 0.42 | 0 | 50 | 100 |
| 250 | 3.95 / 4.74 | 0.47 | 0 | 50 | 250 |
| 500 | 3.66 / 4.17 | 0.45 | 0 | 50 | 500 |

* **Snapshot build is flat in participant count** (3.7 → 4.2 ms p95, 100 → 500). A
  sync costs one account's valuation, not the game's — this was not true before:
  the valuation scanned every instrument and every row query scanned every stock.
* **Queue→delivery p95 is under 1 ms** at 500 connected participants.
* **Drops are counted, not hidden.** A client that cannot keep up (2 s/frame,
  4-slot queue) overflows and is reported: 50 frames dropped, 100 left pending,
  while the healthy clients in the same wave show 0 drops.
* **A publish wave is bounded to ~250 ms of work per tick** (`budget_ms`); the
  remainder stays in the outbox and is published next tick. A 500-account
  liquidation wave therefore takes several passes instead of overrunning the 1 s
  tick period. The deferred snapshot is rebuilt from committed state, so it is the
  *current* account, not a stale queued one.
* **Order submission p95:** 662 / 609 / 717 ms at 100 / 250 / 500 participants;
  ~50 orders/s; 0 failures; 100 % of marketable orders filled and 100 % of resting
  orders rested.
* **Engine tick work p95:** 272 / 176 / 232 ms against a 1000 ms period, 0 overruns.
* **Accounting invariants: PASS at all three sizes.**

Earlier, production-facing latency claims should be read from this table, not from
the older revision of `LOAD_TEST_RESULTS.md`.

## 8. What still needs browser / production verification

The sandbox has no browser, no Redis cluster and no multi-process deployment, so
the following are **not** verified and are not claimed:

1. **Visual layout** of the widened positions table (11 columns) and the receipt
   block at 1280/1440/1920 px, and the keyboard flow through the square-off dialog.
2. **Real WebSocket transport latency** through the production ingress (the number
   above measures hub → writer task, not the network).
3. **Behaviour across a real reconnect** (a dropped socket, a tab suspended long
   enough to be closed as a slow client, then resynced).
4. **Multi-process workers**: the quote-publication hold in `promised_book.py` is
   process-local, which is correct for the single-worker deployment but must be
   reviewed before running several tick processes.
5. **Long-running soak** with a live tape: the load harness runs bounded waves, not
   an hour of trading with margin calls and forced liquidations.

Not claimed, and deliberately not tested here: any statement that the system is
"fixed" in production. What is verified is the behaviour listed in §6 against a real
PostgreSQL, and the measurements in §7 on this 2-CPU sandbox.
