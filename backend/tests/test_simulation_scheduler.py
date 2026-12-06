"""Scheduler, fan-out isolation and single-instance invariants.

These are the regression tests for the live-lag investigation: the authoritative
tick must hold a *deadline* cadence (not `work + sleep`), a slow browser must not
be able to delay the engine or another participant, and only one process may
simulate a game.
"""

from __future__ import annotations

import asyncio
import uuid

import pytest

from app.modules.realtime import hub as hub_module
from app.modules.realtime.hub import ClientConnection, RealtimeGameHub, ws_hub
from app.workers import runtime


class StubBus:
    """Minimal coordination bus: sequence numbers and publish, no I/O."""

    def __init__(self) -> None:
        self._seq = 0
        self.published = 0

    async def next_game_seq(self, game_id) -> int:
        self._seq += 1
        return self._seq

    async def current_game_seq(self, game_id) -> int:
        return self._seq

    async def publish_json(self, channel, envelope) -> None:
        self.published += 1


@pytest.fixture(autouse=True)
def _stub_bus(monkeypatch):
    """Broadcast tests exercise fan-out, not Redis."""
    monkeypatch.setattr(hub_module, "redis_bus", StubBus())


class FakeTime:
    """Stand-in for the ``time`` module in ``app.workers.runtime``.

    ``monotonic`` is manual so a test can credit exactly the work it wants, while
    ``sleep`` is real so the scheduler's ``asyncio.sleep`` target can be inspected.
    """

    def __init__(self) -> None:
        self.now = 0.0

    def monotonic(self) -> float:
        return self.now


def record_sleeps(monkeypatch, clock: "FakeTime") -> list[float]:
    """Capture the durations the scheduler asks for, advancing the fake clock."""
    sleeps: list[float] = []
    original = asyncio.sleep

    async def fake_sleep(seconds, *args, **kwargs):
        sleeps.append(float(seconds))
        clock.now += max(0.0, float(seconds))
        await original(0)

    monkeypatch.setattr(runtime.asyncio, "sleep", fake_sleep)
    return sleeps


async def test_tick_period_does_not_drift_when_work_is_expensive(monkeypatch):
    """A 170 ms tick must still produce a 1000 ms period (no cumulative drift).

    Before the fix the loop did ``work; await sleep(1.0)``, so every tick cost
    ``work + 1 s`` and the measured clock ran at ~1.17 s.
    """
    clock = FakeTime()
    monkeypatch.setattr(runtime, "time", clock)
    sleeps = record_sleeps(monkeypatch, clock)

    work_sec = 0.170
    timer = runtime.TickTimer(runtime.TICK_INTERVAL_SEC)
    timer.start()

    for tick in range(1, 21):
        clock.now += work_sec  # the tick body: the expensive part
        await timer.sleep_until_next()
        # The scheduler asks for `interval - work`, never for a full interval on
        # top of the work: that additive form was the 1.17 s drift.
        assert sleeps[-1] == pytest.approx(1.0 - work_sec, abs=1e-6)
        # ...and the deadline grid stays on exact whole seconds.
        assert timer.next_at == pytest.approx(float(tick), abs=1e-6)

    assert timer.skipped == 0


async def test_tick_timer_resynchronises_instead_of_bursting_after_an_overrun(monkeypatch):
    """Falling more than a slot behind skips slots rather than replaying them."""
    clock = FakeTime()
    monkeypatch.setattr(runtime, "time", clock)
    sleeps = record_sleeps(monkeypatch, clock)

    timer = runtime.TickTimer(runtime.TICK_INTERVAL_SEC)
    timer.start()
    await timer.sleep_until_next()      # consumes the first slot
    clock.now += 6.7                    # a 6.7 s stall (GC pause, DB outage, suspend)
    sleeps.clear()
    await timer.sleep_until_next()

    assert timer.skipped >= 3, "a multi-second stall must be reported as skipped slots"
    assert sleeps == [], "an overdue tick fires immediately instead of sleeping"
    # The next deadline is now in the past, so the following tick fires immediately
    # instead of adding the stall to every future tick.
    deadline = timer.next_at
    await timer.sleep_until_next()
    assert timer.next_at == pytest.approx(deadline + 1.0, abs=1e-6)


class SlowSocket:
    """A browser that takes `delay` seconds to accept a frame."""

    def __init__(self, delay: float = 0.0, fail: bool = False) -> None:
        self.delay = delay
        self.fail = fail
        self.frames: list[str] = []

    async def send_text(self, raw: str) -> None:
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.fail:
            raise RuntimeError("socket closed")
        self.frames.append(raw)


