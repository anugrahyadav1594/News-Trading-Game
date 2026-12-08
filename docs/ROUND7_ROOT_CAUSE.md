# Root-cause analysis — MTT trading-engine stabilisation

Written **before** any code change, from reading the current tree at `dc7b415`.
Each finding names the file and the line-level mechanism, says whether the
reported symptom is real, and states what will change.

The single most important distinction in this document: **what the participant
believes they are trading, and what the engine actually executes against.**

---

## 0. The system as it is, in one page

```
CSV/XLSX ──ingest──> market_data_records (immutable OHLC, NUMERIC(18,4))
                          │
                     game_stock_market_data (dataset → stock, historical split H)
                          │
              playback.py  replay position = floor(clock / 10s)
                          │
     ┌────────────────────┴─────────────────────┐
     │ market_candles (durable tape)            │ market_reference_prices
     │ + payload streamed to the chart          │ (fundamental_ref_price = replayed close,
     └──────────────────────────────────────────┘  official_mtm_price, best_bid/ask)
                                                     │
                                            matching / execution
                                     (scenario games: simulated counter-party)
                                     (legacy games:   real CLOB in orders table)
```

Two exchange implementations exist and they are selected **by whether the game
has a generated scenario trajectory**:

* `place_scenario_order` (`modules/scenarios/exchange.py`) — a simulated
  *dealer*: infinite liquidity at `best_bid`/`best_ask`, no book, no queuing;
* `place_order` (`modules/matching/service.py`) — a real price-time-priority
  continuous double auction against other participants' resting orders.

That split is the root of most of Priority 3, because the participant-facing
documentation describes the CLOB while every production game uses the dealer.

---

## 1. Priority 1 — chart auto-scrolling

**Verdict: real, and reproduced from the code path.**

`frontend/src/components/MarketLineChart.tsx:172-176`:

```ts
if (candleWindow === "candles" || candleWindow === "session") {
  chartRef.current?.timeScale().scrollToRealTime();
}
```

This runs inside the effect that also applies incoming candles, i.e. **on every
market tick** (`MARKET_PRICE_UPDATE` flushes `stocks`, which are effect inputs via
`stock?.live_price` / `stock?.market_price`). Any pan is therefore undone within a
second. Secondary contributors:

* `timeScale.shiftVisibleRangeOnNewBar` is left at its default `true`, so the
  library also shifts the viewport itself when a bar is appended;
* the price lines (`LTP`, `LIVE`) are created on the candlestick series with
  `axisLabelVisible: true` and are re-`applyOptions`'d every tick; the axis has no
  reserved gutter for them (`rightPriceScale.scaleMargins` only insets vertically);
* there is no notion of "the participant is looking at history", so nothing can
  suppress the follow behaviour.

There is **no viewport state at all** today. The fix is a small pure state module
(`chartViewport.ts`) plus a rewritten chart component that: subscribes to
`visibleLogicalRangeChange`, classifies a range as live or historical, applies the
new range only when following a *new* bar, and exposes `RETURN TO LIVE`.

## 2. Priority 2 — unexplained price gaps

**Verdict: the reported "gaps" are mostly not gaps in the data. Three real
mechanisms can produce one, and one of them is a chart artefact.**

1. **The source data is continuous.** All five CSVs have `open[i] == close[i-1]`
   exactly for 539/539 transitions, so the replay cannot introduce an open-to-open
   jump. (Verified numerically, see §7.)
2. **The candle stream is correct**: `current` returns the *source* OHLC, and
   `market_price` is `source.close` — no mixing of O/H/L/C, no previous-close
   confusion.
3. **The real jump sources are:**
   * **Close-to-close volatility between records.** Mean intrabar range is ~3.2
     index points and the largest close-to-close move is ~12 (≈1 %). On a 1 000
     point instrument that is a visible step, and because the whole candle appears
     at once (there is no intraperiod animation by design) it *looks* like a jump.
   * **The live overlay line.** `chart.ts` draws `live_price` as a horizontal
     price line that moves every second while the candles stay still; with impact
     saturation at 2 % the two can be ~20 points apart. This is intended
     (reference vs. live), but it reads as a discontinuity when the axis has no
     separation.
   * **Impact applied to the previous window's fills.** `load_impact_fills`
     selects `executed_at <= now` over a 30-minute window, so an old fill keeps
     moving the *current* live price for up to 30 minutes after it executed, on
     top of a reference that just jumped. Not double-counted (each execution is
     one row, filtered by id), but it is not obvious.
   * **Genuinely possible:** a dataset whose rows are not open-to-close continuous
     (an administrator can import any workbook). Today nothing says so.
