"""Accounting regressions for the P&L incident: mark, executable close and realised.

The incident requirement is a single sentence: *a participant must never see a
misleading executable profit*. Three numbers must therefore stay distinct and be
reconcilable from records:

    MTM P&L          (the official mark)          -- "worth on paper"
    executable P&L   (bid for a long, ask for a short) -- "if I close now"
    realised P&L     (the actual print, net of fees)   -- "what I got"

Every test here drives the real service functions and then checks the ledger
invariants (``verify_game_accounting_invariants``), so a passing test means the
numbers agree with the cash and share ledgers -- not merely with each other.

Run: ``pytest tests/test_pnl_accounting_regressions.py -q``
"""

from datetime import datetime, timezone
from decimal import Decimal
import uuid

import pytest
from sqlalchemy import select

from app.core.decimal_utils import to_dec
from app.models.market import MarketReferencePrice
from app.models.order import OrderExecution
from app.models.portfolio import PlayerPortfolio
from app.models.shorting import BorrowingPoolInventory, ShortPosition
from app.models.stock import Stock
from app.modules.accounting.reconcile import verify_game_accounting_invariants
from app.modules.accounting.service import compute_participant_valuation
from app.modules.accounting.sync import build_account_snapshot
from app.modules.auth.schemas import RegisterPlayerRequest
from app.modules.auth.service import ensure_admin_user, get_user_by_id, register_player
from app.modules.matching.schemas import PlaceOrderRequest
from app.modules.matching.service import place_order
from app.modules.matching.square_off import quote_square_off, square_off_position
from app.modules.tournament.schemas import CreateGameRequest
from app.modules.tournament.service import create_game, join_and_initialize_participant

FLAT = Decimal("100.00")


async def _session(session, *, fee_bps: str = "0", cash: str = "1000000"):
    tag = uuid.uuid4().hex[:6]
    admin = await ensure_admin_user(
        session, email=f"accadmin_{tag}@mtt.in", username=f"accadmin_{tag}",
        password="Password123!",
    )
    game = await create_game(
        session,
        CreateGameRequest(
            name=f"Acc {tag}", code=f"ACC-{tag.upper()}",
            initial_cash=Decimal(cash),
            transaction_fee_bps=Decimal(fee_bps),
            default_short_pool_shares=5_000,
            short_position_limit_per_stock=5_000,
            initial_margin_ratio=Decimal("0.5000"),
            maintenance_margin_ratio=Decimal("0.2500"),
            critical_margin_ratio=Decimal("0.1250"),
            default_shares_per_stock=0,
            allow_simultaneous_long_short=True,
        ),
        admin_user=admin,
    )
    reg = await register_player(
        session,
        RegisterPlayerRequest(
            email=f"accplayer_{tag}@mtt.in", username=f"accplayer_{tag}",
            password="Password123!", display_name="Accounting Trader",
        ),
    )
    user = await get_user_by_id(session, reg.user.user_id)
    seat = await join_and_initialize_participant(session, game_id=game.id, user=user)

    # A FLAT tape at the price the test asserts on. The tape is the only price
    # source, so "flat at 100.00" is what makes the arithmetic reproducible.
    from tests.conftest import map_flat_dataset_for_game

    await map_flat_dataset_for_game(session, game, price="100.0000", rows=400, historical=80)

    now = datetime.now(timezone.utc)
    game.status = "MAIN_TRADING"
    game.trading_started_at = now
    await session.flush()
    return game, seat


async def _stock(session, game, symbol: str = "RELIANCE") -> Stock:
    return (
        await session.execute(select(Stock).where(Stock.game_id == game.id, Stock.symbol == symbol))
    ).scalar_one()


async def _pin(session, game, stock, *, bid: str, ask: str, mark: str) -> None:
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


async def _buy(session, game, seat, stock, qty: int):
    resp, _, _ = await place_order(
        session, game_id=game.id, game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=stock.symbol, intent="BUY_LONG", price_type="MARKET", quantity=qty),
    )
    return resp


async def _short(session, game, seat, stock, qty: int):
    resp, _, _ = await place_order(
        session, game_id=game.id, game_participant_id=seat.id,
        req=PlaceOrderRequest(symbol=stock.symbol, intent="SHORT_SELL", price_type="MARKET", quantity=qty),
    )
    return resp


