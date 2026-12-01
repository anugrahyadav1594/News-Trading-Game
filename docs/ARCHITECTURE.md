# Current System Architecture

## Purpose and authority

This system runs fictional, replayable equity-market games. It is not connected to an exchange or live market-data provider. PostgreSQL is authoritative for game configuration, participant balances, ledgers, orders, simulated executions, scenario data, game time, and audit records. Redis/pub-sub is a delivery mechanism only; clients never determine or commit financial state.

## Components

- **Next.js client (`frontend/`, port 3006):** participant terminal and administrator Control Room. Browser requests use relative URLs; `server.mjs` proxies API, health, and WebSocket requests to the backend.
- **FastAPI (`backend/app/api`):** authentication, role-protected player/admin routes, game lifecycle, orders, market/news views, surveillance and administrator commands.
- **Domain modules (`backend/app/modules`):** accounting and immutable ledgers; tournament lifecycle/clock; legacy matching engine; deterministic scenario engine; simulated exchange; pricing; news; shorting/margin; settlement; audit; realtime.
- **Runtime workers (`backend/app/workers/runtime.py`):** progress every active game's authoritative clock, scenario path, scheduled news and resting simulated orders without requiring connected clients. WebSocket presence controls only whether periodic public clock messages need to be sent.
- **PostgreSQL + Alembic:** migrations under `backend/alembic/versions`. Redis is used for realtime pub/sub and coordination and is not a balance or price authority.

## New-game scenario lifecycle

1. An administrator chooses an approved, versioned scenario and seed (or accepts the default approved `MIXED` scenario). Scenario definitions contain per-stock trajectory parameters, event timings, event text and price-shock parameters.
2. At game start, one database transaction persists synthetic pre-session history, a full seeded trajectory covering trading and settlement, scenario version/seed metadata, and immutable scheduled-news snapshots. The original source scenario remains versioned; game snapshots support replay if a template is subsequently revised.
3. The game clock derives elapsed game time from persisted server timestamps and pause state. The worker selects the last stored trajectory point at or before elapsed time; trades cannot influence that reference or official mark. Scheduled events are released from persisted schedule rows at their server-clock time, even with zero connected clients.
4. Quotes are calculated from the scenario reference price and configured spread. Order-book responses identify the infinite simulated liquidity mode. Quotes and reference prices do not move in response to participant flow.
5. A market order takes the current ask (buy) or bid (sell). A limit buy triggers when ask is at or below its limit; a limit sell triggers when bid is at or above its limit. Triggered orders execute at the then-current quote, which may be better than the limit. Nonmarketable orders rest; the worker retries them on authoritative ticks. There is no depth exhaustion, participant counterparty, or liquidity partial fill. Fees are zero.
6. Financial reservation, borrow-pool allocation, fills, cash/share ledger mutations, execution rows and portfolio state are committed atomically. Shorts remain constrained by a finite configurable shared borrow pool, per-player position limit, collateral and existing margin/settlement controls.

Legacy games with no scenario metadata continue using the existing CDA engine through completion. Scenario games use the simulated-liquidity path. This permits already-running rounds to finish without migrating their live orders into a new execution model.

## Allocation, permissions, and audit

New games default to ₹5,00,000 cash and zero stock holdings per participant; the administrator may configure equal starting cash before participants' allocations are issued. Share quantity is always whole-number. Role checks protect admin commands and surveillance; the leaderboard route requires an administrator. There are no player leaderboard subscriptions or client leaderboard UI. Admin scenario selection/seed overrides and other privileged commands are recorded in the append-only audit trail.

## Scale and recovery

The documented automated tournament simulation exercises cohorts of 150, 300, and 1,000 participants. Per-game/stock locking and transactional financial mutations protect concurrent order operations. Game trajectory and event schedule are persisted before trading; worker restarts resume from authoritative server time and persisted cursors/rows rather than relying on in-memory client state. The database must be backed up and migrations applied according to the deployment procedure before production use.

## Repository map

- `backend/app/modules/scenarios/catalog.py`: built-in data-driven scenario templates.
- `backend/app/modules/scenarios/engine.py`: deterministic path/history generation, initialization, replay and scheduled-news persistence.
- `backend/app/modules/scenarios/exchange.py`: simulated quote execution, order reservation/release and resting-order processing.
- `backend/app/modules/settlement/service.py`, `backend/app/workers/runtime.py`: lifecycle settlement and server-clock worker integration.
- `backend/app/api/v1/admin.py`: admin scenario catalog, preview, selection and audit-protected commands.
- `frontend/src/app/admin/page.tsx`: scenario selection/preview and tournament controls.
- `backend/alembic/versions/`: schema migrations, including scenario persistence.
