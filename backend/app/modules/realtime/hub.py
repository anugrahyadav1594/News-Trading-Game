import asyncio
import contextlib
import json
import logging
import time
import uuid
from collections import defaultdict, deque
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

from fastapi import WebSocket

from app.core.redis_bus import redis_bus
from app.models.enums import UserRole

logger = logging.getLogger(__name__)


def _serialize_default(obj: Any) -> Any:
    if isinstance(obj, Decimal):
        return str(obj)
    if isinstance(obj, uuid.UUID):
        return str(obj)
    if hasattr(obj, "isoformat"):
        return obj.isoformat()
    raise TypeError(f"Not serializable: {type(obj)}")


# Per-socket outbound queue. A browser that cannot keep up fills its own queue and
# is disconnected; it never delays the engine or the other players.
DEFAULT_CLIENT_QUEUE_SIZE = 256
SLOW_CLIENT_DROP_AFTER = 3

#: How many recent delivery latencies a connection remembers. The queue-plus-writer
#: latency is the transport leg of the 1 s tick; it is the number that grows when a
#: browser falls behind, so it has to be visible without a load test running.
DELIVERY_WINDOW = 120


def _pct(values: "deque[float] | list[float]", q: float) -> float:
    """Nearest-rank percentile of a small window, in ms, rounded for the wire.

    Nearest-rank (``ceil(q * n)``) rather than interpolation: with a 120-frame
    window an interpolated p99 is the second-worst frame, so one slow write is
    invisible. This is telemetry for exactly that frame.
    """
    if not values:
        return 0.0
    ordered = sorted(values)
    rank = max(1, min(len(ordered), int(-(-q * len(ordered) // 1))))
    return round(ordered[rank - 1], 2)


class ClientConnection:
    def __init__(
        self,
        *,
        websocket: WebSocket,
        user_id: uuid.UUID,
        role: str,
        game_participant_id: uuid.UUID | None,
        queue_size: int = DEFAULT_CLIENT_QUEUE_SIZE,
    ) -> None:
        self.websocket = websocket
        self.user_id = user_id
        self.role = role
        self.game_participant_id = game_participant_id
        # The queue keeps its plain-string contract: every consumer (the writer task,
        # the tests) drains frames, not envelopes. The enqueue timestamps live beside
        # it in FIFO order, which is what makes "offer -> written to the socket"
        # measurable per connection. Bounded to the queue's own depth, so a queue that
        # is drained by hand (as in a test) cannot grow it without limit.
        self.queue: asyncio.Queue[str | None] = asyncio.Queue(maxsize=queue_size)
        self._offer_ts: deque[float] = deque(maxlen=queue_size)
        self.dropped_frames = 0
        #: Cumulative count of frames this client could not accept. ``dropped_frames``
        #: above is the *consecutive* streak used to detect a dead socket; this one
        #: never resets, so telemetry and load tests can report a true drop count.
        self.dropped_total = 0
        self.closed = False
        self._writer: asyncio.Task | None = None
        self._sent = 0
        #: offer -> writer-completed latency in ms (rolling), and the high-water mark.
        self.delivery_ms: deque[float] = deque(maxlen=DELIVERY_WINDOW)
        self.delivery_max_ms: float = 0.0

    # -- writer task -----------------------------------------------------
    def start_writer(self) -> None:
        if self._writer is None:
            self._writer = asyncio.create_task(self._drain(), name="mtt-ws-writer")

    async def _drain(self) -> None:
        while True:
            item = await self.queue.get()
            if item is None:
                return
            enqueued_at = self._offer_ts.popleft() if self._offer_ts else None
            try:
                await self.websocket.send_text(item)
                self._sent += 1
                if enqueued_at is not None:
                    waited = (time.monotonic() - enqueued_at) * 1000.0
                    self.delivery_ms.append(waited)
                    if waited > self.delivery_max_ms:
                        self.delivery_max_ms = waited
            except Exception:
                self.closed = True
                return

    def offer(self, raw_message: str) -> bool:
        """Enqueue without blocking. Returns False when the client is too slow."""
        if self.closed:
            return False
        try:
            self.queue.put_nowait(raw_message)
            self._offer_ts.append(time.monotonic())
            self.dropped_frames = 0
            return True
        except asyncio.QueueFull:
            self.dropped_frames += 1
            self.dropped_total += 1
            if self.dropped_frames >= SLOW_CLIENT_DROP_AFTER:
                # A client that cannot accept its own frames for several ticks is
                # broken (backgrounded tab, dead network). Closing it is what keeps
                # the tick latency independent of the slowest browser.
                logger.warning("Dropping slow websocket client after %d backed-up frames",
                               self.dropped_frames)
                self.closed = True
            return False

    async def close(self) -> None:
        """Stop the writer deterministically (idempotent).

        The sentinel is enqueued *before* awaiting the writer: waiting first would
        deadlock on a writer blocked in ``queue.get()``.
        """
        already_closed = self.closed
        self.closed = True
        if self._writer is None:
            return
        if self._writer.done():
            return
        try:
            self.queue.put_nowait(None)
        except asyncio.QueueFull:
            # Backed-up socket: give up on the remaining frames immediately.
            self._writer.cancel()
        with contextlib.suppress(Exception, asyncio.CancelledError):
            await self._writer
        if not already_closed:
            logger.debug("websocket writer closed sent=%d", self._sent)

    # -- observability ---------------------------------------------------
    def stats(self) -> dict[str, Any]:
        return {
            "queued_frames": self.queue.qsize(),
            "sent_frames": self._sent,
            "dropped_frames": self.dropped_total,
            "role": self.role,
            "game_participant_id": str(self.game_participant_id) if self.game_participant_id else None,
            # Transport leg of the tick: offer -> written to the socket. p95 is what
            # tells you a browser is falling behind before its queue overflows.
            "delivery_ms": {
                "p50": _pct(self.delivery_ms, 0.5),
                "p95": _pct(self.delivery_ms, 0.95),
                "p99": _pct(self.delivery_ms, 0.99),
                "max": round(self.delivery_max_ms, 2),
                "samples": len(self.delivery_ms),
            },
        }


class RealtimeGameHub:
    """
    Multiplexed real-time WebSocket hub with:
      - Monotonic per-game sequence numbers (`seq`) for client gap detection & resynchronization.
      - Role-scoped private & admin channels (`private:user:{gp_id}`, `admin:surveillance`).
      - Conflated/dirty-flag market-data marking so bursts of orders coalesce into 150ms ticks
        instead of flooding 1,000 connected players on every individual order.
    """

    def __init__(self) -> None:
        self._connections_by_game: dict[uuid.UUID, set[ClientConnection]] = defaultdict(set)
        self._dirty_stocks_by_game: dict[uuid.UUID, set[str]] = defaultdict(set)
        self._lock = asyncio.Lock()
        self._relay_id = uuid.uuid4().hex
        self._relay_task: asyncio.Task | None = None
        self._relay_ready = False
        self._relay_pubsub = None

    async def start_relay(self) -> None:
        """Subscribe before readiness so remote events reach local sockets."""
        if self._relay_task is not None:
            return
        pubsub = redis_bus.client.pubsub()
        self._relay_pubsub = pubsub
        await pubsub.subscribe("mtt:ws:relay")
        self._relay_ready = True
        self._relay_task = asyncio.create_task(self._listen_relay(), name="ws-redis-relay")

    async def stop_relay(self) -> None:
        self._relay_ready = False
        task, self._relay_task = self._relay_task, None
        if task is not None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        if self._relay_pubsub is not None:
            await self._relay_pubsub.aclose()
            self._relay_pubsub = None

    async def _listen_relay(self) -> None:
        """Reconnect after a bus interruption; force clients to resync after gaps."""
        while True:
            try:
                async for message in self._relay_pubsub.listen():
                    if message.get("type") != "message":
                        continue
                    packet = json.loads(message["data"])
                    if packet.get("origin") == self._relay_id:
                        continue
                    gid = uuid.UUID(packet["game_id"])
                    audience = packet["audience"]
                    if audience == "dirty":
                        self._dirty_stocks_by_game[gid].add(packet["symbol"])
                        continue
                    raw = json.dumps(packet["envelope"], default=_serialize_default)
                    if audience == "public":
                        target = None
                    elif audience == "admin":
                        target = lambda c: c.role == UserRole.ADMIN.value
                    elif audience == "participant":
                        pid = uuid.UUID(packet["participant_id"])
                        target = lambda c: c.game_participant_id == pid
                    else:
                        raise ValueError("Unknown WebSocket relay audience")
                    await self._fanout(gid, raw, target_filter=target)
                raise ConnectionError("WebSocket relay stream ended")
            except asyncio.CancelledError:
                raise
            except Exception:
                self._relay_ready = False
                logger.exception("WebSocket relay disconnected; closing clients for resync")
                await self.close_all()
                while True:
                    try:
                        if self._relay_pubsub is not None:
                            await self._relay_pubsub.aclose()
                        self._relay_pubsub = redis_bus.client.pubsub()
                        await self._relay_pubsub.subscribe("mtt:ws:relay")
                        self._relay_ready = True
                        logger.info("WebSocket relay reconnected")
                        break
                    except asyncio.CancelledError:
                        raise
                    except Exception:
                        logger.warning("WebSocket relay reconnect failed", exc_info=True)
                        await asyncio.sleep(1)

    async def _relay(self, *, game_id, audience, envelope=None, participant_id=None, symbol=None):
        await redis_bus.publish_json("mtt:ws:relay", {
            "origin": self._relay_id, "game_id": str(game_id), "audience": audience,
            "envelope": envelope, "participant_id": str(participant_id) if participant_id else None,
            "symbol": symbol,
        })

    async def register(self, game_id: uuid.UUID, conn: ClientConnection, *, require_relay: bool = False) -> bool:
        async with self._lock:
            if require_relay and not self._relay_ready:
                return False
            self._connections_by_game[game_id].add(conn)
            return True

    async def unregister(self, game_id: uuid.UUID, conn: ClientConnection) -> None:
        async with self._lock:
            conns = self._connections_by_game.get(game_id)
            if conns and conn in conns:
                conns.remove(conn)

    def active_games_with_clients(self) -> list[uuid.UUID]:
        return [gid for gid, conns in self._connections_by_game.items() if len(conns) > 0]

    async def mark_stock_dirty(self, game_id: uuid.UUID, symbol: str) -> None:
        self._dirty_stocks_by_game[game_id].add(symbol)
        await self._relay(game_id=game_id, audience="dirty", symbol=symbol)

    def pop_dirty_stocks(self, game_id: uuid.UUID) -> set[str]:
        s = self._dirty_stocks_by_game.pop(game_id, set())
        return s

    async def broadcast_public(
        self,
        *,
        game_id: uuid.UUID,
        channel: str,
        event: str,
        phase: str,
        game_elapsed_ms: int,
        payload: dict[str, Any],
    ) -> int:
        seq = await redis_bus.next_game_seq(game_id)
        envelope = {
            "seq": seq,
            "channel": channel,
            "event": event,
            "game_id": str(game_id),
            "server_ts": datetime.now(timezone.utc).isoformat(),
            "game_elapsed_ms": game_elapsed_ms,
            "phase": phase,
            "payload": payload,
        }
        await redis_bus.publish_json(f"mtt:ws:{game_id}:public", envelope)
        await self._relay(game_id=game_id, audience="public", envelope=envelope)
        raw = json.dumps(envelope, default=_serialize_default)
        await self._fanout(game_id, raw, target_filter=None)
        return seq

    async def send_private_to_participant(
        self,
        *,
        game_id: uuid.UUID,
        game_participant_id: uuid.UUID,
        event: str,
        phase: str,
        game_elapsed_ms: int,
        payload: dict[str, Any],
    ) -> None:
        seq = await redis_bus.current_game_seq(game_id)
        envelope = {
            "seq": seq,
            "channel": f"private:participant:{game_participant_id}",
            "event": event,
            "game_id": str(game_id),
            "server_ts": datetime.now(timezone.utc).isoformat(),
            "game_elapsed_ms": game_elapsed_ms,
            "phase": phase,
            "payload": payload,
        }
        await self._relay(game_id=game_id, audience="participant", envelope=envelope,
                          participant_id=game_participant_id)
        raw = json.dumps(envelope, default=_serialize_default)
        await self._fanout(
            game_id,
            raw,
            target_filter=lambda c: c.game_participant_id == game_participant_id,
        )

    async def send_admin_surveillance(
        self,
        *,
        game_id: uuid.UUID,
        event: str,
        phase: str,
        game_elapsed_ms: int,
        payload: dict[str, Any],
    ) -> None:
        seq = await redis_bus.current_game_seq(game_id)
        envelope = {
            "seq": seq,
            "channel": "admin:surveillance",
            "event": event,
            "game_id": str(game_id),
            "server_ts": datetime.now(timezone.utc).isoformat(),
            "game_elapsed_ms": game_elapsed_ms,
            "phase": phase,
            "payload": payload,
        }
        await self._relay(game_id=game_id, audience="admin", envelope=envelope)
        raw = json.dumps(envelope, default=_serialize_default)
        await self._fanout(
            game_id,
            raw,
            target_filter=lambda c: c.role == UserRole.ADMIN.value,
        )

    async def _fanout(self, game_id: uuid.UUID, raw_message: str, target_filter=None) -> None:
        """Hand one already-serialised frame to every matching client.

        This never awaits a socket: each connection has its own bounded queue and
        writer task, so broadcast cost is a dict lookup plus ``put_nowait`` and is
        independent of how slow any individual browser is.
        """
        conns = list(self._connections_by_game.get(game_id, set()))
        if not conns:
            return
        stale: list[ClientConnection] = []
        for conn in conns:
            if target_filter is not None and not target_filter(conn):
                continue
            if not conn.offer(raw_message):
                if conn.closed:
                    stale.append(conn)
        if stale:
            async with self._lock:
                active = self._connections_by_game.get(game_id)
                if active:
                    for s in stale:
                        active.discard(s)

    async def close_all(self) -> None:
        """Drain and close every socket. Called on application shutdown."""
        async with self._lock:
            games = list(self._connections_by_game.items())
            self._connections_by_game.clear()
        for _game_id, conns in games:
            for conn in conns:
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(conn.close(), timeout=2)
                if conn.websocket is not None:
                    with contextlib.suppress(Exception):
                        await asyncio.wait_for(conn.websocket.close(code=1012), timeout=2)

    # -- diagnostics -----------------------------------------------------
    def stats(self) -> dict[str, Any]:
        """Broadcast/queue telemetry for /api/v1/health/metrics."""
        games: dict[str, dict[str, Any]] = {}
        all_delivery: list[float] = []
        for game_id, conns in self._connections_by_game.items():
            pending = sum(c.queue.qsize() for c in conns)
            for conn in conns:
                all_delivery.extend(conn.delivery_ms)
            games[str(game_id)] = {
                "connections": len(conns),
                "pending_frames": pending,
                "max_pending_frames": max((c.queue.qsize() for c in conns), default=0),
                "dropped_frames": sum(c.dropped_total for c in conns),
                "sent_frames": sum(c._sent for c in conns),
                "delivery_ms": {
                    "p50": _pct(all_delivery, 0.5),
                    "p95": _pct(all_delivery, 0.95),
                    "p99": _pct(all_delivery, 0.99),
                    "max": round(
                        max((c.delivery_max_ms for c in conns), default=0.0), 2
                    ),
                },
            }
        return {
            "connections_total": sum(g["connections"] for g in games.values()),
            "pending_frames_total": sum(g["pending_frames"] for g in games.values()),
            "dropped_frames_total": sum(g["dropped_frames"] for g in games.values()),
            # One summary across every socket, so a single slow client is visible in
            # the fleet number instead of hidden behind an average.
            "delivery_ms": {
                "p50": _pct(all_delivery, 0.5),
                "p95": _pct(all_delivery, 0.95),
                "p99": _pct(all_delivery, 0.99),
                "max": round(
                    max(
                        (c.delivery_max_ms for conns in self._connections_by_game.values() for c in conns),
                        default=0.0,
                    ),
                    2,
                ),
                "samples": len(all_delivery),
            },
            "games": games,
        }


ws_hub = RealtimeGameHub()
