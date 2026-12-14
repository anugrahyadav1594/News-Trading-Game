import json
import logging
import time
from collections import defaultdict, deque
from decimal import Decimal
from typing import Any
import uuid

import redis.asyncio as aioredis
from redis.backoff import NoBackoff
from redis.retry import Retry
from fakeredis import FakeServer
import fakeredis.aioredis as fake_aioredis

from app.core.config import get_settings

logger = logging.getLogger(__name__)


def _json_default(obj: Any) -> Any:
    if isinstance(obj, Decimal):
        return str(obj)
    if isinstance(obj, uuid.UUID):
        return str(obj)
    if hasattr(obj, "isoformat"):
        return obj.isoformat()
    raise TypeError(f"Object of type {type(obj).__name__} is not JSON serializable")


class RedisCoordBus:
    """
    Non-authoritative coordination & real-time pub/sub adapter.
    PostgreSQL remains the sole financial source of truth.
    Supports production Redis 7 and seamless FakeRedis fallback for isolated sandbox/tests.
    """

    def __init__(self) -> None:
        self._client: aioredis.Redis | None = None
        self._fake_server: FakeServer | None = None
        self.using_fallback: bool = False
        # Per-operation latency samples (rolling). Redis is non-authoritative, but it
        # sits on the broadcast path of every tick and on the rate limiter of every
        # request, so "is Redis slow?" has to be answerable from the metrics endpoint
        # rather than guessed from the wall-clock tick. Bounded windows only: this is
        # telemetry, not an audit log.
        self._latency_ms: dict[str, deque[float]] = defaultdict(lambda: deque(maxlen=240))
        self._op_count: dict[str, int] = defaultdict(int)
        self._op_errors: dict[str, int] = defaultdict(int)

    def _observe(self, op: str, started: float, *, failed: bool = False) -> None:
        self._latency_ms[op].append((time.perf_counter() - started) * 1000.0)
        self._op_count[op] += 1
        if failed:
            self._op_errors[op] += 1

    @staticmethod
    def _pct(values: deque[float] | list[float], q: float) -> float:
        """Nearest-rank percentile (``ceil(q * n)``), same definition as the tick's."""
        if not values:
            return 0.0
        ordered = sorted(values)
        rank = max(1, min(len(ordered), int(-(-q * len(ordered) // 1))))
        return round(ordered[rank - 1], 3)

    def _op_stats(self, op: str) -> dict[str, Any]:
        window = self._latency_ms.get(op)
        if not window:
            return {
                "count": self._op_count.get(op, 0),
                "errors": self._op_errors.get(op, 0),
                "p50": 0.0, "p95": 0.0, "p99": 0.0, "max": 0.0,
            }
        return {
            "count": self._op_count.get(op, 0),
            "errors": self._op_errors.get(op, 0),
            "p50": self._pct(window, 0.5),
            "p95": self._pct(window, 0.95),
            "p99": self._pct(window, 0.99),
            "max": round(max(window), 3),
            "samples": len(window),
        }

    def stats(self) -> dict[str, Any]:
        """Rolling Redis latency per operation, for /api/v1/health/metrics."""
        ops = sorted(set(self._latency_ms) | set(self._op_count))
        return {
            "using_fallback": self.using_fallback,
            "operations": {op: self._op_stats(op) for op in ops},
            "total_calls": sum(self._op_count.values()),
            "total_errors": sum(self._op_errors.values()),
        }

    async def connect(self) -> None:
        if self._client is not None:
            return
        settings = get_settings()
        client: aioredis.Redis | None = None
        try:
            client = aioredis.from_url(
                settings.REDIS_URL,
                encoding="utf-8",
                decode_responses=True,
                socket_connect_timeout=0.5,
                retry_on_timeout=False,
                retry=Retry(NoBackoff(), 0),
            )
            await client.ping()
            self._client = client
            self.using_fallback = False
            logger.info("Connected to external Redis", extra={"structured": {"redis_url": settings.REDIS_URL}})
        except Exception as exc:
            if client is not None:
                try:
                    await client.aclose()
                except Exception:
                    pass
            if not settings.USE_FAKE_REDIS_FALLBACK:
                raise
            self._fake_server = FakeServer()
            self._client = fake_aioredis.FakeRedis(server=self._fake_server, decode_responses=True)
            self.using_fallback = True
            logger.info(
                "External Redis unreachable; initialized embedded FakeRedis pub/sub bus",
                extra={"structured": {"reason": str(exc)}},
            )

    @property
    def client(self) -> aioredis.Redis:
        if self._client is None:
            raise RuntimeError("RedisCoordBus is not connected")
        return self._client

    async def publish_json(self, channel: str, data: dict[str, Any]) -> None:
        started = time.perf_counter()
        try:
            raw = json.dumps(data, default=_json_default)
            await self.client.publish(channel, raw)
        except Exception:
            self._observe("publish", started, failed=True)
            raise
        self._observe("publish", started)

    async def check_rate_limit(self, key: str, limit: int, window_sec: int) -> bool:
        """Sliding/bucketed rate limit check; returns True if allowed, False if exceeded."""
        started = time.perf_counter()
        try:
            current = await self.client.incr(key)
            if current == 1:
                await self.client.expire(key, window_sec)
        except Exception:
            self._observe("rate_limit", started, failed=True)
            raise
        self._observe("rate_limit", started)
        return current <= limit

    async def next_game_seq(self, game_id: uuid.UUID) -> int:
        started = time.perf_counter()
        try:
            value = int(await self.client.incr(f"mtt:game:{game_id}:seq"))
        except Exception:
            self._observe("next_seq", started, failed=True)
            raise
        self._observe("next_seq", started)
        return value

    async def current_game_seq(self, game_id: uuid.UUID) -> int:
        started = time.perf_counter()
        try:
            val = await self.client.get(f"mtt:game:{game_id}:seq")
        except Exception:
            self._observe("current_seq", started, failed=True)
            raise
        self._observe("current_seq", started)
        return int(val) if val else 0

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None


redis_bus = RedisCoordBus()
