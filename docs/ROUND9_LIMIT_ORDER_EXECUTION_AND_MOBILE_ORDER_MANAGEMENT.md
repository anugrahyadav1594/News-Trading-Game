# Round 9 — resting-limit execution, and order management on the phone

Two defects and one gap, in the order they were found. Everything below was
reproduced with a failing test before it was changed.

---

## Part 1 — "a BUY limit fills when it should rest"

### What was NOT wrong

The brief's first suspect — the exchange treating a submitted limit price as an
execution price — does not happen, and never did. Reproduced against the real
matching engine on the standard fixture (opening quote **936.60 / 937.70**):

| Submitted BUY LIMIT | Result | Printed price |
| --- | --- | --- |
| `900.00` GTC | `OPEN`, 0 filled | — |
| `936.60` GTC (at the bid) | `OPEN`, 0 filled | — |
| `937.65` GTC (one tick under the ask) | `OPEN`, 0 filled | — |
| `937.70` GTC (at the ask) | `FILLED` | **937.70** (the ask) |
| `950.00` GTC (above the ask) | `FILLED` | **937.70** (the ask) |
| `1000.00` GTC (far above) | `FILLED` | **937.70** (the ask) |

A limit above the touch fills at the **touch**, never at the limit. A limit below
the touch rests, with its cash reserved and a zero position. The documented dealer
liquidity model (`try_dealer_fill`) already refuses a limit whose price the quote has
not reached (`ask > limit` → no print), so the price at *acceptance* was honest.

### The actual defect

`process_scenario_open_orders` — the exchange's per-tick re-matching pass — was gated
in the runtime worker:

```python
if game.scenario_id is not None and game.trajectory_generated_at is not None:
    fills = await process_scenario_open_orders(...)
```

A normal game is dataset-backed (a CSV mapped onto the instrument) and has
`scenario_id is None`. For those games **nothing ever re-examined a resting order
after submission**. Three consequences, all measured:

1. **A resting limit could not print when the tape came to it.** On the standard
   fixture a BUY resting at `932.70` while the offer was `937.70`, walked through the
   session, watched the offer fall to `929.05` — below the limit — and the order
   stayed `OPEN`, 0 filled, for the rest of the session.
2. **A GTD order never expired.** Its cash stayed reserved for the life of the game.
3. **`modify_order_cancel_replace` could never work end to end.** It cancels the old
   order and places a replacement; with no tick matching the replacement never rested
   in a meaningful way and could never later print.

This is the reported symptom seen from the other end: an order whose execution had
nothing to do with the market.

### The fix

`backend/app/workers/runtime.py` — run the pass for **every** instrument whose quote
the tick just published, not only for scenario games:

```python
fills = await process_scenario_open_orders(session, game=game, stock=st, now=now)
```

The pass itself (`app/modules/scenarios/exchange.py`) was hardened at the same time,
because it is now the single path that fills every resting order in every game:

* **Expiry.** A TIF that has run out is retired and its reservations released
  (`EXPIRED`, reason `ORDER_EXPIRED`). Without this, "GTC" and "GTD" had no meaning
  for a resting order.
* **Executable price = the dealer's published quote, and nothing else.**
  `executable_edges(ref)` returns the dealer's firm touch. It is a pure function of the
  quote row — it takes no session and queries no order book — so "read a participant's
  price and call it executable" is not expressible. A *participant's* resting price is
  deliberately **not** an executable edge for the tick; see "A correction to my own first
  attempt" below.
* **Execution at the touch.** A limit is a bound, not a price. A gap through the limit
  pays the participant the improvement.
* **Deterministic order.** `sequence_num` ascending — price-time priority — so two
  orders becoming eligible on the same tick print in a fixed order.
* **No invented counterparty.** The pass reads the quote; it never writes one, and a
  price tick is never treated as a counterparty.

Two latent bugs in the same worker were exposed by actually running the pass, and are
fixed:

* `record_account_change` and `publish_pending_account_syncs` were **never imported**
  into `runtime.py`, so every tick that produced a fill raised `NameError` and its
  account snapshot was never published.
