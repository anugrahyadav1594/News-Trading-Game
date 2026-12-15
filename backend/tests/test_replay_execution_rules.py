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
