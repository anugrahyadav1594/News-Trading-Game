# Round 6 — Central Context-Aware Keyboard Order Overlay

UI/UX only. No matching, portfolio accounting, replay, impact or execution code was
touched; the exchange sees exactly the same requests as before.

## 1. What changed

The keyboard order panel used to live in the bottom-right corner of the TERMINAL
tab, and its prompt competed for attention with the chart, the order book and the
click-through ticket. It is now a **modal overlay in the centre of the viewport**,
opened by `F1` (buy) or `F2` (sell).

```
  ┌───────────────────── BUY ORDER ──────────────────────── ✕ ┐
  │ INFY · LIMIT · market open                                │
  ├───────────────────────────────────────────────────────────┤
  │ STEP 1 ────── STEP 2 ────── STEP 3 ────── STEP 4           │
  │ SELECT TYPE   ENTER QTY     LIMIT PRICE   REVIEW / SUBMIT  │
  │                                                            │
  │ STEP 3 — ENTER LIMIT PRICE                                 │
  │ Enter limit price  for 10 shares                           │
  │ ┌ ₹ 1250.50▌                                   ₹ / SHARE ┐ │
  │ │ Reference ₹1250.25              Bid ₹1249.50           │ │
  │ └────────────────────────────────────────────────────────┘ │
  │ Type the limit price, then press Enter            [ENTER]  │
  │ Buying power ₹9,84,500.00      Long position 150 sh        │
  ├───────────────────────────────────────────────────────────┤
  │ [ Continue ] [ Cancel ]                  ✓ server-validated │
  │ ESC cancel                              MTT · keyboard     │
  └────────────────────────────────────────────────────────────┘
```

* The backdrop is translucent (`bg-black/55` + a 2 px blur): the chart stays
  readable behind the dialog, which is what makes it "context-aware" rather than
  a page replacement.
* The overlay is **564 px wide at most**, centred with `items-center
  justify-center`, and scrolls internally (`max-h-[calc(100vh-2rem)]`) so it never
  runs off a short laptop screen.

## 2. Steps and copy

| Step | Limit order | Market order | Copy |
| ---- | ----------- | ------------ | ---- |
| 1 | `SELECT ORDER TYPE` | `SELECT ORDER TYPE` | "How would you like to buy?" / "…to sell?" with `L - Limit`, `M - Market` |
| 2 | `ENTER QUANTITY` | `ENTER QUANTITY` | "Enter number of shares" (big auto-focused value display) |
| 3 | `ENTER LIMIT PRICE` | — | "Enter limit price" (market skips this step) |
| 4 | `REVIEW / SUBMIT` | `REVIEW / SUBMIT` (step 3 of 3) | Full ticket: action, type, quantity, price, est. cost/proceeds, buying power, long available |

The step total is derived from the order type, so a market order shows
`STEP 3 — REVIEW / SUBMIT` and never displays a step it will not visit.

