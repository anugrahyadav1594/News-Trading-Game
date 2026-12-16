import json
import uuid
from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect
from sqlalchemy import select

from app.core.redis_bus import redis_bus
from app.core.security import decode_access_token
from app.db.session import get_session_factory
from app.models.game import Game, GameParticipant
from app.modules.auth.service import get_user_by_id
from app.modules.realtime.hub import ClientConnection, ws_hub
from app.modules.tournament.service import compute_clock_state

ws_router = APIRouter()


@ws_router.websocket("/ws/v1/games/{game_id}")
async def websocket_game_stream(
    websocket: WebSocket,
    game_id: uuid.UUID,
    token: str = Query(...),
    last_seq: int = Query(default=0),
) -> None:
    try:
        claims = decode_access_token(token)
        user_id = uuid.UUID(claims["sub"])
    except Exception:
        await websocket.close(code=4401)
        return

    factory = get_session_factory()
    async with factory() as session:
        try:
            user = await get_user_by_id(session, user_id)
        except Exception:
            await websocket.close(code=4401)
            return

        game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one_or_none()
        if game is None:
            await websocket.close(code=4404)
            return

        gp = (
            await session.execute(
                select(GameParticipant).where(
                    GameParticipant.game_id == game_id,
                    GameParticipant.user_id == user.id,
                )
            )
        ).scalar_one_or_none()
        if user.role == "PLAYER" and (gp is None or not gp.allocation_initialized or gp.is_disqualified):
            await websocket.close(code=4403)
            return
        clock = compute_clock_state(game)
        cur_seq = await redis_bus.current_game_seq(game_id)

    if not ws_hub._relay_ready:
        await websocket.close(code=1013)
        return
    await websocket.accept()
    conn = ClientConnection(
        websocket=websocket,
        user_id=user.id,
        role=user.role,
        game_participant_id=gp.id if gp else None,
    )
    if not await ws_hub.register(game_id, conn, require_relay=True):
        await websocket.close(code=1013)
        return
    # Every frame (welcome included) goes through the connection's own ordered
    # queue, drained by a dedicated writer task. The engine only ever enqueues, so
    # one slow browser cannot delay the simulation or the other participants.
    conn.start_writer()

    # Send immediate welcome & clock synchronization envelope
    conn.offer(
        json.dumps(
            {
                "seq": cur_seq,
                "channel": "public:clock",
                "event": "WS_CONNECTED",
                "game_id": str(game_id),
                "server_ts": clock.server_ts.isoformat(),
                "game_elapsed_ms": clock.trading_elapsed_ms,
                "phase": game.status,
                "payload": {
                    "resync_recommended": (last_seq > 0 and last_seq < cur_seq),
                    "clock": clock.model_dump(mode="json"),
                },
            }
        )
    )

    try:
        while True:
            msg_text = await websocket.receive_text()
            try:
                data = json.loads(msg_text)
            except json.JSONDecodeError:
                continue
            if data.get("action") == "PING":
                conn.offer(json.dumps({"event": "PONG", "ts": data.get("ts")}))
    except WebSocketDisconnect:
        pass
    finally:
        await ws_hub.unregister(game_id, conn)
        await conn.close()
