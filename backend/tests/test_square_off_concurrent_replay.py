"""Real connections racing the same position must not execute twice."""
import asyncio

import pytest
from sqlalchemy import select

from app.db.session import get_session_factory
from app.models.order import Order, OrderExecution
from app.modules.matching.square_off import square_off_position
from tests.test_square_off import _make_game, _publish_quotes


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [2, 25, 50, 100])
async def test_parallel_duplicate_square_off_has_one_execution(db_session, count):
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=1)
        await _publish_quotes(db_session, game)
        game_id, seat_id = game.id, seats[0].id
    factory = get_session_factory()

    async def close():
        async with factory() as session:
            async with session.begin():
                return await square_off_position(
                    session, game_id=game_id, participant_id=seat_id,
                    symbol="RELIANCE", position_side="LONG",
                )

    results = await asyncio.wait_for(asyncio.gather(*(close() for _ in range(count))), timeout=60)
    first = results[0]
    assert len({result.order.id for result in results}) == 1
    assert sum(not result.idempotent_replay for result in results) == 1
    async with factory() as session:
        orders = (await session.execute(select(Order).where(
            Order.game_participant_id == seat_id, Order.remark == "SQUARE OFF"
        ))).scalars().all()
        executions = (await session.execute(select(OrderExecution).where(
            OrderExecution.order_id == first.order.id
        ))).scalars().all()
        assert len(orders) == 1
        assert len(executions) == 1
        assert sum(e.quantity for e in executions) == first.requested_quantity
