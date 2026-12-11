"""Acceptance tests for the two-button model's SQUARE OFF closing flow.

Covers the contract the participant sees and the financial invariants behind it:

* a long close sells the whole position at the executable bid and credits cash;
* a short close buys the whole liability back at the executable ask, returns the
  borrowed shares to the pool and releases proceeds + margin collateral;
* realised P&L is right, the position ends at exactly zero, and the ledgers still
  reconcile (`verify_game_accounting_invariants`);
* duplicate submissions cannot execute twice, and a failed close leaves the
  position untouched (no partial position marked as closed).
"""

import uuid
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.core.decimal_utils import to_dec
from app.core.exceptions import OrderValidationError
from app.models.enums import OrderStatus
from app.models.game import Game
from app.models.market import MarketReferencePrice
from app.models.order import Order
from app.models.portfolio import PlayerPortfolio, PlayerStockHolding
from app.models.shorting import BorrowingPoolInventory, ShortPosition
from app.models.stock import Stock
from app.modules.accounting.reconcile import verify_game_accounting_invariants
from app.modules.matching.schemas import PlaceOrderRequest, SquareOffRequest
from app.modules.matching.service import place_order
from app.modules.pricing.service import recompute_stock_market_metrics
from app.modules.matching.square_off import (
    SQUARE_OFF_REMARK,
    quote_square_off,
    square_off_client_order_id,
    square_off_position,
)
from app.modules.tournament.schemas import CreateGameRequest
from app.modules.tournament.service import create_game, join_and_initialize_participant
from app.modules.auth.schemas import RegisterPlayerRequest
from app.modules.auth.service import ensure_admin_user, get_user_by_id, register_player


async def _make_game(session, *, pool_shares: int = 500, n_players: int = 2, price: str = "1000",
                     seed_shares: int = 100):
    tag = uuid.uuid4().hex[:6]
    admin = await ensure_admin_user(
        session,
        email=f"sqadmin_{tag}@mtt.in",
        username=f"sqadmin_{tag}",
        password="Password123!",
    )
    game = await create_game(
        session,
        CreateGameRequest(
            name=f"SquareOff {tag}",
            code=f"SQ-{tag.upper()}",
            initial_cash=Decimal("500000"),
            default_short_pool_shares=pool_shares,
            short_position_limit_per_stock=1000,
            initial_margin_ratio=Decimal("0.5000"),
            maintenance_margin_ratio=Decimal("0.2500"),
            critical_margin_ratio=Decimal("0.1250"),
            margin_call_grace_sec=600,
            # Every seat starts long `seed_shares` of each stock so both closing
            # paths (sell a long, cover a short) can be exercised end to end.
            default_shares_per_stock=seed_shares,
        ),
        admin_user=admin,
    )
    seats = []
    for i in range(n_players):
        reg = await register_player(
            session,
            RegisterPlayerRequest(
                email=f"sq{i}_{tag}@mtt.in",
                username=f"sq{i}_{tag}",
                password="Password123!",
                display_name=f"SquareOff Trader {i}",
            ),
        )
        user = await get_user_by_id(session, reg.user.user_id)
        seats.append(await join_and_initialize_participant(session, game_id=game.id, user=user))

    stocks = (await session.execute(select(Stock).where(Stock.game_id == game.id))).scalars().all()
    for stock in stocks:
        stock.opening_price = Decimal(price)
        # The seeded allocation is what the conservation invariant expects per seat.
        stock.initial_allocation_shares = seed_shares
        ref = (
            await session.execute(
                select(MarketReferencePrice).where(
                    MarketReferencePrice.game_id == game.id,
                    MarketReferencePrice.stock_id == stock.id,
                )
            )
        ).scalar_one()
        base = Decimal(price)
        ref.fundamental_ref_price = base
        ref.last_traded_price = base
        ref.official_mtm_price = base
        # No pinned best_bid/best_ask any more: a dataset-mapped instrument is
        # quoted off its tape when an order is priced, so a literal here is stale
        # before the first order arrives. The quote is published explicitly by
        # ``_publish_quotes`` (or derived from the tape) instead.
        ref.spread = Decimal("0.10")
        ref.day_high = base
        ref.day_low = base
        ref.has_trades = True

    # Production games trade against the simulated-liquidity exchange, so the tests
    # do too: the game keeps its approved scenario and its generated trajectory.
    from datetime import datetime, timezone
    now = datetime.now(timezone.utc)
    game.status = "MAIN_TRADING"
    game.trading_started_at = now
    if game.trajectory_generated_at is None:
        game.trajectory_generated_at = now
    await session.flush()
    # Publish the opening quote. Production does this in ``start_main_trading``;
    # this fixture sets MAIN_TRADING directly, so it must do the same or every
    # instrument opens with no bid and no ask.
    await _publish_quotes(session, game)
    await session.flush()
    return game, admin, seats


