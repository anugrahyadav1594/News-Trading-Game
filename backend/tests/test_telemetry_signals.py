"""Part B telemetry: the four numbers that were missing from the monitoring surface.

The lag investigation could answer "how long did the tick take" (work p50/p95) and
"did it overrun" (overruns), but not:

  * p99 — the tail that matters at 100 participants, where a p95 of 90 ms hides one
    tick in a hundred spending 900 ms in a GC pause or a lock wait;
  * **WebSocket delivery latency** — offer -> written to the socket, which is the
    transport leg of the 1 s tick and the first thing to degrade when a browser
    falls behind;
  * **Redis latency** — non-authoritative by design, but it sits on the tick's
    broadcast path (INCR + PUBLISH per frame) and on every request's rate limiter;
  * **skipped ticks inside a rolling window** — the lifetime counter can only grow,
    so it cannot show that the loop recovered.

These tests pin each one against the real classes, not a mock's idea of them.
"""

from __future__ import annotations

import asyncio
import time
import uuid

import pytest

from app.core.redis_bus import RedisCoordBus
from app.modules.realtime import hub as hub_module
from app.modules.realtime.hub import ClientConnection, RealtimeGameHub
from app.workers import runtime


# ---------------------------------------------------------------------------
# p99 in the tick metrics
# ---------------------------------------------------------------------------


def test_tick_metrics_report_p99_for_period_work_and_phase():
    m = runtime.TickMetrics()
    # 99 fast ticks and one slow one: p95 is close to the fast value, p99 must show
    # the tail. That difference is the whole reason p99 was asked for.
    for _ in range(99):
        m.record(period_ms=1000.0, work_ms=80.0, phases={"replay": 30.0})
    m.record(period_ms=1000.0, work_ms=900.0, phases={"replay": 850.0})

    snap = m.snapshot()
    assert snap["tick_work_ms"]["p99"] == 900.0, "the tail tick must be visible in p99"
    assert snap["tick_work_ms"]["p95"] == 80.0, "p95 is not the tail; p99 is"
    assert snap["tick_phase_p99_ms"]["replay"] == 850.0
    assert snap["tick_period_ms"]["p99"] >= snap["tick_period_ms"]["p95"]


def test_p99_is_monotonic_with_the_other_percentiles():
    m = runtime.TickMetrics()
    for value in (10.0, 20.0, 30.0, 40.0, 50.0, 500.0):
        m.record(period_ms=1000.0, work_ms=value, phases={})
    work = m.snapshot()["tick_work_ms"]
    assert work["p50"] <= work["p95"] <= work["p99"] <= work["max"]


# ---------------------------------------------------------------------------
# skipped ticks inside a rolling window
# ---------------------------------------------------------------------------


def test_skipped_ticks_are_reported_for_the_window_not_only_lifetime():
    m = runtime.TickMetrics()
    # Tick 1: two slots skipped. Tick 2: recovered (no new skip). The lifetime
    # counter stays at 2, the window must show that only the FIRST tick skipped.
    m.last_skipped_delta = 2
    m.skipped_ticks = 2
    m.record(period_ms=3000.0, work_ms=90.0, phases={})
    m.last_skipped_delta = 0
    m.record(period_ms=1000.0, work_ms=90.0, phases={})

    snap = m.snapshot()
    assert snap["skipped_ticks"] == 2
    assert snap["skipped_ticks_recent"] == 2
    assert snap["skipped_ticks_window_ticks"] == 2

    # A long quiet spell rolls the 60-tick window past the skip, which is how a
    # recovery becomes visible. A lifetime counter could never show this.
    for _ in range(60):
        m.last_skipped_delta = 0
        m.record(period_ms=1000.0, work_ms=80.0, phases={})
    snap = m.snapshot()
    assert snap["skipped_ticks"] == 2, "the lifetime count is still 2"
    assert snap["skipped_ticks_recent"] == 0, "the rolling window shows the recovery"


