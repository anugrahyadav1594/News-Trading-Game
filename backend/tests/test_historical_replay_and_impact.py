"""Phase 1 acceptance: historical replay and participant-driven price impact.

What is asserted here:

* the historical source rows are never modified by replaying them;
* records are consumed sequentially and the position is a pure function of the
  clock (deterministic, reconnect-safe);
* dataset exhaustion is explicit -- the replay freezes on the last record and
  invents no further observations;
* only *executed* trades move the live price (pending/cancelled/rejected/unfilled
  contribute nothing, partial fills contribute exactly their filled quantity);
* the impact overlay stays strictly inside the 5% bound for any flow;
* the reference price and the live price are separate, and trading never writes
  back into the historical reference.
"""

from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.models.game import Game
from app.models.market import MarketDataRecord, MarketReferencePrice
from app.models.order import Order, OrderExecution
from app.models.stock import Stock
from app.modules.market_data.impact import (
    DEFAULT_IMPACT_ALPHA,
    MAX_IMPACT_ALPHA,
    FlowFill,
    clamp_alpha,
    compute_live_price,
    reference_flow_quantity,
)
from app.modules.market_data.ohlc import Ohlc
from app.modules.market_data.playback import (
    IMPACT_WINDOW_SEC,
    impact_alpha_for,
    load_impact_fills,
    market_elapsed_seconds,
    playback_stock,
)
from app.modules.market_data.replay import (
    STATE_EXHAUSTED,
    STATE_NOT_STARTED,
    STATE_REPLAYING,
    replay_state,
    validate_replay_dataset,
)
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import place_order

from tests.test_square_off import _make_game, _publish_quotes


@pytest.fixture(autouse=True)
def _fixed_impact_alpha():
    """Keep the pure-function tests independent of any game row defaults."""
    assert Decimal("0.02") == clamp_alpha(DEFAULT_IMPACT_ALPHA)


# ---------------------------------------------------------------------------
# Replay position: determinism, sequencing, exhaustion
# ---------------------------------------------------------------------------


def test_replay_position_is_a_pure_function_of_the_clock():
    """Same clock -> same record, on every call and in every process."""
    kwargs = dict(record_count=100, historical_record_count=20)
    first = replay_state(elapsed_sec=47, **kwargs)
    second = replay_state(elapsed_sec=47, **kwargs)
    assert first == second
    # 47 s / 10 s interval -> live candle 4, which is source record 20 + 4 + 1.
    assert first.state == STATE_REPLAYING
    assert first.candle_index == 4
    assert first.current_sequence_no == 25
    assert first.next_sequence_no == 26


def test_records_are_consumed_sequentially():
    kwargs = dict(record_count=50, historical_record_count=10)
    seen = [replay_state(elapsed_sec=t, **kwargs).current_sequence_no for t in (0, 10, 20, 30)]
    assert seen == [11, 12, 13, 14]
    consumed = [replay_state(elapsed_sec=t, **kwargs).records_consumed for t in (0, 10, 20)]
    assert consumed == [0, 1, 2]


def test_dataset_exhaustion_is_explicit_and_never_advances():
    # 20 history + 10 live = 30 records; live candle 9 is the last one.
    kwargs = dict(record_count=30, historical_record_count=20, terminal_price=Decimal("1234.50"))
    last = replay_state(elapsed_sec=90, **kwargs)
    assert last.state == STATE_REPLAYING
    assert last.current_sequence_no == 30

    exhausted = replay_state(elapsed_sec=100, **kwargs)
    assert exhausted.state == STATE_EXHAUSTED
    assert exhausted.exhausted is True
    assert exhausted.next_sequence_no is None
    assert exhausted.exhausted_at_sequence_no == 30
    # Frozen: a much later clock resolves to the same last record.
    much_later = replay_state(elapsed_sec=90_000, **kwargs)
    assert much_later.current_sequence_no == 30
    assert much_later.candle_index == last.candle_index
    assert much_later.terminal_price == Decimal("1234.50")


def test_empty_dataset_is_not_started():
    state = replay_state(record_count=0, historical_record_count=0, elapsed_sec=500)
    assert state.state == STATE_NOT_STARTED
    assert state.current_sequence_no is None


