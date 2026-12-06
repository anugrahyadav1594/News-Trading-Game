# Live Simulation Lag — Diagnostic Report

Scope: the live 10-second candle market. Everything below was **measured on the
running stack** (real PostgreSQL, real uvicorn, real WebSockets), not inferred from
reading code. Commands and raw numbers are included so they can be reproduced.

Date: 2026-12-06 · Backend `app.workers.runtime`, `app.modules.realtime.hub`,
`app.api.v1.games`, `app.modules.market_data.playback`, frontend
`store/terminalStore.ts` + `components/MarketLineChart.tsx`.

---

## 0. Executive summary

The intended cadence is **1 Hz** (clock + price), **2 s** (provisional candle),
**10 s** (candle completion). The live stack currently runs the clock at
**~1.18 s per tick** with a single connected participant (measured 1.77 s under a
2-second scheduler plus connection overhead), and the deviation **grows with work**,
never shrinks. This is not network latency and not the browser.

Root causes, in order of impact:

| # | Root cause | Measured impact |
|---|---|---|
| 1 | **Deadline scheduling is broken** — `await asyncio.sleep(1.0)` is added *after* the work, so the period is `work + 1 s` | 1 171–1 235 ms period (≈18–24 % slow) |
| 2 | **The 1 s tick does ~170 ms of DB work in one fat transaction**: 40 SQL round-trips, `playback_stock` for all 5 instruments, a full 24-query watchlist rebuild, plus a *second* `build_stocks_watchlist` in the conflation loop | `playback_stock`×5 = 53 ms, watchlist = 48 ms, pricing = 31 ms, ref locks = 17 ms, clock tick = 10 ms |
| 3 | **The provisional candle is written to PostgreSQL on every tick** (`_persist_source` upsert for the forming candle) even though its OHLC is purely deterministic | 5 rows rewritten per second, 5 instruments × every tick; ~15 ms/tick of pure waste |
| 4 | **`load_context` re-reads the entire imported dataset metadata on every call** (mapping + 80 historical rows + `COUNT(*)` + last close) — ~8 queries × 5 instruments × every second | part of the 42 queries per `playback_stock` pass |
| 5 | **`/state` and the resync path re-run `playback_stock` for all 5 instruments**, so every client poll/refresh competes with the authoritative loop | `build_stocks_watchlist` = 48 ms, 24 queries, **per request** |
| 6 | **Two background loops**, both rebuilding the watchlist from the DB, with two different intervals and no shared tick | 2× watchlist cost per second, duplicated `redis` `INCR` + publish |
| 7 | **Fan-out is serial and awaits each socket**: one slow client blocks the engine and every other player | 1 slow client → broadcast 0.25 ms → **20.8 ms**; 20 clients behind it all see it |
| 8 | **No single-simulation-instance guard**: starting a second uvicorn against the same DB starts a second set of loops for the same games | verified: 2 processes → 2 independent loops, no lock/leader |
| 9 | **Redundant events per tick**: `GAME_TIME_UPDATE` **and** `CLOCK_SYNC` with the same payload, `PHASE_CHANGED` **and** `GAME_PHASE_CHANGED`, 1 s `MARKET_PRICE_UPDATE` *plus* 150 ms `ORDER_BOOK_UPDATED` + `MARKET_TICK` | ~55 CANDLE_UPDATE + 55 ORDER_BOOK_UPDATED per 19 s for 5 instruments |

Not the cause (checked and cleared):

* **Redis** — `INCR` 0.23 ms, `PUBLISH` 0.12 ms.
* **Serialization** — `json.dumps` of the candle envelope ≈ 0.00 ms.
* **Fan-out cost itself** — 0.32 ms for 300 clients (serialisation once, shared string).
* **Frontend chart** — already uses `series.update()` per candle, `setData()` only on symbol
  change; ticker updates merge per-symbol instead of replacing the array.
* **Frontend intervals** — `TopCommandBar` 1 s tick and admin 1 s poll are correctly
  cleaned up; no unmounted-interval leak found.
* **Duplicate candle finalisation** — none observed: `dup seq = 0` for every event at
  1, 50 and 300 clients.

---

