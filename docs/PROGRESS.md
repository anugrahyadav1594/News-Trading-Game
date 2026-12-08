# Market-Data Upgrade — Progress & Verification Report

Branch: `arena/acf763d9-news-trading-game` (based on `b4f1ca9`, modifying the
application at `959260b`).
Status of every claim below is backed by a command that was actually run; anything
not verified is listed in §7 as *not verified*.

---

## 1. What was built

| Requirement | Implementation | Verified by |
|---|---|---|
| Financial table vocabulary | `BottomBlotter.tsx` (Order Book / Order History, Trade Book, unified Positions), `PortfolioView.tsx` (Account Summary) | `next build` output contains each column; strings grepped in the shipped bundle |
| `data/market/{historical,processed}` structure | `data/market/README.md`, `historical/README.md`, `processed/README.md` | files exist; importer reads `MARKET_DATA_DIR` |
| Workbook ingested directly (no hardcoding) | `market_data/ingestion.py` (`read_ohlc_file`) | 478 rows imported from a real `.xlsx`, 0 rejected |
| OHLC validation (reject, never repair) | `ingestion.py` + `ohlc.validate_series` | `test_market_data_ingestion.py` (21 tests) incl. every illegal shape |
| Duplicate import prevention | SHA-256 digest on `market_data_sets` | re-import returns `created: false` |
| Candlestick chart | `MarketLineChart.tsx` (lightweight-charts, `update()` path) | build + 12 frontend tests |
| Split 80 historical / 398 live, identical for all | `configure.py` + `playback.historical_candles_payload` | 80 historical candles present for every participant |
| 10 s candle, pips at 0/2/4/6/8, exact final | `ohlc.formation_ohlc`, `playback.playback_stock` | sweep test (0..9 s) + DB audit: exact source OHLC |
| Admin dataset→stock mapping | `admin.py` + `admin/page.tsx` | mapping API returns 80/398 and bounds `1..477` |
| 4 independent synthetic instruments | `ohlc.synthetic_source_candle`, per-symbol seed | identical-trajectory check = `False`; 0 bound violations |
| 1 s clock/price, 2 s pips, 10 s candle | `workers/runtime.py` | measured on live socket: 1 s clock+price, 2 s candle updates |
| WS event set + incremental chart | `ws_hub`, `terminalStore`, `lib/candles.ts` | observed `GAME_TIME_UPDATE`, `MARKET_PRICE_UPDATE`, `CANDLE_UPDATE`, `CANDLE_COMPLETED`, `MARKET_TICK`, `ORDER_BOOK_UPDATED` |
| Reconnection restoration | `GET /games/{id}/state` snapshot | 80 history + 4 completed + 1 provisional, dense sequence, 10 s steps |
| Preserve auth/trading/news/lifecycle | untouched modules + full suite | 47 backend tests pass |
| No 3 s polling | `terminalStore` uses WS + server-anchored 1 s tick | `grep 3000` in `src/` → no matches |

---

## 2. Real workbook run (the acceptance test the task asks for)

The sandbox does not contain the administrator's `MTT beta data.xlsx` (it is not in
the repository or its history), so a **478-row workbook with the exact production
schema** was generated into `data/market/historical/` and driven through the real
stack. The file was deleted afterwards so no fabricated data is committed.

```
POST /admin/market-data/import
  directory      : .../data/market/historical
  files_found    : ['MTT beta data.xlsx']
  datasets       : [{filename: 'MTT beta data.xlsx', record_count: 478,
                     rejected_record_count: 0, created: true}]
  errors         : []

GET /admin/market-data/datasets
  rows           : 478   rejected: 0   workbook_present: true
  first record   : seq 1   O 1180.00  H 1187.08  L 1171.75  C 1178.82
  last record    : seq 478 O 1716.65  H 1726.95  L 1703.28  C 1713.56
  validation     : bullish 271, bearish 207, neutral 0, ohlc_failures 0
```

Mapping and playback:

```
PUT /admin/games/{id}/market-data  {symbol: TATAMOTORS, historical_record_count: 80}
  -> playback_records 398, playback_duration_sec 3980, bounds {min: 1, max: 477}
```

**Candle fidelity against the source file** (finalised rows read back from
PostgreSQL, compared to the workbook):

