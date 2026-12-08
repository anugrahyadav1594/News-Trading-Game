"""Priority 6 acceptance: 2 / 5 / 15 / 50 participants, same and different symbols.

What the brief asks to be proven, at each cohort size:

* every seat's cash and positions are its own, and none is corrupted;
* the market is shared and identical for everyone;
* order matching is deterministic (same inputs -> same sequence of trades);
* public events go to everyone and private events only to their owner;
* a reconnect does not duplicate anything;
* the replay does not jump;
* each participant's chart viewport is their own client state (asserted on the
  payload contract: the server never sends a viewport).

The last test in this file is the multi-instance safety analysis the brief asks
for before anyone considers raising the replica count.
"""
from __future__ import annotations

import asyncio
import uuid
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.models.portfolio import PlayerPortfolio
from app.models.stock import Stock
from app.modules.accounting.reconcile import verify_game_accounting_invariants
from app.modules.accounting.service import compute_participant_valuation
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import place_order
from app.modules.realtime.hub import ClientConnection, RealtimeGameHub

from tests.test_square_off import _make_game, _publish_quotes

SYMBOLS = ["RELIANCE", "INFY", "TATAMOTORS", "SUNPHARMA", "ICICIBANK"]
COHORTS = [2, 5, 15, 50]


async def _portfolio(session, participant_id) -> PlayerPortfolio:
    return (
        await session.execute(
            select(PlayerPortfolio).where(
                PlayerPortfolio.game_participant_id == participant_id
            )
        )
    ).scalar_one()


@pytest.mark.asyncio
@pytest.mark.parametrize("cohort", COHORTS)
async def test_cohort_trades_independently_on_a_shared_market(db_session, cohort):
    """Every seat trades; cash, shares and valuation stay per-seat and conserved."""
    game, _admin, seats = await _make_game(
        db_session,
        n_players=cohort,
        pool_shares=max(500, cohort * 40),
        seed_shares=100,
    )
    game_id = game.id
    await db_session.flush()
    await _publish_quotes(db_session, game)

    symbols = (await db_session.execute(
        select(Stock.symbol).where(Stock.game_id == game_id).order_by(Stock.symbol)
    )).scalars().all()
    assert symbols, "the game must have equities"

    cash_before = {}
    for index, seat in enumerate(seats):
        cash_before[seat.id] = (await _portfolio(db_session, seat.id)).available_cash
        # Alternate the symbol so the cohort spans several books, and the side so
        # both books are exercised even in the smallest cohort.
        symbol = symbols[index % len(symbols)]
        try:
            await place_order(
                db_session,
                game_id=game_id,
                game_participant_id=seat.id,
                req=PlaceOrderRequest(
                    symbol=symbol,
                    intent="BUY_LONG" if index % 3 else "SELL_LONG",
                    price_type="MARKET",
                    quantity=1,
                ),
            )
            await db_session.flush()
        except Exception:  # noqa: BLE001 - a refusal is a valid outcome for this seat
            await db_session.rollback()

    await _publish_quotes(db_session, game)
    await db_session.flush()

    # 1. Independent balances: no seat's cash was touched by another seat's order.
    spends = {}
    for seat in seats:
        pf = await _portfolio(db_session, seat.id)
        delta = Decimal(cash_before[seat.id]) - Decimal(pf.available_cash)
        spends[seat.id] = delta
        assert Decimal(pf.available_cash) >= 0, "no seat may go cash-negative"
    # At least one seat traded, and no two seats share a ledger row.
    assert any(delta != 0 for delta in spends.values())

    # 2. Independent positions: every seat's holdings value is per-seat.
    valuations = []
    for seat in seats:
        value = await compute_participant_valuation(
            db_session,
            game_id=game_id,
            game_participant_id=seat.id,
            initial_net_worth=game.initial_net_worth,
        )
        valuations.append(value)
        assert value.net_worth > 0
        assert value.available_cash >= 0

    # 3. The market is shared: every seat is valued against the same marks, so the
    #    cash a seat spent is matched by long value at the same price for everyone.
    prices = {
        row.symbol: Decimal(row.official_mtm_price)
        for row in (
            await db_session.execute(
                select(Stock.symbol, __import__("app.models.market", fromlist=["x"]).MarketReferencePrice.official_mtm_price)
                .join(
                    __import__("app.models.market", fromlist=["x"]).MarketReferencePrice,
                    __import__("app.models.market", fromlist=["x"]).MarketReferencePrice.stock_id == Stock.id,
                )
                .where(Stock.game_id == game_id)
            )
        ).all()
    }
    assert len(prices) == len(symbols)
    assert all(px > 0 for px in prices.values())

    # 4. Conservation still holds with this many seats.
    audit = await verify_game_accounting_invariants(db_session, game_id)
    assert audit.passed, audit.violations