Every screen shows, in one place: the current action (`BUY ORDER`, `SELL POSITION
ORDER`, `SHORT SELL ORDER`), the current step, the values entered so far, and the
**next expected key** ("Press L for Limit or M for Market", "Type the number of
shares, then press Enter", "Press Enter to submit").

The sell label is **position-aware and server-derived**: the overlay calls
`GET /positions/{symbol}/sell-preview` when the sell side opens and shows
`SELL POSITION` for a long, `SHORT SELL` when flat, falling back to the local
position only if the preview fails.

## 3. Preserved behaviour

* `F1` buy, `F2` sell, `L` limit, `M` market, `Enter` continue/submit, `Escape`
  cancel — unchanged, still resolved through `config/keyboardShortcuts.ts`.
* `L`/`M` are ignored once quantity entry has started. Enforced twice: the machine
  refuses them outside `ORDER_TYPE`, and the component never dispatches them.
* One `keydown` listener for shortcuts (`useKeyboardShortcuts`) plus one for typed
  digits; the second is registered only while a workflow is open, and both skip
  `event.defaultPrevented`, so a key can never be handled twice.
* `F1`/`F2` alone never trade. From `IDLE`/`COMPLETED` they open the workflow; mid
  workflow they switch side. Submission requires `Enter` on the review step.
* The corner card is still there as a launcher (F1/F2 buttons for mouse users);
  there is still **one** order-entry state machine (`lib/orderEntryMachine.ts`).

## 4. Safety

* `Escape` cancels without submitting. While `SUBMITTING` it is a no-op — the POST
  may already be booked, so the overlay must not claim a cancellation the exchange
  never saw. `RESET` is blocked for the same reason.
* No duplicate submissions: the machine refuses `SUBMIT` from `SUBMITTING`/
  `COMPLETED`, and the component's `submitGuard` refuses a second POST.
* Validation errors are rendered inside the overlay (`role="alert"`) and the
  overlay never closes on failure; `FAILED` returns to `REVIEW` with the draft
  intact so the participant can correct it.
* Success is only ever shown from the server's response: `SUBMITTED` carries the
  server payload, and the receipt prints `FILLED`/`OPEN`/… plus the resolved
  intent — never a locally assumed fill.
* Focus: the dialog takes focus on open (`initialFocusRef`), `Tab`/`Shift+Tab`
  cycle inside it, the rest of the app is `aria-hidden` and the click-through
  ticket goes `pointer-events-none`, and focus is restored to the previously
  focused control on close.
* Visible focus rings on every control (`focus-visible:outline-*`), and all body
  text is at least `text-terminal-muted` (#7D8CA3) on #0B0F17 or better.
* Motion is 120–140 ms and removed entirely under `prefers-reduced-motion`.

## 5. Files

| File | Change |
| ---- | ------ |
| `src/components/ui/TradingOverlay.tsx` | **new** — portal modal: backdrop, focus trap/restore, `aria-hidden` on `#terminal-root`, Escape gating; plus the `StepRail`, `KeyOption`, `ValueDisplay`, `ContextRow`, `ContextRow` primitives |
| `src/components/Trading/KeyboardOrderEntry.tsx` | rewritten as launcher + overlay; keeps the single POST path, `submitGuard`, sell-preview effect and digit listener; adds the keyboard "latch" so mid-order keys belong to the order |
| `src/lib/orderEntryMachine.ts` | `overlayKeyEvent()` (digit/`.`/Backspace → event), `referencePrice` frozen at validation so review cannot re-price mid-tick, `attemptId` bumped when a side is (re)opened |
| `src/store/terminalStore.ts` | `orderOverlayOpen` flag so exactly one order surface is live |
| `src/app/terminal/page.tsx` | `id="terminal-root"`; dims and disables the click-through ticket while the overlay is up |
| `src/app/globals.css` | `overlay-fade`, `overlay-rise`, `caret-blink` keyframes + reduced-motion guard |
| `src/app/preview/order-overlay/page.tsx` | **new** — static design reference for every step (no store, no API) |
| `vitest.config.ts` | also collect `*.test.tsx` and run `*.dom.test.tsx` in jsdom |
| `src/__tests__/order_entry_machine.test.ts` | updated copy assertions; step indicator, next-action, lifecycle-safety and keystroke tests |
| `src/__tests__/keyboard_overlay.dom.test.ts` | **new** — the two-listener wiring, key by key |
| `src/__tests__/trading_overlay.dom.test.tsx` | **new** — portal, `aria-modal`, focus in/restore/trap, Escape gating, backdrop clicks |

## 6. Verification

```
npx tsc --noEmit                       → clean
npx vitest run                         → 6 files, 95 tests passed
npm run build                          → ok; /terminal 85.4 kB (201 kB first load)
                                         /preview/order-overlay 6.0 kB (109 kB)
```

DOM tests (react-dom + real `KeyboardEvent`s, no testing-library dependency) cover
the behaviour a reducer cannot: which listener owns a key, that Enter cannot
double-post, that Escape cannot dismiss an in-flight order, that Tab is trapped and
focus is restored, and that the dialog is portalled outside `#terminal-root`.

**Live backend check** (fresh replay game through the frontend proxy, i.e. the same
path the browser uses, `/tmp/overlay_live2.py`), building the exact payload the
component sends:

| Action | Server response |
| ------ | --------------- |
| `BUY MARKET 10` | `BUY_LONG` `FILLED` 10 @ 1070.70 |
| `BUY LIMIT 5 @ 1200.00` | `BUY_LONG` `FILLED` 5 @ 1070.70 |
| `SELL MARKET 5` | `SELL_LONG` `FILLED`, "Selling 5 of 115 available RELIANCE long shares." |
| `SELL MARKET 500` | `422 SELL_EXCEEDS_LONG_POSITION` — rejected, not converted to a short |
| sell-preview | `label: SELL POSITION`, `side_effect: SELL_POSITION` |

## 7. Known limitations

* **No browser interaction test.** The sandbox cannot download a Chromium build
  (only npm/PyPI/GitHub are reachable), so the overlay was verified in jsdom, by
  build output, and through a static design page — not by clicking through a real
  page. Keyboard/mouse behaviour in a real browser should be spot-checked once.
* **No lint.** This repository has no ESLint dependency or config, so `lint` was not
  run and is not claimed to pass. `tsc --noEmit` is the static check that does run.
* `F1`/`F2` are reserved in some browsers (help / rename). We `preventDefault()`
  only when the terminal acts on them, but a browser that owns the key entirely
  would swallow it; the launcher buttons are the fallback.
* The overlay latches the keyboard while an order is open (so `F1`, `l`, `n` reach
  the order instead of the app). `Escape` releases it; that is intentional, but it
  does mean shortcuts are paused during order entry.
* The scrollable panel is `max-h-[calc(100vh-2rem)]`; on a very short viewport the
  footer legend is below the fold until the participant scrolls.
* `/preview/order-overlay` is a design reference, not part of the application
  flow — it is unlinked and renders no live data.

## 8. Addendum — the new CSV datasets (upstream commit `21a01f2`, "data5")

The branch owner replaced the 540-row workbook with five 540-row CSV sets
(`data/market/historical/MTT_Set_01…05_*.csv`, header `Candle,Open,High,Low,Close`)
and removed `data/market/MTT_540_Intraday_OHLC_Updated.xlsx`. No ingestion change was
needed: `SUPPORTED_SUFFIXES` already lists `.csv` and `source_workbooks()` scans both
`data/market` and `data/market/historical`.

Verified against the new files:

| File | Accepted | Rejected |
| ---- | -------- | -------- |
| `MTT beta data.xlsx` | 478 | 0 |
| `MTT_Set_01_Bullish_Recovery.csv` | 540 | 0 |
| `MTT_Set_02_Volatile_Rally.csv` | 540 | 0 |
| `MTT_Set_03_Staircase_Bull.csv` | 540 | 0 |
| `MTT_Set_04_Deep_Pullback_Recovery.csv` | 540 | 0 |
| `MTT_Set_05_Choppy_Bullish.csv` | 540 | 0 |

Live replay of `MTT_Set_02_Volatile_Rally.csv` through the frontend proxy, with the
overlay's exact order payload:

* 61 served candles, all `is_synthetic: false`, byte-equal to the CSV prefix;
* reference 969.87 → **unchanged** 969.87 after a 150-share market BUY;
* live 969.87 → 975.50 (+0.58 %), i.e. the bounded impact moved only from the fill;
* backend suite: **125 passed** with the new data in the tree.

Note for future scripts: the admin APIs validate `name` (≥3 chars) and `reason`
(≥3 chars), so a short literal silently turns the market-data assignment into a 422
and the game then replays the default 625/800 prices. Check the response, as below.
