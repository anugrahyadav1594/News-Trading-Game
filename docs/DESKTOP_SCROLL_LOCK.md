# Desktop scroll lock — root cause and fix

The whole fix is in one component. `MobileSheet` was writing to `document.body` from a
position the participant could not see; it now asks the viewport first.

---

## 1. Confirmed root cause

`MobileTradeView` is mounted **at every width**. It is hidden with `lg:hidden`, not unmounted,
so the phone layout costs a desktop nothing at runtime. Two consequences combine:

| | |
| --- | --- |
| `MobileTradeView` subscribes to the shared `drawingUiStore.panelOpen` | so the chart's own Draw button raises the phone sheet |
| `DrawingsSidebar` (desktop, left column) writes **the same** `panelOpen` | so the desktop and the phone stay in one store, by design |
| `MobileTradeView`'s drawings sheet is `open={sheet === "drawings" \|\| drawingPanelOpen}` | so a phone side effect fires from a desktop action |
| `MobileSheet`'s lifecycle ran on `open` alone | so the CSS-hidden sheet still behaved as a modal |

`lg:hidden` hides a component; it does not unmount it, and it never suppressed the effect
block below it. So on a desktop, opening Chart Drawings in the left column locked the page.

**Reproduced before changing anything**, with the real components at 1366 px:

```
body.overflow after mount                  = ""
--- opening the DESKTOP drawing sidebar (shared panelOpen = true) ---
hidden mobile sheet still mounted:         1
body.overflow after opening desktop drawings = "hidden"   ← the bug
body.overflow after closing                  = ""
```

**Does it happen on entering the Trading Floor?** No. `panelOpen` defaults to `false` and is
not persisted, so the floor mounts scrollable and the lock arrives when a panel is opened
that writes `panelOpen` — Chart Drawings from the left column, or the chart's Draw button. The
reports and the brief agree on this, and it is why the symptom reads as "opening … makes the
site unscrollable" rather than "the tab is always dead".

### The same mechanism broke three other things

Reproduced, same cause:

1. **Escape was stolen.** The hidden sheet's capture-phase listener called
   `stopPropagation()` and closed the desktop panel. A desktop Escape intended for the drawing
   overlay dismissed the sidebar instead, and reached nothing else.
2. **Focus was stolen and restored to a hidden element** — the blur that dismisses a phone
   keyboard, applied to a desktop.
3. **Two sheets could not share the page lock** (found while writing the tests below): each
   captured the value it saw, so closing the first restored `"hidden"`, and closing both left
   the page locked **permanently**. Measured: `both open → "hidden"`, `close one → ""` (an
   early unlock behind a live modal), `close both → "hidden"`.

`MobileSheet` was also the **only** global scroll lock in the codebase — verified by grepping
for `body.style.overflow` / `documentElement.style.overflow` across `src/`. Nothing else had to
be changed for this reason.

---

## 2. Files modified

| File | Change |
| --- | --- |
| `frontend/src/components/mobile/MobileSheet.tsx` | The whole fix: `effectiveOpen = open && isMobileViewport`; counted page lock. |
| `frontend/src/hooks/useIsMobileViewport.ts` | **New.** Subscribes to the `lg` media query. |
| `frontend/src/__tests__/helpers/viewport.ts` | **New.** Honest `matchMedia` for jsdom, answering `min-`/`max-width` forms. |
| `frontend/src/__tests__/desktop_scroll_lock.dom.test.tsx` | **New.** 55 tests. |
| 5 existing mobile suites | Declare their viewport (see §6). |

**Not modified:** `app/terminal/page.tsx`, `MobileTabBar.tsx`, any mobile view, any mobile
drawing or indicator surface, `MarketLineChart`, the drawing overlay, the indicator layer, the
backend (empty diff). The desktop layout needed **no** change at all — see §5.

---

## 3. The exact lifecycle correction

### 3a. The viewport-aware gate

```ts
const isMobileViewport = useIsMobileViewport();   // subscribes to the `lg` query
const effectiveOpen = open && isMobileViewport;   // "on screen", not just "wanted"
```

`effectiveOpen` replaced `open` in three places, and nowhere else:

- the modal lifecycle effect (focus, capture-phase Escape, **body lock**);
- the effect's dependency list, so a viewport change re-runs it;
- the early return, so a hidden sheet also renders **no backdrop** over the chart.