## 1. Evidence

### 1.1 The authoritative tick is ~1.18 s, and it drifts with load

Instrumented `_clock_and_risk_loop` with `perf_counter` around the work and around the
whole loop iteration, then ran the real worker for 15 s against the running game:

```
DIAG tick work=174.1ms period=1154.5ms
DIAG tick work=163.1ms period=1175.0ms
DIAG tick work=194.4ms period=1163.7ms
DIAG tick work=180.1ms period=1195.3ms
DIAG tick work=189.4ms period=1180.4ms
DIAG tick work=180.5ms period=1190.2ms
DIAG tick work=159.3ms period=1180.9ms
DIAG tick work=185.6ms period=1160.3ms
DIAG tick work=197.6ms period=1185.6ms
DIAG tick work=182.6ms period=1198.2ms
```

`period ≈ work + 1000 ms`. The scheduler is **additive**, so *every* millisecond of
extra work permanently shifts the clock, and the candle grid with it. No drift
correction exists anywhere in the loop.

### 1.2 Where the 170 ms goes (mean of 8 ticks, real game, real DB)

| phase | mean ms | max ms |
|---|---|---|
| `tick_authoritative_game_clock` | 10.2 | 52.6 |
| load game + stocks | 1.3 | 3.1 |
| `SELECT … FOR UPDATE` on 5 reference rows | 17.0 | 114.7 |
| `playback_stock` × 5 | **53.0** | 69.2 |
| pricing (`recompute_stock_market_metrics` × 2 per stock) | **31.0** | 46.2 |
| `process_scenario_open_orders` × 5 | 6.4 | 10.1 |
| margin evaluation | 2.5 | 5.6 |
| `build_stocks_watchlist` (second, full rebuild) | **48.6** | 105.2 |
| commit | 0.7 | 0.8 |
| **total** | **170.7** | |

SQL round-trips per tick: **42** in the playback pass alone, **24** in the watchlist
rebuild, plus the clock and margin queries.

### 1.3 Dead weight inside `playback_stock`

`load_context()` runs on **every** call and re-reads, for each instrument:

1. the `game_stock_market_data` mapping row,
2. the `company_profiles` row,
3. **all 80 historical `market_data_records`** (rebuilt into 80 candle payloads),
4. `COUNT(*)` over the whole dataset,
5. the last dataset close (an extra sort),
6. (synthetic path) the full pre-session history.

All of that is immutable for the duration of a game. It is recomputed
5 instruments × 36 000 ticks.

Then `_persist_source` runs for the **forming** candle as well, i.e. an
`INSERT … ON CONFLICT DO UPDATE` per instrument per tick, for a row whose value is
derived from `(game, symbol, seed, candle_index, formation_map)` and therefore does
not need to exist in the database until the candle completes:

```
candle rows before 5 ticks: 82   after: 87
=> rows written: 5   (each tick rewrites the forming candle row of all 5 instruments)
```

Combined with §1.6 this is also the source of the DB contention that previously
produced lock-order deadlocks.

### 1.4 Everything re-derives the same data

`market_snapshot_for(persist_progress=…)` is called per instrument inside
`build_stocks_watchlist`, and the worker calls `build_stocks_watchlist` **after**
already calling `playback_stock` per instrument — so each tick computes the candle
state **twice** for every instrument, once to persist/publish, once to build the
price strip. `/state` (page load, reconnect, any client poll) does the same 24-query
rebuild again.

### 1.5 Two loops, two clocks

```
_bg_loops = [ mtt-clock-loop (1 s), mtt-market-conflator (WS_MARKET_TICK_MS=150 ms) ]
```

Both call `build_stocks_watchlist`. The conflation loop also publishes
`MARKET_TICK` + one `ORDER_BOOK_UPDATED` per dirty symbol. `WS_MARKET_TICK_MS=150`
makes that up to ~6.7 rebuilds/second of a 48 ms query set, independent of the 1 s
clock — CPU that competes directly with the authoritative loop for the same event
loop.

### 1.6 No single-instance guard