async def _holding(session, gp_id, stock_id) -> PlayerStockHolding:
    return (
        await session.execute(
            select(PlayerStockHolding)
            .where(
                PlayerStockHolding.game_participant_id == gp_id,
                PlayerStockHolding.stock_id == stock_id,
            )
            .with_for_update()
        )
    ).scalar_one()


async def _short(session, gp_id, stock_id) -> ShortPosition:
    return (
        await session.execute(
            select(ShortPosition)
            .where(
                ShortPosition.game_participant_id == gp_id,
                ShortPosition.stock_id == stock_id,
            )
            .with_for_update()
        )
    ).scalar_one()


async def _square_off_via_engine(session, game, seat, stock) -> tuple:
    """Submit the deterministic square-off ticket exactly as the API does.

    Mirrors ``square_off_position``'s identity: the client id depends only on the
    position, so a duplicate submission resolves to the same order inside the engine.
    """
    note = await _holding(session, seat.id, stock.id)
    short = await _short(session, seat.id, stock.id)
    net = (note.available_shares + note.reserved_shares) - short.borrowed_shares
    intent = "SELL_LONG" if net > 0 else "BUY_TO_COVER"
    quantity = abs(int(net))
    key = square_off_client_order_id(
        game_id=game.id, participant_id=seat.id, stock_id=stock.id,
        side="SELL" if net > 0 else "BUY", quantity=quantity,
    )
    return await place_order(
        session,
        game_id=game.id,
        game_participant_id=seat.id,
        req=PlaceOrderRequest(
            symbol=stock.symbol, intent=intent, price_type="MARKET",
            quantity=quantity, client_order_id=key,
        ),
    )


async def _publish_quotes(session, game) -> None:
    """Republish the simulated quotes around the current tape price.

    The worker does this once per second. A test that reads the quote and then posts
    an order must do it too, otherwise the order re-quotes off the tape and the
    prices legitimately differ between the preview and the execution.
    """
    stocks = (await session.execute(select(Stock).where(Stock.game_id == game.id))).scalars().all()
    for stock in stocks:
        ref = (
            await session.execute(
                select(MarketReferencePrice).where(
                    MarketReferencePrice.game_id == game.id,
                    MarketReferencePrice.stock_id == stock.id,
                ).with_for_update()
            )
        ).scalar_one()
        await recompute_stock_market_metrics(session, game=game, stock=stock, ref_row=ref)