async def _collect(conn: ClientConnection) -> None:
    while True:
        item = await conn.queue.get()
        if item is None:
            return
        await conn.websocket.send_text(item)


async def test_slow_client_cannot_delay_the_tick_or_other_clients():
    """Fan-out is a non-blocking enqueue: cost is independent of client speed."""
    hub = RealtimeGameHub()
    game_id = uuid.uuid4()
    fast = ClientConnection(websocket=SlowSocket(), user_id=uuid.uuid4(), role="PLAYER",
                            game_participant_id=uuid.uuid4())
    slow = ClientConnection(websocket=SlowSocket(delay=0.05), user_id=uuid.uuid4(),
                            role="PLAYER", game_participant_id=uuid.uuid4())
    for conn in (fast, slow):
        await hub.register(game_id, conn)
        conn.start_writer()

    # 50 broadcasts while one client needs 50 ms per frame: the engine must not
    # inherit that 2.5 s, which is exactly what the old serial fan-out did.
    started = asyncio.get_running_loop().time()
    for i in range(50):
        await hub.broadcast_public(
            game_id=game_id, channel="public:market", event="MARKET_PRICE_UPDATE",
            phase="MAIN_TRADING", game_elapsed_ms=i * 1000, payload={"i": i},
        )
    elapsed = asyncio.get_running_loop().time() - started
    assert elapsed < 0.5, f"broadcast blocked the engine for {elapsed:.3f}s"

    # The slow client is still served, just asynchronously and in bounded memory.
    await asyncio.sleep(0.6)
    assert len(fast.websocket.frames) == 50
    assert len(slow.websocket.frames) > 0
    assert hub.stats()["pending_frames_total"] < 60

    await hub.unregister(game_id, fast)
    await hub.unregister(game_id, slow)
    await fast.close()
    await slow.close()


async def test_a_hopelessly_stuck_client_is_evicted_instead_of_growing_memory():
    """A client that never drains is dropped once its bounded queue is full."""
    hub = RealtimeGameHub()
    game_id = uuid.uuid4()
    conn = ClientConnection(
        websocket=SlowSocket(), user_id=uuid.uuid4(), role="PLAYER",
        game_participant_id=uuid.uuid4(), queue_size=4,
    )
    await hub.register(game_id, conn)  # no writer task: nothing drains the queue

    for i in range(40):
        await hub.broadcast_public(
            game_id=game_id, channel="public:market", event="MARKET_PRICE_UPDATE",
            phase="MAIN_TRADING", game_elapsed_ms=i * 1000, payload={"i": i},
        )

    assert conn.closed is True, "a client that cannot accept frames must be evicted"
    assert conn.queue.qsize() <= 4, "queue must stay bounded"
    assert hub.stats()["connections_total"] == 0, "evicted client is unregistered"


async def test_dirty_order_book_flush_never_blocks_regardless_of_client_count():
    hub: RealtimeGameHub = ws_hub
    game_id = uuid.uuid4()
    conns = [
        ClientConnection(websocket=SlowSocket(delay=0.01), user_id=uuid.uuid4(),
                         role="PLAYER", game_participant_id=uuid.uuid4())
        for _ in range(300)
    ]
    for conn in conns:
        await hub.register(game_id, conn)
    started = asyncio.get_running_loop().time()
    await hub.broadcast_public(
        game_id=game_id, channel="public:misc", event="TICK", phase="MAIN_TRADING",
        game_elapsed_ms=1000, payload={"ok": True},
    )
    elapsed = asyncio.get_running_loop().time() - started
    assert elapsed < 0.2, f"broadcast to 300 slow clients took {elapsed:.3f}s"
    for conn in conns:
        await hub.unregister(game_id, conn)
        conn.closed = True


async def test_only_one_process_may_simulate(monkeypatch):
    """Leadership is exclusive; the standby does not tick the market."""
    first = runtime.BackgroundEngineLoops()
    second = runtime.BackgroundEngineLoops()

    assert await first._try_acquire_leadership() is True
    assert await second._try_acquire_leadership() is False
    assert first.metrics.leader is True
    assert second.metrics.leader is False

    await first._release_leadership()
    # Once the owner releases the lock (crash/restart), the standby can take over.
    assert await second._try_acquire_leadership() is True
    await second._release_leadership()
