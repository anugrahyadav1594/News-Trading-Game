# Mobile BUY/SELL: permission mismatch and the SELL lock

Baseline `6218e61`. Frontend only — `git status -- backend/` is empty, so no model,
migration, endpoint, matching rule, margin formula, borrow rule or accounting invariant
was touched.

---

## 1. Root cause, confirmed

`OrderTicket` conflated two different questions.

It inferred a **resolved transaction** from *local* state —

```ts
const intendedIntent = isBuy ? "BUY_LONG" : longAvailable > 0 ? "SELL_LONG" : "SHORT_SELL";
const intentAllowed  = isIntentPermittedInStatus(status, intendedIntent);
```

— and used that inference to ask whether the **order-entry action** was available.
`isIntentPermittedInStatus` permitted only `BUY_LONG` and `SHORT_SELL` in `MAIN_TRADING`,
because closing is SQUARE OFF, not an order-entry intent. So `longAvailable > 0` produced
`SELL_LONG`, the lookup answered `false`, and the SELL button was padlocked **for exactly
the participants who could definitely sell** — during `MAIN_TRADING`. The same expression
was duplicated inline on the two side buttons, so the padlock and the grey surface agreed
with each other and with nothing else.

The exchange was never the problem: `POST /orders` accepts `action: "SELL"` and resolves
it server-side (`resolve_sell_intent` → `SELL_LONG` / `SHORT_SELL`, with borrow, margin
and oversell checks). The UI was refusing to ask.

A second, independent defect sat in the mobile rail:

```ts
const tradingLive = isIntentPermittedInStatus(status, "BUY_LONG") || status === "SHORT_SETTLEMENT";
```

`SHORT_SETTLEMENT` was treated as live, so the rail offered tappable BUY and SELL during
the close-only window and then opened a ticket where both sides were locked. The keyboard
overlay had the same rule (`F1`/`F2` opened a workflow that could not submit).

---

## 2. Exact permission logic changed

`src/lib/format.ts` now states the two responsibilities separately:

```ts
// May BUY or SELL be selected at all? One answer for both sides, phase only.
export function isOrderEntryPermittedInStatus(status: string | null | undefined): boolean {
  if (!status) return false;                       // missing / stale => deny
  return (["MAIN_TRADING"] as const).includes(status as "MAIN_TRADING");
}

// What may a RESOLVED transaction do in this phase? (read the server's preview with this)
export function isIntentPermittedInStatus(status: string, intent: string): boolean {
  if (status === "MAIN_TRADING")     return ["BUY_LONG","SHORT_SELL","SELL_LONG","BUY_TO_COVER"].includes(intent);
  if (status === "SHORT_SETTLEMENT") return ["SELL_LONG","BUY_TO_COVER"].includes(intent); // close-only
  return false;
}

// The SELL's meaning comes from the server, not from a local position.
export function resolvedSellIntent(preview): "SELL_LONG" | "SHORT_SELL" | null;
```

`OrderTicket.tsx` then uses **one** gate for both buttons:

```ts
const entryAllowed = isOrderEntryPermittedInStatus(status);
// side buttons: const permitted = entryAllowed;  const selected = action === it.id && permitted;
// submit:      disabled={submitting || !entryAllowed || !activeGame?.joined || qtyInt <= 0}
```

and derives the SELL's *meaning* from the preview only:

```ts
const resolvedSell    = isBuy ? null : resolvedSellIntent(sellPreview);
const previewRejected = !isBuy && sellPreview !== null && !sellPreview.accepted;
const sellIsShort     = !isBuy && !previewRejected && resolvedSell === "SHORT_SELL";
const sellLabel       = BUY | SHORT SELL | SELL POSITION | SELL (neutral, pending preview)
```

Behaviour that follows from that, deliberately:

* A resolved **short** sale still shows the initial-margin lock and borrow-pool
  remainder; a resolved **long** sale does not. Before the preview lands the label is the
  neutral `SELL` instead of guessing from a stored position.
* A **rejected** preview (quantity above the available long) resolves to `null`: the
  ticket shows the exchange's own sentence, the submit label stays unreserved and the
  excess is never presented as a short sale.
* An unsubmittable form no longer submits via **Enter**: `handleSubmit` re-checks
  `entryAllowed` and explains itself in a toast. A `disabled` button stops the click, not
  the form, so this was reachable in the close-only window.
* A side that cannot be submitted is no longer shown as *chosen* (previously a locked
  SELL still rendered in the selected orange).

`MobileTradeView.tsx` uses the same one gate for both rail buttons
(`disabled={!entryAllowed}`, `aria-disabled`), keeps `squareOffAllowed`
(`isSquareOffPermittedInStatus`) for the message and the Account route, and explains a
locked rail: *"Phase B settlement: new orders are closed. Close a position with Square Off
in Account Summary."*, *"Tournament complete"*, or *"Order entry is unavailable (status)"*.
`KeyboardShortcutHost.tsx` now gates F1/F2 on `isOrderEntryPermittedInStatus` too, and
takes `sellOpensShort` from the preview rather than from `longAvailable <= 0`.

### Phase table as implemented

| status | BUY | SELL | Square Off |
|---|---|---|---|
| `MAIN_TRADING` | enabled | enabled | enabled |
| `SHORT_SETTLEMENT` | disabled | disabled | enabled |
| `PAUSED` | disabled | disabled | existing rules (disabled) |
| `COMPLETED` | disabled | disabled | disabled |
| `LOBBY` / `CONFIGURED` / unknown / missing | disabled | disabled | disabled |

