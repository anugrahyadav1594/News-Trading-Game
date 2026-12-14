# The price model, explained — which number is which, and why they never mix

**Audience:** an operator or engineer who has to answer *"the chart says one thing and my P&L says another — which is wrong?"* It should never be "neither, they're different numbers that look alike". This page says which number is which, where each is written, and which surface shows it.

**Status:** written against the code at `0cd8d69` + the hotfix `7f63736`. Every claim below has a test that fails if it stops being true (section 7).

---

## 1. The one-sentence version

**A price in this system is four different quantities that used to share a column.** They are now separate fields, separate writers, and never reconciled by overwriting one with another:

| Field | What it is | Written by | Changes when |
|---|---|---|---|
| `source_final_ohlc` (candle) | the immutable historical record from the dataset | ingestion, once | never |
| `fundamental_ref_price` | the tape reference: the dataset's price at "now" | `playback_stock` (worker tick) | as the replay clock advances |
| `live_simulated_price` | the reference plus participant-flow impact | `playback_stock` from executed fills only | only when a fill prints |
| `official_mtm_price` | the **mark**: the one number every valuation uses | worker tick, = live simulated (or reference) | with the tick |

There is also `last_traded_price` — the last **real execution** — which is not a quote at all and is displayed only when `has_trades` is true.

## 2. Why merging them breaks things

The obvious "fix" for a chart that disagrees with P&L is to write the live price into every candle's close. That is wrong three ways:

1. **It corrupts history.** A completed candle belongs to the dataset; rewriting its close makes the record disagree with the workbook it was imported from, and `low <= min(open, close)` can break because only the close moved.
2. **It makes the tape non-deterministic.** The reference price is a pure function of the clock. If a fill can move it, then two participants querying the same instant get different "history", and a replay cannot reproduce the session.
3. **It destroys the audit trail.** Impact is bounded and decays (α is clamped below 5 % of the reference and the flow window is finite). Moving the reference instead would let participant flow ratchet the whole tape.

So the two are drawn separately (see `docs/PRICE_MODEL` and `MarketLineChart.tsx`): the **candles are the historical record**, and the **live price is a line of its own** at the mark. They legitimately differ after a fill, and both are shown.

## 3. Who writes what

```
 dataset row ──► CandleBar (immutable OHLC)            [market_candles / source rows]
                       │
                       ▼
              playback_stock(elapsed_sec)              [pure function of the clock]
                 ├─ market_price  = reference          → fundamental_ref_price
                 ├─ impact        = f(executed flow)   → live_simulated_price
                 └─ live_price    = reference * (1 + α·tanh(flow))  (bounded)
                       │
                       ▼
              official_mtm_price = live_price (or reference)   [the mark]
                       │
                       ├─► compute_participant_valuation   (positions, P&L, net worth)
                       ├─► recompute_stock_market_metrics  (best_bid / best_ask around the mark)
                       └─► watchlist row / chart header / state snapshot
```

**One writer per field.** `playback_stock` is the only writer of the reference and the live price; the tick is the only writer of the mark; `recompute_stock_market_metrics` derives the quote pair from the mark the tick just published. The read paths (`/state`, the watchlist, `/portfolio`) never recompute a price — they read the committed mark.

## 4. The mark is the authority

`official_mtm_price` is the single mark used by:

* `compute_participant_valuation` — position market value, unrealised P&L, net worth, margin;
* the account snapshot (`PORTFOLIO_SNAPSHOT`) published per changed account;
* the chart header's **Live price** and the live overlay line;
* the watchlist row's displayed price;
* the bid/ask anchor (`half_spread = mark × spread_bps / 20000`).

Because they **all read the same field**, "the chart says 1004.90 and the position says 1004.90" is true by construction, not by coincidence. Where an older snapshot lacks the mark, `market_price` is the fallback (`MarketLineChart.tsx`), never a re-derivation.

### The bug this replaced

Account snapshots used to be valued at the **previous tick's** mark: the tick handed `publish_pending_account_syncs` a `price_map_override` built *before* the replay wrote the new mark, and the override wins over the stored value. Every per-tick snapshot was one tick stale, widest exactly when a fill moved the price. Fixed in `82cb41c`; pinned by `tests/test_authoritative_price_map.py`.

