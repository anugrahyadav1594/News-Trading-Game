"""Cross-process coordination checks; set TEST_REAL_REDIS_URL for Redis."""
import asyncio
import json
import os
import sys
import uuid
import pytest
import redis.asyncio as redis
from app.modules.realtime import hub as hub_module
from app.modules.realtime.hub import ClientConnection, RealtimeGameHub
from app.workers.runtime import BackgroundEngineLoops

@pytest.mark.asyncio
async def test_postgres_leadership_exclusive_and_transfers(test_app):
    first, second = BackgroundEngineLoops(), BackgroundEngineLoops()
    try:
        assert await first._try_acquire_leadership()
        assert not await second._try_acquire_leadership()
        await first._release_leadership()
        assert await second._try_acquire_leadership()
    finally:
        await first._release_leadership()
        await second._release_leadership()

@pytest.mark.asyncio
async def test_election_error_fails_closed(monkeypatch):
    class Connection:
        async def execution_options(self, **kwargs): pass
        async def execute(self, *args, **kwargs): raise RuntimeError('database error')
        async def close(self): pass
    class Engine:
        async def connect(self): return Connection()
    class Factory:
        kw = {'bind': Engine()}
    monkeypatch.setattr('app.workers.runtime.get_session_factory', lambda: Factory())
    loop = BackgroundEngineLoops()
    assert not await loop._try_acquire_leadership()
    assert not loop.metrics.leader

@pytest.mark.asyncio
async def test_separate_process_relay_with_real_redis(monkeypatch):
    url = os.environ.get('TEST_REAL_REDIS_URL')
    if not url:
        pytest.skip('set TEST_REAL_REDIS_URL to an isolated Redis instance')
    client = redis.from_url(url, decode_responses=True)
    from app.core.redis_bus import RedisCoordBus
    bus = RedisCoordBus(); bus._client = client
    monkeypatch.setattr(hub_module, 'redis_bus', bus)
    hub = RealtimeGameHub()
    game, participant = uuid.uuid4(), uuid.uuid4()
    player = ClientConnection(websocket=None, user_id=uuid.uuid4(), role='PLAYER', game_participant_id=participant)
    other = ClientConnection(websocket=None, user_id=uuid.uuid4(), role='PLAYER', game_participant_id=uuid.uuid4())
    admin = ClientConnection(websocket=None, user_id=uuid.uuid4(), role='ADMIN', game_participant_id=None)
    await hub.start_relay()
    for conn in (player, other, admin): await hub.register(game, conn)
    script = '''
import asyncio, os, uuid
from app.core.redis_bus import redis_bus
from app.modules.realtime.hub import RealtimeGameHub
async def main():
    await redis_bus.connect()
    hub = RealtimeGameHub()
    gid, pid = uuid.UUID(os.environ['TEST_GAME']), uuid.UUID(os.environ['TEST_PID'])
    await hub.broadcast_public(game_id=gid, channel='public:market', event='PUBLIC', phase='MAIN_TRADING', game_elapsed_ms=0, payload={})
    await hub.send_private_to_participant(game_id=gid, game_participant_id=pid, event='PRIVATE', phase='MAIN_TRADING', game_elapsed_ms=0, payload={})
    await hub.send_admin_surveillance(game_id=gid, event='ADMIN', phase='MAIN_TRADING', game_elapsed_ms=0, payload={})
    await hub.mark_stock_dirty(gid, 'TEST')
    await redis_bus.close()
asyncio.run(main())
'''
    env = dict(os.environ, REDIS_URL=url, USE_FAKE_REDIS_FALLBACK='false', TEST_GAME=str(game), TEST_PID=str(participant))
    try:
        proc = await asyncio.create_subprocess_exec(sys.executable, '-c', script, env=env, stderr=asyncio.subprocess.PIPE)
        _, err = await asyncio.wait_for(proc.communicate(), 10)
        assert proc.returncode == 0, err.decode()
        async def event(conn): return json.loads(await asyncio.wait_for(conn.queue.get(), 2))['event']
        assert [await event(player), await event(player)] == ['PUBLIC', 'PRIVATE']
        assert await event(other) == 'PUBLIC'
        assert [await event(admin), await event(admin)] == ['PUBLIC', 'ADMIN']
        assert player.queue.empty() and other.queue.empty() and admin.queue.empty()
        for _ in range(100):
            if hub._dirty_stocks_by_game.get(game): break
            await asyncio.sleep(.01)
        assert hub.pop_dirty_stocks(game) == {'TEST'}
    finally:
        await hub.stop_relay()
        await client.aclose()

@pytest.mark.asyncio
async def test_relay_disconnect_closes_sockets_and_resubscribes(monkeypatch):
    url = os.environ.get('TEST_REAL_REDIS_URL')
    if not url:
        pytest.skip('set TEST_REAL_REDIS_URL to an isolated Redis instance')
    from app.core.redis_bus import RedisCoordBus
    client = redis.from_url(url, decode_responses=True)
    bus = RedisCoordBus(); bus._client = client
    monkeypatch.setattr(hub_module, 'redis_bus', bus)
    hub = RealtimeGameHub()
    class Socket:
        def __init__(self): self.closed = False
        async def close(self, code): self.closed = code == 1012
    socket = Socket()
    conn = ClientConnection(websocket=socket, user_id=uuid.uuid4(), role='PLAYER', game_participant_id=uuid.uuid4())
    await hub.start_relay()
    await hub.register(uuid.uuid4(), conn)
    try:
        entries = await client.client_list()
        subscribers = [e for e in entries if int(e.get('sub', 0)) > 0]
        assert len(subscribers) == 1
        await client.client_kill_filter(_id=int(subscribers[0]['id']))
        for _ in range(300):
            if socket.closed and hub._relay_ready: break
            await asyncio.sleep(.01)
        assert socket.closed and hub._relay_ready
        assert hub.active_games_with_clients() == []
    finally:
        await hub.stop_relay()
        await client.aclose()