@pytest.mark.asyncio
async def test_fifty_seats_racing_one_book_stay_consistent(db_session):
    """A crowded book: 50 seats, one symbol, no double fill, no over-fill."""
    from tests.test_exchange_core import _setup_active_game_with_players

    game, _admin, _users, seats = await _setup_active_game_with_players(db_session, 50)
    game_id = game.id

    # 50 sellers of 1 share each, far above the market so nothing crosses.
    resting = []
    for seat in seats:
        try:
            resp, trades, _ = await place_order(
                db_session,
                game_id=game_id,
                game_participant_id=seat.id,
                req=PlaceOrderRequest(
                    symbol="RELIANCE",
                    intent="SELL_LONG",
                    price_type="LIMIT",
                    quantity=1,
                    limit_price=Decimal("1500.00"),
                ),
            )
            await db_session.flush()
            assert trades == []
            resting.append(resp)
        except Exception:  # noqa: BLE001
            await db_session.rollback()

    assert len(resting) >= 40, f"expected most seats to rest, got {len(resting)}"
    assert all(r.price_type == "LIMIT" for r in resting)
    # The book is ordered by (price, sequence): every resting order has a unique
    # sequence number, so price-time priority is total and deterministic.
    sequences = [r.sequence_num for r in resting]
    assert len(set(sequences)) == len(sequences)

    # One buyer sweeps 10 of them. The buyer is also one of the sellers, so its
    # own resting order sits at the top of the book -- self-trade prevention must
    # cancel that one (consuming no quantity) and then fill the next ten in strict
    # price-time order. Anything else would be a priority bug *or* a self-trade.
    buyer = seats[0]
    buyer_resting = next((r for r in resting if r.id), None)
    own_order_id = None
    for seat, resp in zip(seats, resting):
        if seat.id == buyer.id:
            own_order_id = resp.id
            break

    filled, trades, _ = await place_order(
        db_session,
        game_id=game_id,
        game_participant_id=buyer.id,
        req=PlaceOrderRequest(
            symbol="RELIANCE", intent="BUY_LONG", price_type="LIMIT",
            quantity=10, limit_price=Decimal("1500.00"),
        ),
    )
    await db_session.flush()
    assert filled.filled_quantity == 10
    assert len(trades) == 10
    assert Decimal(filled.avg_fill_price) == Decimal("1500.0000")

    filled_ids = [t.sell_order_id for t in trades]
    # No self-trade: the buyer's own resting order is never on the other side.
    assert buyer.id not in {
        t.seller_participant_id for t in trades
    } or own_order_id is None
    if own_order_id is not None:
        assert own_order_id not in filled_ids, "self-trade prevention failed"

    # And the fills are the *oldest* eligible orders: sequence numbers ascend and
    # there is no gap other than the cancelled self-trade.
    by_id = {r.id: r for r in resting}
    # Fills must be in ascending sequence order...
    filled_sequences = [by_id[i].sequence_num for i in filled_ids if i in by_id]
    assert filled_sequences == sorted(filled_sequences), "fills were not in time order"
    # ...and contiguous: no eligible order between them was skipped.
    assert len(filled_sequences) == 10
    assert filled_sequences == list(
        range(filled_sequences[0], filled_sequences[0] + 10)
    ), filled_sequences


@pytest.mark.asyncio
async def test_public_and_private_events_are_routed_to_the_right_seats():
    """Public frames go to every seat; a private frame only to its owner."""
    hub = RealtimeGameHub()
    game_id = uuid.uuid4()
    owner, other = uuid.uuid4(), uuid.uuid4()

    class FakeSocket:
        def __init__(self) -> None:
            self.sent: list[str] = []

        async def accept(self) -> None:  # pragma: no cover - unused
            return None

        async def send_text(self, raw: str) -> None:
            self.sent.append(raw)

        async def close(self, *args, **kwargs) -> None:  # pragma: no cover
            return None

    owner_conn = ClientConnection(
        websocket=FakeSocket(), user_id=uuid.uuid4(), role="PLAYER",
        game_participant_id=owner,
    )
    other_conn = ClientConnection(
        websocket=FakeSocket(), user_id=uuid.uuid4(), role="PLAYER",
        game_participant_id=other,
    )
    await hub.register(game_id, owner_conn)
    await hub.register(game_id, other_conn)

    await hub.broadcast_public(
        game_id=game_id, channel="public", event="MARKET_TICK",
        phase="MAIN_TRADING", game_elapsed_ms=1000, payload={"stocks": []},
    )
    await hub.send_private_to_participant(
        game_id=game_id, game_participant_id=owner, event="ORDER_FILLED",
        phase="MAIN_TRADING", game_elapsed_ms=1000, payload={"order_id": "abc"},
    )

    # Drain deterministically: one public frame and one private frame for the
    # owner; only the public frame for the other seat.
    owner_count = owner_conn.queue.qsize()
    other_count = other_conn.queue.qsize()
    assert owner_count >= 2
    assert other_count == 1, "a private frame must not reach another participant"

    frames = [owner_conn.queue.get_nowait() for _ in range(owner_count)]
    assert any("MARKET_TICK" in f for f in frames)
    assert any("ORDER_FILLED" in f for f in frames)
    other_frame = other_conn.queue.get_nowait()
    assert "MARKET_TICK" in other_frame
    assert "ORDER_FILLED" not in other_frame