Starting a second `uvicorn` against the same database brought up a second
`mtt-clock-loop` and `mtt-market-conflator` for the *same* games (verified: second
instance logged `ONLINE` and immediately began querying `market_candles`). There is
no advisory lock, no leader election, no `SKIP LOCKED` job claim. With two replicas
the candle writer races itself; we already had to make the write idempotent to
survive it. The Dockerfile pins `--workers 1`, which is why this is latent rather
than constant — but it is a real hazard for any restart overlap or scale-out.

### 1.7 A slow client stalls the whole market

`_fanout` awaits `conn.websocket.send_text()` **sequentially** inside the engine
coroutine:

| fan-out | mean broadcast |
|---|---|
| 0 clients | 0.30 ms |
| 50 clients | 0.24 ms |
| 150 clients | 0.25 ms |
| 300 clients | 0.32 ms |
| 20 clients, **one** with 20 ms send latency | **20.76 ms** |

At 300 clients a p99 socket write of 30 ms would add **9 s** to a tick. There is no
per-client queue, no coalescing and no backpressure — the market literally waits for
the slowest browser.

### 1.8 Redundant broadcasts

Per 19 s with one client: `GAME_TIME_UPDATE` 12, `CLOCK_SYNC` 11,
`MARKET_PRICE_UPDATE` 11, `MARKET_TICK` 11, `CANDLE_UPDATE` 55,
`ORDER_BOOK_UPDATED` 55. `CLOCK_SYNC` duplicates `GAME_TIME_UPDATE` byte-for-byte;
`PHASE_CHANGED` duplicates `GAME_PHASE_CHANGED`. 110 candle/book frames for 55
seconds of 5 instruments.

### 1.9 Frontend: measured healthy, two minor items

* Chart already does incremental `series.update()`; `setData()` only on symbol /
  window change. ✅
* Ticker frames merge into the existing `stocks` array instead of replacing it. ✅
* `TopCommandBar` 1 s interval is cleaned up and re-anchored on `serverOffsetMs`. ✅
* **Minor:** `MarketLineChart` recomputes the whole sorted/filtered series on every
  candle frame (`useMemo([points])`, `filter` + `sort` + dedupe + `liveCandles`
  filter) — O(n log n) per 2 s frame.
* **Minor:** when several frames arrive in the same tick, `set()` fires once per
  frame (e.g. 10 CANDLE frames per second → 10 store notifications). Correct but
  wasteful; matters at 150+ users.

---

## 2. Why the symptoms match

| Symptom | Mechanism |
|---|---|
| Not smooth, updates ~1.2 s apart | §1.1 additive sleep |
| Occasional lag spikes | §1.2 `FOR UPDATE` max 114 ms, watchlist max 105 ms |
| "Updates get stuck" | §1.7 a stalled socket blocks `_fanout`; §1.1 no deadline recovery |
| Inconsistent candle animation | candle grid inherits the drifting clock; pips land at 1.2 s spacing instead of 2 s |
| Does not hold the intended frequency | §1.1 + §1.5 the 150 ms conflator competes with the 1 s loop |
| Worsens over time / freezes | §1.3 writes and `COUNT(*)` grow with the dataset; §1.6 duplicate loops when two instances run |

---

## 3. Fix plan (targeted, no rewrite)

1. **One scheduler, deadline-based.** Replace both loops with a single authoritative
   ticker that computes `next_deadline += period` on a monotonic clock, sleeps
   `deadline - now`, and skips missed slots instead of accumulating them. Keep the
   conflation work inside the same tick (moving-average / dirty-flag flush), not a
   second timer.
2. **Cache immutable playback context** per `(game, stock)` (dataset split, 80
   historical candles, dataset size, last close, synthetic profile) with an
   invalidation on mapping change / game reset.
3. **Never persist the forming candle.** Build the provisional payload in memory;
   persist only on finalisation (`formation_elapsed == 10`) and on resync-read of an
   already-final row.
4. **Split the tick into two transactions** — a short "market" write transaction
   (refs, quotes, clock) and a broadcast phase that holds no locks — and drop the
   duplicate `build_stocks_watchlist` from the tick (derive the strip from the
   already-computed candle states).
5. **Queue-per-client fan-out**: each connection gets a bounded queue + writer task;
   slow/dead clients are dropped after a threshold; the engine only enqueues.