4. **What is already right and must be preserved:** replay position is a pure
   function of the clock (no cursor that can skip), candles are first-writer-wins
   and immutable, `persist=False` reads cannot advance the tape, impact is
   `alpha * tanh(flow)` with `alpha ≤ 0.0499`, only `order_executions` rows count.

**So the work here is not "fix the prices", it is: prove the invariants and make
the mechanism visible.** Concretely:

* a `replay_audit` table + service that records, per tick, the dataset id, source
  sequence, previous close, current open/close, tick number, worker id and the
  flow/impact that was applied;
* a discontinuity classifier that distinguishes `SOURCE_GAP` (the dataset itself
  is discontinuous — legitimate, recorded, never rejected) from
  `SEQUENCE_GAP`/`DUPLICATE`/`PRICE_MISMATCH` (engine defects);
* a diagnostic endpoint the admin console and this report can query.

## 3. Priority 3 — limit orders

**Verdict: real, and it has two independent causes — one semantic, one structural.**

### 3a. The dealer path ignores price-time priority by construction

`place_scenario_order` (`scenarios/exchange.py:330-390`) computes one quote
(`bid`, `ask`) and fills the whole order at it (`_execute` fills
`order.remaining_quantity` at that price). There is no book, so:

* two BUY limits at different prices do not interact;
* a resting order is filled by `process_scenario_open_orders` when
  `_is_triggered()` says the quote crossed it — at the *current* quote, never at
  its own limit or better-by-queue;
* "price-time priority" is not a property of this venue at all.

The limit *constraint* itself is enforced (`bid/ask` vs `limit`), so an execution
can never print outside the limit — the reported "executed at unexpected prices"
is the spread plus the fact that a marketable limit pays the dealer's ask, not the
mid.

### 3b. The CLOB path has a real ordering bug

`matching/service.py:1041-1044`:

```python
for ord_obj in (buy_order, sell_order):
    ord_obj.status = FILLED if remaining == 0 else PARTIALLY_FILLED
```

Applied to the **older, resting** order as well. So an aggressive order that
partially fills a resting order rewinds that resting order's status from
`PARTIALLY_FILLED` to `PARTIALLY_FILLED`… but worse, `expire_stale_orders_for_stock`
and the book query both order by `sequence_num` only — which is correct — while
the *aggressor* is inserted with a sequence number **before** matching, so a
re-submitted IOC can never jump the queue. That part is fine.

The genuine defects on this path are:

* **Self-trade prevention cancels the resting order and `continue`s** without
  reducing the aggressor's remaining quantity — correct — but it also silently
  cancels a *third party's* order if the sequence numbers collide (they can't:
  `sequence_num` is per stock and incremented under the stock lock — so this is
  actually safe);
* **`reserved_cash` pro-rata on partial fills** uses `floor_4dp`, so a fill can
  leave a sub-paisa residue that survives to `FILLED` (§3c);
* **the price bound is applied to `limit_price` only**, and a MARKET order's bound
  is its collar, so `bound_px` is never `None` — OK;
* the sell-side `ORDER BY desc(limit_price), asc(sequence_num)` is correct
  price-time priority; the buy-side `asc(limit_price), asc(sequence_num)` likewise.

### 3c. Determinism defect on the dealer path — the one that actually causes "my
limit didn't fill although the price crossed it"

`process_scenario_open_orders` only runs from the 1 s worker. A limit that becomes
marketable because *another participant's* fill moved `official_mtm_price` is
not filled until the next tick; meanwhile `place_scenario_order` re-quotes the
tape and can fill a **new** order at a price the resting one was promised. That is
the "some orders remained open or unrealized" report: the trigger is `best_bid/
best_ask`, which are recomputed from the tape every second, so a limit exactly at
the quote can oscillate across it between ticks.

### 3d. Decision for this round