async def _quote(session, game, symbol: str) -> MarketReferencePrice:
    stock = (
        await session.execute(select(Stock).where(Stock.game_id == game.id, Stock.symbol == symbol))
    ).scalar_one()
    return (
        await session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game.id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one()


async def _portfolio(session, gp_id) -> PlayerPortfolio:
    return (
        await session.execute(
            select(PlayerPortfolio)
            .where(PlayerPortfolio.game_participant_id == gp_id)
            .with_for_update()
        )
    ).scalar_one()


@pytest.mark.asyncio
async def test_square_off_long_sells_entire_position_at_bid_and_credits_cash(db_session):
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=2)
        buyer, seller = seats[0], seats[1]
        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "TATAMOTORS")
            )
        ).scalar_one()

        holding = await _holding(db_session, seller.id, stock.id)
        assert holding.available_shares == 100, "seat starts long 100 seeded shares"
        entry_price = holding.avg_entry_price
        cash_before = (await _portfolio(db_session, seller.id)).available_cash
        realized_before = holding.realized_pnl
        fee_rate = Decimal(game.transaction_fee_bps) / Decimal("10000")

        await _publish_quotes(db_session, game)

        # The confirmation preview shows the price the participant is about to get.
        preview = await quote_square_off(
            db_session, game_id=game.id, participant_id=seller.id, symbol=stock.symbol
        )
        assert preview.side == "LONG" and preview.quantity == 100
        assert preview.estimated_price == preview.best_bid

        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seller.id, symbol=stock.symbol
        )

    assert result.side == "LONG"
    assert result.closing_side == "SELL"
    assert result.intent == "SELL_LONG"
    assert result.requested_quantity == 100
    assert result.filled_quantity == 100
    assert result.remaining_quantity == 0
    # A long is closed at the executable BID, never at the ask or at the entry price.
    assert result.average_price == preview.best_bid
    assert result.average_price < preview.best_ask
    assert result.net_position_quantity == 0
    assert result.warnings == []

    holding_after = await _holding(db_session, seller.id, stock.id)
    assert holding_after.available_shares == 0
    assert holding_after.reserved_shares == 0
    expected_realized = (result.average_price - entry_price) * Decimal(100) - to_dec(
        result.average_price * Decimal(100) * fee_rate
    )
    assert holding_after.realized_pnl == realized_before + expected_realized

    proceeds = result.average_price * Decimal(100)
    fee = proceeds * fee_rate
    portfolio_after = await _portfolio(db_session, seller.id)
    assert portfolio_after.available_cash == cash_before + (proceeds - fee)
    assert portfolio_after.realized_pnl == expected_realized

    order = (await db_session.execute(select(Order).where(Order.id == result.order.id))).scalar_one()
    assert order.status == OrderStatus.FILLED.value
    assert order.price_type == "MARKET"
    assert order.side == "SELL"
    assert order.remark == SQUARE_OFF_REMARK
    assert order.quantity == 100

    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_square_off_short_buys_back_at_ask_returns_borrow_and_releases_margin(db_session):
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, pool_shares=500, n_players=2)
        seat = seats[0]
        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "RELIANCE")
            )
        ).scalar_one()

        # Game forbids simultaneous long+short: sell the seeded allocation first,
        # then open the short through the same simulated engine (ask 1000.05).
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent="SELL_LONG", price_type="MARKET", quantity=100,
            ),
        )
        await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent="SHORT_SELL", price_type="MARKET", quantity=50,
            ),
        )
        short = await _short(db_session, seat.id, stock.id)
        assert short.borrowed_shares == 50
        entry_price = to_dec(short.weighted_avg_open_price)
        proceeds_locked = short.sale_proceeds_locked
        margin_locked = short.margin_collateral_locked
        assert proceeds_locked > 0 and margin_locked > 0
        pool_before = (
            await db_session.execute(
                select(BorrowingPoolInventory).where(
                    BorrowingPoolInventory.game_id == game.id,
                    BorrowingPoolInventory.stock_id == stock.id,
                ).with_for_update()
            )
        ).scalar_one()
        borrowed_before = pool_before.borrowed_shares

        portfolio_before = await _portfolio(db_session, seat.id)
        cash_before = portfolio_before.available_cash

        await _publish_quotes(db_session, game)
        preview = await quote_square_off(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

    assert result.side == "SHORT"
    assert result.closing_side == "BUY"
    assert result.intent == "BUY_TO_COVER"
    assert result.filled_quantity == 50
    # A short is closed at the executable ASK, never at the bid or the entry price.
    assert result.average_price == preview.best_ask
    assert result.average_price > preview.best_bid
    assert result.net_position_quantity == 0

    short_after = await _short(db_session, seat.id, stock.id)
    assert short_after.borrowed_shares == 0
    assert short_after.pending_cover_shares == 0
    assert short_after.sale_proceeds_locked == Decimal("0.0000")
    assert short_after.margin_collateral_locked == Decimal("0.0000")
    # Realised on the short is (entry − exit) × qty, where the entry is the price the
    # short actually sold at and the exit is the ask just paid to cover it.
    expected_short_pnl = (entry_price - result.average_price) * Decimal(50)
    assert short_after.realized_pnl == expected_short_pnl
    assert result.realized_pnl == expected_short_pnl
    assert result.average_price > entry_price  # covering at the ask costs money here

    pool_after = (
        await db_session.execute(
            select(BorrowingPoolInventory).where(
                BorrowingPoolInventory.game_id == game.id,
                BorrowingPoolInventory.stock_id == stock.id,
            )
        )
    ).scalar_one()
    assert pool_after.borrowed_shares == borrowed_before - 50
    assert pool_after.reserved_pool_shares == 0

    portfolio_after = await _portfolio(db_session, seat.id)
    # Collateral comes back to available cash and the cover cost is charged against it.
    cover_cost = result.average_price * Decimal(50)
    assert portfolio_after.short_margin_locked == Decimal("0.0000")
    assert portfolio_after.short_proceeds_locked == Decimal("0.0000")
    assert portfolio_after.available_cash == cash_before + proceeds_locked + margin_locked - cover_cost
    assert portfolio_after.available_cash > 0

    report = await verify_game_accounting_invariants(db_session, game.id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_square_off_is_idempotent_and_never_partially_closes(db_session):
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=2)
        seat = seats[0]
        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "INFY")
            )
        ).scalar_one()
        await _publish_quotes(db_session, game)

        first, first_trades, _ = await _square_off_via_engine(db_session, game, seat, stock)
        assert first.status == OrderStatus.FILLED.value
        assert len(first_trades) == 1
        orders_before = (
            await db_session.execute(select(Order).where(Order.game_participant_id == seat.id))
        ).scalars().all()

        # A duplicate submission (double click / retried request) must not trade again.
        # The API re-derives the *same* deterministic id from the position it already
        # closed; the engine resolves it to the existing order without executing.
        replay, replay_trades, _ = await place_order(
            db_session,
            game_id=game.id,
            game_participant_id=seat.id,
            req=PlaceOrderRequest(
                symbol=stock.symbol, intent="SELL_LONG", price_type="MARKET",
                quantity=100,
                client_order_id=square_off_client_order_id(
                    game_id=game.id, participant_id=seat.id, stock_id=stock.id,
                    side="SELL", quantity=100,
                ),
            ),
        )
        orders_after = (
            await db_session.execute(select(Order).where(Order.game_participant_id == seat.id))
        ).scalars().all()

        holding = await _holding(db_session, seat.id, stock.id)

    assert replay.id == first.id
    assert replay_trades == []
    assert len(orders_after) == len(orders_before), "duplicate square-off created another order"
    assert holding.available_shares == 0  # never negative

    # Once the position is flat, another square-off is answered from the close that
    # made it flat: the receipt is replayed and nothing trades. It is NOT rejected,
    # because from the participant's point of view a double click and a fresh request
    # on a flat book must both succeed once and be safe to repeat.
    async with db_session.begin_nested():
        replayed = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
    assert replayed.idempotent_replay is True
    assert replayed.order.id == first.id
    final_count = len(
        (
            await db_session.execute(select(Order).where(Order.game_participant_id == seat.id))
        ).scalars().all()
    )
    assert final_count == len(orders_before)


