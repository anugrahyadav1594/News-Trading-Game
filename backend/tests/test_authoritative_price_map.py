"""The mark an account snapshot uses must be the one the same tick published.

THE DEFECT THIS PINS
--------------------
``_tick_game`` publishes a ``price_map_override`` to ``publish_pending_account_syncs``,
and where an override speaks it **wins** over the price map a valuation would otherwise
read from the database. It was built from the locked ``refs`` rows *before* the
per-instrument loop ran, i.e. before ``playback_stock`` wrote this tick's
``official_mtm_price``. So every account snapshot published for a tick was valued at the
PREVIOUS tick's mark, while the watchlist, the chart readout and the order book were
already showing the new one.

The window is one tick wide, which is exactly why it was easy to miss: the snapshot is
wrong for a moment and then right again. It is also widest on the ticks that matter
most -- the ones where a fill moved the price -- because that is when the mark changes.

These tests drive the real ``compute_participant_valuation`` against a real database and
assert the two properties that make the bug impossible:

  1. a snapshot built with an override values every position at the OVERRIDE's mark --
     proving the override really is authoritative, which is what makes its ordering
     matter at all;
  2. the map the worker hands over is the post-replay mark, not the pre-replay one.

(2) is asserted on the worker's own code path, because the map is assembled inside a
transaction that the valuation never sees.
"""

import ast
import inspect
import textwrap
from decimal import Decimal
from pathlib import Path

import pytest
from sqlalchemy import select

from app.core.decimal_utils import to_dec, ZERO
from app.models.market import MarketReferencePrice
from app.models.stock import Stock
from app.modules.accounting.service import compute_participant_valuation
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import place_order
from tests.test_pnl_accounting_regressions import _pin, _session, _stock

RUNTIME = Path(__file__).resolve().parents[1] / "app" / "workers" / "runtime.py"


@pytest.mark.asyncio
async def test_the_override_mark_values_the_position_not_the_stored_mark(db_session):
    """An override WINS over the committed map, so a stale one is a wrong valuation.

    This is the mechanism, isolated: the stored ``official_mtm_price`` says 100, the
    override says 130, and the position must be valued at 130. Without that property
    the ordering bug in the worker would be harmless; with it, one tick of staleness
    is one tick of wrong money.
    """
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")

        # A real 10-share long, at the pinned mark.
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent="BUY_LONG", price_type="MARKET", quantity=10,
            ),
        )

        ref = (
            await db_session.execute(
                select(MarketReferencePrice).where(
                    MarketReferencePrice.game_id == game.id,
                    MarketReferencePrice.stock_id == stock.id,
                )
            )
        ).scalar_one()

        # The STORED mark is untouched at 100. Only the override moves.
        stored = await compute_participant_valuation(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            initial_net_worth=game.initial_net_worth,
            fee_bps=game.transaction_fee_bps,
        )
        override = await compute_participant_valuation(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            initial_net_worth=game.initial_net_worth,
            fee_bps=game.transaction_fee_bps,
            price_map_override={stock.id: to_dec("130.00")},
        )

        assert to_dec(ref.official_mtm_price) == Decimal("100.00"), "precondition"

        long_stored = next(
            p for p in stored.positions
            if p.symbol == stock.symbol and p.position_side == "LONG" and p.quantity > 0
        )
        long_override = next(
            p for p in override.positions
            if p.symbol == stock.symbol and p.position_side == "LONG" and p.quantity > 0
        )

    assert long_stored.mark_price == Decimal("100.00")
    assert long_override.mark_price == Decimal("130.00"), (
        "the override must win over the committed mark, which is why a STALE override "
        "is a wrong valuation rather than a harmless one"
    )
    assert long_override.market_value == Decimal("1300.00")
    assert long_stored.market_value == Decimal("1000.00")
    # …and the totals follow the rows, so a stale map moves net worth and P&L too.
    assert override.unrealized_long_pnl != stored.unrealized_long_pnl


@pytest.mark.asyncio
async def test_a_short_is_valued_at_the_same_override_mark(db_session):
    """The same rule on the short side: one map, both books, no second mark."""
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")

        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent="SHORT_SELL", price_type="MARKET", quantity=5,
            ),
        )

        valued = await compute_participant_valuation(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            initial_net_worth=game.initial_net_worth,
            fee_bps=game.transaction_fee_bps,
            price_map_override={stock.id: to_dec("120.00")},
        )
        short = next(
            p for p in valued.positions
            if p.symbol == stock.symbol and p.position_side == "SHORT"
        )

    assert short.mark_price == Decimal("120.00")
    # A short loses when the mark rises, measured from the price it was actually sold at
    # -- the executable BID (99.95), not the mark it was quoted against. 5 shares from
    # 99.95 to 120.00 is 100.25 of unrealised loss. Asserting the identity rather than a
    # number keeps this honest if the entry convention ever changes.
    expected = (short.avg_entry_price - Decimal("120.00")) * Decimal(short.quantity)
    assert short.unrealized_pnl == expected
    assert short.unrealized_pnl < ZERO, "a short is underwater when the mark rises"


def test_the_worker_builds_the_price_map_after_the_replay_writes_the_mark():
    """The map must be captured AFTER ``playback_stock``, not before it.

    Asserted on the shape of ``_tick_game`` rather than by running a tick: the map is
    assembled inside a transaction that never leaves it, and the property that matters
    is an ORDERING inside that transaction. The check is deliberately strict -- the
    first write to ``published_prices`` inside the instrument loop must come after the
    ``playback_stock`` call and after the ``official_mtm_price`` assignment.
    """
    source = textwrap.dedent(
        inspect.getsource(
            __import__("app.workers.runtime", fromlist=["runtime"]).BackgroundEngineLoops._tick_game
        )
    )
    tree = ast.parse(source)

    def line_of(predicate) -> int | None:
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and predicate(node):
                return node.lineno
        return None

    playback_line = line_of(
        lambda node: isinstance(node.func, ast.Name) and node.func.id == "playback_stock"
    )
    assert playback_line is not None, "the tick must still call playback_stock"

    # The assignment that makes this tick's mark authoritative.
    mark_write = [
        n.lineno
        for n in ast.walk(tree)
        if isinstance(n, ast.Attribute)
        and n.attr == "official_mtm_price"
        and isinstance(n.ctx, ast.Store)
    ]
    assert mark_write, "the tick writes the official mark"

    # Every write into published_prices, by subscript assignment.
    map_writes = [
        n.lineno
        for n in ast.walk(tree)
        if isinstance(n, ast.Subscript)
        and isinstance(n.ctx, ast.Store)
        and isinstance(n.value, ast.Name)
        and n.value.id == "published_prices"
    ]
    assert map_writes, "the tick builds published_prices"

    earliest_map_write = min(map_writes)
    assert earliest_map_write > playback_line, (
        "published_prices is first written at line "
        f"{earliest_map_write}, BEFORE playback_stock at {playback_line}: the account "
        "snapshot would be valued at the previous tick's mark"
    )
    assert earliest_map_write > min(mark_write), (
        "published_prices must be captured after the tick has written the official mark"
    )


def test_the_premature_map_is_gone():
    """No pre-loop ``{stock_id: ref.official_mtm_price for …}`` comprehension remains.

    That comprehension was the bug in one expression: it read the marks before the loop
    that updates them. Naming it explicitly means a future refactor cannot quietly
    reintroduce it by "simplifying" the loop tail back into the lock section.
    """
    source = RUNTIME.read_text()
    lines = source.splitlines()

    def first(predicate) -> int | None:
        for index, line in enumerate(lines):
            if predicate(line):
                return index
        return None

    # The comprehension over ``refs`` legitimately still exists -- it fills in the
    # instruments the loop skipped. What must never come back is it happening BEFORE
    # the replay. So the assertion is about order, which is the actual defect.
    lock_refs = first(lambda line: 'mark("lock_refs"' in line)
    playback = first(lambda line: "await playback_stock(" in line)
    ref_sweep = first(lambda line: "for stock_id, ref in refs.items()" in line)

    assert lock_refs is not None and playback is not None and ref_sweep is not None
    assert lock_refs < playback < ref_sweep, (
        f"order must be lock_refs({lock_refs}) -> playback_stock({playback}) -> "
        f"refs sweep({ref_sweep}); a sweep before the replay is the stale-mark bug"
    )
    # The map is still handed to the publisher, so the fix did not remove the feature.
    assert "published_prices=published_prices" in source
    assert "published_prices[st.id] = to_dec(ref.official_mtm_price)" in source


# ---------------------------------------------------------------------------
# The other half of the same defect: an override must REFINE the committed map,
# never replace it.
# ---------------------------------------------------------------------------
#
# ``compute_participant_valuation`` used to do ``mark_prices = price_map_override``,
# so the override was all-or-nothing. Anything the caller left out of the dict fell
# through to ``mark_prices.get(stock_id, ZERO)`` and was valued at ZERO, which wrote
# that position's market value, its unrealised P&L, its share of net worth and its
# contribution to used margin as nothing. The same branch also skipped
# ``final_settlement_price``, because that is only read when no override is supplied.
#
# These tests pin the merge, and they are written so that reintroducing the
# replacement makes them fail: they assert on a position the override does NOT
# mention.


async def _any_other_stock(db_session, game, held):
    """A second instrument of the same game, used to build a PARTIAL override."""
    return (
        await db_session.execute(
            select(Stock)
            .where(Stock.game_id == game.id, Stock.id != held.id)
            .order_by(Stock.symbol)
            .limit(1)
        )
    ).scalar_one()