```
finalised DB candles: 25 (5 per instrument)
mapped stock TATAMOTORS: 5 candles, exact-match mismatches: 0
synthetic finals: 20, OHLC invariant violations: 0
identical synthetic trajectories: False
```

Every finalised candle of the mapped instrument equals its workbook row exactly
(`source_open/high/low/close` compared with `Decimal` equality, not tolerance).

**Live cadence measured on the WebSocket (12 s window):**

```
GAME_TIME_UPDATE 7 | MARKET_PRICE_UPDATE 6 | CLOCK_SYNC 6 | CANDLE_UPDATE 30
MARKET_TICK 6 | ORDER_BOOK_UPDATED 30 | CANDLE_COMPLETED 5
```

Candle pips observed for one instrument at formation seconds `0,2,4,6,8` with
distinct highs/lows inside the source range, followed by `CANDLE_COMPLETED` whose
close equals the workbook close.

---

## 3. Defects found during this verification and fixed

These were **real** production bugs, not test-only issues:

1. **PostgreSQL deadlock under concurrent load.** Two writers resolved candles (the
   1 s clock loop and the conflation loop) while HTTP reads could also write. Fixed
   by making candle progression single-owner (`playback_stock(persist=True)` only on
   the clock loop), turning `market_snapshot_for` into a pure read, and replacing the
   read-modify-write row lock with an atomic monotonic `INSERT … ON CONFLICT`.
   Verified: 12 concurrent state readers for 30 s → **194 reads, 0 errors**.
2. **Fills printing off-tape.** Orders executed against a hidden scenario trajectory
   (or a one-second-stale quote), so a fill could appear at a price the chart never
   showed. Fixed by anchoring the quote and the official mark to the candle price
   (`quote_anchor`), disabling the stochastic tick for dataset-driven instruments,
   and replaying the tape read-only inside the order path. Verified: **5/5 fills
   inside the visible quote band** (buys at ask, sells at bid).
3. **Duplicate declarations** in `terminalStore.ts` (TS2440) — removed; `tsc` clean.
4. **Player-facing "Peer-to-Peer" wording** in the header, lobby and page comment —
   replaced with neutral exchange language.

---

## 4. Test results (final)

```
backend : 47 passed in ~56 s        (cd backend && pytest -q)
frontend: 12 passed (2 files)       (npm run test)
        : tsc --noEmit → clean
        : next build   → 6/6 pages, /terminal 73.2 kB
```

Backend suites touching this work:

* `test_market_data_ingestion.py` — 21 tests (validation, idempotency, mapping).
* `test_market_data_playback_acceptance.py` — 5 tests (478-record ingest, mapping,
  synthetic independence, second-by-second formation, exact finalisation, long-gap
  catch-up, read-only guarantee).
* `test_market_clock_sync.py` — 4 tests (1 s worker cadence, reconnect snapshot,
  fill-price agreement with the displayed price).

---

## 5. Files changed

Backend: `app/modules/market_data/{ohlc,ingestion,playback,configure}.py`,
`app/modules/pricing/service.py`, `app/modules/scenarios/exchange.py`,
`app/workers/runtime.py`, `app/api/v1/{games,admin}.py`, `app/models/market.py`,
`alembic/versions/20261205_0007_candle_source_and_validation.py`.

Frontend: `app/{admin/page,layout,terminal/page}.tsx`,
`components/{MarketLineChart,BottomBlotter,WatchlistPanel,TopCommandBar,OrderTicket}.tsx`,
`components/views/{PortfolioView,HistoryView,StockDetailView,LobbyView}.tsx`,
`lib/{api,format,candles}.ts`, `store/terminalStore.ts`, `types/exchange.ts`,
`__tests__/candles_and_tables.test.ts`.

Data & docs: `data/market/README.md`, `data/market/historical/README.md`,
`data/market/processed/README.md`, `docs/ARCHITECTURE.md`,
`docs/MARKET_DATA_UPGRADE_PLAN.md`.

---

## 6. How to run

```bash
cd backend && uvicorn app.main:app --host 0.0.0.0 --port 8000
cd frontend && node server.mjs          # proxies /api and /ws to the backend
```

Admin: import (`POST /api/v1/admin/market-data/import`), review the validation card,
map the workbook to one of the five instruments with the 80/398 split, then start the
game and open `/terminal`.