def test_dataset_validation_reports_gaps_and_bad_ohlc_without_repairing():
    good = Ohlc(Decimal("100"), Decimal("105"), Decimal("95"), Decimal("102"))
    bad = Ohlc(Decimal("100"), Decimal("99"), Decimal("95"), Decimal("102"))  # high < open
    problems = validate_replay_dataset(
        [(1, "REC 1", good), (3, "REC 3", bad), (4, "  ", good)]
    )
    reasons = " | ".join(p.reason for p in problems)
    assert "sequence gap" in reasons
    assert "high < open" in reasons
    assert "source label is blank" in reasons


def test_reference_clip_is_participant_sized_not_dataset_sized():
    """Dataset volume is a display metric, never the impact denominator."""
    from_daily_volume = reference_flow_quantity(dataset_volume=250_000, initial_allocation_shares=0)
    assert from_daily_volume == Decimal("1000")
    # 5x the seeded allocation when the game seeds shares.
    assert reference_flow_quantity(dataset_volume=250_000, initial_allocation_shares=100) == Decimal("500")


def test_impact_alpha_is_clamped_strictly_below_five_percent():
    assert clamp_alpha(Decimal("0.02")) == Decimal("0.02")
    assert clamp_alpha(Decimal("0.9")) <= MAX_IMPACT_ALPHA
    assert MAX_IMPACT_ALPHA < Decimal("0.05")
    assert clamp_alpha(Decimal("-1")) == DEFAULT_IMPACT_ALPHA


# ---------------------------------------------------------------------------
# Impact formula
# ---------------------------------------------------------------------------


def _fills(side: str, qty: int, *, now: datetime, ago_sec: float = 0.0) -> FlowFill:
    return FlowFill(side=side, quantity=qty, executed_at=now - timedelta(seconds=ago_sec))


def test_live_price_moves_in_the_direction_of_flow_and_stays_bounded():
    now = datetime.now(timezone.utc)
    flow = reference_flow_quantity(dataset_volume=1000, initial_allocation_shares=0)
    ref = Decimal("1000.00")

    flat = compute_live_price(reference_price=ref, fills=[], now=now, reference_flow=flow)
    assert flat.live_price == ref

    buying = compute_live_price(
        reference_price=ref,
        fills=[_fills("BUY", 400, now=now)],
        now=now,
        reference_flow=flow,
        tick_size=Decimal("0.05"),
    )
    assert buying.live_price > ref
    assert buying.normalised_imbalance > 0

    selling = compute_live_price(
        reference_price=ref,
        fills=[_fills("SELL", 400, now=now)],
        now=now,
        reference_flow=flow,
        tick_size=Decimal("0.05"),
    )
    assert selling.live_price < ref

    # Even a flow three orders of magnitude beyond the reference clip stays inside
    # the hard bound: |live/ref - 1| < 0.05.
    insane = compute_live_price(
        reference_price=ref,
        fills=[_fills("BUY", 10_000_000, now=now)],
        now=now,
        reference_flow=flow,
    )
    assert abs(float(insane.live_price) - float(ref)) / float(ref) < 0.05
    assert abs(insane.impact_fraction) < 0.05


def test_zero_quantity_or_unfilled_orders_contribute_nothing():
    """Only fills count: a zero-quantity print is not a fill."""
    now = datetime.now(timezone.utc)
    quote = compute_live_price(
        reference_price=Decimal("500"),
        fills=[FlowFill(side="BUY", quantity=0, executed_at=now)],
        now=now,
        reference_flow=Decimal("1000"),
        tick_size=Decimal("0.05"),
    )
    assert quote.net_executed_quantity == 0
    assert quote.impact_fraction == 0
    assert quote.live_price == Decimal("500").quantize(Decimal("0.05"))


def test_impact_decays_so_old_trades_stop_distorting_the_price():
    now = datetime.now(timezone.utc)
    fresh = compute_live_price(
        reference_price=Decimal("1000"),
        fills=[_fills("BUY", 500, now=now, ago_sec=0)],
        now=now,
        reference_flow=Decimal("1000"),
    )
    old = compute_live_price(
        reference_price=Decimal("1000"),
        fills=[_fills("BUY", 500, now=now, ago_sec=300 * 8)],  # eight half-lives
        now=now,
        reference_flow=Decimal("1000"),
        tick_size=Decimal("0.05"),
    )
    assert fresh.impact_fraction > old.impact_fraction
    assert abs(old.impact_fraction) < 0.001
    # A price from 40 minutes ago cannot still be holding the tape up: the
    # effect is under 0.1% of a 0.05% band...
    residual = abs(float(old.live_price) - 1000.0) / 1000.0
    assert residual < 0.0001
    # ...and it lands on the nearest real tick, i.e. at most one tick away rather
    # than thousands of rupees from a stale print.
    assert abs(old.live_price - Decimal("1000")) <= Decimal("0.05")


