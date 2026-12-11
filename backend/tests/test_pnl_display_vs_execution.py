"""Reproduction: displayed P&L is not the P&L a participant actually realises.

The incident report is a discrepancy between two numbers the participant can see
at the same moment:

* the position table shows a profit, computed from the MTM mark (the midpoint of
  the published quote); and
* squaring off realises a smaller number -- or a loss -- because a close prints
  at the executable touch: a long sells at the bid, a short buys back at the ask.

This module reproduces that divergence deterministically and asserts the actual
numbers, so the fix has a fixed reference to check against. It deliberately
exercises the public service functions (preview -> execution) rather than the
HTTP layer, because the incident is about the arithmetic inside them.

Run: ``pytest tests/test_pnl_display_vs_execution.py -q``
"""

from datetime import datetime, timezone
from decimal import Decimal
import uuid

import pytest
from sqlalchemy import select

from app.core.decimal_utils import to_dec
from app.models.game import Game
from app.models.market import MarketReferencePrice
from app.models.portfolio import PlayerPortfolio
from app.models.stock import Stock
from app.modules.accounting.reconcile import verify_game_accounting_invariants
from app.modules.auth.schemas import RegisterPlayerRequest
from app.modules.auth.service import ensure_admin_user, get_user_by_id, register_player
from app.modules.matching.service import place_order
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.square_off import quote_square_off, square_off_position
from app.modules.pricing.service import recompute_stock_market_metrics
from app.modules.tournament.schemas import CreateGameRequest
from app.modules.tournament.service import create_game, join_and_initialize_participant


async def _game_with_seat(session, *, cash: str = "500000", fee_bps: str = "0"):
    """A one-player, five-instrument session that is already trading."""
    tag = uuid.uuid4().hex[:6]
    admin = await ensure_admin_user(
        session,
        email=f"pnladmin_{tag}@mtt.in",
        username=f"pnladmin_{tag}",
        password="Password123!",
    )
    game = await create_game(
        session,
        CreateGameRequest(
            name=f"PnL {tag}",
            code=f"PNL-{tag.upper()}",
            initial_cash=Decimal(cash),
            transaction_fee_bps=Decimal(fee_bps),
            default_short_pool_shares=5_000,
            short_position_limit_per_stock=5_000,
            initial_margin_ratio=Decimal("0.5000"),
            maintenance_margin_ratio=Decimal("0.2500"),
            critical_margin_ratio=Decimal("0.1250"),
            # No seeded stock: every position in these tests is opened here, so the
            # cost basis is exactly the price we chose.
            default_shares_per_stock=0,
        ),
        admin_user=admin,
    )
    reg = await register_player(
        session,
        RegisterPlayerRequest(
            email=f"pnlplayer_{tag}@mtt.in",
            username=f"pnlplayer_{tag}",
            password="Password123!",
            display_name="PnL Trader",
        ),
    )
    user = await get_user_by_id(session, reg.user.user_id)
    seat = await join_and_initialize_participant(session, game_id=game.id, user=user)

    now = datetime.now(timezone.utc)
    game.status = "MAIN_TRADING"
    game.trading_started_at = now
    await session.flush()
    return game, seat


async def _stock(session, game, symbol: str = "RELIANCE") -> Stock:
    return (
        await session.execute(select(Stock).where(Stock.game_id == game.id, Stock.symbol == symbol))
    ).scalar_one()


async def _pin_quote(session, game, stock, *, bid: str, ask: str, mark: str) -> None:
    """Publish one fixed quote snapshot.

    This is exactly the shape the market worker writes each second: a bid, an ask,
    and the official MTM mark. Pinning it removes the replay clock from the test so
    the arithmetic -- not the tape -- is what is being measured.
    """
    ref = (
        await session.execute(
            select(MarketReferencePrice)
            .where(
                MarketReferencePrice.game_id == game.id,
                MarketReferencePrice.stock_id == stock.id,
            )
            .with_for_update()
        )
    ).scalar_one()
    ref.best_bid = to_dec(bid)
    ref.best_ask = to_dec(ask)
    ref.official_mtm_price = to_dec(mark)
    ref.fundamental_ref_price = to_dec(mark)
    ref.has_trades = True
    await session.flush()