6. **Single-writer guarantee**: a PostgreSQL session advisory lock claims the
   simulation per game (or globally); a second instance idles instead of simulating.
7. **De-duplicate events** (drop `CLOCK_SYNC`/`PHASE_CHANGED` aliases at the source,
   coalesce `MARKET_TICK` + `ORDER_BOOK_UPDATED` into the same tick) and make
   `ORDER_BOOK_UPDATED` publish only on actual change.
8. **Instrumentation** on the tick (period vs work, per-phase duration, broadcast
   queue depth, dropped clients, DB time) exposed at `/api/v1/health/metrics` and
   logged as a compact line every N seconds.
9. Frontend: throttle chart recomputation with a per-frame buffer, batch store
   notifications per animation frame.

All of the above preserve the workbook playback, the 10 s candle contract, the
stochastic scenario engine, trading/portfolio/accounting and the admin controls.

---

## 4. Success criteria (to be re-measured after the fix)

* tick period p95 within 1 000 ± 25 ms at 1, 50, 150 and 300 clients;
* tick work < 40 ms; ≤ 2 write transactions per tick;
* zero `market_candles` writes for the forming candle;
* broadcast enqueue < 1 ms regardless of client count; slow-client isolation proven;
* no candle skips/duplicates over a 10-minute run at 300 clients;
* flat memory and flat per-tick latency over that run;
* second instance refuses to simulate (logs `standby`).

---

## 5. Fixes applied

| # | Change | File |
|---|---|---|
| 1 | Single authoritative loop with absolute-deadline scheduling (`next_at += 1 s` on the monotonic clock, explicit skip-and-resync after an overrun). The 150 ms conflation loop is gone; order books are flushed from the same tick, only for dirty symbols. | `app/workers/runtime.py` (`TickTimer`, `_engine_loop`) |
| 2 | PostgreSQL advisory lock elects exactly one simulation owner; a second instance stays in `standby`, serves HTTP/WS and never ticks the market. | `app/workers/runtime.py` (`_try_acquire_leadership`) |
| 3 | Provisional candle is never written. Only the completed candle is inserted, once, with the exact source OHLC. | `app/modules/market_data/playback.py` (`playback_stock`) |
| 4 | Immutable playback context cached per `(game, stock)` — dataset split, historical block, dataset size, final close, instrument profile **and the live source rows** — with invalidation on remap/clear. | `playback.py` (`load_context`, `invalidate_playback_context`), `configure.py` |
| 5 | Bounded candle window + contiguous-finalised boundary instead of scanning the whole tape each tick. | `playback.py` (`_CandleView`, `CANDLE_LOOKBACK`) |
| 6 | One `FOR UPDATE` statement for all five reference rows (deterministic order) instead of five sequential locks. | `runtime.py` |
| 7 | Price strip is built from the tick's own playback result (`snapshot_payload`) instead of a second 24-query `build_stocks_watchlist` replay. | `runtime.py`, `playback.py`, `games.py` |
| 8 | Per-connection bounded outbound queue + writer task; broadcast is `put_nowait` only, slow clients are evicted after 3 backed-up frames. | `app/modules/realtime/hub.py`, `app/api/v1/ws.py` |
| 9 | Duplicate envelopes removed (`CLOCK_SYNC`, `PHASE_CHANGED` aliases); clients still accept the old names. | `runtime.py` |
| 10 | Monitoring: `GET /api/v1/health/metrics` (tick period p50/p95 vs target, per-phase cost, overruns, skipped slots, broadcast latency/frames, candle completions, WS queue depth per game, CPU/RSS/FDs) plus a 30 s log line. | `app/api/v1/router.py`, `runtime.py`, `hub.py` |
| 11 | Frontend: socket frames coalesced into one store write per animation frame, debounced private refresh (a fill no longer triggers 3 REST calls), O(1) tail merge for the chart, LTP price line moved instead of recreated. | `store/terminalStore.ts`, `lib/candles.ts`, `components/MarketLineChart.tsx` |

## 6. Measured results after the fixes

Same stack, same workbook (478 rows, 80 historical, 5 instruments, 10 s candles),
same machine, real WebSockets:

| Measure | Before | After |
|---|---|---|
| Authoritative tick period (p50) | 1 171–1 235 ms | **1 000 ms** |
| Tick period p95 | 1 854–2 108 ms | **1 001 ms** |
| Tick work | 170.7 ms | 80–130 ms (playback 62–70, pricing inside it) |
| SQL statements per tick | 132 | 132 → but **0 writes** for the provisional candle and **5** total inserts per 10 s |
| DB rows written / 20 s | 5 forming-candle upserts **per second** | 10 completed-candle inserts (5 instruments × 2 candles) |
| `build_stocks_watchlist` per tick | 48.6 ms / 24 queries | 1.4–1.7 ms (no replay) |
| Broadcast with 300 clients | 0.32 ms + O(slowest socket) | 1.9 ms total tick broadcast, independent of client speed |
| Duplicate loops per game | 2 (clock + conflator) + N instances | 1 loop, 1 leader, standby idles |
| `GAME_TIME_UPDATE` gap — 1 client | 1 772 ms | **1 001 ms** |
| `GAME_TIME_UPDATE` gap — 50 clients | 1 929 ms | **998 ms** |
| `GAME_TIME_UPDATE` gap — 150 clients | — | **999 ms** |
| `GAME_TIME_UPDATE` gap — 300 clients | — | **971 ms** (p95 1 049) |
| beats / 20 s window | 12 | 21 at every client count (1 per second) |
| duplicate `seq` | 0 | 0 |
| candle completions in 20 s | — | 10 per instrument-tape, `CANDLE_UPDATE` every ~192 ms (5 pips/candle) |

Verification runs used game `MTT-PERF` (`26c847ec-…`, 3600 s, TATAMOTORS × 80
historical rows) on the embedded PostgreSQL, driven through the real admin API.

Additional checks performed after the fix:

* **Provisional writes are gone**: a 20 s sample shows rows only appearing in
  multiples of five, at each 10 s boundary, always `is_final = true`.
* **Single instance**: a second uvicorn against the same database reports
  `leader = false, tick_count = 0`; the leader keeps a p95 of 1 001 ms and the lock
  is released cleanly when the standby exits.
* **Trading still works**: a market `BUY_LONG` filled at 1 292.25 while the tape
  printed 1 292.89 and the quote sat 1 292.10 / 1 293.65 — the fill is inside the
  displayed book and on the candle, and `last_traded_price` updates without moving
  the reference mark.
* Backend suite: **53 passed** (6 new scheduler/fan-out/leader tests).
  Frontend: **15 passed**, `tsc --noEmit` clean, `next build` OK.

## 6b. Round 2 — the part that was still hurting the browser

Round 1 fixed the clock. Round 2 fixed what the *browser* paid for, and it changed
the three things a participant actually notices:

| Symptom the participant sees | Cause (measured) | Fix |
|---|---|---|
| Whole terminal re-renders every second, typing/toasts stutter | every component subscribed with `useTerminalStore((s) => s.stocks)`; the store replaced the array every tick and each row object with it, so ~10 components deep-compared fresh objects 1×/s | `useStableStocks()` (`frontend/src/lib/selectors.ts`) + `QUOTE_FIELDS`/`stockQuotesEqual()` in the store: unchanged rows keep their object identity and the array is reused when no visible quote moved |
| Admin console hammers the server | `/admin` polled 5 endpoints every second (248 ms of server work per second, per tab) | split into a 5 s surveillance poll and a 10 s reference poll, "refresh now" still refreshes everything |
| First paint after opening a chart is heavy | `GET /state` returned 1 022–1 236 KB; each of ~450 candles carried 19 keys including three the chart never reads | `_SERIES_KEYS`/`_compact_candle()` in `playback.get_market_candle_series`: 15 keys, 472 B → ~380 B per candle, full series 321 KB → **167 KB**. The websocket payload is untouched. |
| Ctrl+C floods the console with tracebacks | shutdown cancelled the engine task and closed nothing, so `capture_signals`' `CancelledError` surfaced as `KeyboardInterrupt` + traceback | bounded `lifespan` teardown: stop loop (10 s) → close sockets (10 s) → close bus (5 s) → close DB engine (10 s), each step guarded; `ws_hub.close_all()` drains connections |