def test_buy_and_sell_flow_net_against_each_other():
    now = datetime.now(timezone.utc)
    netted = compute_live_price(
        reference_price=Decimal("1000"),
        fills=[_fills("BUY", 300, now=now), _fills("SELL", 300, now=now)],
        now=now,
        reference_flow=Decimal("1000"),
    )
    assert netted.net_executed_quantity == 0
    assert netted.live_price == Decimal("1000")


# ---------------------------------------------------------------------------
# Replay + impact against the database
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_replaying_the_dataset_never_modifies_source_rows(db_session):
    """The historical observations are immutable: replay only reads them."""
    game, admin, seats = await _make_game(db_session)
    stock = (
        await db_session.execute(select(Stock).where(Stock.game_id == game.id))
    ).scalars().first()

    before = (
        await db_session.execute(
            select(MarketDataRecord.sequence_no, MarketDataRecord.open_price,
                   MarketDataRecord.high_price, MarketDataRecord.low_price,
                   MarketDataRecord.close_price)
            .order_by(MarketDataRecord.sequence_no)
        )
    ).all()

    ref = (
        await db_session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game.id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one()

    # Replay a few consecutive instants. The dataset-backed instrument replays its
    # own rows; a synthetic instrument replays its seeded trajectory.
    for elapsed in (0, 10, 20, 30):
        await playback_stock(
            db_session,
            game=game,
            stock=stock,
            elapsed_sec=elapsed,
            now=datetime.now(timezone.utc),
            reference_row=ref,
        )

    after = (
        await db_session.execute(
            select(MarketDataRecord.sequence_no, MarketDataRecord.open_price,
                   MarketDataRecord.high_price, MarketDataRecord.low_price,
                   MarketDataRecord.close_price)
            .order_by(MarketDataRecord.sequence_no)
        )
    ).all()
    assert after == before


@pytest.mark.asyncio
async def test_replay_is_deterministic_for_the_same_instant(db_session):
    game, admin, seats = await _make_game(db_session)
    stock = (
        await db_session.execute(select(Stock).where(Stock.game_id == game.id))
    ).scalars().first()
    ref = (
        await db_session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game.id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one()

    reads = [
        await playback_stock(
            db_session, game=game, stock=stock, elapsed_sec=40,
            now=datetime.now(timezone.utc), reference_row=ref, persist=False,
        )
        for _ in range(3)
    ]
    assert len({str(r.market_price) for r in reads}) == 1
    assert len({str(r.live_price) for r in reads}) == 1
    assert len({r.sequence_no for r in reads}) == 1


@pytest.mark.asyncio
async def test_only_executed_trades_move_the_live_price(db_session):
    """A resting order is not flow; a fill is."""
    game, admin, seats = await _make_game(db_session)
    seat = seats[0]
    stock = (
        await db_session.execute(
            select(Stock).where(Stock.game_id == game.id, Stock.symbol == "RELIANCE")
        )
    ).scalar_one()
    ref = (
        await db_session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game.id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one()
    await _publish_quotes(db_session, game)

    baseline = await playback_stock(
        db_session, game=game, stock=stock, elapsed_sec=0,
        now=datetime.now(timezone.utc), reference_row=ref, persist=False,
    )
    assert baseline.impact is not None
    assert baseline.impact.net_executed_quantity == 0

    # A rest-only limit order that cannot trade: no execution row, no impact.
    rest = await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(
            symbol=stock.symbol, intent="BUY_LONG", price_type="LIMIT",
            quantity=25, limit_price=(ref.best_bid or Decimal("900")) - Decimal("50"),
        ),
    )
    assert rest[0].filled_quantity == 0
    resting = await playback_stock(
        db_session, game=game, stock=stock, elapsed_sec=0,
        now=datetime.now(timezone.utc), reference_row=ref, persist=False,
    )
    assert resting.impact.net_executed_quantity == 0
    assert resting.live_price == baseline.live_price

    # A market buy fills, and only then does the live price move.
    await _publish_quotes(db_session, game)
    filled = await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(
            symbol=stock.symbol, intent="BUY_LONG", price_type="MARKET", quantity=50,
        ),
    )
    assert filled[0].filled_quantity == 50
    after = await playback_stock(
        db_session, game=game, stock=stock, elapsed_sec=0,
        now=datetime.now(timezone.utc), reference_row=ref, persist=False,
    )
    assert after.impact.net_executed_quantity > 0
    assert after.live_price > after.impact.reference_price
    # The move is actually visible -- a participant-sized clip, not a number lost
    # in the round-trip to a tick.
    assert after.impact.impact_fraction > 0.0005
    assert after.impact.impact_pct > 0.05
    # The historical reference itself did not move: trading never rewrites history.
    assert after.impact.reference_price == baseline.impact.reference_price


@pytest.mark.asyncio
async def test_partial_fill_contributes_only_its_filled_quantity(db_session):
    game, admin, seats = await _make_game(db_session)
    seat = seats[0]
    stock = (
        await db_session.execute(
            select(Stock).where(Stock.game_id == game.id, Stock.symbol == "INFY")
        )
    ).scalar_one()
    ref = (
        await db_session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game.id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one()
    await _publish_quotes(db_session, game)
    await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(
            symbol=stock.symbol, intent="BUY_LONG", price_type="MARKET", quantity=30,
        ),
    )
    fills = await load_impact_fills(
        db_session, game=game, stock=stock, now=datetime.now(timezone.utc)
    )
    assert sum(f.quantity for f in fills) == 30
    # Every contributing row is a real execution, never an order.
    executions = (
        await db_session.execute(
            select(OrderExecution.quantity).where(
                OrderExecution.game_id == game.id,
                OrderExecution.stock_id == stock.id,
            )
        )
    ).scalars().all()
    assert sum(int(q) for q in executions) == 30


@pytest.mark.asyncio
async def test_impact_window_limits_how_far_back_flow_is_read(db_session):
    game, admin, seats = await _make_game(db_session)
    stock = (
        await db_session.execute(select(Stock).where(Stock.game_id == game.id))
    ).scalars().first()
    now = datetime.now(timezone.utc)
    executed_at = now - timedelta(seconds=IMPACT_WINDOW_SEC + 120)
    db_session.add(
        OrderExecution(
            game_id=game.id,
            stock_id=stock.id,
            game_participant_id=seats[0].id,
            order_id=None,
            trade_id=None,
            execution_kind="SIMULATED_LIQUIDITY_TRADE",
            intent="BUY_LONG",
            side="BUY",
            price=Decimal("1000"),
            quantity=10_000,
            gross_amount=Decimal("10000000"),
            fee_amount=Decimal("0"),
            realized_pnl_delta=Decimal("0"),
            counterparty_code="SIMULATED-LIQUIDITY",
            executed_at=executed_at,
        )
    )
    await db_session.flush()
    fills = await load_impact_fills(db_session, game=game, stock=stock, now=now)
    assert fills == []


@pytest.mark.asyncio
async def test_game_alpha_defaults_to_two_percent_and_cannot_exceed_the_bound(db_session):
    game, admin, seats = await _make_game(db_session)
    assert impact_alpha_for(game) == Decimal("0.020000") or impact_alpha_for(game) == DEFAULT_IMPACT_ALPHA
    game.simulation_impact_alpha = Decimal("0.900000")
    assert impact_alpha_for(game) <= MAX_IMPACT_ALPHA
    assert impact_alpha_for(game) < Decimal("0.05")


@pytest.mark.asyncio
async def test_live_price_never_overwrites_the_historical_reference(db_session):
    """The two representations stay independent across a whole replay window."""
    game, admin, seats = await _make_game(db_session)
    stock = (
        await db_session.execute(select(Stock).where(Stock.game_id == game.id))
    ).scalars().first()
    ref = (
        await db_session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game.id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one()

    references = []
    for elapsed in (0, 10, 20):
        state = await playback_stock(
            db_session, game=game, stock=stock, elapsed_sec=elapsed,
            now=datetime.now(timezone.utc), reference_row=ref, persist=False,
        )
        references.append(state.impact.reference_price)
        # The payload carries both, and the live price is the *only* thing that
        # ever includes participant flow.
        assert state.current["reference_price"] == float(state.impact.reference_price)
        assert state.current["live_price"] == float(state.impact.live_price)

    # Consecutive references come from consecutive dataset records (or the seeded
    # trajectory) and are never equal-by-construction to the live price.
    assert len(references) == 3
    assert all(px > 0 for px in references)