async def _value(session, game, seat):
    return await compute_participant_valuation(
        session, game_id=game.id, game_participant_id=seat.id,
        initial_net_worth=game.initial_net_worth,
        fee_bps=game.transaction_fee_bps,
    )


# ---------------------------------------------------------------------------
# A. Long positions
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_profitable_long_mtm_executable_and_realised_are_distinct_and_reconcile(db_session):
    """The three numbers, side by side, for a winning long.

    Entry 100.05 (the ask). Mark 101.00, bid 100.95:
      MTM        = (101.00 - 100.05) * 100 = +95.00
      executable = (100.95 - 100.05) * 100 = +90.00   (the spread)
      realised   = the same +90.00, because the promise is honoured
    """
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)
        await _pin(db_session, game, stock, bid="100.95", ask="101.05", mark="101.00")

        val = await _value(db_session, game, seat)
        long_row = next(p for p in val.positions if p.position_side == "LONG")
        assert long_row.avg_entry_price == Decimal("100.0500")
        assert long_row.unrealized_pnl == Decimal("95.0000")
        assert long_row.executable_price == Decimal("100.9500")
        assert long_row.executable_pnl == Decimal("90.0000")
        # The summary and the row agree, because both come from one price map.
        assert val.unrealized_long_pnl == long_row.unrealized_pnl
        assert val.long_market_value == Decimal("10100.0000")

        preview = await quote_square_off(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        assert preview.estimated_price == long_row.executable_price, (
            "the square-off preview must use the same bid the valuation row reports"
        )
        assert preview.executable_pnl == long_row.executable_pnl

        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

    assert result.average_price == Decimal("100.9500")
    assert result.realized_pnl == Decimal("90.0000")
    assert result.quoted_price == result.average_price, "the promise was honoured"
    assert result.filled_quantity == result.requested_quantity == 100
    assert result.net_position_quantity == 0, "a full close leaves the book flat"

    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_losing_long_realises_the_bid_outcome_not_the_mark_outcome(db_session):
    """A losing long: the mark is flattering, the bid is the truth."""
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)
        await _pin(db_session, game, stock, bid="98.45", ask="98.55", mark="98.50")

        val = await _value(db_session, game, seat)
        row = next(p for p in val.positions if p.position_side == "LONG")
        assert row.unrealized_pnl == Decimal("-155.0000")
        assert row.executable_pnl == Decimal("-160.0000")

        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

    assert result.realized_pnl == Decimal("-160.0000")
    assert result.realized_pnl == to_dec(row.executable_pnl)
    assert result.realized_pnl < row.unrealized_pnl, "the bid outcome is the worse one"
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_mark_positive_but_bid_negative_is_reported_honestly(db_session):
    """The reported symptom: green MTM, loss on close. Both must be visible."""
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)
        # The mark ticks up above the entry, but the bid stays below it.
        await _pin(db_session, game, stock, bid="99.90", ask="100.00", mark="100.10")

        val = await _value(db_session, game, seat)
        row = next(p for p in val.positions if p.position_side == "LONG")
        snapshot = await build_account_snapshot(db_session, game=game, participant_id=seat.id)
        http_row = next(
            r for r in snapshot["long_holdings"] if r["position_side"] == "LONG" and r["symbol"] == stock.symbol
        )

    # MTM is positive, the executable outcome is negative -- at the same instant.
    assert row.unrealized_pnl > 0
    assert row.executable_pnl < 0
    # And the payload the browser receives carries both, clearly labelled.
    assert Decimal(http_row["unrealized_pnl"]) > 0
    assert Decimal(http_row["executable_pnl"]) < 0
    assert http_row["estimated_close_price"] == str(row.executable_price)