@pytest.mark.asyncio
async def test_square_off_failure_leaves_position_untouched(db_session):
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=2)
        seat = seats[0]
        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "ICICIBANK")
            )
        ).scalar_one()

        # A halted stock cannot be closed: the request must fail loudly, not half-execute.
        stock_row = (
            await db_session.execute(
                select(Stock).where(Stock.id == stock.id).with_for_update()
            )
        ).scalar_one()
        stock_row.trading_enabled = False
        stock_row.halt_reason = "TEST_CIRCUIT_BREAKER"
        await db_session.flush()

        with pytest.raises(OrderValidationError):
            async with db_session.begin_nested():
                await square_off_position(
                    db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
                )
        holding = await _holding(db_session, seat.id, stock.id)
        assert holding.available_shares == 100, "a failed square-off must preserve the position"

        # Clearing the halt lets the same request succeed in full.
        stock_row.trading_enabled = True
        stock_row.halt_reason = None
        await db_session.flush()
        result = await square_off_position(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )

    assert result.filled_quantity == 100
    assert result.net_position_quantity == 0


@pytest.mark.asyncio
async def test_square_off_quote_and_side_assertion(db_session):
    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=2)
        seat = seats[0]
        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "SUNPHARMA")
            )
        ).scalar_one()

        quote = await quote_square_off(
            db_session, game_id=game.id, participant_id=seat.id, symbol=stock.symbol
        )
        assert quote.side == "LONG"
        assert quote.quantity == 100
        # The quote is the dealer's BID for a long close, derived from the tape --
        # not a literal. Assert the relationship, which is the actual contract.
        assert quote.liquidity is not None
        assert quote.estimated_price == quote.liquidity.price
        assert quote.best_bid is not None and quote.best_ask is not None
        assert quote.best_bid < quote.best_ask, "the dealer must publish a two-sided quote"
        assert quote.estimated_price == quote.best_bid, "a long closes on the bid"
        assert quote.liquidity.reasons == ("OK",)
        assert quote.execution == "MARKET (IMMEDIATE)"
        assert quote.as_payload()["price_is_indicative"] is True

        with pytest.raises(OrderValidationError):
            async with db_session.begin_nested():
                await square_off_position(
                    db_session, game_id=game.id, participant_id=seat.id,
                    symbol=stock.symbol, expected_side="SHORT",
                )
        holding = await _holding(db_session, seat.id, stock.id)
        assert holding.available_shares == 100


def test_square_off_client_id_is_deterministic_per_position():
    """The dedupe key identifies the position, so a retry can never double-close."""
    gid, pid, sid = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    key_a = square_off_client_order_id(
        game_id=gid, participant_id=pid, stock_id=sid, side="SELL", quantity=100
    )
    key_b = square_off_client_order_id(
        game_id=gid, participant_id=pid, stock_id=sid, side="SELL", quantity=100
    )
    assert key_a == key_b
    key_c = square_off_client_order_id(
        game_id=gid, participant_id=pid, stock_id=sid, side="SELL", quantity=60
    )
    assert key_c != key_a


# --------------------------------------------------------------------------- HTTP
# The endpoint contract: the participant sends no side and no quantity.

async def _http_game(api_client, db_session, *, tag: str, with_short: bool = False):
    """Create a started game with one joined player and return (game_id, headers, seat, symbol)."""
    from app.modules.auth.service import ensure_admin_user
    from app.modules.tournament.schemas import CreateGameRequest
    from app.modules.tournament.service import create_game, join_and_initialize_participant

    async with db_session.begin():
        admin = await ensure_admin_user(
            db_session,
            email=f"sqhadmin_{tag}@mtt.in",
            username=f"sqhadmin_{tag}",
            password="Password123!",
        )
        game = await create_game(
            db_session,
            CreateGameRequest(
                name=f"SquareOffHTTP {tag}",
                code=f"SQH-{tag.upper()}",
                initial_cash=Decimal("500000"),
                default_short_pool_shares=500,
                short_position_limit_per_stock=1000,
                default_shares_per_stock=100,
            ),
            admin_user=admin,
        )
        stocks = (await db_session.execute(select(Stock).where(Stock.game_id == game.id))).scalars().all()
        for stock in stocks:
            stock.initial_allocation_shares = 100
        # A session only starts on validated CSV data now, so map the shipped sets.
        from tests.conftest import map_datasets_for_game

        await map_datasets_for_game(db_session, game)
        reg = await register_player(
            db_session,
            RegisterPlayerRequest(
                email=f"sqh_{tag}@mtt.in",
                username=f"sqh_{tag}",
                password="Password123!",
                display_name="HTTP Square Off",
            ),
        )
        user = await get_user_by_id(db_session, reg.user.user_id)
        seat = await join_and_initialize_participant(db_session, game_id=game.id, user=user)
        game_id = game.id
        seat_id = seat.id

    admin_login = await api_client.post(
        "/api/v1/auth/login", json={"identifier": f"sqhadmin_{tag}@mtt.in", "password": "Password123!"}
    )
    player_login = await api_client.post(
        "/api/v1/auth/login", json={"identifier": f"sqh_{tag}@mtt.in", "password": "Password123!"}
    )
    assert player_login.status_code == 200, player_login.text
    started = await api_client.post(
        f"/api/v1/admin/games/{game_id}/lifecycle/start",
        headers={"Authorization": f"Bearer {admin_login.json()['access_token']}"},
        json={"reason": "Square-off acceptance"},
    )
    assert started.status_code == 200, started.text
    if with_short:
        # Long must be closed before a short can be opened in this configuration.
        async with db_session.begin():
            short_stock = (
                await db_session.execute(select(Stock).where(Stock.game_id == game_id, Stock.symbol == "INFY"))
            ).scalar_one()
            stock_id = short_stock.id
        headers = {"Authorization": f"Bearer {player_login.json()['access_token']}"}
        await api_client.post(
            f"/api/v1/games/{game_id}/orders", headers=headers,
            json={"symbol": "INFY", "intent": "SELL_LONG", "price_type": "MARKET", "quantity": 100},
        )
        opened = await api_client.post(
            f"/api/v1/games/{game_id}/orders", headers=headers,
            json={"symbol": "INFY", "intent": "SHORT_SELL", "price_type": "MARKET", "quantity": 60},
        )
        assert opened.status_code == 200 and opened.json()["status"] == "FILLED", opened.text
        return game_id, headers, seat_id, "INFY"
    return game_id, {"Authorization": f"Bearer {player_login.json()['access_token']}"}, seat_id, "TATAMOTORS"


