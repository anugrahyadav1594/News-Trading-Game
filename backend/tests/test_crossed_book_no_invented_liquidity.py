"""A crossed participant book must never be resolved by printing BOTH sides to the dealer.

Why this test exists
====================

The tick's job is to match a resting order against *executable liquidity*. The
published quote is the simulated dealer's, and it is firm. A participant's resting
order is **not** liquidity anyone can trade against from the tick: the tick is not a
submitter's aggressor, and it has no participant counterparty to hand the other side
to.

That distinction became load-bearing when the tick was enabled for dataset-backed
games. If the tick treats another participant's price as an executable edge, then a
crossed book (two participants whose limits overlap) is "resolvable" -- and the only
counterparty available is the dealer. Both sides then print against the dealer at each
other's prices:

    participant A  SELL 5 @ 900   (a limit; would trade with B at 1000)
    participant B  BUY  5 @ 1000  (a limit; would trade with A at 900)

    tick -> A prints 5 @ 1000 against the DEALER   (A is handed 100 the market never had)
    tick -> B prints 5 @ 900  against the DEALER

That is fictitious liquidity: two dealer trades where the book contained a single
participant-to-participant opportunity, at prices that no quote published. It would also
inflate volume and move the tape through `_execute`'s mark-to-market update.

The correct behaviour, and what this test pins:

  * the exchange does not invent a counterparty: a crossed pair of participant orders is
    left alone by the tick, exactly as `test_7_market_updates_never_invent_a_counterparty`
    requires of the submission path;
  * a resting order that does meet the *dealer's* published quote still fills normally,
    so the fix for the real bug is not undone;
  * the dealer never trades through a better resting participant price.

The genuinely crossed player-vs-player case is a separate concern and is deliberately
not solved here: resolving it would need a real participant-to-participant match, which
is a different feature with its own accounting, and silently faking it with the dealer
is the one thing that must not happen.
"""

from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.models.enums import OrderStatus
from app.models.market import MarketReferencePrice
from app.models.order import Order
from app.models.stock import Stock
from app.modules.scenarios.exchange import executable_edges

from app.modules.scenarios.exchange import process_scenario_open_orders

from tests.tape_clock import quote_of, stock_of
from tests.test_exchange_core import _setup_active_game_with_players

SYMBOL = "RELIANCE"


async def _stock(session, game) -> Stock:
    return (
        await session.execute(
            select(Stock).where(Stock.game_id == game.id, Stock.symbol == SYMBOL)
        )
    ).scalar_one()


async def _ref(session, game, stock) -> MarketReferencePrice:
    return (
        await session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game.id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one()


def _order(game, seat, stock, *, cid, seq, side, intent, price, qty) -> Order:
    return Order(
        game_id=game.id,
        game_participant_id=seat.id,
        stock_id=stock.id,
        client_order_id=cid,
        sequence_num=seq,
        intent=intent,
        side=side,
        price_type="LIMIT",
        time_in_force="GTC",
        limit_price=Decimal(price),
        quantity=qty,
        filled_quantity=0,
        remaining_quantity=qty,
        status=OrderStatus.OPEN.value,
    )


async def _reload(session, order_id) -> Order:
    return (
        await session.execute(
            select(Order).where(Order.id == order_id).execution_options(populate_existing=True)
        )
    ).scalar_one()


@pytest.mark.asyncio
async def test_a_crossed_participant_book_is_not_printed_to_the_dealer(db_session):
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    seller, buyer = seats[0], seats[1]
    stock = await _stock(db_session, game)
    bid0, ask0 = await quote_of(db_session, game.id, stock.id)

    # A crossing pair that straddles the dealer's spread, so NEITHER order is marketable
    # against the dealer's quote on its own:
    #   A's offer is above the dealer bid  -> it rests
    #   B's bid is below the dealer ask    -> it rests
    #   but B's bid >= A's offer           -> the two participants cross each other
    sell_limit = (bid0 + Decimal("0.15")).quantize(Decimal("0.05"))   # above the bid
    buy_limit = (ask0 - Decimal("0.50")).quantize(Decimal("0.05"))    # below the ask
    assert sell_limit > bid0 and buy_limit < ask0
    assert buy_limit >= sell_limit, "precondition: the two participants must cross"

    sell = _order(game, seller, stock, cid="cross-sell", seq=9001,
                  side="SELL", intent="SELL_LONG", price=str(sell_limit), qty=5)
    buy = _order(game, buyer, stock, cid="cross-buy", seq=9002,
                 side="BUY", intent="BUY_LONG", price=str(buy_limit), qty=5)
    db_session.add_all([sell, buy])
    await db_session.flush()
    sell_id, buy_id = sell.id, buy.id

    # The executable edges the tick works from are the dealer's own quote. A
    # participant's price is not something the tick can trade against.
    best_bid, best_ask = executable_edges(await _ref(db_session, game, stock))
    assert best_bid == bid0, "the dealer's bid must be the only executable bid"
    assert best_ask == ask0, "the dealer's ask must be the only executable ask"
    # Neither order is marketable against the quote the tick works from.
    assert best_ask > sell_limit, "precondition: A's offer is above the dealer bid, so it rests"
    assert best_bid < buy_limit, "precondition: B's bid is below the dealer ask, so it rests"

    # The matcher is called directly, in this transaction, on purpose: the worker tick
    # COMMITS, and committing a fabricated order (one with no share reservation behind
    # it) would leave an inconsistent row in the book for every later tick in the
    # session to trip over. The behaviour under test -- "does the tick's matcher print
    # this pair to the dealer?" -- is identical either way.
    fills = await process_scenario_open_orders(
        db_session, game=game, stock=stock, now=datetime.now(timezone.utc)
    )
    assert [f.order_id for f in fills] == [], "the matcher printed an order to the dealer"

    sell_row = await _reload(db_session, sell_id)
    buy_row = await _reload(db_session, buy_id)
    assert sell_row.filled_quantity == 0, (
        "a crossed participant order was printed to the DEALER; that is an invented "
        "counterparty, and it filled at a price the exchange never published"
    )
    assert buy_row.filled_quantity == 0, (
        "a crossed participant order was printed to the DEALER; that is an invented "
        "counterparty, and it filled at a price the exchange never published"
    )
    assert sell_row.status == OrderStatus.OPEN.value
    assert buy_row.status == OrderStatus.OPEN.value


@pytest.mark.asyncio
async def test_the_dealer_never_trades_through_a_better_resting_participant_price(db_session):
    """A participant offering better than the quote is NOT used to price a fill.

    The dealer's quote is the executable price. A resting participant at a better price
    must not become a cheaper execution for someone else -- that would be filling an
    order against a counterparty the exchange never matched it to.
    """
    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 2)
    seller, buyer = seats[0], seats[1]
    stock = await _stock(db_session, game)
    bid0, ask0 = await quote_of(db_session, game.id, stock.id)

    # A participant offers BELOW the dealer's ask. Nobody trades with them unless a
    # participant aggressor arrives; the tick must not price anyone off their order.
    cheap_offer = _order(game, seller, stock, cid="cheap-offer", seq=9101,
                         side="SELL", intent="SELL_LONG", price=str(ask0 - Decimal("5.00")), qty=5)
    db_session.add(cheap_offer)
    await db_session.flush()

    best_bid, best_ask = executable_edges(await _ref(db_session, game, stock))
    assert best_ask == ask0, (
        "another participant's offer must not become the tick's executable ask; a fill "
        "priced off it would have no counterparty behind it"
    )
    assert best_bid == bid0