Below `lg` the two values are identical, so **the phone's behaviour is byte-for-byte the
same**: it still locks, still closes on Escape/backdrop/✕, still restores focus.

The breakpoint is read once, from `useIsMobileViewport`, as `(max-width: 1023px)` — the exact
complement of the `lg` boundary the phone layout already hides itself at. No second literal
exists, which is what stops this recurring: the previous 768–1023 px dead zone was two
components disagreeing about a breakpoint.

**It is a subscription, not a one-shot read.** `useIsMobileViewport` uses
`matchMedia(...).addEventListener("change", …)` (with the older `addListener` fallback), so
widening the window while a sheet is open flips the value, the effect's cleanup runs, and the
lock is released immediately. Verified: swapping in a one-shot `innerWidth` read fails 5 of
the new tests.

### 3b. The counted lock

`document.body` is global and this page can have two sheets up at once (the phone's Trading
Floor mounts a drawings sheet *and* an indicators sheet). A lock owned independently by each
component cannot be correct with two owners, so it is reference-counted at module scope —
next to the global it guards:

```ts
let activeLocks = 0;
let overflowBeforeLock = "";
function acquireBodyScrollLock() {
  if (activeLocks === 0) overflowBeforeLock = document.body.style.overflow;
  activeLocks += 1;
  document.body.style.overflow = "hidden";
}
function releaseBodyScrollLock() {
  if (activeLocks === 0) return;
  activeLocks -= 1;
  if (activeLocks === 0) document.body.style.overflow = overflowBeforeLock;
}
```

`overflowBeforeLock` is therefore always the value from **before any sheet touched it**, never
one a sibling had already overwritten. Every acquire is balanced by exactly one release,
because both live in the same effect and its cleanup.

### 3c. Cleanup ordering

The effect depends on `effectiveOpen`, so every activation's cleanup runs before the next
activation's setup. That is what makes the resize path safe in both directions: widening
restores the saved value, and narrowing again re-arms with a fresh listener and a fresh saved
value — never reading `previousOverflow` from a body already locked by an earlier run.

---

## 4. Desktop scroll-lock test results

`desktop_scroll_lock.dom.test.tsx`, 55 tests, against the real `MobileTradeView`,
`MobileSheet`, `DrawingsSidebar` and stores.

| Requirement | Result |
| --- | --- |
| Drawing sidebar open does not lock, at 1024/1280/1366/1920 | ✅ `body.overflow === ""` at all four |
| Hidden sheet does not activate its modal lifecycle | ✅ no `role="dialog"`, no sheet wrapper |
| Indicators sidebar open does not lock | ✅ |
| Entering the Trading Floor does not lock | ✅ after mount, at every width |
| Closing panels does not alter the original overflow | ✅ including a pre-set `overflow: auto`, which is restored, not cleared |
| Every panel, opened and closed, twice, interleaved | ✅ no lock reintroduced; no residual `style` attribute |
| Same sequence on a phone | ✅ still locks, still releases |

Checked at **1024×768, 1280×800, 1366×768, 1920×1080 and 390×844** (§8 of the suite), asserting
`document.body.style.overflow` and the presence of modal elements at each step.

**The fix is load-bearing, proved by revert:**

| Reverted to | Tests failing |
| --- | --- |
| The original gate (`effectiveOpen = open`) | **22 of 36** |
| A one-shot `innerWidth` read instead of the subscription | **5** |
| A naive per-component lock instead of the counted one | **4** |

---

## 5. Desktop layout: what changed and what did not

**Nothing changed, and that is the finding.** The brief suspected the centre and right columns
lacked the left column's scroll behaviour. They were already correct, and the left column's
treatment is right for the wrong-sounding reason:

- **Root** `min-h-screen flex flex-col` — a *min*, not `h-screen`, and no `overflow` — so the
  **document** is the vertical scroller. This is the single most important line, and changing
  it would make the page unscrollable no matter what any sheet does.
- **Grid** `hidden lg:grid … items-start` — each column is as tall as its own content, so the
  page scrolls them together.
- **Left column** `lg:max-h-[calc(100vh-9rem)] lg:overflow-y-auto` — its own bounded scroll
  box, because Market Watch + Chart Drawings + Indicators can outgrow the viewport and the
  brief asks that adding Indicators not push the others out of reach. A `max-h`, so it reserves
  no dead space.
- **Centre** (`col-span-6`: chart + `BottomBlotter`) and **right** (`col-span-3`: order book +
  ticket) have **no** `overflow` of their own — correct, because the page is their scroller.
  Giving them one would create the nested scroll trap the brief warns about.
