# MTT — Complete Market Engine, Trading, Square-Off & Product Cleanup

**Technical completion report**

Branch `arena/acf763d9-news-trading-game`, based on `b4f1ca9` of `main`.
Every claim below is either backed by a command in section 13 or explicitly marked
**unverified**. Where a requirement is only partly met, it says so.

---

## 1. Root causes

The product presented itself as a news game and behaved like one, but the parts that
actually moved money were built on assumptions that break as soon as the market is a
real CSV tape rather than a generated trajectory. The defects clustered into five
root causes.

**1.1 Prices came from the wrong place.** `create_game` silently attached the `MIXED`
scenario to every new game. So even an administrator who had uploaded and mapped CSV
datasets got a *synthetic trajectory* driving the quotes — the exact thing the brief
forbids. Two paths then competed for the reference price: the replay engine (which
owned the tape) and the scenario exchange (which owned the trajectory). Whichever
wrote last won the tick.

**1.2 Nothing was quoted in a tape session.** `recompute_stock_market_metrics`
produced a bid/ask in three cases: an explicit anchor, a scenario, or the bare
player-order book. A dataset-backed game fell through to the third. In a one-seat
session the book is empty, so there was **no bid and no ask**, and every market order
was cancelled with `NO_OPPOSITE_LIQUIDITY`. The session looked alive — the chart
moved — but it could not be traded.

