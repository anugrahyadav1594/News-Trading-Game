import os

from fastapi import APIRouter

from app.api.v1.admin import router as admin_router
from app.api.v1.auth import router as auth_router
from app.api.v1.games import router as games_router
from app.api.v1.orders import router as orders_router

api_v1_router = APIRouter(prefix="/api/v1")
api_v1_router.include_router(auth_router)
api_v1_router.include_router(games_router)
api_v1_router.include_router(orders_router)
api_v1_router.include_router(admin_router)


@api_v1_router.get("/health", tags=["system"])
async def health_check() -> dict:
    return {
        "status": "ok",
        "service": "NEWS TRADING — MTT Exchange Engine",
        "simulation_mode": "ACTIVE",
        # Venue-wide order availability. The frontend reads this to disable the
        # SELL LIMIT control and to tell the participant why, instead of letting
        # them submit an order the backend will refuse.
        "order_restrictions": order_restrictions_state(),
    }


def order_restrictions_state() -> dict:
    """Which order types the venue is currently accepting, and why.

    The emergency SELL LIMIT switch is enforced by the backend; this is its public
    read-out, so a UI or an operator sees exactly what the engine is enforcing.
    """
    from app.modules.scenarios.exchange import sell_limit_gate_state

    return {"sell_limit": sell_limit_gate_state()}


def _process_stats() -> dict:
    """CPU time and RSS of this process, without an extra dependency."""
    data: dict = {"pid": os.getpid()}
    try:
        import resource

        usage = resource.getrusage(resource.RUSAGE_SELF)
        data["cpu_user_sec"] = round(usage.ru_utime, 2)
        data["cpu_system_sec"] = round(usage.ru_stime, 2)
        data["max_rss_mb"] = round(usage.ru_maxrss / 1024.0, 1)
    except Exception:
        pass
    try:
        with open("/proc/self/statm", "r", encoding="utf-8") as fh:
            pages = int(fh.read().split()[1])
        data["rss_mb"] = round(pages * os.sysconf("SC_PAGE_SIZE") / (1024.0 * 1024.0), 1)
    except Exception:
        pass
    try:
        data["open_fds"] = len(os.listdir("/proc/self/fd"))
    except Exception:
        pass
    return data


@api_v1_router.get("/health/metrics", tags=["system"])
async def simulation_metrics() -> dict:
    """Simulation health: actual tick interval, per-phase cost, broadcast queue.

    This is the monitoring surface for the lag investigation: expected versus
    actual tick interval, where a tick spends its time, WebSocket backlog, candle
    finalisation count and process CPU/memory.
    """
    from app.core.redis_bus import redis_bus
    from app.modules.market_data.playback import playback_context_cache_size
    from app.modules.realtime.hub import ws_hub
    from app.workers.runtime import background_loops

    snapshot = background_loops.metrics.snapshot()
    snapshot["active_simulation_tasks"] = background_loops.task_count
    snapshot["playback_context_cache_entries"] = playback_context_cache_size()
    snapshot["websocket"] = ws_hub.stats()
    # Redis is non-authoritative, but it sits on the tick's broadcast path (INCR +
    # PUBLISH per frame) and on every request's rate limit, so its latency is part
    # of the tick's real cost. Measured, not assumed.
    snapshot["redis"] = redis_bus.stats()
    from app.db.session import database_pool_stats
    snapshot["database_pool"] = database_pool_stats()
    snapshot["process"] = _process_stats()
    return snapshot