* `_broadcast` referenced an undefined bare `factory`. That is the same `NameError`,
  and the loop's exception handler swallowed it.

### A correction to my own first attempt

My first version of `book_edges()` (now `executable_edges()`) took the tighter of the dealer's quote and the best
*participant* price on each side, on the theory that the dealer must not trade through a
better resting price. That was wrong, and the test that now guards it
(`tests/test_crossed_book_no_invented_liquidity.py`) fails against that version.

A participant's resting order is not liquidity the tick can trade against: the tick is
not an aggressor and has no counterparty to hand the other side to. So when two
participants' limits overlap (a crossed book), treating each other's prices as
"executable" made the tick believe both sides were marketable — and the only
counterparty available to it is the dealer. Both sides then printed **against the
dealer**, at prices no quote ever published:

```
A  SELL 5 @ 932.70   (dealer bid 936.60 — rests)
B  BUY  5 @ 937.20   (dealer ask 937.70 — rests)
     the two participants cross each other
tick -> A prints 5 @ 937.20 against the DEALER
tick -> B prints 5 @ 932.70 against the DEALER
```

That is invented liquidity, at fabricated prices, with doubled volume feeding the
mark-to-market calculation. The corrected rule is the one the simulation actually
supports: **the tick completes an order against the dealer's published quote, full
stop**; player-vs-player trading happens at submission, where the aggressor walks the
real opposite book. A crossed pair of resting participant orders is left alone by the
tick — the same guarantee `test_7_market_updates_never_invent_a_counterparty` already
requires of the submission path.