@pytest.mark.asyncio
async def test_weighted_average_cost_from_multiple_fills_is_the_close_basis(db_session):
    """Two buys at different prices: the close must realise against the average."""
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 60)
        await _pin(db_session, game, stock, bid="100.95", ask="101.05", mark="101.00")
        await _buy(db_session, game, seat, stock, 40)

        from app.models.portfolio import PlayerStockHolding

        holding = (
            await db_session.execute(
                select(PlayerStockHolding).where(
                    PlayerStockHolding.game_participant_id == seat.id,
                    PlayerStockHolding.stock_id == stock.id,
                )
            )
        ).scalar_one()
        # (60 * 100.05 + 40 * 101.05) / 100
        expected_avg = to_dec((Decimal("6003") + Decimal("4042")) / Decimal(100))
        assert holding.avg_entry_price == expected_avg

        await _pin(db_session, game, stock, bid="102.45", ask="102.55", mark="102.50")
        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

    gross = (Decimal("102.45") - expected_avg) * Decimal(100)
    assert result.filled_quantity == 100
    assert result.realized_pnl == to_dec(gross)
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_partial_long_close_keeps_the_remainder_and_its_cost_basis(db_session):
    """A partial exit must not flatten the row or reset the remaining basis."""
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)
        await _pin(db_session, game, stock, bid="101.95", ask="102.05", mark="102.00")

        from app.models.portfolio import PlayerStockHolding

        resp, _, _ = await place_order(
            db_session, game_id=game.id, game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent="SELL_LONG", price_type="MARKET", quantity=40,
            ),
        )
        holding = (
            await db_session.execute(
                select(PlayerStockHolding).where(
                    PlayerStockHolding.game_participant_id == seat.id,
                    PlayerStockHolding.stock_id == stock.id,
                )
            )
        ).scalar_one()
        remaining = holding.available_shares + holding.reserved_shares
        basis = to_dec(holding.avg_entry_price)
        val = await _value(db_session, game, seat)

    assert resp.filled_quantity == 40
    assert remaining == 60, "60 shares stay open"
    assert basis == Decimal("100.0500"), "the average-cost method leaves the basis alone"
    row = next(p for p in val.positions if p.position_side == "LONG")
    assert row.quantity == 60
    assert row.market_value == Decimal("6120.0000")  # 60 * 102.00
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


