# Round 5 — Historical Replay, Keyboard-First Trading, Unified SELL

This round removes every way the engine could invent a price and replaces it with a
deterministic replay of the historical dataset, adds a keyboard-first order workflow,
and collapses the four order intents into one authoritative SELL decision made on the
server.

Nothing here is a rewrite. The matching engine, order book, accounting, ledger,
settlement, WebSocket hub, scheduler and auth are the same code as before; this round
takes the fabrication out of the price path and puts the participant in the keyboard
path.

---

## 1. What was removed from the market path

Every removal below was checked for remaining dependencies before it was cut.

| Removed | Where it lived | Why |
| --- | --- | --- |
| News price shocks | `pricing/service.py` (`apply_released_news_to_market`) | A headline is context, not a price. The function now reads the current prices and returns them unchanged, keeping the release for the audit trail. |
| News impulse decay / reversal | `pricing/service.py` (`recompute_stock_market_metrics`) | `transient_impulses` is now always cleared; no impulse is ever applied. |
| Scenario drift as a price source | `playback._trajectory_price`, `_trajectory_regime` | Deleted. `MarketTrajectoryPoint` is no longer read by the price path at all. |
| Random price generation | the tick's hash-seeded random walk | Deleted from the tick; the tick now only writes what the replay resolved. |
| Synthetic OHLC / wick generation | `synthetic_source_candle` (call sites), `_synthetic_history_payloads` | Both call sites deleted. The helper still exists in `ohlc.py` for its own unit tests but **no service imports it** (there is a regression test that fails if anything does). |
| Artificial intraperiod animation | `formation_ohlc` / `formation_volume` in the forming candle | Deleted from playback. See §2. |
| Synthetic continuation past the dataset | the seeded walk after the last record | Deleted. The tape freezes on the final source close. |
| Pre-session candle fabrication | `_synthetic_history_payloads` | Deleted. A pre-session *price* series is not an OHLC series and is no longer dressed up as one. |

`grep`-able guarantees (also enforced by tests in
`tests/test_no_synthetic_market_path.py`):

* `_trajectory_price`, `_trajectory_regime`, `_synthetic_history_payloads` do not exist.
* `playback.py` contains no call to `synthetic_source_candle`, `formation_ohlc` or
  `formation_volume`.
* `playback.py` never mentions `MarketTrajectoryPoint`.
* `apply_released_news_to_market` performs no assignment at all.

---

## 2. The replay contract

`app/modules/market_data/replay.py` and `playback.py`.

**The dataset is the tape.** A replay decides *which record is current* as a pure
function of the authoritative clock:

```
candle_index = elapsed_sec // 10
within       = elapsed_sec %  10
sequence_no  = history_offset + candle_index + 1
```

There is no cursor to advance, so a restart, a reconnect, a second browser or a
dropped WebSocket all land on exactly the same record. A `replay_position` payload is
published next to every price:

```json
{"state": "REPLAYING", "record_count": 478, "historical_record_count": 60,
 "records_consumed": 137, "current_sequence_no": 198, "next_sequence_no": 199,
 "candle_index": 137, "interval_sec": 10, "exhausted": false,
 "exhausted_at_sequence_no": null, "terminal_price": "1713.5600"}
```

**The forming candle is the source record.** This is the change from round 4. A candle
used to be interpolated from the record's open towards its close, so the chart showed a
moving wick that only became the real OHLC on the tenth second. That was an invented
intra-candle path. Now the tenth-second window serves the record's exact
`[open, high, low, close]` from its first second, and the candle does not change again
before it finalises. The unit test that used to assert four distinct pips inside a
candle now asserts one constant, complete record.

**End of dataset is explicit.** Once `elapsed_sec` runs past the last record the state
flips to `EXHAUSTED`, `next_sequence_no` becomes `null`, and the tape freezes on the
final source close as a flat marker (`terminal_record: true`, volume 0). Nothing walks
onward from it.

**Validation never repairs.** `validate_replay_dataset` reports gaps, `high < open`,
non-positive prices and duplicate ordinals. It does not fix them. A bearish candle
stays bearish, a doji stays a doji, and the immutable rows are never rewritten
(`finalise_candle` is an `ON CONFLICT ... WHERE is_final = false` upsert that keeps the
first written source values).