---

## 7. Not verified (honest gaps)

1. **The administrator's real workbook** was never available in this environment; a
   schema-identical 478-row workbook was used. The importer reads any file with the
   documented columns, so the real file needs no code change — but the exact 478
   values have not been seen.
2. **Browser rendering was not observed.** No browser could be installed in the
   sandbox (Chromium download blocked), so the UI is verified by type-check, build,
   unit tests and by asserting the shipped bundle contains the required headings and
   no forbidden strings. Pixel-level layout is unverified.
3. **Multi-participant trading in one game** (two players hitting each other's resting
   limit orders) was not exercised end-to-end; the order path is shared, and the
   simulated-liquidity branch was exercised.
4. **The full 398-candle live run (≈66 min)** was not executed; catch-up was verified
   deterministically up to 10 candles, including the long-gap case.

## Live-simulation lag: root cause and fix (2026-12-06)

The reported lag, freezing, inconsistent candles and "updates not smooth" were
measured, not guessed: the authoritative tick was doing ~171 ms of database work
and then sleeping a full 1 s, so the "1 second" clock actually ran at ~1.18 s and
every candle, pip and broadcast inherited that stretch. A slow browser could also
stall the fan-out for everybody (one 20 ms client turned a 0.25 ms broadcast into
20.8 ms), and a second process could simulate the same game twice.

Fixed with a deadline-scheduled single loop, one elected simulation owner, no
provisional-candle writes, a cached playback context, a price strip built from the
tick's own result instead of a second replay, per-connection bounded send queues,
and de-duplicated envelopes. Full evidence and before/after numbers:
`docs/SIMULATION_PERFORMANCE_DIAGNOSTIC.md`.

Monitoring is exposed at `GET /api/v1/health/metrics` (tick period vs target,
per-phase cost, overruns, broadcast latency, WS queue depth, candle completions,
process CPU/RSS).

### Round 2 — browser smoothness, payload size, clean shutdown (2026-12-06)

The clock was already exact after round 1; what was still wrong was everything the
browser had to chew on every second, plus an ugly Ctrl+C.

* **Re-render storm fixed.** Nine components subscribed to the whole `stocks` array,
  which the store recreated on every tick, so the terminal re-rendered wholesale 1×/s.
  `useStableStocks()` plus `stockQuotesEqual()` now keep unchanged rows (and the
  array) referentially stable. Admin console: 5 polls/s → 1 surveillance call per
  5 s + 4 reference calls per 10 s (248 ms/s of server work → 0 at idle).
* **Payload slimmed** (series reads only, websocket contract untouched):
  one candle 472 B → ~380 B, a 451-candle series 321 KB → **167 KB**, `/state`
  1 236 KB → 1 023 KB.
* **Tick cost roughly halved**: work p50 99–101 → **51–57 ms**, p95 145 → **79–86**,
  SQL statements 132 → **60**, `playback` 62–70 → **36 ms**, `history` every tick →
  bucket-gated, idle CPU **4.7 % of a core**, 0 overruns, 0 skipped, 0 duplicate
  frames at 300 sockets.
