# Horizontal API deployment (work in progress)

The repository contains a Railway backend image and Docker Compose, not a checked-in Railway service/replica definition. Configure the replica count in the deployment provider; it is not hardcoded here. Do not scale the checked-in Compose service unchanged: it has fixed container names and host ports.

## Shared prerequisites

- One writable PostgreSQL primary, one shared Redis, and the same `SECRET_KEY` and application version on every process. Use `USE_EMBEDDED_POSTGRES=false` and `USE_FAKE_REDIS_FALLBACK=false`; per-process FakeRedis is not shared.
- Before starting multiple replicas, run `alembic upgrade head` **once** against the intended primary as a controlled deployment step. Back up the database first. Set `RUN_STARTUP_MIGRATIONS=false` on all replicas so they do not race schema upgrades. Do not run migrations against a production database without the normal change procedure.
- Budget connections: `API replicas × API_WORKERS × (DB_POOL_SIZE + DB_MAX_OVERFLOW)` plus each worker process's pool, administrative connections, migrations, monitoring, and PostgreSQL's reserved capacity must remain below the server limit. Configure `DB_POOL_SIZE`, `DB_MAX_OVERFLOW`, and `DB_POOL_TIMEOUT_SEC` for each service; defaults are 10, 5, and 30 seconds. No PgBouncer or read replica is configured by this change.

## Railway process configuration

Build the API service with `backend/Dockerfile.railway`. It reads Railway's `PORT` and `API_WORKERS` (default 1). Set `ENABLE_SIMULATION_WORKER=false`, `RUN_STARTUP_MIGRATIONS=false`, and `RUN_STARTUP_BOOTSTRAP=false` on the API service. Configure the desired replica count in Railway and point the service health check to `/health/ready`. `/health/live` is liveness only.

Run one separately configured worker service using the same image with start command `python -m app.worker`, `ENABLE_SIMULATION_WORKER=true`, `RUN_STARTUP_MIGRATIONS=false`, and `RUN_STARTUP_BOOTSTRAP=true`. The existing PostgreSQL session advisory lock elects one active simulation leader **globally**, not one independently scalable leader per game. Run exactly one worker replica. The advisory lock is an extra safeguard, but failover during an in-flight tick is not fenced across database sessions and has not been validated; do not run standby workers yet. Worker startup currently performs seed/import/bootstrap, so never run bootstrap concurrently. Both services require the same database, Redis, secrets and replay data. For the Railway image set `MARKET_DATA_DIR=/app/data/market/historical` on the worker. Use the same `DATABASE_URL` (with the `postgresql+asyncpg://` scheme), `REDIS_URL`, and `SECRET_KEY` on every process.

`/health/ready` checks PostgreSQL, Redis, and the local WebSocket relay subscription. On relay failure clients are closed so they can reconnect and resynchronize; the relay retries its subscription automatically. Redis pub/sub is transient: reconnecting clients must perform the existing state resync. WebSocket event delivery and ordering under reconnect require deployment-level testing.

This configuration is not a production capacity certification. Validate authentication, idempotency, cross-instance websocket delivery, shutdown, pool budget and failover in the actual environment before adding users. The durable square-off and forced-liquidation operation lifecycles remain unfinished.

## Known gaps and local measurements

Participant-to-participant matching still uses the older exact-price compatibility policy; price improvement for differing crossed limits is not implemented. A local real-Redis test covers cross-process public/private/admin delivery and relay resubscription after a forced connection drop. PostgreSQL lock exclusivity and transfer were tested locally. Full API replica failover, event ordering across concurrent publishers, restart recovery, and comprehensive reservation/financial concurrency remain unverified. Do not use this build for real users or real money.

A local exploratory run used embedded disposable PostgreSQL, in-process FakeRedis, two CPUs, one order per seat and a single preparatory worker tick (not a continuously running simulation). At 100 / 250 / 500 concurrently submitted orders, p95 was 1.76 / 4.15 / 7.90 seconds, with 0 / 47 / 176 cancelled or failed orders respectively. Quotes became stale because this harness did not tick during load. Its accounting invariant check passed, but the result is neither an HTTP/WebSocket multi-instance load test nor a production-capacity measurement. The unmodified harness failed due to missing replay snapshots; no deployment or production measurements were made.

## Restrict direct trading API access

The optional trusted-proxy guard protects **order placement, modification, cancellation and square-off**. It does not classify humans or AI, and does not block scripts from making the same requests through the public frontend proxy. Authentication, authorization and rate limits continue to apply. Admin endpoints and read-only APIs are not covered by this guard.

1. Generate a unique high-entropy random secret (at least 32 characters), using your deployment provider's secret manager. Never commit it, expose it in client-side code, or prefix it with `NEXT_PUBLIC_`.
2. Configure the same `TRADING_PROXY_SECRET` as a runtime environment secret on **every backend API replica and the frontend server**. Configure `TRADING_PROXY_REQUIRED=true` on the backend replicas. When enabled, the backend fails startup if the secret is missing or too short. Set both values before rolling out; old frontend replicas must be replaced before enabling the guard, otherwise legitimate trades will fail.
3. Run the frontend with the provided `node server.mjs` (the Dockerfile does this), not `next start` or a hosting platform that bypasses that server. The server strips client-supplied `X-Trading-Proxy-Secret` headers and adds its own. Test a normal signed-in trade through the frontend and verify a direct backend request without the secret receives 403.
4. Make the backend private at the deployment/network layer, reachable only by the frontend proxy and operational services, and use a trusted private network or TLS for frontend-to-backend HTTP traffic. A shared secret is not network isolation, and possession of it bypasses this guard. Do not expose Redis or PostgreSQL publicly. If the backend must remain public, a direct caller still cannot use these four trading endpoints without the secret, but other API endpoints remain accessible.

Compose forwards these environment variables to both services; the default remains `TRADING_PROXY_REQUIRED=false` for local compatibility. No protection is active until configured and enabled. On Railway, set these secrets on each service explicitly and use the internal backend URL. Rotate by coordinating frontend and backend restarts; there is no dual-secret rotation support. This guard cannot detect automated browser sessions or public-proxy API calls, and it does not replace human verification or abuse monitoring.