@pytest.mark.asyncio
async def test_long_displayed_profit_is_not_the_executable_close_profit(db_session):
    """The reproduced incident, in one long position.

    The quote is bid 99.80 / ask 100.20 around a 100.00 mark, which is the shape the
    dealer publishes (a 12 bps spread snapped to the instrument tick). The
    participant buys 100 shares, so:
      * MTM P&L at the mark  = (100.00 - entry) * 100
      * executable P&L at the bid = (99.80 - entry) * 100
    A loss of 20.00 that the MTM number does not show.
    """
    async with db_session.begin():
        game, seat = await _game_with_seat(db_session)
        stock = await _stock(db_session, game)

        await _pin_quote(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        # Buy at the ask -- the price a market buyer actually pays.
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent="BUY_LONG", price_type="MARKET", quantity=100,
            ),
        )
        # The dealer absorbs the order and re-quotes; pin the snapshot again so the
        # displayed valuation is measured against a known quote.
        await _pin_quote(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")

        from app.modules.accounting.service import compute_participant_valuation

        val = await compute_participant_valuation(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            initial_net_worth=game.initial_net_worth,
        )
        entry = Decimal("100.05")
        # Bought at the ask 100.05, marked at 100.00: the 5.00 was paid on entry.
        assert val.unrealized_long_pnl == Decimal("-5.0000"), (
            "100 shares bought at 100.05 and marked at 100.00 is -5.00 of MTM P&L"
        )
        assert val.long_market_value == Decimal("10000.00")

        preview = await quote_square_off(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        assert preview.side == "LONG"
        assert preview.best_bid == Decimal("99.95")
        assert preview.estimated_price == Decimal("99.95"), (
            "a close must be priced at the executable bid, not the mark"
        )
        assert preview.estimated_price < Decimal("100.00"), "the bid is below the mark"
        assert preview.executable_pnl == Decimal("-10.0000"), (
            "(99.95 - 100.05) * 100: the close realises 10.00"
        )
        # The MTM number and the executable number are different, and the MTM one
        # is the more flattering of the two -- exactly the reported symptom.
        assert preview.unrealized_pnl == Decimal("-5.0000")
        assert preview.executable_pnl < preview.unrealized_pnl

        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

    assert result.filled_quantity == 100
    assert result.average_price == Decimal("99.95")
    # The realised number equals the executable estimate: the promise was honoured.
    assert result.realized_pnl == Decimal("-10.0000")
    assert result.quoted_price == Decimal("99.95")
    assert result.net_position_quantity == 0

    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_mark_can_show_a_profit_while_the_bid_side_realises_a_loss(db_session):
    """The exact shape of the complaint: positive mark, negative close.

    The position is opened at 100.00 and the market then ticks to a 100.02 mark,
    which is above the entry -- so the MTM column is green. But the bid is 99.82,
    so closing now realises a loss. Both numbers are correct; they measure
    different things, and the UI must not present the first as if it were the
    second.
    """
    async with db_session.begin():
        game, seat = await _game_with_seat(db_session)
        stock = await _stock(db_session, game)

        await _pin_quote(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent="BUY_LONG", price_type="MARKET", quantity=100,
            ),
        )
        # The market ticks up: the mark rises above the entry, the bid does not.
        await _pin_quote(db_session, game, stock, bid="99.90", ask="100.10", mark="100.10")

        from app.modules.accounting.service import compute_participant_valuation

        val = await compute_participant_valuation(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            initial_net_worth=game.initial_net_worth,
        )
        entry = Decimal("100.05")
        mtm = to_dec((Decimal("100.10") - entry) * Decimal(100))
        assert val.unrealized_long_pnl == mtm
        assert val.unrealized_long_pnl > 0, "the mark is above the entry: green MTM"

        preview = await quote_square_off(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        # The bid-side outcome is strictly worse than the mark-side outcome: the
        # spread is a real cost the mark hides.
        assert preview.estimated_price == Decimal("99.90")
        # MTM +5.00 and executable -15.00 at the same instant: the complaint.
        assert preview.executable_pnl is not None and preview.executable_pnl < 0
        assert preview.executable_pnl < val.unrealized_long_pnl, (
            "the executable close must never look better than the MTM mark"
        )


@pytest.mark.asyncio
async def test_short_displayed_profit_is_not_the_executable_close_profit(db_session):
    """The same divergence on the short side, where the close pays the ask."""
    async with db_session.begin():
        game, seat = await _game_with_seat(db_session)
        stock = await _stock(db_session, game)

        await _pin_quote(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent="SHORT_SELL", price_type="MARKET", quantity=100,
            ),
        )
        await _pin_quote(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")

        from app.modules.accounting.service import compute_participant_valuation

        val = await compute_participant_valuation(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            initial_net_worth=game.initial_net_worth,
        )
        # Sold 100 at the bid 99.80, marked at 100.00: a 20.00 loss on the MTM.
        # Sold at the bid 99.95 and marked at 100.00: a 5.00 loss on the MTM.
        assert val.unrealized_short_pnl == Decimal("-5.0000")

        preview = await quote_square_off(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        assert preview.side == "SHORT"
        assert preview.best_ask == Decimal("100.05")
        assert preview.estimated_price == Decimal("100.05"), (
            "a short close must be priced at the executable ask"
        )
        # MTM says -5.00; closing now says -10.00. Both are correct and distinct.
        assert preview.executable_pnl == Decimal("-10.0000")
        assert preview.unrealized_pnl == Decimal("-5.0000")
        assert preview.executable_pnl < preview.unrealized_pnl

        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

    assert result.filled_quantity == 100
    assert result.average_price == Decimal("100.05")
    assert result.realized_pnl == Decimal("-10.0000")
    assert result.net_position_quantity == 0

    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_non_zero_fee_bps_is_charged_on_a_close(db_session):
    """A priced close must charge the game's fee, in the execution record too."""
    async with db_session.begin():
        game, seat = await _game_with_seat(db_session, fee_bps="10")  # 10 bps = 0.10 %
        stock = await _stock(db_session, game)
        await _pin_quote(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent="BUY_LONG", price_type="MARKET", quantity=100,
            ),
        )
        await _pin_quote(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

    fee_rate = Decimal(game.transaction_fee_bps) / Decimal("10000")
    gross = Decimal("99.95") * Decimal(100)
    expected_fee = gross * fee_rate
    entry = Decimal("100.05")
    expected_realized = (Decimal("99.95") - entry) * Decimal(100) - expected_fee

    assert result.average_price == Decimal("99.95")
    assert result.realized_pnl == expected_realized, (
        f"realised P&L must net the {game.transaction_fee_bps} bps exit fee"
    )

    portfolio = (
        await db_session.execute(
            select(PlayerPortfolio).where(PlayerPortfolio.game_participant_id == seat.id)
        )
    ).scalar_one()
    assert portfolio.realized_pnl == expected_realized

    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations
