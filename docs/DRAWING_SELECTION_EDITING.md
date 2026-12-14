# Drawing selection, editing and keyboard interactions

Desktop chart only. Nothing in this work touches the mobile UI — see
[§7 Mobile](#7-mobile-is-unchanged) for the verification rather than an assurance.

---

## 1. Files modified

| File | Change |
| --- | --- |
| `frontend/src/lib/drawings/hitTest.ts` | **New.** The single source of hit-testing truth. Pure geometry, no React and no DOM. |
| `frontend/src/components/chart/drawings/DrawingLayer.tsx` | Consumes the shared hit tester; overlay now always accepts pointer events; drag end is idempotent. |
| `frontend/src/components/chart/drawings/DrawingToolbar.tsx` | Optional contextual colour/width row for the selected drawing. |
| `frontend/src/components/chart/drawings/DrawingSurface.tsx` | Wires the contextual controls; clears the selection when the instrument changes. |
| `frontend/src/hooks/useKeyboardShortcuts.ts` | New optional `shouldHandle(event)` opt-out, consulted *before* the shortcut claims the key. |
| `frontend/src/components/Trading/KeyboardShortcutHost.tsx` | Uses that opt-out so Escape is not swallowed while nothing is happening. |
| `frontend/src/__tests__/drawing_selection_editing.dom.test.tsx` | **New.** 16 tests: reachability, per-type hit testing, tolerance, chart-navigation safety. |
| `frontend/src/__tests__/drawing_edit_and_keys.dom.test.tsx` | **New.** 35 tests: moving, reshaping, keyboard, undo, persistence, contextual actions, drag cleanup. |
| `frontend/src/__tests__/drawing_chart_integration.dom.test.tsx` | 4 assertions corrected (they pinned the bug — see §6). |
| `frontend/src/__tests__/drawing_pointer_input.dom.test.tsx` | 2 assertions corrected, same reason. |

No new store, no second persistence layer, no new drawing model. Every change extends what
was already there.

---

## 2. Supported types

All 11 tools, with no per-type branching in the selection or editing path:

| Anchors | Tools | Meaningful operations |
| --- | --- | --- |
| 1 | `horizontalLine`, `verticalLine` | Move the level (both axes are derived from one anchor) |
| 2 | `trendline`, `ray`, `infoLine`, `extendedLine`, `fibRetracement` | Move the pair, or drag either end |
| 3 | 4 pitchforks (`andrews`, `schiff`, `modifiedSchiff`, `inside`) | Move all three, or drag any one |

Adding a 12th tool requires no change here: geometry comes from `renderDrawing`, which the
new tool already has to implement in order to be painted.

`horizontalLine` and `verticalLine` get **one** handle, not two, because their second anchor
is not independently meaningful — a level that is no longer a level is a bug, not an edit.

### Per-type hit testing, not one bounding box

`getDrawingGeometry(drawing, projection)` derives the clickable geometry **from the same
`renderDrawing` output the user is looking at**, so the hit area cannot drift from the paint.
For a Fibonacci retracement that means one polyline per configured level, each its own
clickable line. A bounding box is explicitly not used anywhere: it would make the large empty
rectangles *between* Fib levels clickable, and would make a diagonal trendline's corners
selected by clicks nowhere near the line.

Each Fib level is individually reachable, and the drawing is still selectable as a whole,
because a hit on any level identifies the same drawing — the level matters for the drag
origin, not for the identity.

### Tolerance

```
tolerance = max(MIN_HIT_TOLERANCE, MIN_HIT_TOLERANCE + strokeWidth / 2)
MIN_HIT_TOLERANCE = 6   // CSS px
HANDLE_HIT_RADIUS   = 8   // +3 for the selected drawing's own anchors
```

The floor is 6 px so a hairline is still clickable; the width term keeps a 4 px stroke as
easy to hit as it looks. Distances are computed in **CSS pixels**, not backing-store pixels,
so this is DPI-independent by construction — an SVG at `devicePixelRatio` 2 still receives
CSS-pixel pointer coordinates.

### Priority

`hitTest` resolves in a fixed order and stops at the first hit:

1. **Handles** of the selected drawing (radius 8, widened to 11) — an anchor sits *on* the
   body, so without this rank a line could never be reshaped from its own endpoint.
2. **Anchors** of any drawing (radius 8) — grabbing any endpoint, even of an unselected
   drawing, edits that drawing.
3. **Bodies**, nearest first. Nearest-wins rather than first-in-array-wins is what makes two
   crossing lines both reachable: the pointer picks the line that is actually closest.

Only if all three miss does the click count as empty — which is what deselects.

---

## 3. Selected visual state

Reuses `renderDrawing(drawing, projection, {selected, showHandles})`. Selection changes what
is *painted*, never what is *stored*: `style` is untouched, so deselecting restores the
original appearance exactly (proved by a test that reads the record). Only the selected
drawing emits handles, and the highlight is a slightly heavier stroke plus anchor rings in
the existing dark theme — no new visual language.

---

## 4. Editing operations

Every drag is bracketed as **one** undo step by the pre-existing
`beginEdit` → `previewAnchors` → `endEdit` trio in `drawingStore`:

- **Body drag** translates all anchors by the same market-space delta. Because time and price
  are both carried across, the shape, its angle and its proportions are preserved under any
  zoom or price scale — the drawing never "shears".
- **Anchor drag** moves exactly one anchor through `moveAnchor`, which already encodes the
  per-type rules (`horizontalLine` locks `time`, `verticalLine` locks `price`).
- **Fibonacci** moves as a whole or end-by-end; levels are recomputed from the two anchors on
  every frame, and the configured ratios and per-level colours are never rewritten.
- **Locked** drawings cannot be grabbed at all — the layer checks after the hit test, so the
  attempt is a no-op rather than a silent edit.

Single-anchor tools get no body translation, because translating a `horizontalLine` along the
time axis would do nothing the anchor drag does not already do.

---

## 5. Keyboard

| Key | Behaviour |
| --- | --- |
| `Backspace` / `Delete` | Deletes the selection. Nothing selected → nothing happens. |
| `Escape` | Cancels the draft, else disarms the tool, else deselects. |
| `Ctrl/Cmd+Z` | Undo (existing history). |
| `Ctrl/Cmd+Y`, `Ctrl+Shift+Z` | Redo (existing history). |

There is exactly one keyboard registration: the existing
`useKeyboardShortcuts`/`KeyboardShortcutHost` pair. No second listener was added.

Deletion clears the selection, updates the count, repaints and persists, because it goes
through the same store action the toolbar's delete button already used.

### The Escape bug

The shortcut table is registered in the **capture** phase, so it called
`preventDefault()`/`stopPropagation()` on *every* Escape — including Escapes meant for the
mobile sheets, dialogs and any other component listening further down the tree. Nothing
selected meant the shortcut did nothing, and the key never reached the component that would
have closed the thing the user was actually looking at.

Fixed at the root: `useKeyboardShortcuts` takes an optional `shouldHandle(event)` predicate
and consults it **before** claiming the key; the host opts out when the key is Escape and
nothing is in flight. Escape is now released when there is nothing for it to do. Proved
load-bearing by removing the one line and watching three tests fail.

---

## 6. Persistence

Unchanged mechanism, so unchanged guarantees: anchors are `{time, price}` in **market
coordinates**, never pixels — correct under zoom, scroll, price-scale changes, resize, new
candles and replay. Stable ids are minted at creation and never re-derived; nothing is
addressed by array index. Selection lives only in `drawingUiStore`, is never serialised, and
survives re-renders and candle updates. Switching instrument clears the selection (a
desktop-only effect in `DrawingSurface`) and cannot write to another instrument's scope,
because the save path captures its scope at the time it is scheduled.

### Two more real bugs found and fixed

**The overlay could not be clicked at all.** Cursor mode set `pointer-events: none` on the
overlay, so no click could reach it and nothing could ever be selected. The flag was
hover-gated as an optimisation, which fed back on itself: no pointer events → no hover → the
overlay stayed inert. The overlay now always accepts pointer events and a `<g>` wrapper keeps
the painted shapes from being hit targets; the *mode*, not CSS, decides what a click means.

**A drag could stick forever.** `pointerleave` fires before a browser's final `pointerup`, and
`endDrag` was guarded by the `drag` **state**, which does not update within the same tick — so
the following `pointerup` re-ran the whole commit, calling `onEditEnd()` twice and appending a
spurious empty undo step. Worse, in the leave-first ordering the overlay could stay in
`MOVING` indefinitely, swallowing every later click. The guard is now `dragOriginRef`, cleared
synchronously, so whichever event arrives second finds nothing to end. Proved load-bearing.

Four assertions in the two pre-existing test files encoded the first bug as the expected
behaviour (`pointerEvents === "none"` in cursor mode). They were corrected to assert the
real invariant — that a click on empty space creates nothing and that a hit does not reach the
chart — which is about behaviour rather than an unobservable CSS flag. No assertion was
weakened to get green: three of the four replacements are strictly stronger, because they now
drive a real pointer and check the store.

One harness detail worth recording: React implements `onPointerLeave` on top of native
`pointerout`, so a test dispatching `pointerleave` on the SVG silently tests nothing. The
first version of the drag-cleanup test did exactly that and passed for the wrong reason.

---

## 7. Mobile is unchanged

Verified rather than asserted:

- `git diff --name-only` against the mobile tree (`components/mobile/`, `MobileTabBar.tsx`)
  and against every shared responsive file (`globals.css`, `tailwind.config`, breakpoints):
  **no matches**.
- `git diff --quiet` on the mobile directories: **byte-identical**.
- The only `md:` breakpoint in any touched file is the pre-existing `md:hidden` on the mobile
  drawing bar, which this change does not touch; **no responsive class was added**.
- Backend diff: empty.
- Mobile nav is still the 4 items it was.

The new UI (contextual row, handles, keyboard) renders in the desktop composition only.

---

## 8. Tests and results

```
frontend:  847 passed / 847, 45 files        (was 834 before this change)
           npx tsc --noEmit                 clean
           npx next build                   compiled successfully
```

New coverage, per requirement:

| Requirement | Where |
| --- | --- |
| Click-to-select, reachability | `drawing_selection_editing` — every tool type |
| Per-type hit testing, Fib levels, tolerance accounting for width | `drawing_selection_editing` |
| Handles above bodies, crossing lines both reachable | `drawing_selection_editing`, `drawing_edit_and_keys` |
| Body move preserves shape; anchor move is independent | `drawing_edit_and_keys` |
| Locked drawing resists edits; single-anchor tools have no body drag | `drawing_edit_and_keys` |
| Delete / hide / lock / restyle, and style survives deselect | `drawing_edit_and_keys` |
| Keyboard: 10 cases incl. mounted `KeyboardShortcutHost` | `drawing_edit_and_keys` |
| Undo/redo bracketing — one step per gesture | `drawing_edit_and_keys` |
| Persistence, per-instrument restore, instrument switch | `drawing_edit_and_keys` |
| Pointer leave / cancel does not strand a drag | `drawing_edit_and_keys` |
| Overlay does not steal the chart's pan | `drawing_selection_editing` |

Regression proof by deliberate revert, in both directions, for all three fixes.

---

## 9. Desktop regressions

None known. The chart still pans: the overlay does not call `preventDefault()` on a miss or on
a right-click, only on a hit, and both are now tested. No component is remounted by this
change — the selected drawing is passed down as a prop as before, so there is no zoom or
scroll reset. Hover feedback is a cheap "is the pointer over the selected body" check rather
than a full geometry rebuild, so there is no handle flicker.