**1.3 Order entry was globally serialised.** `place_order` took the `games` row
`FOR UPDATE`. Order entry only *reads* that row (to check the session's phase).
Taking it exclusively meant **every order in a session queued behind every other
order**, regardless of instrument. Measured throughput was flat at ~37 orders/s and
did not improve from 50 to 500 participants — the signature of a global lock, not of
load.

**1.4 The fill path held a bucket-wide lock.** `recompute_stock_market_metrics`
synchronised the legacy 5 s / 60 s `market_price_history` rows by default, and the
fill path called it. Every order re-read and locked two rows per instrument inside
its own transaction, holding that lock for as long as the 5-second bucket lasted.
It was also called once *per fill* inside a sweep, re-running the same aggregate
query N times for an answer only the final state affects.

**1.5 Square-off identity was quantity-based.** Closes were matched to positions by
`(participant, stock, quantity)` with a "most recent square-off within 120 s"
fallback. Two partial closes of the same size were indistinguishable, so a retry
could execute the close a second time; and the 120-second window meant a *different*
intent could be silently treated as a retry.

---

## 2. Files modified

Backend, by concern (paths relative to `backend/`):

| Concern | Files |
| --- | --- |
| Matching / execution | `app/modules/matching/service.py`, `square_off.py`, `liquidity.py`, `lock_order.py`, `status_machine.py`, `schemas.py` |
| Replay / candles | `app/modules/market_data/playback.py`, `ohlc.py`, `continuity.py`, `ingestion.py`, `configure.py`, `diagnostics.py`, `audit.py`, `impact.py` |
| Pricing | `app/modules/pricing/service.py` |
| Settlement | `app/modules/settlement/service.py` |
| Engine | `app/workers/runtime.py` |
| Accounting | `app/modules/accounting/reconcile.py`, `service.py` |
| Shorting | `app/modules/shorting/service.py` |
| Tournament | `app/modules/tournament/service.py`, `universe.py`, `seed_demo.py` |
| API | `app/api/v1/admin.py`, `games.py`, `orders.py`, `ws.py` |
| Models | `app/models/game.py`, `stock.py`, `__init__.py`, `news.py` (docstring only) |
| Migrations | `alembic/versions/20261209_0012_dealer_primary_liquidity.py` |

Tests added or materially rewritten: `tests/conftest.py` (`map_datasets_for_game`,
`map_flat_dataset_for_game`), `test_order_path_cost.py` *(new)*,
`test_csv_tape_is_price_source.py`, `test_close_liquidity_policy.py`,
`test_lock_order_and_partial_close.py`, `test_no_synthetic_market_path.py`,
`test_market_clock_sync.py`, `test_market_news_and_security.py`,
`test_player_market_acceptance.py`, `test_short_selling_and_settlement.py`,
`test_tournament_scale_simulation.py`.

New tooling: `backend/scripts/load_test.py` (measured capacity harness).
New docs: this file, `docs/LOAD_TEST_RESULTS.md`.

Frontend: `src/components/NewsWirePanel.tsx` *(deleted)*,
`src/app/terminal/page.tsx`, `src/app/admin/page.tsx`, `src/app/page.tsx`,
`src/components/views/StockDetailView.tsx`, `LobbyView.tsx`,
`src/components/OrderTicket.tsx`, `TopCommandBar.tsx`,
`src/lib/api.ts`, `src/store/terminalStore.ts`, `src/types/exchange.ts`,
`src/__tests__/no_news_or_scenario_surface.test.ts` *(new)*.

## 3. Files removed / disconnected

**Deleted**

- `backend/app/modules/news/` — `catalog.py`, `schemas.py`, `service.py` (1 298 lines).
  The engine that decided what a headline *did* to a price.
- `frontend/src/components/NewsWirePanel.tsx`.
- `backend/tests/test_market_news_and_security.py::test_news_categories_divergent_macro_chains_overlap_and_reversals`
  — the news-engine regression test, deleted with its module.

**Disconnected from the product (kept as audit history — see §8)**

- `app/models/news.py` (four tables), `app/models/scenario.py`
  (`market_scenarios`, `market_trajectory_points`, `scenario_news_schedule`,
  `market_admin_overrides`), `app/modules/scenarios/`.

**Removed API surface** (all verified 404 on a live server)

| Endpoint | Was |
| --- | --- |
| `GET /api/v1/games/{id}/news` | player news feed |
| `GET/POST /api/v1/admin/news/categories` | news taxonomy |
| `POST /api/v1/admin/games/{id}/news/generate` | news generator |
| `POST /api/v1/admin/games/{id}/news/custom` | manual headline |
| `GET/PATCH /api/v1/admin/games/{id}/news[/{event_id}]` | queue |
| `POST .../news/{event_id}/approve`, `/release`, `/reverse` | editorial workflow |
| `GET /api/v1/admin/scenarios`, `/{id}/preview`, `/{id}/variations`, `/{id}/approve` | scenario authoring |
| `PUT /api/v1/admin/games/{id}/scenario` | attach a trajectory |

Payload fields removed: `news` from the reconnect snapshot, `company_news` from the
stock detail, `newsFeed` from the terminal store, `NEWS_RELEASED` from the socket
contract and from the engine's broadcast loop, `_news_pending` polling from the
worker, and the `scenario_pending` / `legacy_pending` parameters of
`tick_authoritative_game_clock`.

**Deliberately kept, and why**

- `games.news_halted` and `POST /admin/games/{id}/emergency/news-halt`. Dropping a
  column from a live table is a migration this work does not need, and the endpoint
  is a harmless no-op switch. Its continued existence is a wart; it is listed in §12.
- The news and scenario **tables**. They record what each session showed its
  participants. Dropping them is a data-retention decision, not a feature deletion,
  and it is expressly out of scope here (§8).

## 4. Architecture changes

**Before:** two competing price authorities (replay engine and scenario exchange),
news impulses layered on top, and a quoting function that fell through to an empty
order book when neither was configured.

**After:** exactly one market path.

```
CSV upload → validation → continuity report → admin approval
   → dataset mapped to instrument → replay engine (one tick/second)
       → MarketReferencePrice (the tape's price)
           → quote: reference ± per-instrument half-spread
               → player orders meet each other first (price-time)
                   → residual met by the simulated dealer
                       → ONE accounting path (cash ledger, share ledger,
                                                 borrow pool, margin)
```

- **One replay engine.** `playback_stock` is the only thing that writes
  `fundamental_ref_price`. Nothing else computes a price from a scenario, a random
  walk, or a news impulse.
- **The dealer is the price source.** `games.dealer_primary_liquidity` (default on)
  and `stocks.dealer_spread_bps` make the behaviour explicit and per-instrument.
  Turning the flag off restores pure player-versus-player matching, which is what the
  partial-fill and queue tests use.
- **Quoting always resolves.** Three cases, in order: explicit tape anchor, mapped
  dataset, legacy scenario. A dataset game no longer falls through to the book.
- **Opening quote is published at session start** from the *first* replay record.
  Before, a CSV session opened at the placeholder the game was created with
  (1000.00) and only caught up on the worker's next tick, so an order placed in the
  first second could fill at a price that appears nowhere in the file.
- **Public vs private events** stay separated in the hub: clock, quotes, candles and
  public trades are broadcast; portfolio, orders, fills, positions, cash and receipts
  go only to the owning participant. No private data is broadcast.
- **Incremental events, not snapshots.** The tick publishes changed symbols only
  (dirty flags from matching) and per-symbol candle updates; a full snapshot is sent
  only on connect/reconnect.

**Canonical lock order** (audited at runtime by `lock_order.py`):

```
games → stocks → orders → player_portfolios → player_stock_holdings
      → short_positions → borrow_pools
```

with a documented exemption for a brand-new `orders` row written after a position
row. The borrow pool is locked **only where it is mutated** (short open/cover),
never speculatively in the `place_order` prologue — that was an ABBA deadlock.

## 5. Continuity defects

The bundled CSVs are perfectly continuous, so the continuity machinery had never
actually fired in a test. Three defects surfaced when it was forced to:

1. **A spliced tape was accepted.** A fixture that jumped a price level mid-file
   passed the gate. Root cause: the gate only considered *gaps it had computed*, and
   a `BLOCK`-severity gap did not stop session start. Fixed: `blocks_session_start`
   now returns true for any `BLOCK` gap **or** any sequence hole, and the session-start
   path refuses with an administrator-facing error naming the instrument and the gap.
2. **The report could not be acted on.** The original payload was a severity string.
   It now carries, per gap: `previous_sequence_no`, `current_sequence_no`,
   `previous_close`, `current_open`, `absolute_gap`, `gap_pct`, `severity`,
   `previous_label`, `current_label`; plus `counts_by_severity`, `worst_severity`,
   `max_abs_gap_pct`, configurable `thresholds` (notice / warn / block), and
   `sequence_holes`.
3. **Fixtures were asserting against a continuous tape.** Tests that needed a price
   move edited a shared shipped dataset in place — which is both forbidden and
   shareable-state corruption. Replaced by `map_flat_dataset_for_game`, which builds
   a *synthetic* tape per instrument: flat through the historical block, then a
   gradual 0.05-grid walk in the live block. A sudden jump trips the continuity gate,
   so fixture moves must be gradual — which is itself the correct behaviour.

**Never done:** the CSV is never rewritten, and `open` is never forced to equal the
previous `close`. The gate flags; the administrator decides.

## 6. Candle formation

`formation_ohlc(source, elapsed_in_candle, key)` in `market_data/ohlc.py` is now
integrated into the dataset-backed replay path. Contract, each clause tested:

| Elapsed | Result |
| --- | --- |
| `t = 0` | exactly the source open; no body, no wick |
| `t = 1..9` | provisional; every value inside `[source.low, source.high]` |
| `t = 10` | exactly the source OHLC |

- The effective open is **always** the exact source open — it never drifts.
- The provisional close is a deterministic function of `(source, elapsed, key)`.
  There is no randomness and no clock read inside the function, so two replays of the
  same session produce identical candles.
- The source record is never mutated: `_persist_source` writes the source columns and
  the provisional shape is derived on read.
- **Cadence fixed.** The snapshot advertised `candle_update_sec: 2`, the stale value
  from before the candle rework, and `test_market_clock_sync` *asserted* that stale
  value. Both now read `CANDLE_UPDATE_SEC` from the one module that owns the cadence:
  a 10-second source interval formed over ten one-second updates, backend-authoritative.
  The frontend only renders.

## 7. Square-off defects fixed

| Defect | Fix |
| --- | --- |
| Identity was `(participant, stock, quantity)` | **Position-lifecycle identity**: `(game, participant, stock, closing_side, quantity, lifecycle_anchor)`, where the anchor is the `max(Order.sequence_num)` of the opening fill. Two identical partial closes are now distinct intents. |
| "Most recent square-off within 120 s" fallback | Removed. A retry is matched by identity or not at all. |
| Ambiguous close price | `DETERMINISTIC_FULL_FILL_AT_TOUCH` v1 in `matching/liquidity.py` — one pure function, one decision, one call. Explicit refusal reasons: `QUOTE_MISSING`, `CROSSED_BOOK`, `PRICE_CLAMPED_TO_REFERENCE` (beyond 5%). |
| Partial close reported as success | `SquareOffResult` carries flat `filled_quantity` / `remaining_quantity` plus a reason; the remainder stays open. |
| Reserved shares silently blocked a close | Explicit contract: `POSITION_SHARES_RESERVED` with `remediation: "CANCEL_RESTING_ORDERS"`. **No order is auto-cancelled and the position is never marked closed** while reserved shares block it. |
| Inconsistent lock order | Stock row `FOR UPDATE` before any position row; explicit `PlayerPortfolio` `FOR UPDATE` before `_load_position`. |
| Could report success before commit | The result is returned only after the transaction commits; idempotent retries are covered by the identity anchor. |

Every one of these reconciles against cash ledger, share ledger, borrow pool, margin
collateral, positions, order state, fills, realised P&L and valuation — see §9.

## 8. Migrations

One migration was added:

**`20261209_0012_dealer_primary_liquidity`** — adds `games.dealer_primary_liquidity`
(boolean, server default true) and `stocks.dealer_spread_bps`
(numeric, server default 12). Additive, with defaults, so existing rows keep working.
No table dropped, no column dropped, no ledger history touched. No destructive
migration was run and the production database was not reset.

Verified by upgrading an **empty** database to head — all twelve revisions apply
cleanly (see §13).

**Tables that are now unreferenced but deliberately not dropped:** `news_events`,
`news_categories`, `news_releases`, `event_impact_mappings`, `market_scenarios`,
`market_trajectory_points`, `scenario_news_schedule`, `market_admin_overrides`. They
hold audit history of completed sessions. `scenario_news_schedule.news_event_id` is
still a live foreign key, so `app/models/__init__.py` imports the news models for
mapper configuration only — the names are **not** re-exported, so no application code
can depend on them by accident. Removing these tables should be a separate,
explicitly authorised retention decision.

## 9. Backend results

```
$ cd backend && rm -rf /tmp/mtt_pg_pytest_*; /tmp/venv/bin/python -m pytest -q
280 passed, 4 warnings in 165.63s
```

33 test files. No failures, no skips, no xfails. The four warnings are third-party
(`redis.asyncio` retry deprecation and a `pytest` stash coroutine note).

Coverage of the brief's required areas, by file:

| Requirement | File(s) | Result |
| --- | --- | --- |
| Market data ingestion & validation | `test_market_data_ingestion.py` | 17 |
| Continuity report & gate | `test_market_gates_and_formation.py` | 11 |
| Candle formation | `test_market_gates_and_formation.py`, `test_historical_replay_and_impact.py` | 11 + 18 |
| Replay path / no synthetic market | `test_no_synthetic_market_path.py` | 18 |
| CSV tape is the price source | `test_csv_tape_is_price_source.py` | passed |
| Order entry & limit constraints | `test_limit_order_acceptance.py`, `test_unified_sell.py` | 16 + 14 |
| Independent long/short | `test_independent_positions.py` | 14 |
| Square-off lifecycle | `test_square_off.py`, `test_square_off_hotfix.py`, `test_lock_order_and_partial_close.py` | 9 + 15 + 13 |
| Close-liquidity policy | `test_close_liquidity_policy.py` | 18 |
| Short selling & settlement | `test_short_selling_and_settlement.py` | 2 |
| Tournament scale | `test_tournament_scale_simulation.py` | 3 |
| Order-path cost (perf regression guard) | `test_order_path_cost.py` | 4 |
| RBAC / security | `test_market_news_and_security.py` | 3 |

The 15 square-off scenarios required by the brief are distributed across
`test_close_liquidity_policy.py` (18 pure policy cases), `test_square_off.py` (9),
`test_square_off_hotfix.py` (15) and `test_lock_order_and_partial_close.py` (13);
each asserts its own reconciliation of the ledgers listed in §7.

## 10. Frontend results

```
$ cd frontend && npx vitest run
Test Files  11 passed (11)
     Tests  143 passed (143)

$ npx tsc --noEmit
(no output — clean)

$ npx next build
✓ compiled successfully — 5 static routes, terminal 86.4 kB / 200 kB first load
```

No ESLint assertions are claimed: **this repository has no ESLint configuration**, so
none was run. That is a gap in the toolchain, not in the code.

Removed from the UI: the news wire panel (terminal + stock detail), the headline
toast, the news fields in the store and the reconnect snapshot, the admin News Desk
tab with its three forms, the scenario selector/preview in the control room, and the
synthetic volatility/sentiment scale inputs. Copy that described a news game now
describes a replayed-CSV tournament.

`no_news_or_scenario_surface.test.ts` (7 assertions) scans the source tree so a stray
import cannot quietly restore any of it.

## 11. Load results

Measured with `backend/scripts/load_test.py` against a real PostgreSQL, driving the
real matching, accounting and engine code. Full output, including raw JSON, is in
[`docs/LOAD_TEST_RESULTS.md`](LOAD_TEST_RESULTS.md). **Environment: embedded
PostgreSQL, Python 3.11.2, 2 CPUs, 25-way client concurrency.** These numbers do not
transfer to other hardware.

| Participants | Orders | p50 ms | p95 ms | p99 ms | orders/s | integrity |
| --- | --- | --- | --- | --- | --- | --- |
| 50 | 100 | 476 | 663 | 711 | 48.3 | PASS |
| 100 | 200 | 412 | 525 | 536 | 59.1 | PASS |
| 250 | 500 | 430 | 563 | 618 | 57.2 | PASS |
| 500 | 1000 | 487 | 687 | 777 | 51.1 | PASS |

Replay tick, from the engine's own instrumentation (`TickMetrics.snapshot()`, the same
values the health endpoint publishes), against a **1000 ms** period:

| Participants | work p50 / p95 ms | overruns |
| --- | --- | --- |
| 50 | 76 / 98 | 0 |
| 100 | 61 / 87 | 0 |
| 250 | 63 / 77 | 0 |
| 500 | 66 / 85 | 0 |

Writing the harness is what found the two capacity defects in §1.3 and §1.4. Before
the fixes the same harness measured 24.2 / 33.8 / 32.9 / 37.5 orders/s — flat, which
is what a global lock looks like. After: 48–59 orders/s, and order p50 roughly halved
(1021 → 476 ms at 50 participants). Accounting integrity passed at every size, before
and after.

**What was NOT measured, stated plainly:**

- **Throughput does not scale with participants**, and it will not: one authoritative
  replay process per session is one `asyncio` loop on one core. What scales is the
  number of *sessions* — each gets its own process. The brief's 500-participant
  requirement is met for capacity of a single session on this hardware (work p95 at
  500 is 85 ms against a 1000 ms budget, a ~12× margin); it is **not** a claim that
  one process serves 500 *concurrent order-entry clients* at low latency, because the
  measured p50 at that size is 487 ms.
- **The WebSocket fan-out was not measured.** The harness counts frames the engine
  emitted (`broadcast_frames_last`) but opens no sockets, so no per-connection send
  cost is included. `websocket.connections_total` is 0 in every run in the results
  file.