def test_broadcast_duration_has_a_window_and_percentiles():
    m = runtime.TickMetrics()
    for value in (1.0, 2.0, 3.0, 40.0):
        m.broadcast_window.append(value)
    snap = m.snapshot()
    assert snap["broadcast_ms"]["p99"] == 40.0
    assert snap["broadcast_ms"]["p50"] == 2.0


# ---------------------------------------------------------------------------
# WebSocket delivery latency: offer -> written to the socket
# ---------------------------------------------------------------------------


class _StubBus:
    """Sequence numbers and publish, no I/O -- these tests are about fan-out."""

    def __init__(self) -> None:
        self._seq = 0

    async def next_game_seq(self, _game_id) -> int:
        self._seq += 1
        return self._seq

    async def current_game_seq(self, _game_id) -> int:
        return self._seq

    async def publish_json(self, _channel, _envelope) -> None:
        return None


@pytest.fixture
def _stub_bus(monkeypatch):
    monkeypatch.setattr(hub_module, "redis_bus", _StubBus())


class _Recorder:
    """A socket that records when each frame was actually written."""

    def __init__(self, delay: float = 0.0) -> None:
        self.delay = delay
        self.written_at: list[float] = []

    async def send_text(self, _raw: str) -> None:
        if self.delay:
            await asyncio.sleep(self.delay)
        self.written_at.append(time.monotonic())


@pytest.mark.asyncio
async def test_delivery_latency_is_measured_from_offer_to_socket_write():
    conn = ClientConnection(
        websocket=_Recorder(), user_id=uuid.uuid4(), role="PLAYER",
        game_participant_id=uuid.uuid4(),
    )
    conn.start_writer()
    offered = time.monotonic()
    assert conn.offer('{"event":"MARKET_PRICE_UPDATE"}') is True
    # Let the writer task run and complete the send.
    for _ in range(50):
        if conn._sent >= 1:
            break
        await asyncio.sleep(0.01)

    assert conn._sent == 1
    stats = conn.stats()
    assert stats["delivery_ms"]["samples"] == 1
    assert stats["delivery_ms"]["p50"] >= 0.0
    assert stats["delivery_ms"]["max"] >= 0.0
    # The measured latency is bounded by the elapsed wall time of the test.
    assert stats["delivery_ms"]["max"] <= (time.monotonic() - offered) * 1000.0 + 1.0
    await conn.close()


@pytest.mark.asyncio
async def test_a_slow_socket_shows_a_larger_delivery_latency_than_a_fast_one(_stub_bus):
    fast = ClientConnection(
        websocket=_Recorder(), user_id=uuid.uuid4(), role="PLAYER",
        game_participant_id=uuid.uuid4(),
    )
    slow = ClientConnection(
        websocket=_Recorder(delay=0.05), user_id=uuid.uuid4(), role="PLAYER",
        game_participant_id=uuid.uuid4(),
    )
    for conn in (fast, slow):
        conn.start_writer()
    hub = RealtimeGameHub()
    game_id = uuid.uuid4()
    await hub.register(game_id, fast)
    await hub.register(game_id, slow)

    # One broadcast, then let both writers finish.
    await hub.broadcast_public(
        game_id=game_id, channel="public:market", event="MARKET_PRICE_UPDATE",
        phase="MAIN_TRADING", game_elapsed_ms=1000, payload={"symbol": "RELIANCE"},
    )
    for _ in range(100):
        if fast._sent >= 1 and slow._sent >= 1:
            break
        await asyncio.sleep(0.01)

    assert fast.stats()["delivery_ms"]["max"] < slow.stats()["delivery_ms"]["max"], (
        "a socket that takes 50 ms per frame must report a larger delivery latency"
    )
    fleet = hub.stats()["delivery_ms"]
    assert fleet["samples"] >= 2
    assert fleet["max"] >= slow.stats()["delivery_ms"]["max"] - 0.5
    assert fleet["p50"] <= fleet["p95"] <= fleet["p99"] <= fleet["max"]
    await hub.unregister(game_id, fast)
    await hub.unregister(game_id, slow)
    await fast.close()
    await slow.close()