---

## 3. Preserved on purpose

`openTicket("BUY"|"SELL")` and `ticketAction` are unchanged; the sheet still mounts the
single shared `OrderTicket`; side switching inside the ticket, draft seeding, MARKET/IOC
collar, LIMIT/GTC/GTD, the sell preview, `placeOrder`, toasts, and the post-order refresh
are untouched. Desktop keeps the same component and the same rules — the phone-only touch
minimums are `max-lg:` scoped, so desktop density is unchanged.

---

## 4. Files changed

| file | change |
|---|---|
| `src/lib/format.ts` | + `isOrderEntryPermittedInStatus`, `resolvedSellIntent`; `isIntentPermittedInStatus` corrected to the backend's phase machine (adds `SELL_LONG` in `MAIN_TRADING`, close-only window at Phase B) |
| `src/components/OrderTicket.tsx` | one gate for both sides; SELL meaning from the preview; no "selected while locked"; submit guard in `handleSubmit`; `max-lg:` touch minimums |
| `src/components/mobile/MobileTradeView.tsx` | `tradingLive` → `entryAllowed` (Phase B no longer live); locked-rail explanation; `data-testid="mobile-buy" / "mobile-sell"` |
| `src/components/Trading/KeyboardShortcutHost.tsx` | F1/F2 gated on order entry; `sellOpensShort` from the preview |
| `src/__tests__/format_and_margin.test.ts` | permission contract rewritten (2 new tests, 1 replaced) |
| `src/__tests__/order_permission_and_mobile_rail.dom.test.tsx` | **new**, 37 tests |

---

## 5. Tests

`order_permission_and_mobile_rail.dom.test.tsx` renders the real `OrderTicket` and the
real `MobileTradeView` against the real store; only `exchangeApi.previewSell` /
`placeOrder` are doubled, at the network boundary.

* **A. SELL permission** — enabled in `MAIN_TRADING` with long shares (the reported bug),
  with no position, and with every long share reserved; BUY enabled; both locked in
  `SHORT_SETTLEMENT` with the close-only copy and no preview request; a 500-for-100 SELL
  surfaces the server's "will not be converted into a short position" and is not
  relabelled as a short.
* **B. Rail** — both enabled in Phase A; BUY opens BUY; **SELL opens SELL** (not a stale
  side); no side carries across reopenings; switching inside the ticket works; both
  disabled in Phase B with the Square Off pointer; the Account/Square Off route stays
  enabled and the position stays listed; `PAUSED` / `COMPLETED` / `LOBBY` / `CONFIGURED` /
  missing / unknown statuses never enable entry.
* **C. Shared submission** — the payload is exactly `action: "SELL"` (no `intent`), and
  `action: "BUY"` for the preserved flow; the label follows the preview (`SELL POSITION`
  vs `SHORT SELL`); a pending preview shows the neutral `SELL`; nothing submits while
  entry is closed.
* **D. Mobile sheet** — submits through the shared component (one `<form>` on screen), and
  the submit label reads `SELL POSITION … 10 RELIANCE`.
* **E. Keyboard overlay** — F1 does not open the workflow in Phase B (toast instead), does
  in Phase A.
* **F. Structure** — no `exchangeApi` / `placeOrder` / `previewSell` / `<form>` in
  `MobileTradeView`; the two rail buttons share one `disabled` expression; the old
  `status === "SHORT_SETTLEMENT"` gate cannot return.
* **G. Widths** — 320 / 375 / 390 / 430 px: single non-wrapping rail row, three controls
  with ≥44 px declared height and accessible names, and phone touch minimums on the
  ticket's toggles and submit while desktop density is untouched.

`format_and_margin.test.ts` now pins the deny-by-default rule (including `null`,
`undefined`, `""`, wrong case), the corrected phase table, and `resolvedSellIntent`.

---

## 6. Results

| gate | result |
|---|---|
| `npx tsc --noEmit` | clean |
| `npx vitest run` | **539 passed, 31 files** (was 500 / 30) |
| `npx next build` | compiled; `/terminal` 111 kB route / 225 kB first load |
| backend diff | empty |

---

## 7. Limitations

1. **No browser in this environment** (no Playwright/Puppeteer/Chromium available). The
   320/375/390/430 px check is structural — declared widths, non-wrapping rail, declared
   touch heights — not a measured layout. Spot-check on a device before release.
2. **The preview is the source of truth for a SELL's meaning.** If `previewSell` fails
   (network error) the ticket shows the neutral `SELL` label and no margin/borrow panel;
   submission is still attempted and the server's response or rejection is what the
   participant sees. No local fallback was added, because a wrong local guess is what this
   fix removes.
3. **The pre-submit oversell hint in the keyboard overlay** still falls back to the local
   `longAvailable` until a preview arrives (the ticket itself no longer shows `SHORT SELL`
   until the server resolves it, and the shortcut's "Sell held shares" caption is not
   wired to the preview at all). Harmless — the hint only explains, and the server
   rejects — but it is a known asymmetry.
4. **Backend validation untouched and unexercised here.** The frontend tests assert the
   payload (`action: "SELL"`, never `intent`); the server's resolution, borrow-limit and
   margin rejections are covered by `backend/tests`, which this change does not run.
