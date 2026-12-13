# Mobile: the disappearing keyboard, and Square Off on the Account tab

Baseline `6218e61`. Five frontend source files and four test files. `backend/` is
untouched — no model, migration, endpoint, matching rule, margin or accounting formula,
borrow rule, valuation or settlement code was modified.

---

## PART A — Why the phone keyboard closed itself

### The cause, exactly

`MobileSheet`'s focus effect depended on the **callback identity**:

```ts
useEffect(() => {
  restoreFocusRef.current = document.activeElement;       // the BUY button
  const timer = setTimeout(() => firstField.focus(), 60); // autofocus
  window.addEventListener("keydown", onKey, { capture: true });
  document.body.style.overflow = "hidden";
  return () => {
    clearTimeout(timer);
    window.removeEventListener("keydown", onKey, { capture: true });
    document.body.style.overflow = previousOverflow;
    restoreFocusRef.current?.focus?.();                   // ← the damage
  };
}, [open, onClose]);                                      // ← the trigger
```

Every caller passes an inline `onClose={() => setSheet(null)}`. That is a **new function
on every parent render**, and the parent renders on ordinary events: a market frame, the
sell preview arriving, a keystroke (`setQuantity`). So while the participant was typing:

1. the effect **cleaned up**, and its cleanup called `restoreFocusRef.current?.focus()` —
   which **pulled focus out of the input onto the BUY button behind the sheet**;
2. the effect **re-ran**, re-arming the 60 ms autofocus timer, which then either moved the
   caret back to the *first* field or (if the tap landed first) stole it from the field the
   participant had just chosen.

Blurring a focused field inside a modal is precisely what tells iOS and Android to dismiss
the virtual keyboard. The keyboard opened, focus was stolen a keystroke later, and the
keyboard went away. The second, independent trigger was the backdrop: it was a full-screen
`<button aria-label="Close">`, so **any** tap near the edge of the sheet hit "Close".

### The correction

`MobileSheet` now keys its lifecycle on `[open]` alone:

* **`onClose` lives in a ref** (`closeRef`), updated each render, so the Escape listener —
  registered once per opening — always calls the newest callback. A changed identity
  cannot disturb focus.
* **Focus is restored only when the effect cleans up**, which now happens only on close or
  unmount. A parent rerender cannot reach it.
* **Autofocus is re-armed once per opening**, and it yields if focus is already inside the
  sheet, so a fast tap is never overridden.
* **The backdrop is a non-focusable `div`** with `aria-hidden`, not a `<button>`; the ✕ is
  the labelled control and is now a 40 px target. `display: contents` is gone too — it was
  making the backdrop's hit area depend on its children.
* Body scroll lock, `overscroll-contain`, `92dvh` and capture-phase Escape are unchanged.

Inputs were also corrected in `OrderTicket`: quantity is `inputMode="numeric"`,
`step="1"`, `pattern="[0-9]*"`; limit price is `inputMode="decimal"`, `step="0.05"` (the
tick is unchanged); both carry `enterKeyHint="done"`, `autoComplete="off"`,
`autoCorrect="off"` and a 44 px phone height. The quick-quantity presets are explicit
`type="button"` (a preset inside a `<form>` would submit) and 44 px tall.

### The custom F1/F2 overlay — audited separately, and it was also broken

Two real defects in `KeyboardShortcutHost`, both of the same family:

1. **The latch re-armed itself.** `perform("CANCEL")` set `latched = false`, then the
   effect `setLatched(overlayUp)` immediately set it back to `true` — because the overlay
   was still up in that commit. Escape out of a half-typed order therefore left the global
   shortcut table swallowing keys meant for the application. The latch is now released only
   by an explicit cancel or by the overlay going away, and `allowWhenFocused` is guarded by
   `overlayUp` as well, so the one commit where the latch lags cannot capture keystrokes
   destined for an ordinary input (the mobile ticket's quantity, for instance).
2. **`dispatch` was rebuilt on every quote.** The reducer context is a dependency of the
   memoised `dispatch`, and the context changes on every market frame. The context is now
   read through a ref, so `dispatch` is stable for the whole workflow while still showing
   the reducer the newest context.

The overlay itself (`TradingOverlay`) was already correct — its focus-restore effect is
keyed on `[open]` — and is untouched.

**Both keyboards were tested, not one.** `mobile_sheet_focus_lifecycle` drives the native
path; `trading_overlay_lifecycle` drives F1/F2 through the real reducer, the real shortcut
hook and the real modal.

---

## PART B/C — Square Off on the mobile Account tab

`MobileAccountView` is now the position-management screen. It answers, in order: **how much
capital**, **how is it performing**, **what can I close**, then **back to trading**.

### The card, and its two independent controls

```
[ LONG ] RELIANCE  100                             +₹5,000
  Avg 950.00        MTM 1,000.00
  Value ₹1,00,000   Close est. +₹4,949
  [ View in Trade ] [    Square Off    ]
```

The card is **not** clickable any more. It used to be (`onClick` → select symbol → Trade),
and putting a button inside a clickable container is how a square-off becomes a navigation.
The two actions are separate, explicitly labelled controls; no `stopPropagation` hack is
needed because there is no nested handler to stop.

### Identity

Every card is keyed and targeted by `positionId` (`<game>:<stock>:<SIDE>`), with `side` and
`symbol` alongside it. A long **and** a short in the same symbol produce two cards, two
buttons and two distinct targets; the side is never inferred from the symbol. The test
taps the SHORT card of `RELIANCE` while a LONG `RELIANCE` is also on screen and asserts the
preview request carried `positionSide: "SHORT"` and `positionId: "g1:s-RELIANCE:SHORT"`.

### The workflow is the existing one

`SquareOffDialog` is rendered unchanged (only its mobile layout was adjusted, below). It
owns the server preview, the long-versus-short resolution, the identity validation, the
fees and net-close estimate, the confirmation, `exchangeApi.squareOff`, the receipt and the
error handling. `MobileAccountView` chooses a target and refreshes.

After a close: `refreshPrivateData()` then `refreshSymbolData(symbol)`. Nothing is removed
locally — the list changes only when the authoritative snapshot arrives, so a fully closed
book disappears on the server's confirmation and a partial close shows the server's
remaining quantity. A rejection leaves the position exactly where it was and surfaces the
exchange's message as a toast.

Two concurrency fixes in the dialog itself: `confirm()` now also guards with a synchronous
`inFlightRef`, because `submitting` is React state and two clicks dispatched in the same
task both read `false` first — a double-tap on a phone sent two market orders. And
`receipt.warnings` is read defensively (`?? []`); the type says required, but a payload
without it crashed the receipt.

### Phase rules

Only `isSquareOffPermittedInStatus(status)` — enabled in `MAIN_TRADING` and
`SHORT_SETTLEMENT`, disabled in `PAUSED` / `COMPLETED` / `LOBBY` / `CONFIGURED`, with an
explanation next to the section heading and the reason in each button's tooltip. No second,
mobile-only interpretation of the phase exists.

---

## Files changed

| file | change |
|---|---|
| `components/mobile/MobileSheet.tsx` | focus lifecycle keyed on `open`; `onClose` via ref; non-focusable backdrop; ✕ 40 px |
| `components/OrderTicket.tsx` | numeric/decimal keypads, autofill/correct off, 44 px phone heights, presets documented as `type="button"` |
| `components/Trading/KeyboardShortcutHost.tsx` | latch released only by cancel; `allowWhenFocused` guarded on `overlayUp`; stable `dispatch` |
| `components/mobile/MobileAccountView.tsx` | redesigned: overview tiles, performance band, position cards with Square Off / View in Trade, existing dialog integrated, empty state, back-to-trade |
| `components/SquareOffDialog.tsx` | phone layout (bottom-anchored, scrollable body, capped footer), 44 px controls, double-submit ref, defensive `warnings` |
| `__tests__/mobile_sheet_focus_lifecycle.dom.test.tsx` | **new** — 13 tests |
| `__tests__/mobile_square_off.dom.test.tsx` | **new** — 31 tests |
| `__tests__/trading_overlay_lifecycle.dom.test.tsx` | **new** — 12 tests |
| `__tests__/order_permission_and_mobile_rail.dom.test.tsx` | +7 input tests (section H) |
| `__tests__/mobile_contract.dom.test.tsx` | Account group assertions follow the redesign; ✕ label |

---

## Verification

| gate | result |
|---|---|
| `npx tsc --noEmit` | clean |
| `npx vitest run` | **601 passed / 34 files** (was 552 / 32) |
| `npx next build` | compiled; `/terminal` 112 kB route / 226 kB first load |
| `backend/` | untouched |

### The keyboard regression is genuinely reproduced

The focus tests were run against the **old** `[open, onClose]` implementation and against
the fix:

```
old implementation ......  5 failed | 8 passed   (the five focus tests)
fixed ....................  13 passed
```

They fail for the right reason: with a focused opener as the restore target — as in the
app — the old cleanup moves `document.activeElement` back to the opener on a rerender. The
first version of these tests passed by luck because `document.activeElement` was `<body>`
(a non-focusable no-op); they now open the sheet from a focused button so the restore is a
real one.

---

## Limitations

1. **No browser in this environment** (no Playwright/Chromium), so the virtual keyboard
   staying visible cannot be *observed* — jsdom has no keyboard. What is proven is the
   thing that causes the dismissal: `document.activeElement` stays in the field across
   rerenders, which is what binds the OS keyboard. **Confirm on a real iOS and Android
   device before release** — this is the one acceptance criterion the sandbox cannot close.
2. The 320/360/375/390/430 px checks are structural (declared widths, grid definitions,
   touch-height classes, the dialog's `92dvh` cap and scroll containers), not a measured
   layout.
3. The dialog's preview uses the store's position rows for `quantity`/`average`, so a
   square-off started from a stale card is still validated server-side — refusal, not
   guesswork — but the number on the confirmation is the client's until the preview lands.
4. `MobileAccountView` shows the same `Close Estimate (net)` the desktop summary shows, from
   `useAccountValuation`; it is not a second calculation, and it is labelled as an estimate.
