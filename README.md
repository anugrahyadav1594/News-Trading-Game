# NEWS TRADING — MTT

A configurable, replayable simulated-equity tournament for the Mumbai Trading Tournament. The product is an educational game, **not a brokerage or investment tool**. All prices, companies' scenario events, simulated news, quotes, and executions are fictional; no live NSE/BSE prices or corporate disclosures are used.

## Market model

- Five instruments: Reliance Industries (`RELIANCE`), ICICI Bank (`ICICIBANK`), Tata Motors (`TATAMOTORS`), Sun Pharma (`SUNPHARMA`), and Infosys (`INFY`). Whole-share quantities and ₹0.05 price ticks.
- New games use an approved, versioned scenario. The stored seed, scenario version, pre-game synthetic history, complete price trajectory, and scheduled-news snapshots make game playback reproducible and auditable.
- The scenario is the authoritative source of reference/official prices. Participant orders and fills never move that trajectory. The server clock and worker advance games and release scheduled news whether or not participants are connected.
- Default participant allocation is ₹5,00,000 cash and zero shares; administrators can set the starting cash when provisioning a game. All seats receive the same configured allocation.
- Participants trade against a simulated counterparty, not one another. Market orders execute immediately at the current ask/bid. Marketable limits execute at the current quote (including price improvement); nonmarketable limits rest until triggered or cancelled/expired. Simulated execution liquidity is infinite, without liquidity-driven partial fills. Zero fees; the configured bid/ask spread is the execution cost.
- Short selling is enabled for new scenario games, subject to the configured finite shared borrow pool, per-player limits, collateral and margin checks. Infinite execution liquidity does not grant unlimited borrow inventory.
- Existing games created before scenario support continue through the legacy matching engine. The player leaderboard is disabled at API, WebSocket and UI layers; authorized administrators retain rankings and monitoring.

## Stack and repository

- `backend/`: Python, FastAPI, SQLAlchemy async, PostgreSQL, Alembic, Redis-compatible event bus, authoritative runtime workers, accounting, scenarios, settlement and role-guarded APIs.
- `frontend/`: Next.js/React/TypeScript, admin Control Room and participant terminal. The frontend runs on **port 3006** and proxies relative API/WebSocket requests to the backend.
- `docs/ARCHITECTURE.md`: current architecture and operational invariants.
- `docs/PROGRESS.md`: implemented scope and verification status.

## Run locally

### Docker Compose

```bash
cp .env.example .env
# Review and change credentials/secrets before exposing the stack.
docker compose up --build
```

### Direct execution

Start PostgreSQL and Redis, configure `backend/.env` (or export the variables from `.env.example`), then run:

```bash
cd backend
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

In a second shell:

```bash
cd frontend
npm install
npm run dev
```

Open `http://localhost:3006`. For production, use `npm run build && npm run start`; the custom Next.js server uses port 3006 and proxies backend traffic using relative browser URLs. Database migrations are run by the application startup path; see the Compose configuration and `backend/alembic/` for migration details.

## Administrator workflow

1. Sign in with an `ADMIN` account and open `/admin`.
2. In **Game Setup**, choose an approved scenario, set a replay seed, and preview the deterministic five-stock paths/news schedule. Configure duration, initial cash, borrow pool, per-player short cap, margin and simulation scales.
3. Provision a game. A scenario/seed change for an existing `DRAFT`/`LOBBY` game is available in the lifecycle controls and writes an immutable audit event; scenario selection locks after trajectory initialization.
4. Use the existing news desk, surveillance, lifecycle controls, emergency actions and audit viewer. Player accounts cannot access rankings; administrator monitoring remains role protected.

Demo seeding is disabled by default. For an isolated local demo only, set `AUTO_SEED_DEMO=true`; demo credentials are public and must never be exposed on a public deployment. To provision an administrator (locally or in production), set both `BOOTSTRAP_ADMIN_EMAIL` and `BOOTSTRAP_ADMIN_PASSWORD` to unique values (password at least 12 characters) for first startup; the account is created idempotently and an existing password is never reset by this mechanism. Remove the bootstrap variables after verifying login. The production Compose override also explicitly disables demo seeding. Replace all database and JWT secrets before deployment.

## Validation

```bash
cd backend && .venv/bin/pytest -q
cd frontend && npm run typecheck && npm run test && npm run build
```

Backend tests include API/RBAC, accounting and settlement invariants, reproducible scenario paths, simulated fills, and tournament simulations at 150, 300 and 1,000 participants. The frontend test suite currently contains formatting/margin unit tests; typecheck and production build provide additional compile verification.