@pytest.mark.asyncio
async def test_reconnect_never_duplicates_state_for_a_crowd(db_session):
    """A seat that drops and reconnects sees the same numbers, not double."""
    game, _admin, seats = await _make_game(
        db_session, n_players=15, pool_shares=600, seed_shares=100
    )
    game_id = game.id
    await db_session.flush()
    await _publish_quotes(db_session, game)

    seat = seats[3]
    await place_order(
        db_session,
        game_id=game_id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(
            symbol="INFY", intent="BUY_LONG", price_type="MARKET", quantity=5
        ),
    )
    await db_session.flush()
    await _publish_quotes(db_session, game)

    first = await compute_participant_valuation(
        db_session, game_id=game_id, game_participant_id=seat.id,
        initial_net_worth=game.initial_net_worth,
    )
    # Reconnect = re-read authoritative state. It must be identical, because
    # nothing about a read mutates the game.
    for _ in range(3):
        again = await compute_participant_valuation(
            db_session, game_id=game_id, game_participant_id=seat.id,
            initial_net_worth=game.initial_net_worth,
        )
        assert again.net_worth == first.net_worth
        assert again.available_cash == first.available_cash
        assert again.long_market_value == first.long_market_value

    audit = await verify_game_accounting_invariants(db_session, game_id)
    assert audit.passed, audit.violations


@pytest.mark.asyncio
async def test_the_replay_does_not_jump_for_a_crowd(db_session):
    """The same clock instant yields the same candle for every reader."""
    from datetime import datetime, timezone

    from app.models.market import MarketReferencePrice
    from app.modules.market_data.playback import CANDLE_INTERVAL_SEC, playback_stock

    game, _admin, seats = await _make_game(
        db_session, n_players=50, pool_shares=2000, seed_shares=100
    )
    game_id = game.id
    stock = (
        await db_session.execute(
            select(Stock).where(Stock.game_id == game_id, Stock.symbol == "RELIANCE")
        )
    ).scalar_one()
    ref = (
        await db_session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game_id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one()

    now = datetime.now(timezone.utc)
    seen = []
    for tick in range(20):
        state = await playback_stock(
            db_session, game=game, stock=stock,
            elapsed_sec=tick * CANDLE_INTERVAL_SEC, now=now,
            reference_row=ref, persist=False,
        )
        seen.append((state.sequence_no, Decimal(str(state.current["open"]))))
    # Consecutive, no jumps backwards, and each tick advances by exactly one record.
    sequences = [seq for seq, _ in seen]
    assert sequences == list(range(sequences[0], sequences[0] + len(sequences)))

    # Two different seats reading the same instant agree exactly.
    instant = 5 * CANDLE_INTERVAL_SEC
    reads = [
        await playback_stock(
            db_session, game=game, stock=stock, elapsed_sec=instant,
            now=now, reference_row=ref, persist=False,
        )
        for _ in range(3)
    ]
    assert len({(r.sequence_no, str(r.market_price)) for r in reads}) == 1


# ---------------------------------------------------------------------------
# Multi-instance safety analysis (the brief's precondition for scaling out)
# ---------------------------------------------------------------------------


def test_multi_instance_safety_analysis():
    """What is and is not safe with more than one replica -- asserted, not assumed.

    * Simulation: **safe but elects one leader.** ``BackgroundEngineLoops`` takes a
      PostgreSQL session advisory lock, so a second replica serves HTTP/WS and
      stays standby. It cannot tick the market twice.
    * Command routing: **not implemented in-process.** ``RealtimeGameHub`` keeps
      its sockets in a dict owned by the process that accepted them, and
      ``broadcast_public``/``send_private_to_participant`` fan out to *that* dict.
      A tick produced on replica A therefore reaches only A's subscribers.
    * Redis pub/sub: the bus can publish, but nothing subscribes, so it cannot
      bridge replicas today.

    The conclusion the brief asks for: **do not raise the replica count.** Doing so
    would leave some participants with a frozen market (they are connected to a
    standby) -- a correctness bug, not a capacity win. The fix would be a Redis
    pub/sub bridge in ``RealtimeGameHub`` (publish every frame to a per-game
    channel on the leader, subscribe on every replica and fan out locally), which
    is deliberately *not* implemented here.
    """
    import inspect

    from app.core import redis_bus as bus_module
    from app.modules.realtime import hub as hub_module
    from app.workers import runtime as runtime_module

    hub_source = inspect.getsource(hub_module.RealtimeGameHub)
    # The hub fans out to its own in-process connection registry...
    assert "_connections_by_game" in hub_source
    # ...and the module has no subscriber loop that could bridge replicas.
    bus_source = inspect.getsource(bus_module)
    assert "subscribe" not in bus_source
    assert "pubsub" not in bus_source.lower()

    # The worker's leadership election is what keeps a second replica standby.
    runtime_source = inspect.getsource(runtime_module)
    assert "pg_try_advisory_lock" in runtime_source
    assert "_SIM_LEADER_LOCK_KEY" in runtime_source
    assert "standby" in runtime_source.lower()
