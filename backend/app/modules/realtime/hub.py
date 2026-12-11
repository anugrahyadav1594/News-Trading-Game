import asyncio
import contextlib
import json
import logging
import uuid
from collections import defaultdict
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
        self.queue: asyncio.Queue[str | None] = asyncio.Queue(maxsize=queue_size)
        self.dropped_frames = 0
        #: Cumulative count of frames this client could not accept. ``dropped_frames``
        #: above is the *consecutive* streak used to detect a dead socket; this one
        #: never resets, so telemetry and load tests can report a true drop count.
        self.dropped_total = 0
        self.closed = False
        self._writer: asyncio.Task | None = None
        self._sent = 0

    # -- writer task -----------------------------------------------------
    def start_writer(self) -> None:
        if self._writer is None:
            self._writer = asyncio.create_task(self._drain(), name="mtt-ws-writer")

    async def _drain(self) -> None:
        while True:
            item = await self.queue.get()
            if item is None:
                return
            try:
                await self.websocket.send_text(item)
                self._sent += 1
            except Exception:
                self.closed = True
                return

    def offer(self, raw_message: str) -> bool:
        """Enqueue without blocking. Returns False when the client is too slow."""
        if self.closed:
            return False
        try:
            self.queue.put_nowait(raw_message)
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
        with contextlib.suppress(Exception):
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

    async def register(self, game_id: uuid.UUID, conn: ClientConnection) -> None:
        async with self._lock:
            self._connections_by_game[game_id].add(conn)

    async def unregister(self, game_id: uuid.UUID, conn: ClientConnection) -> None:
        async with self._lock:
            conns = self._connections_by_game.get(game_id)
            if conns and conn in conns:
                conns.remove(conn)

    def active_games_with_clients(self) -> list[uuid.UUID]:
        return [gid for gid, conns in self._connections_by_game.items() if len(conns) > 0]

    def mark_stock_dirty(self, game_id: uuid.UUID, symbol: str) -> None:
        self._dirty_stocks_by_game[game_id].add(symbol)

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

    # -- diagnostics -----------------------------------------------------
    def stats(self) -> dict[str, Any]:
        """Broadcast/queue telemetry for /api/v1/health/metrics."""
        games: dict[str, dict[str, Any]] = {}
        for game_id, conns in self._connections_by_game.items():
            pending = sum(c.queue.qsize() for c in conns)
            games[str(game_id)] = {
                "connections": len(conns),
                "pending_frames": pending,
                "max_pending_frames": max((c.queue.qsize() for c in conns), default=0),
                "dropped_frames": sum(c.dropped_total for c in conns),
                "sent_frames": sum(c._sent for c in conns),
            }
        return {
            "connections_total": sum(g["connections"] for g in games.values()),
            "pending_frames_total": sum(g["pending_frames"] for g in games.values()),
            "dropped_frames_total": sum(g["dropped_frames"] for g in games.values()),
            "games": games,
        }


ws_hub = RealtimeGameHub()