**Both representations coexist.** `reference_price` is the historical record;
`live_price` is `reference × (1 + α·tanh(I))`. They are separate fields and separate
response keys, and the live overlay never writes into the reference. The chart draws the
untouched candles and a separate live line.

---

## 3. Participant impact

`app/modules/market_data/impact.py`.

```
Q_net   = executed_buy_quantity − executed_sell_quantity      (over a rolling window)
I       = Q_net / Q_reference
P_live  = P_ref × (1 + α · tanh(I))
α       = 0.02      hard cap: |α · tanh(I)| < 0.05  (structurally, tanh < 1)
```

* **Only executions count.** The input is `OrderExecution` rows. A pending order, a
  resting limit order, a cancelled order, a rejected order and an unfilled IOC all
  contribute exactly zero. A partial fill contributes only its `filled_quantity`.
* **Net, not gross.** A buy and a sell of the same size cancel out.
* **Identical for everyone.** The impact is computed from executed rows in the
  database, not from anything a session holds, and the same reference/impact payload is
  broadcast to every participant.
* **Rolling, decaying window.** Fills decay with a 300 s half-life inside a rolling
  window, so pressure fades instead of accumulating forever.
* **`Q_reference` is participant-sized.** `5 × initial_allocation_shares`, else a fixed
  1,000-share clip. The workbook's daily volume is deliberately *not* used: it is three
  orders of magnitude larger than a tournament trade, which made a 400-share order move
  the price by 0.0001 %. (Round 5 fixed this — see §8.)

Verified live: a 200-share buy on a 100-share allocation gave
`reference 1266.43 → live 1276.05`, i.e. **+0.759 %**, bounded well inside 5 %, with the
reference unchanged.

---

## 4. Keyboard-first interface

| File | Role |
| --- | --- |
| `src/config/keyboardShortcuts.ts` | The single binding table: F1 → BUY, F2 → SELL, L → LIMIT, M → MARKET, Enter → SUBMIT, Escape → CANCEL. `resolveShortcut()` is the only place a key becomes an action. |
| `src/hooks/useKeyboardShortcuts.ts` | One capture-phase listener on `window`. Ignores inputs/textareas/selects/contenteditable, ignores `Ctrl`/`Meta`/`Alt` chords, ignores already-claimed events, and is gated by `enabled` and `blocked`. Removed on unmount. |
| `src/lib/orderEntryMachine.ts` | The pure reducer: `IDLE → ORDER_TYPE → QUANTITY → LIMIT_PRICE → VALIDATION → SUBMITTING → COMPLETED`, plus `CANCELLED`/`FAILED`. |
| `src/components/Trading/KeyboardOrderEntry.tsx` | The panel mounted on `/terminal`, wired to the reducer and the live store. |

Workflows (exactly as specified):

```
F1 → L → 10 → Enter → 1250 → Enter     limit buy
F1 → M → 10 → Enter                     market buy
F2 → …                                  the same, selling
```

Properties enforced by `src/__tests__/order_entry_machine.test.ts` (26 tests):

* quantity is a whole number `> 0`; a decimal point cannot even be typed into the
  quantity field (the reducer drops it), and a poisoned value cannot advance;
* a limit price must be positive with at most two decimals; empty input never advances;
* Escape cancels from every state and cancels nothing that was not submitted; a
  cancelled workflow does not submit on a later Enter;
* repeated Enter cannot double-submit (the machine leaves `SUBMITTING` only on
  `SUBMITTED`/`FAILED`);
* L and M are only meaningful at the order-type step; F1/F2 restart the draft but are
  ignored while a submit is in flight;
* a rejection keeps the draft so it can be corrected.

Listener behaviour is tested in `keyboard_shortcuts.dom.test.ts` (14 tests) against a
real DOM: the bound key has its default suppressed, an unbound key is left alone, typing
inside an input/textarea/select/contenteditable or inside `[data-keyboard-shortcuts=off]`
does nothing, a blocked modal disables everything until it closes, and unmount removes
the listener with no duplicate left behind.

---

## 5. Unified SELL

The dedicated SHORT SELL button is gone; there is one SELL. The decision is made on the
server, under a row lock, at submit time:

```
long available  >  0   → SELL_LONG    (max = the available long quantity)
long total      == 0   → SHORT_SELL   (opens / extends a short)
quantity > long        → rejected: SELL_EXCEEDS_LONG_POSITION
```

The last case is the important one: selling 500 while holding 70 is **rejected**, not
silently converted into closing 70 and shorting 430. The error carries
`{symbol, requested_quantity, long_available_quantity, long_total_quantity,
excess_would_be_short: false}` and the position is untouched.

Implementation:

* `matching/service.py::resolve_sell_intent` reads `PlayerStockHolding` and
  `ShortPosition` under `FOR UPDATE` inside the existing per-stock lock, so two
  concurrent sells cannot oversell a long (there is a test for exactly that).
* The audited decision is stored on the order (`sell_resolution`,
  `long_available_at_submit`) — migration `20261207_0009`.
* No second short engine: `SHORT_SELL` continues through the existing borrow-pool,
  margin and settlement code, unchanged.
* `GET /games/{id}/positions/{symbol}/sell-preview` returns the same decision so the UI
  can label the button before submitting. The preview is advisory; the POST re-resolves.
* The UI shows **SELL** in general and **SHORT SELL** when the server says the current
  position is flat, and renders the server's `reason` verbatim when a sell is refused.

Verified live: long 70 → `SELL_LONG`; after selling all 70 the preview flips to
`SHORT_SELL` and the next sell opens a short with borrow, proceeds and margin recorded.

---

## 6. Concurrency: the deadlock this round exposed

Wiring impact into the tick surfaced a genuine production bug: under load, order
submission and the authoritative tick deadlocked on each other
(`deadlock detected`, SQLSTATE 40P01, 5xx to the participant).

Lock order is now explicit and shared:

```
per-stock advisory lock (101)  →  market_reference_prices  →  candle / order / portfolio rows
```

* `playback_stock(persist=True)` takes the per-stock advisory lock **first**, then
  touches candle rows.
* The tick takes **every** instrument's advisory lock as the first statement of its
  transaction, in symbol order, before reading any row of the game.
* An order holds the same advisory lock for its whole booking transaction.

Layer two is a bounded retry (`app/db/retry.py`): only 40P01 is retried, at most four
times, with jittered backoff, from a clean transaction at the API boundary. A domain
error, a validation error or a cancellation is never retried, and `CancelledError` is
never swallowed. Layer three: if the tick still loses the race it logs and skips the
second — the tape is clock-derived, so a skipped tick loses nothing and leadership is
not surrendered.

Stress test (4 clients × 12 concurrent market orders on one instrument while the tick
ran, repeated three times): **144/144 orders succeeded, 0 HTTP 5xx, 0 tick failures.**
Before the fix the same run produced repeated 500s.

One more real bug fixed on the way: the SELL resolution block was assigning to `order`
before the `Order` row was constructed, so every `action: "SELL"` request raised
`NameError`. Resolution now happens into locals that are passed to the constructor.

---

## 7. Test results

Backend — `pytest -q`:

```
122 passed, 3 warnings in 82.60s
```

66 new tests this round, all executed:

| Suite | Count | Covers |
| --- | --- | --- |
| `test_historical_replay_and_impact.py` | 18 | replay position, exhaustion, validation, impact formula, cap, window, allocation-vs-dataset scale |
| `test_unified_sell.py` | 14 | long sell, short sell, oversell rejection, concurrency, settlement phase, explicit intents |
| `test_unified_sell_http.py` | 7 | the HTTP contract and preview |
| `test_no_synthetic_market_path.py` | 12 | every removal in §1, plus the forming-candle and end-of-dataset behaviour |
| `test_deadlock_retry.py` | 9 | retries 40P01 only, bounded, never swallows real errors or cancellation |
| `order_entry_machine.test.ts` (frontend) | 26 | the keyboard state machine |
| `keyboard_shortcuts.dom.test.ts` (frontend) | 14 | listener registration, cleanup, focus rules |

Pre-existing suites that asserted the removed behaviour were **updated, not deleted** —
each one now asserts the stricter contract that replaced it (see the notes in
`test_market_data_playback_acceptance.py` and `test_market_clock_sync.py`).

Frontend:

```
npx tsc --noEmit   → clean
npx vitest run     → 4 files, 56 tests passed
npm run build      → compiled successfully (/terminal 81.6 kB, 197 kB first load)
```

Manual/live checks (against the running stack, through the UI's own `/api` proxy):

* replay serves 61 source rows at `interval_sec=10`, all `is_synthetic=false`, matching
  the workbook exactly;
* reference unchanged after a fill, live moved `+0.759 %`;
* `SELL_LONG` → `SHORT_SELL` transition, oversell rejected with 422, position untouched;
* 144 concurrent orders, zero failures.

**Not run, and reported as such:** there is no ESLint configuration in this repository
(`next lint` prompts to create one), so no lint pass was performed; `tsc` is the static
check that was actually run.

---

## 8. Limitations

1. **The workbook has no volume column.** "Preserve the original OHLCV" is therefore
   "preserve the original OHLC". Volume on the chart is a deterministic *display*
   metric and is labelled as such; it is never used for impact.
2. **One workbook drives one equity.** `assign_dataset` is per-symbol, and a dataset
   may not be shared by two equities in the same game. In a five-stock game with one
   workbook, the other four instruments have no dataset, so they hold their seeded
   opening price flat rather than inventing a tape. Mapping four more workbooks is the
   fix; inventing data is not.
3. **Impact scale is a design choice.** `Q_reference = 5 × allocation` (or a 1,000-share
   clip) makes a tournament-sized trade visibly move the price. It is one constant in
   `impact.py` (`IMPACT_REFERENCE_ALLOCATION_MULTIPLE`), not a hidden behaviour.
4. **Impact is recomputed per instrument per tick** (`load_impact_fills`), which is one
   aggregate query per instrument per second. Correct, but it is the obvious next
   optimisation.
5. **A deadlock is still possible** between two writers; it is now bounded, retried at
   the boundary and survivable by the tick rather than fatal.
6. `synthetic_source_candle` / `formation_ohlc` remain in `ohlc.py` with their own unit
   tests but have no caller in the application. They are dead code kept only until the
   tests that describe them are retired.
7. The keyboard panel's `onAction` prop is typed generically; it compiles and is
   exercised, but a discriminated union would read better.

---

## 9. Running it

```bash
# backend
cd backend
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
alembic upgrade head                 # applies 20261207_0009 (impact + sell audit)
uvicorn app.main:app --host 0.0.0.0 --port 8001

# frontend
cd frontend
npm install
npm run build && NODE_ENV=production PORT=3006 BACKEND_INTERNAL_URL=http://127.0.0.1:8001 node server.mjs
# http://localhost:3006/terminal
```

Tests:

```bash
cd backend  && pytest -q
cd frontend && npx tsc --noEmit && npx vitest run
```

---

## 10. Addendum — the 540-row intraday workbook

A second workbook (`data/market/MTT_540_Intraday_OHLC_Updated.xlsx`, 540 rows) was
added to the repository. Two ingestion gaps had to be closed before it could drive a
game, both of which would have silently ignored a legitimate export:

1. **Header style.** The new file uses `Candle / Open / High / Low / Close`; the loader
   required `Date / Open Price / High Price / Low Price / Close Price`. Ingestion now
   resolves each field from an alias list (`COLUMN_ALIASES`) with case- and
   whitespace-insensitive matching, and still raises the same "required columns
   missing" error for a file that has none of them. Covered by three tests.
2. **Directory.** Only `data/market/historical` was scanned, so a workbook placed in
   `data/market` — where this one was put — was invisible. `source_workbooks()` now
   scans both, de-duplicating by resolved path, and the boot scan and the admin
   listing/import endpoints all use it.

Verified live: the dataset imports with **540 accepted, 0 rejected**; a game mapped to
it serves 61 candles that are an **exact prefix of the workbook**
(`1000.00 / 1001.47 / 998.79 / 1000.00` first, `1070.04` last at the time of reading),
all `is_synthetic = false`; a 150-share buy left the reference at `1070.04` and moved
the live price to `1076.25` (**+0.58 %**), inside the strict 5 % cap. `pytest -q` →
**125 passed**.

This workbook has no volume column either, so the OHLC-only limitation in §8 stands.
