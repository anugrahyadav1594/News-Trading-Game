# Round 8 — Square-Off Reliability Hotfix

Scope: make intraday square-off reliable without touching the accounting,
execution, margin, borrow or ledger architecture. No new accounting path, no
matching-engine bypass, no manual balance/position adjustment.

Status: **complete and verified.** Backend 218 passed, frontend 136 passed,
`tsc --noEmit` clean, `next build` clean, live end-to-end verification green.

---

## 1. Files changed

| File | Change |
| --- | --- |
| `backend/app/modules/matching/square_off.py` | Replay branch no longer references the deleted `net_qty`; derives `closed_side_remaining` instead. Post-execution order re-read uses `populate_existing=True`. Reserved-shares guard raises `PositionSharesReservedError` before execution. Replay/close responses carry `position_id`, `position_side`, `long/short_position_quantity_after`. |
| `backend/app/core/exceptions.py` | `PositionSharesReservedError` (HTTP 409, code `POSITION_SHARES_RESERVED`) carrying `blocking_orders`, `reserved_quantity`, `available_quantity`, `remediation`. |
| `backend/app/main.py` | Request-scoped `correlation_id` + `X-Correlation-ID` response header; global `handle_unexpected_error` returning a safe `INTERNAL_ERROR` envelope and logging the full exception server-side. |
| `frontend/src/components/views/PortfolioView.tsx` | Forwards the real `position_id` from the position record into the dialog (previously always `null`). |
| `frontend/src/components/SquareOffDialog.tsx` | Side comes from the position record, never a default; `previewSide`/`sideMismatch`; confirm is blocked while the sides disagree; active game id is part of the preview key. |
| `frontend/src/lib/api.ts` | `squareOff` sends `position_id` and only sends `position_side` when it is genuinely known. |
| `backend/tests/test_square_off_hotfix.py` | New — 14 tests covering Phase 7. |
| `frontend/src/__tests__/square_off_identity.test.ts` | New — 5 tests asserting what the client actually transmits. |

`BottomBlotter.tsx` already carried `positionId` and needed no change.

## 2. Root causes fixed

**A. Replay crashed with HTTP 500.** The replay branch of `square_off_position`
read `net_qty`, a variable that was deleted together with the netting logic in
Phase D. Every retry of an already-executed close raised `NameError`, surfaced
to the participant as a 500. The fix does **not** reintroduce a net
(`long - short`) figure: it reports `closed_side_remaining`, the quantity still
open on the side being closed, and repeats the close's identity and both book
quantities. A replay performs no execution and mutates no ledger row.

**B. The close receipt could describe a stale order.** `place_order` leaves the
order in the session identity map with pre-fill attributes; the plain re-read
returned the cached instance, so `remaining_quantity`/status could be stale and
the receipt could imply a fill that had not happened. `populate_existing=True`
forces the committed row to overwrite the cached instance.

**C. Reserved shares produced a misleading error.** When part of a long position
was held by the participant's own resting orders, the engine refused the close
with a bare `422 INSUFFICIENT_SHARES`. The position was visible in the blotter,
so the message read like a data defect. The guard now raises
`409 POSITION_SHARES_RESERVED` naming the reserved quantity, the available
quantity, and each blocking order. It **does not cancel those orders** and
**does not mark the position closed** — the participant must cancel first and
retry, and the position stays open and unchanged until a real execution occurs.

**D. The client could not address a position.** `PortfolioView` never forwarded
`position_id`, `api.ts` sent `position_side: null`, and the dialog relied only on
its props. A symbol with both books open therefore could not be targeted and
came back `422` "has both a long (N) and a short (M) position". Positions now
travel with their derived identity `"{game}:{stock}:{SIDE}"`, the side always
comes from the record, and the backend still resolves identity for legacy rows
that never stored a `position_id`.

## 3. Migration status

Migration `20261208_0011_independent_positions` (revises `0010`) is **purely
additive**:

- `orders.position_id varchar(64) NULL`
- `orders.position_side varchar(8) NULL`
- partial index `ix_orders_position_id`
- `games.allow_simultaneous_long_short boolean NOT NULL DEFAULT true`

Validated on a populated scratch database: fresh install reaches head `0011`
with both columns; `downgrade 0010` → `upgrade head` round-trips with row counts,
game data and the legacy order intact, and the legacy order keeps
`position_side = NULL`. **No backfill is required** — `position_id_for` derives
identity for pre-existing rows, so old orders remain closeable.

**Required action:** run `alembic upgrade head` as part of the normal deploy.
Nothing else. No data migration, no reset, no manual position edits. Whether
`0011` is already applied in the production database cannot be determined from
this repository (production is not reachable from here); confirm with
`select version_num from alembic_version` before deploying.

## 4. Tests executed

| Suite | Result |
| --- | --- |
| `backend/tests/test_square_off_hotfix.py` | **14 passed** |
| Full backend suite | **218 passed** (baseline was 204) |
| `frontend/src/__tests__/square_off_identity.test.ts` | **5 passed** |
| Full frontend suite | **136 passed / 10 files** (baseline 131 / 9) |
| `npx tsc --noEmit` | exit 0 |
| `npx next build` | success |
| Migration round-trip on populated DB | PASS |
| Live API verification (Phase 1, 3, 5, 6, 7) | PASS |

Phase 7 coverage in `test_square_off_hotfix.py`: normal LONG, normal SHORT, both
books in one symbol simultaneously, replay, duplicate concurrent requests,
partial square-off, positions predating stored position ids, outstanding
reserved shares, stale ORM identity-map state, missing position, already-closed
position, and DB failure during execution. Each asserts position quantities,
cash, realised P&L, margin, borrow allocation, order executions and cash-ledger
entries.

Live verification highlights:

- replay of an executed close → `200`, `idempotent_replay=true`, no 500;
- both books open in one symbol → closing the SHORT by `position_id` alone left
  the 30-share LONG untouched and released margin `6246.50 → 0`;
- ambiguous request (no side, no id) → `422`, never guessed;
- `position_id` contradicting the supplied side → `422`, nothing closed;
- reserved shares → `409 POSITION_SHARES_RESERVED` naming 10 reserved shares and
  1 blocking order with `CANCEL_RESTING_ORDERS`;
- unexpected errors → `INTERNAL_ERROR` + `correlation_id` + header, no stack
  trace, SQL or driver internals in the body.

## 5. Ledger and accounting invariants

Confirmed intact:

- Every close still goes through `place_order` → matching engine → order
  execution → cash-ledger entry. No parallel accounting path was added.
- A position is only reduced because an execution filled; reserved-share
  refusals change nothing at all.
- Cash, realised P&L, margin (`short_margin_locked`), borrow allocation and
  short proceeds are produced by the same code paths as before; the hotfix
  changed only response construction, error classification and identity
  plumbing.
- The two books remain independent; no net-position figure was reintroduced.

## 6. Remaining risks

1. **Production migration state is unverified** — confirm `alembic_version`
   before deploying. `0011` is additive and reversible, but it must be applied
   before the new frontend can rely on stored `position_side`.
2. **Deploy backend before (or with) the frontend.** The new client sends
   `position_id`; older backends ignore it, but the 409 reserved-shares contract
   and the replay fix only exist in the new build.
3. **Reserved-share friction is now explicit, not removed.** A participant with
   resting orders must cancel and retry. That is deliberate; a future round
   might offer an explicit "cancel and close" affordance, but it must not be
   automatic.
4. **Ambiguous legacy callers** (no side, no id) now get a 422 instead of a
   guess. Correct, but any external integration sending an empty body will see a
   behaviour change.
5. **Correlation IDs are process-local** — they are logged per request and do not
   yet propagate into background worker logs; tracing a close across the
   simulation runtime still needs the order id.
6. **Single-replica assumption unchanged.** The WebSocket hub is in-process; do
   not scale the API beyond one replica without revisiting that.