Genuine participant-to-participant matching of a crossed book is a separate feature
(it needs a real counterparty match with each side's own accounting) and is deliberately
**not** faked here.

### Accounting

The existing accounting path is reused unchanged: `_execute` is the one routine that
moves cash, shares, borrow inventory and margin, keyed per fill
(`sim:fill:buy:{order}:{fill_seq}`), so a reprocessed fill cannot double-post. A filled
order consumes its reservation exactly; a cancelled or expired one releases it exactly;
a partially filled order keeps what it filled. A resting BUY creates no position.

Tested in `backend/tests/test_resting_limit_tick_matching.py` (9 tests, all driving the
real `BackgroundEngineLoops._tick_game`), plus
`test_tick_partial_fill_and_races.py` (partial fill completed by the tick, cancel of a
partial fill, tick/cancel race, misaligned price and insufficient funds rejected with no
ledger trace, one execution row per fill) and
`test_crossed_book_no_invented_liquidity.py` (a crossed participant book is not resolved
by printing both sides to the dealer):

| # | Behaviour |
| --- | --- |
| T16 | a resting BUY prints when the tape reaches it, at the touch, ≤ limit |
| T17 | no fill at all while the offer stays above the limit |
| T18 | a gap through the limit prints at the touch, strictly better than the limit |
| T19 | the same tick processed twice prints once, with one execution row |
| T20 | two orders eligible on one tick print in `sequence_num` order |
| T21 | cancelling releases exactly the order's own reservation, fills nothing |
| T22 | a cancelled order takes no fill however eligible it becomes |
| T23 | the SELL side mirrors it on the bid |
| T24 | a GTD order expires on the tick and releases its cash |

Each asserts the invariants: `filled + remaining == quantity`, executions reconcile to
`filled_quantity`, no negative quantities, no reservation left on a terminal order.

---

## Part 2 — managing working orders on the phone

The Orders tab gained an **Open Orders** section above the history. There are still
four tabs; no fifth destination and no mobile matching engine were added.

| Element | Behaviour |
| --- | --- |
| Card | `BUY`/`SELL`, symbol, side intent (`LONG`/`SHORT`/`COVER`), limit (or `MKT`), status badge |
| First screen | compact: filled/original, average fill, TIF only |
| Details toggle | original, filled, remaining, average fill, TIF + expiry, created time, LTP, order id, cancel reason |
| Status | distinguishable by **word** (`OPEN`, `PARTIAL`, `FILLED`, `CANCELLED`, `EXPIRED`) and colour |
| Edit | a working **LIMIT** order only |
| Cancel | any working order, behind a confirmation |
| Touch targets | ≥ 40 px, no hover anywhere |

### Edit is a cancel-and-replace, and the form is built around that

The contract (`backend/app/modules/matching/schemas.py`, route
`PUT /api/v1/games/{game_id}/orders/{order_id}`):

```python
class ModifyOrderRequest(BaseModel):
    quantity: int = Field(gt=0, le=1000000)
    limit_price: Decimal = Field(gt=Decimal("0"))
    client_order_id: str | None = Field(default=None, max_length=128)
```

`modify_order_cancel_replace` cancels the old order (releasing its reservation) and
places a **new** order for `quantity`. So `quantity` is the new **working** size, and
the filled share is already executed and cannot be re-sent. The sheet therefore:

* seeds the field with `remaining_quantity` and labels it **Remaining quantity**;
* shows the filled quantity as *kept* — "4 already filled is kept";
* validates a positive whole quantity and a tick-aligned price before sending;
* shows the estimated cash the replacement will hold (BUY only — a SELL reserves
  shares, so a rupee figure would be unreconcilable);
* warns, before Save, that a replace loses queue priority and that a fill during the
  edit wins;
* cannot be dismissed or submitted twice while a save is in flight.

It addresses the order by `order_id` only, never by symbol, index or price.

### Cancel

A confirmation first. For a partial fill it states exactly what survives: *"4 of 10
RELIANCE shares have already been filled and stay filled. Only the unfilled 6 will be
cancelled and its reservation released."*

### No optimistic state

Neither action touches the store directly. Both call the exchange and then
`refreshPrivateData()`, which re-reads the portfolio, orders and trades — the same
authoritative refresh the desktop uses. Nothing is deleted locally, no cash is released
optimistically, and on failure the order stays on screen with the server's message and
a refreshed view.

Tested in `frontend/src/__tests__/mobile_open_order_management.dom.test.tsx`
(26 tests): empty/one/many lists, Edit+Cancel eligibility, order-id identity with a
same-symbol decoy, remaining-quantity payload (proven not to be `filled + n`), partial
fill preserved, validation, double-submit blocked, failure keeps the order visible,
cancel confirmation copy, cancel refresh, no fixed widths, no `group-hover`, ≥40 px
targets, and a structural check that the payload still matches the backend schema.

---

## Verification

| Check | Result |
| --- | --- |
| `pytest tests/test_resting_limit_tick_matching.py` | **9 passed** |
| `pytest tests/test_limit_order_acceptance.py test_exchange_core.py test_close_liquidity_policy.py` | **38 passed** |
| `pytest` matched set (`-k "tick_matching or partial_fill_and_races or crossed_book"`) | **18 passed**, run together |
| Full backend suite (`pytest tests/ -q`) | **325 passed, 0 failed** (49 min) |
| `npx tsc --noEmit` | clean |
| `npx vitest run` | **627 passed / 35 files** (601 pre-existing + 26 new) |
| `npx next build` | OK — `/terminal` 230 kB first load |

### A test-isolation bug worth recording

The new tick tests passed in isolation and failed in the full suite. The cause was in my
own suite, not in the product: `test_crossed_book_no_invented_liquidity.py` fabricated two
participant orders without any share reservation behind them and then ran the **worker
tick**, which commits. Since the worker ticks *every* active game, those orphan rows were
still in the book when later tests ran, and the matcher raised `InsufficientSharesError`
when it tried to settle them.

The fix is to call the matcher in the test's own transaction
(`process_scenario_open_orders`) for that case — the behaviour under test ("does the match
pass print this pair to the dealer?") is identical, and nothing fabricated is committed.
Reproduce with `pytest tests/ -k "tick_matching or partial_fill_and_races or crossed_book"`
without waiting for the whole suite.

Not verified here: the repository configures no Python linter or type checker
(`pyproject.toml` has no ruff/mypy/flake8 section and none is installed), so the
substitute run was `python -m compileall` plus an AST parse of the changed files. There
is no browser or Playwright in this environment, so the phone layout is asserted on
declared classes and the rendered DOM — jsdom has no layout engine and cannot measure
pixels or open a virtual keyboard.