@pytest.mark.asyncio
async def test_a_dropped_frame_is_not_counted_as_delivered_latency():
    """A full queue rejects the frame; it must not pollute the delivery samples."""
    conn = ClientConnection(
        websocket=_Recorder(), user_id=uuid.uuid4(), role="PLAYER",
        game_participant_id=uuid.uuid4(), queue_size=2,
    )
    # No writer task, so the queue fills and the third offer is refused.
    assert conn.offer("a") is True
    assert conn.offer("b") is True
    assert conn.offer("c") is False
    assert conn.dropped_total == 1
    # Nothing was written to the socket, so there is no delivery latency sample.
    assert conn.stats()["delivery_ms"]["samples"] == 0


# ---------------------------------------------------------------------------
# Redis latency
# ---------------------------------------------------------------------------


class _TimedRedis:
    """Minimal fake client that sleeps `delay` per command."""

    def __init__(self, delay: float = 0.0, fail: bool = False) -> None:
        self.delay = delay
        self.fail = fail
        self.calls = 0

    async def _op(self):
        self.calls += 1
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.fail:
            raise RuntimeError("redis down")

    async def incr(self, _key):
        await self._op()
        return self.calls

    async def get(self, _key):
        await self._op()
        return "4"

    async def expire(self, _key, _sec):
        await self._op()
        return True

    async def publish(self, _channel, _raw):
        await self._op()
        return 1


@pytest.mark.asyncio
async def test_redis_operations_are_timed_per_operation_with_p99():
    bus = RedisCoordBus()
    bus._client = _TimedRedis(delay=0.01)

    await bus.publish_json("mtt:ws:test", {"event": "X"})
    await bus.next_game_seq(uuid.uuid4())
    await bus.current_game_seq(uuid.uuid4())
    await bus.check_rate_limit("k", 10, 60)

    stats = bus.stats()
    ops = stats["operations"]
    assert set(ops) == {"publish", "next_seq", "current_seq", "rate_limit"}, (
        f"every Redis operation on the tick/request path must be timed, got {sorted(ops)}"
    )
    for name, values in ops.items():
        assert values["count"] == 1, f"{name} was not counted"
        assert values["errors"] == 0
        # The fake sleeps 10 ms; the measured p50 must reflect it (allow scheduling slack).
        assert values["p50"] >= 8.0, f"{name} p50 {values['p50']} ms is below the injected 10 ms"
        assert values["p99"] >= values["p95"] >= values["p50"]
    assert stats["total_calls"] == sum(v["count"] for v in ops.values())
    assert stats["total_errors"] == 0


@pytest.mark.asyncio
async def test_a_failed_redis_call_is_timed_and_counted_as_an_error():
    bus = RedisCoordBus()
    bus._client = _TimedRedis(fail=True)

    with pytest.raises(RuntimeError):
        await bus.publish_json("mtt:ws:test", {"event": "X"})

    stats = bus.stats()
    assert stats["total_errors"] == 1
    assert stats["operations"]["publish"]["errors"] == 1
    assert stats["operations"]["publish"]["count"] == 1


@pytest.mark.asyncio
async def test_the_health_endpoint_publishes_redis_and_delivery_telemetry():
    """The monitoring surface the operator actually reads carries both new blocks."""
    from app.api.v1.router import simulation_metrics

    body = await simulation_metrics()
    assert "redis" in body
    assert "operations" in body["redis"]
    assert "delivery_ms" in body["websocket"]
    assert "p99" in body["websocket"]["delivery_ms"]
    assert "p99" in body["tick_work_ms"]
    assert "p99" in body["tick_period_ms"]
    assert "skipped_ticks_recent" in body
    assert "broadcast_ms" in body
