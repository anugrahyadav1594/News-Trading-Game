"""Pure execution rules for a price captured from the replay candle.

A single P2P trade has one price on both legs. Exact-limit semantics therefore
permit a direct match only when both legs require the same execution price;
otherwise dealer liquidity may fill each order independently.
"""
from decimal import Decimal


def eligible(*, side: str, price_type: str, limit: Decimal | None, replay_price: Decimal) -> bool:
    if side not in ("BUY", "SELL") or not replay_price.is_finite() or replay_price <= 0:
        return False
    if price_type == "MARKET":
        return True
    if price_type != "LIMIT" or limit is None or not limit.is_finite() or limit <= 0:
        return False
    return replay_price <= limit if side == "BUY" else replay_price >= limit


def execution_price(*, price_type: str, limit: Decimal | None, replay_price: Decimal) -> Decimal:
    if price_type == "MARKET":
        return replay_price
    if price_type == "LIMIT" and limit is not None:
        return limit
    raise ValueError("A LIMIT execution requires a limit price")


def participant_price(first, second, replay_price: Decimal) -> Decimal | None:
    """Return a conserved common P2P price, or refuse an incompatible match."""
    required = []
    for order in (first, second):
        limit = Decimal(order.limit_price) if order.limit_price is not None else None
        if not eligible(side=order.side, price_type=order.price_type, limit=limit, replay_price=replay_price):
            return None
        required.append(execution_price(price_type=order.price_type, limit=limit, replay_price=replay_price))
    return required[0] if required[0] == required[1] else None