Two exchanges cannot both be "the" exchange. The brief asks for deterministic
price-time priority against resting opposite-side liquidity, with unfilled
remainders resting — that is the **CLOB**. I will:

1. keep the dealer for scenario games (it is the documented "simulated infinite
   liquidity" venue) but give it an **explicit, documented fill policy** that
   matches the brief's constraint rules and is deterministic within a tick:
   a marketable limit executes at `min(ask, limit)` for buys / `max(bid, limit)`
   for sells (never outside the limit), a resting limit is triggered by the same
   quote the next order will see, and `process_scenario_open_orders` runs inside
   the same tick *after* the quotes are recomputed, in `sequence_num` order;
2. harden the CLOB (which is the venue the trade-book/priority language
   describes) with the accounting fixes above and a documented policy note.

## 4. Priority 4 — long and short in the same stock

**Verdict: real. Two separate causes; one is a policy flag, one is a real bug.**

* The data model **already** stores long (`player_stock_holdings`) and short
  (`short_positions`) separately — they are not netted in storage. Nothing needs a
  new position table; the brief's "independent position lots" already exist as the
  two row types, keyed `(participant, stock)`.
* `place_order` **refuses** to hold both unless `game.allow_simultaneous_long_short`
  is on (`service.py:538`, `resolve_sell_intent`), and `exchange.py:90` does the
  same for the dealer. The default is `False`. So a participant who is long 10 and
  shorts 10 gets a rejection — and if the flag is on, the **real** bug appears:
* `square_off_position` (`square_off.py:298-317`) computes
  `net_qty = long_qty - short_qty` and **refuses** (`net_qty == 0` → "long and
  short quantities offset exactly; there is no net position to close") or closes
  only the net. That is exactly the reported symptom: +10 and −10 → "already
  squared off", neither side closable independently.
* The frontend has no per-position identity at all: `BottomBlotter` keys rows by
  `side-symbol` and `SquareOffDialog` posts `{symbol, expected_side}`; the API
  path is `/positions/{symbol}/square-off`. There is no `position_id` anywhere.

**Fix:** keep the two-row model, add `position_side` to the request/response, make
`square_off_position` close *one named side* (long → sell exactly the long
quantity; short → cover exactly the short quantity), never net, and derive a
stable synthetic `position_id` (`{symbol}:{side}`) plus `position_id` on the
portfolio payload. Enable `allow_simultaneous_long_short` in the tournament
default and migration so the two books can coexist by default.

## 5. Priority 5 — feedback and recovery

Partially present: toasts, order status filters, reconnect resync. Gaps:

* rejection details are surfaced as `error.message` only; the API already returns
  `{error:{code,message,details}}`, so the code/details are dropped;
* after a reconnect the store resyncs prices/candles but `resyncFromServer` does
  not explicitly refetch open orders + positions (they come via `refreshPrivateData`
  — needs verifying);
* square-off success/failure is a toast, not per-position state.

## 6. Priority 6 — multiplayer

Existing: `test_tournament_scale_simulation.py`, `test_unified_sell*`,
`test_short_selling_and_settlement.py`. Gaps: no 2/5/15/50-seat concurrent-order
test asserting independent cash/positions and shared market data; no test that a
private event cannot leak to another seat; no test that two participants see the
same reference series.

## 7. Numbers to keep

Verified against the current CSVs (540 rows each, header `Candle,Open,High,Low,Close`):

| File | open==prev close | max close→close | mean H−L |
|---|---|---|---|
| Set_01 Bullish Recovery | 539/539 | 9.28 | 3.19 |
| Set_02 Volatile Rally | 539/539 | 12.46 | 3.61 |
| Set_03 Staircase Bull | 539/539 | 11.95 | 3.32 |
| Set_04 Deep Pullback | 539/539 | 11.34 | 3.26 |
| Set_05 Choppy Bullish | 539/539 | 11.12 | 2.95 |

So: no source gaps in the shipped data; the visible steps are the data's own
volatility. Any future "unexplained gap" is therefore an engine defect by
definition, which is what the audit in §2 detects.

## 8. Order of work

A (chart) → B (audit/diagnostics + gap classifier) → C (limit/matching) →
D (positions/square-off) → E (feedback/recovery) → F (multiplayer), with the
acceptance tests of each phase passing before the next.
