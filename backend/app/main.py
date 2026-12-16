import asyncio
from contextlib import asynccontextmanager, suppress
import logging
import time
from pathlib import Path
import uuid

from alembic import command
from alembic.config import Config
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import AsyncEngine

from app.api.v1.router import api_v1_router
from app.api.v1.ws import ws_router
from app.core.config import get_settings
from app.core.exceptions import ExchangeError
from app.core.logging import configure_logging, correlation_id_ctx
from app.core.redis_bus import redis_bus
from app.modules.realtime.hub import ws_hub
from app.db.session import close_db_engine, get_active_database_url, get_session_factory, init_db_engine
from app.modules.auth.service import ensure_admin_user
from app.modules.market_data.ingestion import import_market_data_directory
from app.modules.scenarios.engine import ensure_default_scenarios
from app.modules.tournament.seed_demo import ensure_demo_tournament_seeded
from app.modules.tournament.service import ensure_legacy_market_histories
from app.workers.runtime import background_loops

logger = logging.getLogger(__name__)


def _upgrade_with_connection(connection: Connection, alembic_cfg: Config) -> None:
    alembic_cfg.attributes["connection"] = connection
    command.upgrade(alembic_cfg, "head")


async def _bootstrap_admin_account(email: str | None, password: str | None) -> None:
    email = (email or "").strip().lower()
    password = password or ""
    if not email and not password:
        return
    if not email or not password:
        raise RuntimeError("BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD must be set together.")
    if len(password) < 12:
        raise RuntimeError("BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters.")

    factory = get_session_factory()
    async with factory() as session:
        async with session.begin():
            admin = await ensure_admin_user(
                session, email=email, username=f"bootstrap_{uuid.uuid4().hex[:12]}", password=password
            )
            if admin.role != "ADMIN":
                raise RuntimeError("Bootstrap email is already assigned to a non-admin account.")
            logger.info("Verified administrator bootstrap account", extra={"structured": {"user_id": str(admin.id)}})