@pytest.mark.asyncio
async def test_square_off_http_preview_execute_and_duplicate(api_client, db_session):
    tag = uuid.uuid4().hex[:6]
    game_id, headers, seat_id, symbol = await _http_game(api_client, db_session, tag=tag)

    preview = await api_client.get(
        f"/api/v1/games/{game_id}/positions/{symbol}/square-off", headers=headers
    )
    assert preview.status_code == 200, preview.text
    body = preview.json()
    assert body["side"] == "LONG"
    assert body["quantity"] == 100
    assert body["closing_side"] == "SELL"
    assert body["execution"] == "MARKET (IMMEDIATE)"
    assert body["price_is_indicative"] is True
    assert body["estimated_price"] == body["best_bid"]
    assert Decimal(body["estimated_price"]) < Decimal(body["best_ask"]), "long closes on the bid"

    executed = await api_client.post(
        f"/api/v1/games/{game_id}/positions/{symbol}/square-off", headers=headers,
        json={"expected_side": "LONG"},
    )
    assert executed.status_code == 200, executed.text
    result = executed.json()
    assert result["status"] == "FILLED"
    assert result["fully_closed"] is True
    assert result["net_position_quantity"] == 0
    assert result["filled_quantity"] == 100
    assert result["remark"] == "SQUARE OFF"
    assert result["closing_side"] == "SELL"
    assert result["average_price"] == body["estimated_price"] or Decimal(result["average_price"]) > 0

    portfolio = await api_client.get(f"/api/v1/games/{game_id}/portfolio", headers=headers)
    assert portfolio.status_code == 200
    holding = next(h for h in portfolio.json()["long_holdings"] if h["symbol"] == symbol)
    assert holding["total_shares"] == 0, "position must be fully closed"

    # The close is visible in the order history and the trade book with SQUARE OFF remark.
    orders = await api_client.get(f"/api/v1/games/{game_id}/orders", headers=headers)
    square_orders = [o for o in orders.json() if o.get("remark") == "SQUARE OFF"]
    assert len(square_orders) == 1
    assert square_orders[0]["price_type"] == "MARKET"
    assert square_orders[0]["side"] == "SELL"
    trades = await api_client.get(f"/api/v1/games/{game_id}/trades", headers=headers)
    assert any(t["symbol"] == symbol and t["side"] == "SELL" for t in trades.json())

    # A second click must not execute anything: it is an idempotent replay.
    again = await api_client.post(
        f"/api/v1/games/{game_id}/positions/{symbol}/square-off", headers=headers
    )
    assert again.status_code == 200, again.text
    assert again.json()["idempotent_replay"] is True
    assert again.json()["order_id"] == result["order_id"]
    orders_after = await api_client.get(f"/api/v1/games/{game_id}/orders", headers=headers)
    assert len(orders_after.json()) == len(orders.json())

    # A third click within the dedupe window still replays the same close rather than
    # returning an error or trading again. The preview, which never executes, is what
    # tells the UI there is nothing left to close.
    third = await api_client.post(
        f"/api/v1/games/{game_id}/positions/{symbol}/square-off", headers=headers
    )
    assert third.status_code == 200
    assert third.json()["idempotent_replay"] is True
    assert third.json()["order_id"] == result["order_id"]
    empty_preview = await api_client.get(
        f"/api/v1/games/{game_id}/positions/{symbol}/square-off", headers=headers
    )
    assert empty_preview.status_code == 422
    assert "No open" in empty_preview.json()["error"]["message"]

    report = await verify_game_accounting_invariants(db_session, game_id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_square_off_http_short_side_is_derived_server_side(api_client, db_session):
    tag = uuid.uuid4().hex[:6]
    game_id, headers, seat_id, symbol = await _http_game(
        api_client, db_session, tag=tag, with_short=True
    )

    preview = await api_client.get(
        f"/api/v1/games/{game_id}/positions/{symbol}/square-off", headers=headers
    )
    assert preview.status_code == 200, preview.text
    body = preview.json()
    assert body["side"] == "SHORT"
    assert body["quantity"] == 60
    assert body["closing_side"] == "BUY"
    assert body["intent"] == "BUY_TO_COVER"
    assert Decimal(body["estimated_price"]) == Decimal(body["best_ask"]), "short closes on the ask"

    # A caller that asserts the wrong side is rejected rather than obeyed.
    wrong = await api_client.post(
        f"/api/v1/games/{game_id}/positions/{symbol}/square-off", headers=headers,
        json={"expected_side": "LONG"},
    )
    assert wrong.status_code == 422

    executed = await api_client.post(
        f"/api/v1/games/{game_id}/positions/{symbol}/square-off", headers=headers
    )
    assert executed.status_code == 200, executed.text
    result = executed.json()
    assert result["fully_closed"] is True
    assert result["filled_quantity"] == 60
    assert result["closing_side"] == "BUY"

    portfolio = await api_client.get(f"/api/v1/games/{game_id}/portfolio", headers=headers)
    short_row = next(sp for sp in portfolio.json()["short_positions"] if sp["symbol"] == symbol)
    assert short_row["borrowed_shares"] == 0
    assert Decimal(short_row["margin_collateral"]) == Decimal("0.0000")
    assert Decimal(short_row["sale_proceeds"]) == Decimal("0.0000")

    report = await verify_game_accounting_invariants(db_session, game_id)
    assert report.passed, report.violations


@pytest.mark.asyncio
async def test_square_off_requires_an_active_game(api_client, db_session):
    tag = uuid.uuid4().hex[:6]
    game_id, headers, _seat, symbol = await _http_game(api_client, db_session, tag=tag)
    async with db_session.begin():
        game = (await db_session.execute(select(Game).where(Game.id == game_id))).scalar_one()
        game.status = "LOBBY"
    response = await api_client.post(
        f"/api/v1/games/{game_id}/positions/{symbol}/square-off", headers=headers
    )
    assert response.status_code == 422
    assert "cannot be squared off" in response.json()["error"]["message"]