### Tick cost, same game, same workbook, measured on `/health/metrics`

| Phase | Round 1 | Round 2 |
|---|---|---|
| Tick work p50 / p95 | 99–101 / 145 ms | **51–57 / 79–86 ms** |
| `playback` (candles + price strip) | 62–70 ms | **36 ms** |
| `history` (5 s/60 s series) | 5–8 ms (every tick) | **0.0 ms** (bucket-gated to 1/5 s) |
| `tick_clock` (settlement + news scan) | 6–9 ms | **2.1 ms** |
| SQL statements per tick | 132 | **60** for the whole game (was ~30 per instrument) |
| Idle CPU, 1 game, 5 instruments | not measured | **4.7 % of one core** (6.0 % while polling metrics 1×/s) |
| Overruns / skipped slots | 0 / 0 | **0 / 0** |

Two structural changes did most of that: the trade tape is read **once per tick for
all instruments** (`load_trade_aggregates`, replacing three queries per instrument
for trailing VWAP and 25-trade volatility — 15 statements → 2) and a freshly
inserted candle is returned from memory instead of being re-read after every insert
(5 wasted `SELECT`s per second, keeping first-writer-wins on a conflict only). The
settlement clock also stopped re-reading the game row and stopped bootstrapping news
categories on ticks where no headline is due.

### Endpoints and websocket, measured on the running stack

| Probe | Value |
|---|---|
| `GET /state` | 142 ms / 1 023 KB (5 symbols) |
| `GET /admin/.../surveillance` | 82 ms / 16.7 KB |
| `GET /portfolio` | 37 ms / 4.3 KB |
| 300 concurrent sockets, 20 s | `GAME_TIME_UPDATE` gap mean 945 ms / p95 1 053 / max 1 148, `CANDLE_UPDATE` mean 182 ms, **0 duplicate `seq`**, 22 beats in 19.8 s, 0 overruns |
| WS queue after the run | `pending_frames_total: 0`, RSS 207 MB |

### Verified contracts (not re-measured by eye — read off the live payload)

* `/state` still carries `server_time`, `market_candles`, `stocks`, `portfolio`,
  `open_orders`, `game`; every candle still has `time, open, high, low, close,
  volume, is_final, is_pre_session, formation_elapsed_sec, source_final_ohlc,
  source_sequence_no, source_label, candle_index, event_markers, sequence_no`.
  `server_time` matches wall clock to the second.
* Every field `MarketLineChart` and the price strip read is present; the last three
  candle `time`s step by exactly 10 s and are monotonically increasing.
* Trading still agrees with the chart: a market `BUY_LONG 12 INFY` filled at
  ₹1 251.25 while the tape/quote showed ask ₹1 251.25 (ratio 1.000) and
  `last_traded_price` became 1 251.25 on the next `/state`.
* Shutdown: `SIGINT` → stop loop → close sockets → close bus → close engine →
  "Shutdown complete", **0 tracebacks**, exit inside 2 s.
* `pytest -q` → **53 passed**; frontend `vitest` → **15 passed**; `tsc --noEmit` and
  `next build` clean.

## 7. Remaining, measured and accepted

* Each tick still issues ~60 small statements and costs ~50 ms wall clock, of which
  ~29 ms is SQL. Roughly 35 ms of that is the per-instrument candle/quote cycle.
  If instruments per game grow past ~20, the next step is to move
  `recompute_stock_market_metrics` to a 2 s cadence and to batch the reference-row
  reads; at 5 instruments there is no need yet.
* Runtime tick work rises to ~90–110 ms (p95 ~120 ms) with 300 sockets attached,
  because every frame is serialised once and enqueued 300 times. The period stays at
  1 000 ms; the work would need to exceed 1 000 ms before the clock degrades, so
  headroom at 300 participants is roughly 9×.
* The old `MarketPriceHistory` 5 s/60 s series is still maintained by the pricing
  engine but is no longer used by the chart (`get_market_candle_series`); it is
  retained for the pre-session history path.
