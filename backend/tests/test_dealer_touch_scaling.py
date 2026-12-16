import asyncio, time, uuid
from decimal import Decimal
import pytest
from sqlalchemy import select
from tests.test_csv_tape_is_price_source import _csv_only_game
from app.db.session import get_session_factory
from app.models.market import MarketReferencePrice
from app.models.stock import Stock
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import place_order
from app.workers.runtime import BackgroundEngineLoops

@pytest.mark.asyncio
async def test_dealer_bid_ask_for_each_intent_and_reference_unchanged(db_session):
    async with db_session.begin():
        game, _, seat, _ = await _csv_only_game(db_session, 'price'+uuid.uuid4().hex[:6])
        gid, pid = game.id, seat.id
    engine = BackgroundEngineLoops()
    async def skip(*args, **kwargs): pass
    engine._broadcast = skip
    for intent in ('BUY_LONG','SELL_LONG','SHORT_SELL','BUY_TO_COVER'):
        await engine._tick_game(get_session_factory(), game, {}, lambda name, old: time.monotonic())
        async with get_session_factory()() as session:
            async with session.begin():
                st = (await session.execute(select(Stock).where(Stock.game_id == gid, Stock.symbol == 'RELIANCE'))).scalar_one()
                ref = (await session.execute(select(MarketReferencePrice).where(MarketReferencePrice.game_id == gid, MarketReferencePrice.stock_id == st.id))).scalar_one()
                mark = ref.replay_price
                expected = ref.best_ask if intent in ('BUY_LONG','BUY_TO_COVER') else ref.best_bid
                response, _, _ = await place_order(session, game_id=gid, game_participant_id=pid,
                    req=PlaceOrderRequest(symbol=st.symbol, intent=intent, price_type='MARKET', quantity=1,
                                          client_order_id='price-'+intent))
                assert response.filled_quantity == 1
                assert Decimal(response.avg_fill_price) == expected
                assert ref.replay_price == mark and ref.official_mtm_price == mark

@pytest.mark.asyncio
async def test_relay_public_private_and_admin_isolation(test_app):
    from app.modules.realtime.hub import RealtimeGameHub, ClientConnection
    h1, h2 = RealtimeGameHub(), RealtimeGameHub()
    game, pid, other = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    await h1.start_relay(); await h2.start_relay()
    a = ClientConnection(websocket=None, user_id=uuid.uuid4(), role='PLAYER', game_participant_id=pid)
    b = ClientConnection(websocket=None, user_id=uuid.uuid4(), role='PLAYER', game_participant_id=other)
    await h2.register(game, a); await h2.register(game, b)
    try:
        await h1.send_private_to_participant(game_id=game, game_participant_id=pid, event='PRIVATE', phase='MAIN_TRADING', game_elapsed_ms=0, payload={})
        assert 'PRIVATE' in await asyncio.wait_for(a.queue.get(), 2)
        assert b.queue.empty()
        await h1.broadcast_public(game_id=game, channel='public:market', event='PUBLIC', phase='MAIN_TRADING', game_elapsed_ms=0, payload={})
        assert 'PUBLIC' in await asyncio.wait_for(a.queue.get(), 2)
        assert 'PUBLIC' in await asyncio.wait_for(b.queue.get(), 2)
    finally:
        await h1.stop_relay(); await h2.stop_relay()

@pytest.mark.asyncio
@pytest.mark.parametrize('intent,side', [('BUY_LONG','BUY'),('SELL_LONG','SELL'),('SHORT_SELL','SELL'),('BUY_TO_COVER','BUY')])
@pytest.mark.parametrize('allowed', [False, True])
async def test_dealer_limits_execute_at_replay_close(db_session, intent, side, allowed):
    from datetime import datetime, timezone
    from decimal import ROUND_CEILING, ROUND_FLOOR
    from app.modules.matching.replay_snapshot import load_committed_replay_snapshot
    from app.modules.pricing.execution_quote import publish_execution_quote
    async with db_session.begin():
        game, _, seat, _ = await _csv_only_game(db_session, 'limit'+uuid.uuid4().hex[:6])
        gid, pid = game.id, seat.id
    engine = BackgroundEngineLoops()
    async def skip(*args, **kwargs): pass
    engine._broadcast = skip
    await engine._tick_game(get_session_factory(), game, {}, lambda name, old: time.monotonic())
    async with get_session_factory()() as session:
        async with session.begin():
            st = (await session.execute(select(Stock).where(Stock.game_id == gid, Stock.symbol == 'RELIANCE'))).scalar_one()
            ref = (await session.execute(select(MarketReferencePrice).where(MarketReferencePrice.game_id == gid, MarketReferencePrice.stock_id == st.id))).scalar_one()
            tape = load_committed_replay_snapshot(ref=ref, game=game, stock=st)
            tick = Decimal(st.tick_size); mark = Decimal(tape.market_price)
            hi = (mark/tick).to_integral_value(rounding=ROUND_CEILING)*tick
            lo = (mark/tick).to_integral_value(rounding=ROUND_FLOOR)*tick
            ref.best_bid = lo - tick*3; ref.best_ask = hi + tick*3
            publish_execution_quote(ref=ref, stock=st, game=game, snapshot=tape, now=datetime.now(timezone.utc))
            await session.flush()
            if intent == 'BUY_TO_COVER':
                opened, _, _ = await place_order(session, game_id=gid, game_participant_id=pid,
                    req=PlaceOrderRequest(symbol=st.symbol, intent='SHORT_SELL', price_type='MARKET',
                                          quantity=1, client_order_id='open-short'))
                assert opened.filled_quantity == 1
            limit = (hi if allowed else lo - tick) if side == 'BUY' else (lo if allowed else hi + tick)
            expected = mark
            response, _, _ = await place_order(session, game_id=gid, game_participant_id=pid,
                req=PlaceOrderRequest(symbol=st.symbol, intent=intent,
                                      price_type='LIMIT', quantity=1, limit_price=limit, client_order_id='limit-case'))
            assert response.filled_quantity == (1 if allowed else 0)
            if allowed:
                assert Decimal(response.avg_fill_price) == expected
                assert (expected <= limit if side == 'BUY' else expected >= limit)