async def apply_alembic_migrations_async(engine: AsyncEngine) -> None:
    backend_root = Path(__file__).resolve().parent.parent
    alembic_cfg = Config(str(backend_root / "alembic.ini"))
    alembic_cfg.set_main_option("script_location", str(backend_root / "alembic"))
    alembic_cfg.set_main_option("sqlalchemy.url", get_active_database_url())
    alembic_cfg.attributes["configure_logger"] = False
    async with engine.begin() as conn:
        await conn.run_sync(_upgrade_with_connection, alembic_cfg)
    logger.info("Alembic database schema verified at head (28 tables + immutability triggers)")


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = get_settings()
    configure_logging(settings.LOG_LEVEL, settings.LOG_JSON)
    if settings.TRADING_PROXY_REQUIRED and len(settings.TRADING_PROXY_SECRET) < 32:
        raise RuntimeError("TRADING_PROXY_SECRET must contain at least 32 characters when proxy protection is enabled")
    try:
        engine = init_db_engine()
        if settings.RUN_STARTUP_MIGRATIONS:
            await apply_alembic_migrations_async(engine)
        await redis_bus.connect()
        await ws_hub.start_relay()

        factory = get_session_factory()
        if settings.RUN_STARTUP_BOOTSTRAP:
            async with factory() as session:
                async with session.begin():
                    await ensure_default_scenarios(session)
                    # Scans data/market and data/market/historical, so a workbook dropped
                    # in either place is imported.
                    market_root = Path(__file__).resolve().parents[2] / "data" / "market"
                    historical_dir = Path(settings.MARKET_DATA_DIR) if settings.MARKET_DATA_DIR else market_root
                    try:
                        results = await import_market_data_directory(session, historical_dir)
                        for result in results:
                            logger.info("Historical market data import checked", extra={"structured": result})
                    except Exception:
                        logger.exception("Historical market data ingestion rejected one or more files")

            await _bootstrap_admin_account(settings.BOOTSTRAP_ADMIN_EMAIL, settings.BOOTSTRAP_ADMIN_PASSWORD)

            if settings.AUTO_SEED_DEMO:
                async with factory() as session:
                    async with session.begin():
                        await ensure_demo_tournament_seeded(session)

            # Backfill persisted pre-session series for games created by older versions.
            async with factory() as session:
                async with session.begin():
                    await ensure_legacy_market_histories(session)

        if settings.ENABLE_SIMULATION_WORKER:
            background_loops.start()
        logger.info(
            "NEWS TRADING — MTT Exchange Engine ONLINE (API: /api/v1, Docs: /docs, WS: /ws/v1)",
        )
    except BaseException:
        # Startup may fail after acquiring only some resources. Do not leak them.
        for cleanup in (background_loops.stop, ws_hub.stop_relay, redis_bus.close, close_db_engine):
            try:
                await cleanup()
            except Exception:
                logger.exception("Startup cleanup failed")
        raise
    try:
        yield
    finally:
        # Orderly shutdown. Without this, Ctrl+C surfaced as a wall of
        # "Exception in ASGI application" / CancelledError tracebacks: the DB engine
        # was closed while the engine loop and open sockets were still using it.
        # Each step is bounded and reported, and a failure in one never prevents the
        # others from running.
        logger.info("Shutting down: stopping the simulation loop")
        try:
            await asyncio.wait_for(background_loops.stop(), timeout=10)
        except Exception:
            logger.warning("Simulation loop did not stop cleanly", exc_info=True)
        logger.info("Shutting down: closing realtime sockets")
        try:
            await asyncio.wait_for(ws_hub.close_all(), timeout=10)
        except Exception:
            logger.warning("Realtime sockets did not close cleanly", exc_info=True)
        try:
            await asyncio.wait_for(ws_hub.stop_relay(), timeout=5)
        except Exception:
            logger.warning("WebSocket relay did not stop cleanly", exc_info=True)
        logger.info("Shutting down: closing coordination bus and database")
        try:
            await asyncio.wait_for(redis_bus.close(), timeout=5)
        except Exception:
            logger.warning("Coordination bus did not close cleanly", exc_info=True)
        try:
            await asyncio.wait_for(close_db_engine(), timeout=10)
        except Exception:
            logger.warning("Database engine did not close cleanly", exc_info=True)
        logger.info("Shutdown complete")


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title="NEWS TRADING — MTT Exchange API",
        version="1.0.0",
        description="Mumbai Trading Tournament — Independent Peer-to-Peer Simulated Stock Exchange",
        lifespan=lifespan,
    )

    origins = [o.strip() for o in settings.CORS_ORIGINS.split(",") if o.strip()]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins or ["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.middleware("http")
    async def correlation_id_middleware(request: Request, call_next):
        cid = request.headers.get("X-Correlation-ID") or str(uuid.uuid4())
        token = correlation_id_ctx.set(cid)
        started = time.perf_counter()
        status = 500
        try:
            response = await call_next(request)
            status = response.status_code
            response.headers["X-Correlation-ID"] = cid
            return response
        finally:
            elapsed_ms = (time.perf_counter() - started) * 1000
            logger.info("HTTP_REQUEST method=%s path=%s status=%s elapsed_ms=%.1f",
                        request.method, request.url.path, status, elapsed_ms)
            correlation_id_ctx.reset(token)

    @app.exception_handler(ExchangeError)
    async def handle_exchange_error(request: Request, exc: ExchangeError) -> JSONResponse:
        cid = correlation_id_ctx.get()
        return JSONResponse(
            status_code=exc.status_code,
            content={
                "error": {
                    "code": exc.code,
                    "message": exc.message,
                    "details": exc.details,
                    "correlation_id": cid,
                }
            },
            headers={"X-Correlation-ID": cid},
        )

    @app.exception_handler(Exception)
    async def handle_unexpected_error(request: Request, exc: Exception) -> JSONResponse:
        """Never let a bare 500 reach a participant, and never leak internals.

        An unexpected exception used to surface as Starlette's plain
        ``Internal Server Error`` with no code and no way to tie the participant's
        report to a log line. A participant attempting a square-off during a live
        tournament got a blank failure they could not describe to anyone.

        The full traceback is logged server-side against the correlation id the
        client receives, so support can find the exact request. The response body
        carries only a stable code, a safe sentence, and that id -- never a stack
        trace, SQL text, parameter values or table names.
        """
        cid = correlation_id_ctx.get()
        logger.exception(
            "Unhandled exception path=%s method=%s correlation_id=%s",
            request.url.path,
            request.method,
            cid,
        )
        return JSONResponse(
            status_code=500,
            content={
                "error": {
                    "code": "INTERNAL_ERROR",
                    "message": (
                        "The exchange could not complete this request. Nothing was "
                        "changed. Please retry, and quote the reference below if it "
                        "happens again."
                    ),
                    "details": {"correlation_id": cid},
                    "correlation_id": cid,
                }
            },
            headers={"X-Correlation-ID": cid},
        )

    @app.get("/")
    async def root_status() -> dict:
        return {
            "service": "NEWS TRADING — MTT Exchange Engine",
            "organizer": "Quantrelic Analytics",
            "status": "online",
            "docs": "/docs",
            "simulation_disclaimer": "Fictional tournament simulation platform — not real NSE/BSE data.",
        }

    @app.get("/health/live")
    async def health_live() -> dict:
        return {"status": "ok"}

    @app.get("/health/ready")
    async def health_ready():
        from sqlalchemy import text
        from fastapi.responses import JSONResponse
        try:
            async with get_session_factory()() as session:
                await session.execute(text("SELECT 1"))
            await redis_bus.client.ping()
            if not ws_hub._relay_ready:
                raise RuntimeError("Realtime relay unavailable")
        except Exception:
            logger.warning("Readiness check failed", exc_info=True)
            return JSONResponse(status_code=503, content={"status": "not_ready"})
        return {"status": "ready"}

    app.include_router(api_v1_router)
    app.include_router(ws_router)
    return app


app = create_app()