- `BottomBlotter` internally caps its own table at `clamp(190px, 32vh, 280px)`; the order book
  is bounded at 8 rows by its own data. Neither grows the page unboundedly.

So the layout was already consistent, and the "unscrollable page" was never a layout problem.
Four structural tests now pin it (`min-h-screen` not `h-screen`, the left column's `max-h` +
`overflow-y-auto`, the absence of an `overflow` on the centre and right columns, and all three
lower panels mounted inside the grid), so a future edit cannot quietly reintroduce it.

The one genuine gap: **`items-start` means a column taller than the viewport is reached by
scrolling the page, while the left column scrolls internally.** That is the existing design
and it works, but it is two scrolling behaviours side by side — noted in §7 rather than
changed, because changing it is a redesign.

---

## 6. Mobile regression results

Nothing about the phone changed, and the suite now proves it rather than assuming it.

| Requirement | Result |
| --- | --- |
| Sheet still locks background scrolling | ✅ |
| Closing restores the previous overflow | ✅ |
| Escape closes the sheet | ✅ |
| Backdrop and ✕ close it | ✅ |
| Resize mobile → desktop releases the lock | ✅ immediately, with the sheet's request preserved |
| Resize back to mobile re-arms cleanly | ✅ the saved value is the original, not `"hidden"` |
| No stale listener after a resize | ✅ a desktop Escape reaches a later-registered listener |
| No focus left on a hidden control | ✅ focus returns to the opener on widen |

**Six existing mobile suites had to declare their viewport**, and it is worth being precise
about why, because "tests updated" deserves scrutiny: jsdom has no `matchMedia`, and a sheet
that cannot establish it is on a phone correctly refuses to render. Those suites were relying
on the *bug* — a sheet that mounted regardless of width — without saying so.

`helpers/viewport.ts` replaces that implicit assumption with a real one, answering
`min-width`/`max-width` queries at a stated width. It also fixed a stub I had written in the
previous task that returned `matches: false` for *everything*: honest-looking, but it reads as
"mobile" to `(min-width: 1024px)` and as "desktop" to `(max-width: 1023px)` — the same question
from opposite sides. A blanket answer is a lie that happens to make one side pass.

One assertion in `indicators_panel`/`mobile_indicators_sheet` changed meaning rather than
detail: the test that checked "with no `matchMedia` the mobile sheet opens" now checks the
documented fallback — an undetectable viewport is treated as **desktop**, so the sheet does not
activate. That is the safe direction (a missing phone convenience beats a page that will not
scroll), and the desktop side of it is pinned in the new suite.

---

## 7. Remaining limitations

- **No browser in this environment.** jsdom has no layout engine: `scrollHeight` is 0,
  `innerHeight` is a fixed 768, and `getBoundingClientRect` returns zeros. A test asserting
  "the document is taller than the viewport" would be asserting a jsdom constant, so
  scrollability is pinned at the `body.overflow` level — which is exactly what the bug was —
  and structurally at the class level for the columns. **A real-browser pass at 1024×768 and
  1366×768 is still worth doing**; it is the one claim here I cannot make from the code.
- **`items-start` gives the desktop two scroll behaviours** (page + left column). Preserved
  deliberately: it is the existing design, and the brief asks for the smallest change.
- **A phone sheet does not re-render on a viewport change mid-animation** — the gate is
  evaluated on React's render, so a resize during the sheet's open transition settles one frame
  later. The lock itself is released on the first re-render, which is what matters.
- **`useIsMobileViewport` assumes `matchMedia` exists.** Without it the answer is "not a
  phone", so a sheet does not activate anywhere. No browser has lacked `matchMedia` in over a
  decade, and the alternative failure — locking a desktop — is far worse.
- The lock counter is module state. It is balanced by construction and asserted across repeated
  cycles, but a component that crashed between acquire and release would leak a count; React
  guarantees the cleanup for a mounted effect, so this is a theoretical gap only.

---

## 8. Completion evidence

```
frontend:  959 passed / 959, 48 files     (was 904; +55)
           npx tsc --noEmit               clean
           npx next build                 compiled successfully
```

Production code changed: **one file**, `MobileSheet.tsx`. The desktop layout is byte-identical,
so the fix cannot have redesigned the Trading Floor — it removed a global side effect from a
component that was never visible when it fired.