- **The replica count was not raised.** The WS hub is in-process only; horizontal
  scale-out would need a fan-out bus and is explicitly out of scope.
- **No 250/500-participant run was made against real multiple cores.** 2 CPUs is the
  whole machine.

## 12. Remaining limitations

Honest list. Nothing here is hidden behind a green test.

1. **`games.news_halted` is dead config.** The column and its emergency endpoint
   still exist and now control nothing. Removing them needs a migration and a
   decision about the audit rows that reference the flag.
2. **Eight tables are unreferenced.** See §8. They are audit history, not dead
   weight to be dropped casually, but they will confuse the next reader unless
   someone makes a retention decision.
3. **`app/modules/scenarios/` still exists** and is still imported by
   `pricing/service.py` (for the legacy `MarketScenario` fallback branch) and by
   `settlement/service.py` (`initialize_game_scenario`). The *API* to attach a
   scenario is gone, so a new session can never take that path — but the code is
   reachable by a legacy game row, and deleting it wholesale needs the same
   retention decision as the tables.
4. **`sync_price_history` is still real code, and `market_price_history` still has a
   live reader.** The fill path no longer calls it (§1.4) and the tick maintains it
   once per bucket, but `GET /games/{id}/stocks/{symbol}/candles` serves that legacy
   5 s / 60 s series for every `interval_sec` other than 10 — the shipped frontend
   only ever asks for 10 (the candle tape), so no user-reachable path depends on it,
   but an older API client would still get real data from it. Deleting both requires
   that client to be retired first.