* **Shutdown is quiet**: SIGINT now stops the loop, closes websockets, the bus and the
  DB engine under bounded waits. The old `capture_signals` /
  `Task exception was never retrieved` wall is gone (0 tracebacks, "Shutdown
  complete").
* Verified on the live stack: 53 backend tests, 15 frontend tests, `tsc` and
  `next build` clean, fill price = displayed ask (ratio 1.000), candle times step
  exactly 10 s, `server_time` matches wall clock.

Numbers, method and the fixed code paths: §6b of
`docs/SIMULATION_PERFORMANCE_DIAGNOSTIC.md`.

### Round 4 — two-button order entry and instantaneous SQUARE OFF (2026-12-07)

Order entry is now **BUY** and **SHORT SELL**, and nothing else. Closing a position
moved out of the ticket and into a per-row **SQUARE OFF** action on the open-position
tables, because closing is not an order you compose — it is a state change on a
position you already hold.

* **Backend endpoint (new).** `GET
  /api/v1/games/{game_id}/positions/{symbol}/square-off` previews the close and
  `POST` on the same path executes it. Both are seat-scoped and reject anything
  outside `MAIN_TRADING` / `SHORT_SETTLEMENT`. The closing side is derived
  server-side from the net position (long → `SELL`, short → `BUY`); an optional
  `expected_side` is a guard that 422s on mismatch instead of trading the wrong way.
* **Reused execution path, not a parallel one.** The engine reuses the existing
  sell-long / buy-to-cover matching, ledger, fee and P&L code. It re-quotes
  immediately before preview and execution, so the dialog's indicative price and the
  fill come from the same book. It never writes portfolio balances directly —
  everything flows through the same double-entry ledger as a manual trade.
* **Fail-safe, not "mostly filled".** The close is a MARKET order with the full
  position quantity. If the scenario liquidity cannot fill it entirely the position
  is left intact and the caller gets a real error; a position is never marked closed
  while shares remain unexecuted. Execution is atomic, so a crash mid-close leaves
  either the whole close or none of it.
* **Idempotent under a double-click.** The `client_order_id` is seeded from the
  square-off itself, so a second `POST` (and a third) replays the original result —
  same `order_id`, `idempotent_replay: true`, no new order, no new trade, no new
  P&L. Once the position is flat, a replayed close inside a 120 s window still
  returns the original execution; only a preview (or a POST after the window)
  answers `422 No open <SYMBOL> position to square off.`
* **Audit trail.** Migration `20261206_0008` adds `orders.remark` (nullable
  `String(32)`). A square-off writes `remark = "SQUARE OFF"`, so Order History and
  the Trade Book show it as a MARKET execution labelled `SQUARE OFF` — `SELL` for a
  long, `BUY` for a short — with no artificial counterparty invented for it.
  `GET /trades` now carries `remark` alongside `intent`, and the Trade Book row
  shows a distinct `square off` sub-label.
* **UI.** `OrderTicket` renders exactly two buttons; the SELL LONG and BUY COVER
  controls, their MAX/COVER-ALL presets and the phase auto-switch are deleted, not
  hidden. `SquareOffDialog` is a read-only confirmation (side, quantity as *entire
  position*, "Market order — immediate", indicative price and value, average entry,
  unrealized P&L, bid/ask) with CANCEL / CONFIRM and an explicit warning that the
  price is indicative. Success reports executed qty, average price and realized
  P&L; failure keeps the position and says so. Both `BottomBlotter` and
  `PortfolioView` gained an `Actions` column, disable the button outside
  trading/settlement, and show a `PROCESSING` state while a close is in flight.

Verified: migration applied `0007 → 0008` on the live database; a real
`BUY 40 SUNPHARMA` → SQUARE OFF closed the full 40 at the bid in 79 ms, holding
went to `total_shares = 0`, realized `−104.00`, cash debited exactly the notional;
the duplicate click replayed the same `order_id`; a `SHORT SELL 30 TATAMOTORS` →
SQUARE OFF bought the 30 back at the ask and zeroed `borrowed_shares`,
`sale_proceeds` and `margin_collateral`; `/admin/games/{id}/surveillance` reported
`accounting_integrity.passed = true` with no violations after both flows. Tests: 9
square-off tests (6 service, 3 HTTP), 62 backend total, 16 frontend, `tsc` clean,
`next build` clean.

Not verified: no browser could be installed, so the dialog was checked at
type/payload/build level only; the close assumes scenario-liquidity depth, so a
pathologically thin book is exercised only through the fail-safe branch; the replay
window is time-bounded at 120 s by design.

---

## Round 5 — Historical replay, keyboard-first entry, unified SELL

Full write-up: `docs/ROUND5_REPLAY_KEYBOARD_UNIFIED_SELL.md`.

**Phase 1 — the market path can no longer invent a price.** News shocks and their
decay/reversal are gone (`apply_released_news_to_market` returns prices unchanged),
scenario drift no longer feeds a price (`_trajectory_price`/`_trajectory_regime`
deleted), the tick's hash-seeded random walk is gone, synthetic OHLC/wick generation
has no caller left in `app/`, the intra-candle interpolation is deleted (the forming
candle is now the source record itself, constant across its ten-second window), the
pre-session candle fabrication is deleted, and nothing continues past the last record —
the tape freezes on the final source close with `state = "EXHAUSTED"` and
`next_sequence_no = null`. The replay position is a pure function of the authoritative
clock, so a restart or a reconnect lands on the same record. Reference and live prices
are separate fields that are never merged.

**Participant impact.** `P_live = P_ref × (1 + 0.02·tanh(I))`, `I = Q_net/Q_reference`,
fed only by `OrderExecution` rows over a decaying 300 s window; pending, resting,
cancelled, rejected and unfilled orders contribute zero and a partial fill contributes
only its filled quantity. The 5 % bound is structural (`tanh < 1`). `Q_reference` is
participant-sized (5 × the sealed allocation, else a 1,000-share clip) — using the
workbook's daily volume made a 400-share order move the price by 0.0001 %, so it is
explicitly not the denominator.

**Phase 2 — keyboard-first entry.** One binding table
(`src/config/keyboardShortcuts.ts`), one capture-phase listener
(`useKeyboardShortcuts`), one pure reducer (`orderEntryMachine`) and one panel
(`KeyboardOrderEntry`, mounted on `/terminal`). `F1→L→qty→Enter→price→Enter`,
`F1→M→qty→Enter`, the same for `F2`. Integer quantity > 0, positive tick-valid limit
price, empty input never advances, repeated Enter cannot double-submit, Escape cancels
without submitting, shortcuts stand down inside inputs/selects/contenteditable and
while a modal is open, and the listener is removed on unmount.

**Phase 3 — unified SELL.** The SHORT SELL button is gone. The server resolves
`SELL_LONG` (long available > 0), `SHORT_SELL` (flat) or a hard rejection
(`SELL_EXCEEDS_LONG_POSITION`) under a row lock at submit time; the preview endpoint is
advisory only. Selling more than the long position while partly long is refused rather
than silently converted into a short. Reuses the existing shorting, margin, accounting
and matching code.

**Two real bugs found and fixed by the live verification.**
1. Every `action: "SELL"` raised `NameError` — the resolution block assigned to `order`
   before the `Order` row was constructed. Resolution now happens into locals that are
   passed to the constructor (covered by the HTTP sell tests).
2. Order submission and the authoritative tick deadlocked under load (40P01 → HTTP 500).
   Lock order is now shared and explicit — per-stock advisory lock, then
   `market_reference_prices`, then candle/order/portfolio rows — with a bounded
   deadlock-only retry at the API boundary and a tick that skips a lost second instead
   of failing. Stress: 144/144 concurrent orders succeeded, 0 5xx, 0 tick failures.

**Verified.** `pytest -q` → **122 passed** (66 new this round); `npx tsc --noEmit` →
clean; `npx vitest run` → **56 passed** in 4 files; `npm run build` → clean; migration
`0008 → 0009` applied on the live database; live walk through the UI's own `/api` proxy
showed 61 replayed source candles (all `is_synthetic=false`), a reference price that did
not move while the live price moved `+0.759 %` after a 200-share buy, the
`SELL_LONG → SHORT_SELL` transition, and an oversell rejected with 422 leaving the
position untouched.

**Not verified.** No ESLint configuration exists in this repository (`next lint` prompts
to create one), so no lint pass was run — `tsc` is the static check that was actually
executed. No browser can be installed in this environment, so the keyboard panel was
checked at reducer/listener/build level and by rendered-string inspection of the served
page, not by driving a real browser. The workbook has no volume column, so "preserve
OHLCV" is "preserve OHLC", and with one workbook only one of the five equities has a
tape — the rest hold their seeded opening price flat.

## Round 6 — central context-aware keyboard overlay (UI/UX only)

* F1/F2 now open a centred modal overlay (portal, translucent backdrop, chart still
  visible) instead of filling the corner panel; the corner card remains a launcher.
* Step model surfaced in the UI: SELECT TYPE → ENTER QTY → LIMIT PRICE (skipped for
  market) → REVIEW / SUBMIT, with the current action, entered values and the next
  expected key always on screen; sell label is position-aware and server-derived.
* Safety: Escape never submits and is inert while `SUBMITTING`; no duplicate POSTs
  (machine + `submitGuard`); errors stay inside the overlay; the receipt prints only
  the server's result. Focus trap, focus restoration, `aria-hidden` background,
  visible focus rings, reduced-motion support.
* No trading logic touched: one state machine, same API payloads, same execution.
* Verified: `tsc` clean, vitest 6 files / 95 tests, production build ok, and a live
  replay game through the frontend proxy (BUY/LIMIT/SELL, oversell → 422).
* Not verified: browser interaction (no Chromium downloadable here) and lint (the
  repository has no ESLint config).
* Upstream `data5` swapped the 540-row workbook for five 540-row CSVs: no code change
  needed (the importer already accepts `.csv` and scans both folders). Verified
  540/0 per file, replay prefix exact, and reference price unchanged after a fill.

## Round 8 — the seven priorities from `requiremnts tpo implement.txt`

Status of every claim below is backed by a command that was actually run at the end of
the round. Anything not verified is listed in §8.9.

| # | Priority | Where | Result |
|---|---|---|---|
| 1 | Chart must follow the live edge, never drift during a replay | `lib/chartViewport.ts`, `MarketLineChart.tsx` | exact |
| 2 | Replay must be provably exact, and a jump explained by data not speculation | `market_data/{playback,diagnostics,audit}.py`, `ReplayAuditTick`, admin diagnostics API | proven |
| 3 | A LIMIT order is a constraint, not a display value | `matching/status_machine.py`, `matching/service.py`, `scenarios/exchange.py` | proven |
| 4 | Long and short in one stock are independent positions — never netted | `matching/square_off.py`, `orders.position_side/position_id`, migration `0011` | proven |
| 5 | Terminal tells the truth: no optimistic rows, explicit rejections, honest reconnect | `lib/orderFeedback.ts`, `terminalStore.ts`, order ticket + keyboard entry | proven |
| 6 | 2 / 5 / 15 / 50 concurrent seats | `tests/test_multiplayer_regression.py` | proven |
| 7 | Structured, correlated, credential-free diagnostics | `modules/observability/trading_events.py` | proven |

### 8.1 Chart auto-scroll (P1)

Root cause: the viewport was unconditionally scrolled to "now" on every update while a
second path shifted the visible range on each new bar, so the two fought and the chart
drifted. The contract is now explicit — `liveEdgeIndex = dataLength - 1 + rightOffset(4)`
with `EDGE_TOLERANCE_BARS = 0.5`. Only a user drag leaves the edge; a programmatic
update, a reconnect snapshot or a symbol switch re-attaches. 12 viewport unit tests.

### 8.2 Replay exactness and audit (P2)

* 100 consecutive instants: sequences **21…120**, CSV-equal OHLC to 4 dp, no duplicate
  and no skipped sequence; with zero flow, `live_price == reference_price` exactly.
* Dataset continuity: `open[i] == close[i-1]` for all 539 transitions in each of the five
  CSVs (worst close→close move 11.12 on `Set_05`), so no *source* gaps exist in the data.
* `ReplayAuditTick` + a pure classifier
  (`NONE / SOURCE_GAP / SEQUENCE_GAP / SEQUENCE_REPEAT / PRICE_MISMATCH /
  IMPACT_WITHOUT_FILL`, gap threshold 0.15 %, price tolerance 1e-4) answer "was that the
  data or the engine?" from stored rows. `GET
  /admin/games/{id}/market-data/diagnostics` returns the rows plus a summary whose
  `engine_defects` must be zero; `replay_source_gap` is informational only.

### 8.3 Limit orders (P3)

Price bound honoured, the aggressor pays the resting price, strict price-time priority,
partial fills, remainder keeps priority, no double or over fill, no fill after cancel —
all asserted in `tests/test_limit_order_acceptance.py` (16 cases), and the 50-seat sweep
re-proves price-time priority at scale.

### 8.4 Independent long and short books (P4)

`position_id = "{game8}:{stock8}:{LONG|SHORT}"`, `orders.position_side/position_id`,
migration `20261208_0011`. Closing one side leaves the other side's borrow, proceeds and
margin untouched; with both sides open and no side named the server **refuses to guess**
(422 with the exact message) instead of netting `long - short`.

### 8.5 Honest terminal feedback (P5)

No row appears until the server confirms it. Tones: FILLED → success, PARTIAL/CANCELLED/
EXPIRED → warning, REJECTED → error, resting → info. A rejection shows `code`, the server
message and a labelled hint (`{error:{code,message,details}}` handled, plus the plain
`Error` fallback). Reconnect reports drift against the authoritative snapshot instead of
merging stale rows. 17 tests in `order_feedback.test.ts`.

### 8.6 Scale to 50 seats (P6)

`tests/test_multiplayer_regression.py` (9 cases): cohorts of **2 / 5 / 15 / 50** trade
across symbols with per-seat cash, per-seat valuations, shared marks and accounting
invariants intact; 50 resting sellers of one share, then a 10-share sweep → contiguous
lowest sequences, `avg_fill_price = 1500.0000`, unique sequence numbers, own order
excluded by self-trade prevention; a private frame reaches only its owner; repeated reads
are identical; `playback_stock` at one instant agrees across readers.

**Do not raise the replica count.** The simulation itself is already multi-instance safe
(PostgreSQL advisory lock elects one leader, the second replica stands by), but
`RealtimeGameHub` fans out only to its in-process `_connections_by_game` and
`redis_bus` has no subscriber, so a participant on a second replica would see a frozen
market. The finding is asserted in `test_multi_instance_safety_analysis`; the fix would be
a Redis pub/sub bridge, deliberately not implemented here.

### 8.7 Diagnostics (P7)

One JSON object per event on the `mtt.trading` logger, sharing the replay audit's
correlation keys (`game_id`, `symbol`, `participant_id`, `order_id`, `trade_id`,
`position_side`, `position_id`), so `grep <order_id>` reconstructs the whole lifecycle.
Events: `ORDER_SUBMITTED`, `ORDER_REJECTED` (WARNING, carrying the API's own `code`),
`ORDER_RESTING`, `ORDER_STATUS_CHANGED`, `EXECUTION`, `POSITION_CHANGED`, `SQUARE_OFF`,
`BALANCE_CHANGED`, `INCONSISTENCY`, `REPLAY_TICK` (DEBUG), `REPLAY_SOURCE_GAP` (INFO),
`REPLAY_ANOMALY` (ERROR). Credentials are scrubbed by key name at any depth, Decimals are
stringified (never floats), and every emit is total — a logging failure can never abort an
order. Trading events are deliberately **not** written to the hash-chained admin audit log.

### 8.8 Two bugs the live walk found (both fixed, both now regression-tested)

1. **Diagnostics recorded nothing while looking healthy.** `playback_stock` builds the
   chart candle as floats (it goes to the browser) and financial code is forbidden from
   touching floats, so `to_dec` raised on every tick; the "never stop the tape" guard
   swallowed it and the endpoint reported `ticks: 0`. Now the float → str → Decimal
   conversion recovers the 4-decimal source value exactly (`tests/test_replay_audit_payload.py`).
2. **A failed audit write poisoned the tick's transaction.** Swallowing the Python
   exception is not enough in PostgreSQL — the transaction is already aborted, so the
   next statement failed and the whole tape with it (observed once as a transient 500 on
   square-off). The write is now wrapped in a SAVEPOINT and only the audit row is lost.

### 8.9 Verified / not verified

**Verified.** `pytest -q` → **204 passed**; `npx tsc --noEmit` → clean;
`npx vitest run` → **131 passed in 9 files**; `alembic` at head (28 tables) on a fresh
database; and a live two-player walk through the API: identical candle timelines for both
seats, diagnostics `ticks: 10, engine_defects: 0`, a resting LIMIT that did not move the
tape, a market order that did, long and short open simultaneously in `TATAMOTORS`, an
ambiguous square-off refused with 422, the explicit `SHORT` close leaving the long intact,
an oversell rejected `INSUFFICIENT_SHARES`, and a log audit showing
`ORDER_SUBMITTED / ORDER_RESTING / EXECUTION / POSITION_CHANGED / SQUARE_OFF /
ORDER_REJECTED` with correct severities, zero missing correlation ids and no credential in
any line.

**Not verified.** No ESLint configuration exists in this repository, so no lint pass was
run — `tsc` is the static check that was actually executed. No browser can be installed
here, so P1 and P5 are verified at unit/build level plus served-page inspection, not by
driving a real browser. Multi-replica behaviour was analysed and asserted in a test, not
run as two live processes (see §8.6).