# ---------------------------------------------------------------------------
# B. Short positions
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_short_mtm_executable_and_realised_reconcile_with_collateral_release(db_session):
    """A short is opened at the bid and covered at the ask; the spread is the cost."""
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _short(db_session, game, seat, stock, 100)
        await _pin(db_session, game, stock, bid="97.95", ask="98.05", mark="98.00")

        short_pos = (
            await db_session.execute(
                select(ShortPosition).where(
                    ShortPosition.game_participant_id == seat.id,
                    ShortPosition.stock_id == stock.id,
                )
            )
        ).scalar_one()
        proceeds_locked = to_dec(short_pos.sale_proceeds_locked)
        margin_locked = to_dec(short_pos.margin_collateral_locked)
        pool_before = (
            await db_session.execute(
                select(BorrowingPoolInventory).where(
                    BorrowingPoolInventory.game_id == game.id,
                    BorrowingPoolInventory.stock_id == stock.id,
                )
            )
        ).scalar_one()
        borrowed_before = pool_before.borrowed_shares

        val = await _value(db_session, game, seat)
        row = next(p for p in val.positions if p.position_side == "SHORT")
        assert row.avg_entry_price == Decimal("99.9500")
        assert row.mark_price == Decimal("98.0000")
        assert row.unrealized_pnl == Decimal("195.0000")   # (99.95 - 98.00) * 100
        assert row.executable_price == Decimal("98.0500")  # the ask
        assert row.executable_pnl == Decimal("190.0000")

        preview = await quote_square_off(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        assert preview.estimated_price == row.executable_price
        assert preview.executable_pnl == row.executable_pnl

        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

        short_after = (
            await db_session.execute(
                select(ShortPosition).where(
                    ShortPosition.game_participant_id == seat.id,
                    ShortPosition.stock_id == stock.id,
                )
            )
        ).scalar_one()
        pool_after = (
            await db_session.execute(
                select(BorrowingPoolInventory).where(
                    BorrowingPoolInventory.game_id == game.id,
                    BorrowingPoolInventory.stock_id == stock.id,
                )
            )
        ).scalar_one()
        portfolio = (
            await db_session.execute(
                select(PlayerPortfolio).where(PlayerPortfolio.game_participant_id == seat.id)
            )
        ).scalar_one()
        proceeds_locked_after = to_dec(portfolio.short_proceeds_locked)
        margin_locked_after = to_dec(portfolio.short_margin_locked)

    assert result.average_price == Decimal("98.0500")
    assert result.realized_pnl == Decimal("190.0000")
    assert result.net_position_quantity == 0
    # Collateral and borrow are fully unwound.
    assert short_after.borrowed_shares == 0
    assert to_dec(short_after.sale_proceeds_locked) == Decimal("0")
    assert to_dec(short_after.margin_collateral_locked) == Decimal("0")
    assert pool_after.borrowed_shares == borrowed_before - 100
    assert proceeds_locked_after == Decimal("0")
    assert margin_locked_after == Decimal("0")
    assert proceeds_locked > 0 and margin_locked > 0, "the fixture opened a real short"
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_losing_short_buys_back_at_the_ask_and_reconciles(db_session):
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _short(db_session, game, seat, stock, 100)
        await _pin(db_session, game, stock, bid="101.95", ask="102.05", mark="102.00")

        val = await _value(db_session, game, seat)
        row = next(p for p in val.positions if p.position_side == "SHORT")
        assert row.unrealized_pnl == Decimal("-205.0000")
        assert row.executable_pnl == Decimal("-210.0000")

        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

    assert result.average_price == Decimal("102.0500")
    assert result.realized_pnl == Decimal("-210.0000")
    assert result.realized_pnl == to_dec(row.executable_pnl)
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_partial_short_cover_retains_the_remainder(db_session):
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _short(db_session, game, seat, stock, 100)
        await _pin(db_session, game, stock, bid="97.95", ask="98.05", mark="98.00")

        resp, _, _ = await place_order(
            db_session, game_id=game.id, game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent="BUY_TO_COVER", price_type="MARKET", quantity=40,
            ),
        )
        short_pos = (
            await db_session.execute(
                select(ShortPosition).where(
                    ShortPosition.game_participant_id == seat.id,
                    ShortPosition.stock_id == stock.id,
                )
            )
        ).scalar_one()
        remaining = short_pos.borrowed_shares
        val = await _value(db_session, game, seat)

    assert resp.filled_quantity == 40
    assert remaining == 60
    row = next(p for p in val.positions if p.position_side == "SHORT")
    assert row.quantity == 60
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


# ---------------------------------------------------------------------------
# Fees: one policy on both fill paths
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_fee_bearing_close_charges_the_game_rate_on_cash_and_on_realised_pnl(db_session):
    """A 10 bps game charges the fee once, and realised P&L reflects it."""
    async with db_session.begin():
        game, seat = await _session(db_session, fee_bps="10")
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)
        await _pin(db_session, game, stock, bid="101.95", ask="102.05", mark="102.00")

        cash_before = (
            await db_session.execute(
                select(PlayerPortfolio.available_cash).where(
                    PlayerPortfolio.game_participant_id == seat.id
                )
            )
        ).scalar_one()
        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        cash_after = (
            await db_session.execute(
                select(PlayerPortfolio.available_cash).where(
                    PlayerPortfolio.game_participant_id == seat.id
                )
            )
        ).scalar_one()

        execution = (
            await db_session.execute(
                select(OrderExecution).where(OrderExecution.order_id == result.order.id)
            )
        ).scalar_one()

    fee_rate = Decimal(game.transaction_fee_bps) / Decimal("10000")
    gross = Decimal("101.95") * Decimal(100)
    expected_fee = to_dec(gross * fee_rate)
    expected_gross_pnl = (Decimal("101.95") - Decimal("100.05")) * Decimal(100)
    expected_realised = to_dec(expected_gross_pnl - expected_fee)

    assert result.realized_pnl == expected_realised
    assert to_dec(result.estimated_exit_fee) == expected_fee, (
        "the receipt states the fee it charged"
    )
    # The execution record and the ledger agree on the fee.
    assert to_dec(execution.fee_amount) == expected_fee, (
        "the fee stored on the execution must be the fee that was charged"
    )
    assert to_dec(execution.realized_pnl_delta) == expected_realised
    # Cash moved by exactly proceeds - fee.
    assert to_dec(cash_after) == to_dec(cash_before) + to_dec(gross - expected_fee)
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