5. **Throughput ceiling is ~50–60 orders/s per session process** on 2 CPUs, with
   p50 latency rising with instantaneous concurrency. For a 500-seat session this is
   adequate at typical trading rates but not for a burst of 500 simultaneous clicks.
6. **No ESLint.** No config exists, so no lint was run and none is claimed.
7. **Frontend has no browser-level test.** The DOM tests use happy-dom; no real
   browser, no visual assertion, no WebSocket integration test from the client side.
8. **The load harness does not exercise settlement or square-off under load.** It
   measures order entry and the replay tick. Square-off correctness is covered
   functionally, not at scale.

## 13. Run / verify commands

**Backend tests** (needs no external services; spins up embedded PostgreSQL):

```bash
cd backend
rm -rf /tmp/mtt_pg_pytest_*          # embedded PG dirs leak otherwise
USE_EMBEDDED_POSTGRES=true AUTO_SEED_DEMO=false USE_FAKE_REDIS_FALLBACK=true \
  python -m pytest -q
```

Single file / single test:

```bash
python -m pytest -q tests/test_square_off.py
python -m pytest -q -k "partial_close" -s
```

If `python` is not your venv, substitute its path (`/tmp/venv/bin/python` in this
environment).

**Migrations** — apply the whole chain to an empty database:

```bash
cd backend
python -c "
import os, subprocess, sys, tempfile, pgserver
d = tempfile.mkdtemp(prefix='mtt_mig_')
srv = pgserver.get_server(d)
url = srv.get_uri().replace('postgresql://', 'postgresql+asyncpg://', 1)
sys.exit(subprocess.run([sys.executable,'-m','alembic','upgrade','head'],
    env={**os.environ,'DATABASE_URL':url}).returncode)
"
```

Against an existing database: `DATABASE_URL=postgresql+asyncpg://... alembic upgrade head`.

**Run the stack locally:**

```bash
cd backend
USE_EMBEDDED_POSTGRES=true AUTO_SEED_DEMO=true USE_FAKE_REDIS_FALLBACK=true \
  uvicorn app.main:app --host 0.0.0.0 --port 8001

cd frontend && npm run dev -- --port 3006
```

Admin `admin@quantrelic-mtt.in` / `MttAdmin@2026!`. Then, to trade: control room →
upload/import CSVs → map each instrument to a dataset → review the continuity report
→ start the session.

**Load test** (this is what produced §11; takes several minutes):

```bash
cd backend
python scripts/load_test.py --sizes 50 100 250 500 --per-seat 2 --ticks 20 \
  --concurrency 25
# writes docs/LOAD_TEST_RESULTS.md
```

Against an existing database instead of embedded PG:

```bash
DATABASE_URL=postgresql+asyncpg://... python scripts/load_test.py --sizes 250
```

**Frontend:**

```bash
cd frontend
npx vitest run            # 143
npx tsc --noEmit          # clean
npx next build            # clean
```

**Verify the removals yourself, on a live server:**

```bash
TOK=$(curl -s -X POST localhost:8001/api/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@quantrelic-mtt.in","password":"MttAdmin@2026!"}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')

for p in news/categories admin/news/categories admin/scenarios; do
  echo "admin/$p -> $(curl -s -o /dev/null -w '%{http_code}' \
    localhost:8001/api/v1/$p -H "Authorization: Bearer $TOK")"
done
# each must print 404
```

And the state snapshot must have no `news` key and must advertise the 1-second
cadence:

```bash
curl -s "localhost:8001/api/v1/games/$GID/state" -H "Authorization: Bearer $TOK" \
  | python3 -c 'import sys,json;d=json.load(sys.stdin);print("news" in d, d["candle_interval_sec"], d["candle_update_sec"])'
# False 10 1
```