@pytest.mark.asyncio
@pytest.mark.parametrize('side', ['BUY', 'SELL'])
async def test_resting_limits_fill_at_first_replay_touch_even_if_quote_is_outside_limit(db_session, side):
    from dataclasses import replace
    from datetime import datetime, timezone
    from decimal import ROUND_CEILING, ROUND_FLOOR
    from app.models.order import OrderExecution
    from app.modules.matching.replay_snapshot import load_committed_replay_snapshot, publish_replay_snapshot
    from app.modules.pricing.execution_quote import publish_execution_quote
    from app.modules.scenarios.exchange import process_scenario_open_orders

    async with db_session.begin():
        game, _, seat, _ = await _csv_only_game(db_session, 'touch' + uuid.uuid4().hex[:6])
        gid, pid = game.id, seat.id
    engine = BackgroundEngineLoops()
    async def skip(*args, **kwargs): pass
    engine._broadcast = skip
    await engine._tick_game(get_session_factory(), game, {}, lambda name, old: time.monotonic())
    async with get_session_factory()() as session:
        async with session.begin():
            st = (await session.execute(select(Stock).where(Stock.game_id == gid, Stock.symbol == 'RELIANCE'))).scalar_one()
            ref = (await session.execute(select(MarketReferencePrice).where(MarketReferencePrice.game_id == gid, MarketReferencePrice.stock_id == st.id))).scalar_one()
            tape = load_committed_replay_snapshot(ref=ref, game=game, stock=st)
            tick, mark = Decimal(st.tick_size), Decimal(tape.market_price)
            limit = ((mark / tick).to_integral_value(rounding=ROUND_FLOOR) - 2) * tick if side == 'BUY' else ((mark / tick).to_integral_value(rounding=ROUND_CEILING) + 2) * tick
            order, _, _ = await place_order(session, game_id=gid, game_participant_id=pid,
                req=PlaceOrderRequest(symbol=st.symbol, intent='BUY_LONG' if side == 'BUY' else 'SELL_LONG',
                                      price_type='LIMIT', quantity=1, limit_price=limit, client_order_id='first-touch'))
            assert order.filled_quantity == 0
            second, _, _ = await place_order(session, game_id=gid, game_participant_id=pid,
                req=PlaceOrderRequest(symbol=st.symbol, intent='BUY_LONG' if side == 'BUY' else 'SELL_LONG',
                                      price_type='LIMIT', quantity=1, limit_price=limit, client_order_id='second-touch'))
            assert second.filled_quantity == 0
            now = datetime.now(timezone.utc)
            tape = publish_replay_snapshot(ref=ref, game=game, stock=st,
                                           snapshot=replace(tape, market_price=limit, captured_at=now))
            ref.best_bid, ref.best_ask = limit - tick, limit + tick
            tape = publish_execution_quote(ref=ref, stock=st, game=game, snapshot=tape, now=now)
            await session.flush()
            # A touched replay does not authorize a fill with tampered quote provenance.
            ref.best_bid -= tick
            await session.flush()
            assert not await process_scenario_open_orders(session, game=game, stock=st, now=now, execution_snapshot=tape)
            ref.best_bid += tick
            tape = publish_execution_quote(ref=ref, stock=st, game=game, snapshot=tape, now=now)
            await session.flush()
            fills = await process_scenario_open_orders(session, game=game, stock=st, now=now, execution_snapshot=tape)
            assert len(fills) == 2 and all(fill.price == limit for fill in fills)
            assert not await process_scenario_open_orders(session, game=game, stock=st, now=now, execution_snapshot=tape)
            executions = (await session.execute(select(OrderExecution).where(OrderExecution.order_id == order.id))).scalars().all()
            assert len(executions) == 1 and executions[0].price == executions[0].replay_price == limit
            other = (await session.execute(select(OrderExecution).where(OrderExecution.order_id == second.id))).scalars().all()
            assert len(other) == 1 and other[0].price == limit