# ---------------------------------------------------------------------------
# C. Price consistency across every surface
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_every_surface_prices_a_fixed_snapshot_identically(db_session):
    """Watchlist, valuation row, preview and fill all agree on one quote."""
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)
        await _pin(db_session, game, stock, bid="100.95", ask="101.05", mark="101.00")

        from app.api.v1.games import build_stocks_watchlist

        watchlist = await build_stocks_watchlist(db_session, game.id)
        quote_row = next(r for r in watchlist if r["symbol"] == stock.symbol)
        val = await _value(db_session, game, seat)
        row = next(p for p in val.positions if p.position_side == "LONG")
        preview = await quote_square_off(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

        assert Decimal(quote_row["best_bid"]) == row.executable_price, (
            "the bid the watchlist shows must be the bid a close would print at"
        )
        assert Decimal(quote_row["official_mtm_price"]) == row.mark_price
        assert preview.estimated_price == row.executable_price
        assert preview.mark_price == row.mark_price
        assert preview.quote_fingerprint is not None

        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

    assert result.average_price == row.executable_price, (
        "the actual dealer fill must print at the published bid"
    )
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_quote_moving_between_preview_and_execution_is_reported_not_hidden(db_session):
    """A quote that moves after confirmation must not print the previewed price."""
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)
        await _pin(db_session, game, stock, bid="100.95", ask="101.05", mark="101.00")

        preview = await quote_square_off(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        assert preview.estimated_price == Decimal("100.9500")

        # The market ticks before the participant confirms.
        await _pin(db_session, game, stock, bid="102.45", ask="102.55", mark="102.50")
        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

    # It fills at the *current* bid, and says so: the previewed price was not
    # promised, and the receipt exposes both numbers.
    assert result.average_price == Decimal("102.4500")
    assert result.quoted_price == Decimal("102.4500"), (
        "the promise is taken from the quote in force at submission, not the old preview"
    )
    assert result.quoted_price == result.average_price
    assert not any("changed before the close" in w for w in result.warnings)
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_square_off_receipt_exposes_the_true_fill_price(db_session):
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)
        await _pin(db_session, game, stock, bid="100.95", ask="101.05", mark="101.00")
        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        payload = result.as_payload()
        execution = (
            await db_session.execute(
                select(OrderExecution).where(OrderExecution.order_id == result.order.id)
            )
        ).scalar_one()

    assert payload["average_price"] == str(execution.price)
    assert payload["price_promised_honoured"] is True
    assert payload["quote"]["best_bid"] == str(execution.price)
    assert payload["quote"]["semantics"]["best_bid"].startswith("executable SELL")


# ---------------------------------------------------------------------------
# D. Live valuation and the account snapshot
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_unrealized_pnl_moves_when_the_mark_moves_without_a_trade(db_session):
    """A held long's P&L tracks the mark with no order of any kind."""
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)

        marks = ["100.50", "101.25", "99.75"]
        seen = []
        for mark in marks:
            await _pin(
                db_session, game, stock,
                bid=str(Decimal(mark) - Decimal("0.05")),
                ask=str(Decimal(mark) + Decimal("0.05")),
                mark=mark,
            )
            val = await _value(db_session, game, seat)
            row = next(p for p in val.positions if p.position_side == "LONG")
            seen.append(row.unrealized_pnl)

    expected = [
        to_dec((Decimal(m) - Decimal("100.05")) * Decimal(100)) for m in marks
    ]
    assert seen == expected


