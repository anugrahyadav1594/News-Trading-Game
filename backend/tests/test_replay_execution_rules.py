from decimal import Decimal as D
from types import SimpleNamespace

import pytest

from app.modules.matching.replay_pricing import eligible, execution_price, participant_price


@pytest.mark.parametrize("side,limit,replay,expected", [
    ("BUY", "100", "99", True), ("BUY", "100", "101", False),
    ("SELL", "100", "101", True), ("SELL", "100", "99", False),
])
def test_limit_eligibility(side, limit, replay, expected):
    assert eligible(side=side, price_type="LIMIT", limit=D(limit), replay_price=D(replay)) is expected


def test_limit_and_market_execution_prices():
    assert execution_price(price_type="LIMIT", limit=D("100"), replay_price=D("99")) == D("100")
    assert execution_price(price_type="MARKET", limit=None, replay_price=D("99")) == D("99")


def order(side, kind, limit):
    return SimpleNamespace(side=side, price_type=kind, limit_price=D(limit) if limit else None)


def test_p2p_requires_one_price_for_both_legs():
    buy, sell = order("BUY", "LIMIT", "105"), order("SELL", "LIMIT", "95")
    assert participant_price(buy, sell, D("100")) is None
    assert participant_price(order("BUY", "LIMIT", "100"), order("SELL", "LIMIT", "100"), D("100")) == D("100")
    assert participant_price(order("BUY", "MARKET", None), order("SELL", "LIMIT", "100"), D("100")) == D("100")


def test_square_off_uses_unrounded_replay_and_refuses_bad_quotes():
    from app.modules.matching.liquidity import decide_close_liquidity
    kwargs = dict(side="LONG", quantity=3, reference_price=D("100.0123"), tick=D("0.05"))
    healthy = decide_close_liquidity(best_bid=D("100"), best_ask=D("100.05"), **kwargs)
    assert healthy.price == D("100.0123")
    assert healthy.expected_fill_quantity == 3
    stale = decide_close_liquidity(best_bid=D("80"), best_ask=D("81"), **kwargs)
    assert stale.price is None and "STALE_QUOTE" in stale.reasons
    crossed = decide_close_liquidity(best_bid=D("102"), best_ask=D("101"), **kwargs)
    assert crossed.price is None and "CROSSED_BOOK" in crossed.reasons


@pytest.mark.parametrize("side,replay", [("BUY", "0"), ("SELL", "-1"), ("INVALID", "100"), ("BUY", "NaN")])
def test_invalid_execution_context_is_never_eligible(side, replay):
    assert not eligible(side=side, price_type="MARKET", limit=None, replay_price=D(replay))


@pytest.mark.parametrize("side,limit,replay,expected", [
    ("BUY", "100", "99", True), ("BUY", "100", "101", False),
    ("SELL", "100", "101", True), ("SELL", "100", "99", False),
])
def test_scenario_trigger_uses_canonical_replay_rule(side, limit, replay, expected):
    from app.modules.scenarios.exchange import _is_triggered
    assert _is_triggered(side, "LIMIT", D(limit), D(replay)) is expected


@pytest.mark.asyncio
async def test_duplicate_dealer_settlement_is_refused_before_ledger_mutation(db_session, monkeypatch):
    """A second processing attempt of an already-filled order cannot post again."""
    from sqlalchemy import func, select
    from app.models.order import OrderExecution
    from app.modules.matching.schemas import PlaceOrderRequest
    from app.modules.matching.service import place_order
    from app.modules.scenarios import exchange
    from tests.test_csv_tape_is_price_source import _csv_only_game

    original = exchange._execute
    attempts = []

    async def execute_twice(*args, **kwargs):
        first = await original(*args, **kwargs)
        await db_session.flush()
        before = (await db_session.execute(select(func.count()).select_from(OrderExecution))).scalar_one()
        with pytest.raises(exchange.LimitPriceViolationError, match="remaining order quantity"):
            await original(*args, **kwargs)
        await db_session.flush()
        after = (await db_session.execute(select(func.count()).select_from(OrderExecution))).scalar_one()
        assert after == before
        attempts.append(first)
        return first

    monkeypatch.setattr(exchange, "_execute", execute_twice)
    async with db_session.begin():
        game, _, seat, _ = await _csv_only_game(db_session, "no_double_execute")
        response, notices, _ = await place_order(
            db_session, game_id=game.id, game_participant_id=seat.id,
            req=PlaceOrderRequest(symbol="INFY", intent="BUY_LONG", price_type="MARKET", quantity=10),
        )
        assert response.filled_quantity == 10
        assert len(notices) == len(attempts) == 1