async def _long_position(db_session, *, symbol_quantity: int = 10):
    game, seat = await _session(db_session)
    stock = await _stock(db_session, game)
    await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
    await place_order(
        db_session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(
            symbol=stock.symbol, intent="BUY_LONG", price_type="MARKET",
            quantity=symbol_quantity,
        ),
    )
    return game, seat, stock


@pytest.mark.asyncio
async def test_an_instrument_absent_from_the_override_keeps_its_committed_mark(db_session):
    """A partial override must not value the instruments it omits at zero.

    The override is documented as a refinement of the tick's marks. If it replaced
    the map, this position would be worth 0.00 and the account's net worth would
    collapse by its whole market value on any snapshot whose override happened to be
    built for one instrument.
    """
    async with db_session.begin():
        game, seat, stock = await _long_position(db_session)

        baseline = await compute_participant_valuation(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            initial_net_worth=game.initial_net_worth,
            fee_bps=game.transaction_fee_bps,
        )
        # An override for a DIFFERENT instrument: this one is not in the dict.
        other = await _any_other_stock(db_session, game, stock)
        partial = await compute_participant_valuation(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            initial_net_worth=game.initial_net_worth,
            fee_bps=game.transaction_fee_bps,
            price_map_override={other.id: to_dec("500.00")},
        )

    held = next(
        p for p in partial.positions
        if p.symbol == stock.symbol and p.position_side == "LONG" and p.quantity > 0
    )
    held_baseline = next(
        p for p in baseline.positions
        if p.symbol == stock.symbol and p.position_side == "LONG" and p.quantity > 0
    )

    assert held.mark_price == Decimal("100.00"), (
        f"an omitted instrument was valued at {held.mark_price}: the override "
        "replaced the committed map instead of refining it"
    )
    assert held.market_value == Decimal("1000.00")
    assert held.market_value == held_baseline.market_value
    assert partial.net_worth == baseline.net_worth
    assert partial.unrealized_long_pnl == baseline.unrealized_long_pnl


@pytest.mark.asyncio
async def test_an_empty_override_is_not_a_valuation_of_zero(db_session):
    """``{}`` means "no new marks", not "everything is worthless".

    ``_tick_game`` passes ``published_prices or None``, so an empty map is normally
    filtered out. That is a coincidence of the caller, not a guarantee: a tick that
    published no marks must still value the book from the database.
    """
    async with db_session.begin():
        game, seat, stock = await _long_position(db_session)
        valued = await compute_participant_valuation(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            initial_net_worth=game.initial_net_worth,
            fee_bps=game.transaction_fee_bps,
            price_map_override={},
        )

    held = next(
        p for p in valued.positions
        if p.symbol == stock.symbol and p.position_side == "LONG" and p.quantity > 0
    )
    assert held.mark_price == Decimal("100.00")
    assert held.market_value == Decimal("1000.00")
    assert valued.net_worth > ZERO


@pytest.mark.asyncio
async def test_a_none_mark_in_the_override_does_not_zero_the_position(db_session):
    """A missing mark is not a mark of zero.

    ``to_dec(None)`` and a ``None`` value must not be allowed to blank a holding; the
    committed ``official_mtm_price`` is the correct fallback.
    """
    async with db_session.begin():
        game, seat, stock = await _long_position(db_session)
        valued = await compute_participant_valuation(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            initial_net_worth=game.initial_net_worth,
            fee_bps=game.transaction_fee_bps,
            price_map_override={stock.id: None},
        )

    held = next(
        p for p in valued.positions
        if p.symbol == stock.symbol and p.position_side == "LONG" and p.quantity > 0
    )
    assert held.mark_price == Decimal("100.00")
    assert held.market_value == Decimal("1000.00")


@pytest.mark.asyncio
async def test_a_settled_game_still_uses_the_final_settlement_price(db_session):
    """The override must not bypass final settlement.

    ``final_settlement_price`` used to be read only when the override was ``None``.
    With the merge it is the baseline, so a snapshot taken during settlement is
    valued at the settlement price unless the override explicitly says otherwise --
    and a partial override for another instrument does not stop that.
    """
    async with db_session.begin():
        game, seat, stock = await _long_position(db_session)
        ref = (
            await db_session.execute(
                select(MarketReferencePrice).where(
                    MarketReferencePrice.game_id == game.id,
                    MarketReferencePrice.stock_id == stock.id,
                )
            )
        ).scalar_one()
        ref.final_settlement_price = to_dec("120.00")
        other = await _any_other_stock(db_session, game, stock)
        await db_session.flush()

        settled = await compute_participant_valuation(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            initial_net_worth=game.initial_net_worth,
            fee_bps=game.transaction_fee_bps,
            use_final_settlement_price=True,
            price_map_override={other.id: to_dec("500.00")},
        )

    held = next(
        p for p in settled.positions
        if p.symbol == stock.symbol and p.position_side == "LONG" and p.quantity > 0
    )
    assert held.mark_price == Decimal("120.00"), (
        "an override for another instrument must not suppress the settlement price"
    )
    assert held.market_value == Decimal("1200.00")