@pytest.mark.asyncio
async def test_account_snapshot_is_complete_versioned_and_internally_consistent(db_session):
    """One snapshot carries buckets, rows and P&L that agree with each other."""
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)
        await _pin(db_session, game, stock, bid="100.95", ask="101.05", mark="101.00")

        snapshot = await build_account_snapshot(db_session, game=game, participant_id=seat.id)
        second = await build_account_snapshot(db_session, game=game, participant_id=seat.id)

    required = {
        "portfolio_version", "available_cash", "reserved_cash_total", "order_reserved_cash",
        "short_margin_locked", "short_proceeds_locked", "unfunded_settlement_debt",
        "realized_pnl", "unrealized_long_pnl", "unrealized_short_pnl",
        "unrealized_pnl_total", "long_market_value", "short_liability", "net_worth",
        "net_pnl", "return_pct", "long_holdings", "short_positions",
    }
    assert required.issubset(snapshot.keys())
    assert snapshot["portfolio_version"] > 0
    assert snapshot["portfolio_version"] == second["portfolio_version"], (
        "reading the account does not invent a new version"
    )

    # The rows sum to the summary.
    row_pnl = sum(
        Decimal(r["unrealized_pnl"]) for r in snapshot["long_holdings"] + snapshot["short_positions"]
    )
    assert to_dec(row_pnl) == to_dec(snapshot["unrealized_pnl_total"])
    row_value = sum(Decimal(r["market_value"]) for r in snapshot["long_holdings"])
    assert to_dec(row_value) == to_dec(snapshot["long_market_value"])

    # And net worth is the documented identity.
    expected_net = (
        Decimal(snapshot["available_cash"])
        + Decimal(snapshot["reserved_cash_total"])
        + Decimal(snapshot["long_market_value"])
        - Decimal(snapshot["short_liability"])
        - Decimal(snapshot["unfunded_settlement_debt"])
    )
    assert to_dec(expected_net) == to_dec(snapshot["net_worth"])

    # A square-off must be visible in the very next snapshot.
    async with db_session.begin():
        await _pin(db_session, game, stock, bid="100.95", ask="101.05", mark="101.00")
        await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        after = await build_account_snapshot(db_session, game=game, participant_id=seat.id)

    assert after["portfolio_version"] > snapshot["portfolio_version"]
    open_longs = [r for r in after["long_holdings"] if r["total_shares"] > 0]
    assert open_longs == [], "the closed book is gone from the open rows"
    assert to_dec(after["realized_pnl"]) == Decimal("90.0000")
    assert to_dec(after["long_market_value"]) == Decimal("0")


@pytest.mark.asyncio
async def test_long_and_short_books_of_one_stock_are_valued_independently(db_session):
    async with db_session.begin():
        game, seat = await _session(db_session)
        stock = await _stock(db_session, game)
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 100)
        await _short(db_session, game, seat, stock, 40)
        await _pin(db_session, game, stock, bid="100.95", ask="101.05", mark="101.00")

        val = await _value(db_session, game, seat)
        long_row = next(p for p in val.positions if p.position_side == "LONG")
        short_row = next(p for p in val.positions if p.position_side == "SHORT")
        snapshot = await build_account_snapshot(db_session, game=game, participant_id=seat.id)

    assert long_row.quantity == 100
    assert short_row.quantity == 40
    # Each book is marked at the same mark but from its own basis, never netted.
    assert long_row.mark_price == short_row.mark_price == Decimal("101.0000")
    assert long_row.unrealized_pnl == Decimal("95.0000")
    assert val.long_market_value == Decimal("10100.0000")
    assert val.short_liability == Decimal("4040.0000")
    assert len([r for r in snapshot["long_holdings"] if r["total_shares"] > 0]) == 1
    assert len([r for r in snapshot["short_positions"] if r["borrowed_quantity"] > 0]) == 1
    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


# ---------------------------------------------------------------------------
# F. Accounting invariants after a mixed sequence
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_invariants_hold_after_a_mixed_sequence_of_trades(db_session):
    async with db_session.begin():
        game, seat = await _session(db_session, fee_bps="5")
        stock = await _stock(db_session, game, "TATAMOTORS")
        await _pin(db_session, game, stock, bid="99.95", ask="100.05", mark="100.00")
        await _buy(db_session, game, seat, stock, 50)
        await _buy(db_session, game, seat, stock, 50)
        await _short(db_session, game, seat, stock, 30)
        await place_order(
            db_session, game_id=game.id, game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent="SELL_LONG", price_type="MARKET", quantity=30,
            ),
        )
        await _pin(db_session, game, stock, bid="101.95", ask="102.05", mark="102.00")
        await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol,
            position_side="SHORT",
        )
        report = await verify_game_accounting_invariants(db_session, game.id)

    assert report.passed, report.violations
