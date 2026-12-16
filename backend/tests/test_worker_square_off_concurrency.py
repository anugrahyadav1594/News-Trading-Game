import asyncio, time, uuid
import pytest
from sqlalchemy import select
from tests.test_csv_tape_is_price_source import _csv_only_game
from app.db.session import get_session_factory
from app.models.order import Order, OrderExecution
from app.modules.matching.square_off import square_off_position
from app.workers.runtime import BackgroundEngineLoops

@pytest.mark.asyncio
@pytest.mark.parametrize("count", [2, 25, 50])
async def test_worker_tick_then_parallel_square_off(db_session, count):
    async with db_session.begin():
        game, _, seat, _ = await _csv_only_game(db_session, 'sim'+uuid.uuid4().hex[:6])
        gid, pid = game.id, seat.id
    engine = BackgroundEngineLoops()
    async def skip_broadcast(*args, **kwargs):
        pass
    engine._broadcast = skip_broadcast
    await engine._tick_game(get_session_factory(), game, {}, lambda name, old: time.monotonic())
    async def close():
        async with get_session_factory()() as session:
            async with session.begin():
                return await square_off_position(session, game_id=gid, participant_id=pid,
                                                 symbol='RELIANCE', position_side='LONG')
    start = time.perf_counter()
    results = await asyncio.wait_for(asyncio.gather(*(close() for _ in range(count))), timeout=30)
    print(f'SQUAREOFF_{count}_CONCURRENT_MS', round((time.perf_counter()-start)*1000, 2))
    assert len({r.order.id for r in results}) == 1
    assert sum(not r.idempotent_replay for r in results) == 1
    async with get_session_factory()() as session:
        executions = (await session.execute(select(OrderExecution).where(OrderExecution.order_id == results[0].order.id))).scalars().all()
        assert executions

@pytest.mark.asyncio
async def test_liquidation_one_worker_tick(db_session):
    from decimal import Decimal
    from app.models.game import Game
    from app.models.shorting import ShortPosition
    from app.models.stock import Stock
    from app.modules.matching.schemas import PlaceOrderRequest
    from app.modules.matching.service import place_order
    async with db_session.begin():
        game, _, seat, _ = await _csv_only_game(db_session, 'liq'+uuid.uuid4().hex[:6])
        gid, pid = game.id, seat.id
    engine = BackgroundEngineLoops()
    async def skip_broadcast(*args, **kwargs):
        pass
    engine._broadcast = skip_broadcast
    tick = lambda: engine._tick_game(get_session_factory(), game, {}, lambda name, old: time.monotonic())
    await tick()
    async with get_session_factory()() as session:
        async with session.begin():
            response, _, _ = await place_order(session, game_id=gid, game_participant_id=pid,
                req=PlaceOrderRequest(symbol='RELIANCE', intent='SHORT_SELL', price_type='MARKET',
                                      quantity=10, client_order_id='liquidation-simulation-open'))
            assert response.filled_quantity == 10
            game_db = await session.get(Game, gid)
            game_db.maintenance_margin_ratio = Decimal('2')
            game_db.critical_margin_ratio = Decimal('1.5')
    await tick()
    async with get_session_factory()() as session:
        stock = (await session.execute(select(Stock).where(Stock.game_id == gid, Stock.symbol == 'RELIANCE'))).scalar_one()
        sp = (await session.execute(select(ShortPosition).where(ShortPosition.game_participant_id == pid, ShortPosition.stock_id == stock.id))).scalar_one()
        orders = (await session.execute(select(Order).where(Order.game_participant_id == pid, Order.is_forced_liquidation == True))).scalars().all()
        print('LIQUIDATION_RESULT', sp.borrowed_shares, sp.pending_cover_shares, [(o.filled_quantity, o.remaining_quantity) for o in orders])
        assert sp.borrowed_shares == 0
        assert len(orders) == 1

@pytest.mark.asyncio
async def test_incomplete_square_off_rolls_back_real_settlement(db_session, monkeypatch):
    from sqlalchemy import func
    from app.core.exceptions import OrderValidationError
    from app.models.portfolio import PlayerStockHolding
    from app.models.ledger import CashLedgerEntry, ShareLedgerEntry
    from app.models.stock import Stock
    from app.modules.matching import square_off
    async with db_session.begin():
        game, _, seat, _ = await _csv_only_game(db_session, 'rollback'+uuid.uuid4().hex[:6])
        gid, pid = game.id, seat.id
    engine = BackgroundEngineLoops()
    async def skip_broadcast(*args, **kwargs): pass
    engine._broadcast = skip_broadcast
    await engine._tick_game(get_session_factory(), game, {}, lambda name, old: time.monotonic())
    async with get_session_factory()() as session:
        async with session.begin():
            stock = (await session.execute(select(Stock).where(Stock.game_id == gid, Stock.symbol == 'RELIANCE'))).scalar_one()
            h = (await session.execute(select(PlayerStockHolding).where(PlayerStockHolding.game_participant_id == pid, PlayerStockHolding.stock_id == stock.id))).scalar_one()
            before_shares = (h.available_shares, h.reserved_shares)
            models = (Order, CashLedgerEntry, ShareLedgerEntry)
            before = [(await session.execute(select(func.count()).select_from(m).where(m.game_participant_id == pid))).scalar_one() for m in models]
            real = square_off.place_order
            async def incomplete(*args, **kwargs):
                response, notices, affected = await real(*args, **kwargs)
                assert response.filled_quantity > 0
                response.remaining_quantity = 1
                return response, notices, affected
            monkeypatch.setattr(square_off, 'place_order', incomplete)
            with pytest.raises(OrderValidationError, match='entire position'):
                await square_off.square_off_position(session, game_id=gid, participant_id=pid,
                                                      symbol='RELIANCE', position_side='LONG')
            await session.refresh(h)
            after = [(await session.execute(select(func.count()).select_from(m).where(m.game_participant_id == pid))).scalar_one() for m in models]
            assert (h.available_shares, h.reserved_shares) == before_shares
            assert after == before