A second half of that defect: `compute_participant_valuation` *replaced* the database mark map with the override, so any instrument the caller omitted was valued at **zero** — wiping its market value, P&L, net worth share and margin contribution. The override now refines a committed baseline.

## 5. The executable quote is not the mark

For an instrument with a dataset mapping, `best_bid`/`best_ask` are published by the worker around the mark:

```
half_spread = anchor × dealer_spread_bps / 20000      (default 12 bps → 6 bps per side)
best_bid = tick_align(anchor − half_spread)
best_ask = tick_align(anchor + half_spread)
```

* A **BUY** crosses the **ask**; a **SELL** crosses the **bid**. Never the other side.
* A **fill** prints at the dealer's side price (a participant order prints at its own resting price). The spread is the dealer's revenue; the mark is the middle.
* The hotfix added a limit-integrity guard: a LIMIT order can never print outside its limit, and a quote that is missing, crossed, or more than `STALE_QUOTE_TOLERANCE_PCT` (5 %) from the reference is treated as stale and will not fill. See `docs`/commit `0ba5fb4` and `backend/tests/test_sell_limit_exploit.py`.

## 6. What each surface shows

| Surface | Historical slot | Live slot | LTP slot | Never does this |
|---|---|---|---|---|
| Chart header (`MarketLineChart`) | **Historical ref** = `reference_price` → `source_final_ohlc.close` → `market_price` | **Live price** = `official_mtm_price ?? market_price` | `last_traded_price`, or `NO TRADE` when `!has_trades` | substitute the mark into LTP; rewrite a candle close |
| Chart series | candles, dataset OHLC, untouched | a **separate line series** at `official_mtm_price` | — | `setData` on the live series (it uses `update()`) |
| Watchlist row (`WatchlistPanel`) | — | displayed price = `market_price` (= mark) | `last_traded_price` if `has_trades`, else `—` | show LTP before a trade exists |
| Account summary (`PortfolioView`) | — | mark (`official_mtm_price`) via the snapshot | — | copy a stale total; recompute a mark |
| Order book (`OrderBookLadder`) | — | `best_bid` / `best_ask` from the worker | — | re-derive a quote with a hardcoded spread |
| Trade book / order history | — | executed `trade.price` | `last_traded_price` | present a quote as a trade |

**"NO TRADE" is a fact, not a placeholder.** Before any execution the LTP slot says so; the mark is still shown in the Live slot because a quote exists even before a trade.

## 7. The tests that hold this together

| Property | Test |
|---|---|
| snapshot values at the tick's own mark, not the previous one | `backend/tests/test_authoritative_price_map.py` (8) |
| a partial/empty override never values an instrument at zero | same file |
| a resting order moves no price; a fill moves only the live price, never the reference | `backend/tests/test_price_moves_only_on_fills.py` (3) |
| the fill price is the published ask; the ask sits within the dealer spread of the tape | `backend/tests/test_market_clock_sync.py` (4) |
| the CSV tape is the price source; quote advances with the clock | `backend/tests/test_csv_tape_is_price_source.py` (4) |
| impact is bounded (<5 %), decays, and only executed flow moves it | `backend/tests/test_historical_replay_and_impact.py` (18) |
| the chart header shows the mark, the overlay is a separate series, no candle close is rewritten, OHLC invariants hold, LTP is NO TRADE without trades | `frontend/src/__tests__/unified_price_model.dom.test.tsx` (8 + Part D additions) |
| a SELL LIMIT never prints below its limit; a stale quote cannot manufacture a fill | `backend/tests/test_sell_limit_exploit.py` (19) |

## 8. Quick reference: "why do these two numbers differ?"

| Observation | Explanation |
|---|---|
| Chart candle close ≠ Live price | expected: the candle is history; the live price includes participant impact |
| Watchlist price ≠ candle close | same reason — the candle is the record at its own timestamp |
| Trade book price ≠ mark | a trade prints at the dealer's bid/ask (crossing the spread); the mark is the middle |
| LTP says NO TRADE | no execution has happened yet — nothing is fabricated |
| Bid/ask straddle the mark | the dealer spread (default 12 bps total) around the mark |
| Position P&L moved without a price change on the chart | a fill moved the live price (the mark), which is not the historical candle |
| After settlement, marks frozen | `final_settlement_price` takes over; the live overlay stops |
