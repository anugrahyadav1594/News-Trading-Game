from dataclasses import FrozenInstanceError, replace
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.core.exceptions import OrderValidationError
from app.models.market import MarketReferencePrice
from app.models.stock import Stock
from app.modules.market_data.playback import market_elapsed_seconds, playback_stock
from app.modules.matching.replay_snapshot import capture_replay_execution_snapshot
from tests.test_csv_tape_is_price_source import _csv_only_game


@pytest.mark.asyncio
async def test_capture_is_immutable_and_matches_one_forming_replay_state(db_session):
    async with db_session.begin():
        game, _, _, _ = await _csv_only_game(db_session, "snapshot")
        stock = (await db_session.execute(select(Stock).where(
            Stock.game_id == game.id, Stock.symbol == "INFY"))).scalar_one()
        ref = (await db_session.execute(select(MarketReferencePrice).where(
            MarketReferencePrice.game_id == game.id, MarketReferencePrice.stock_id == stock.id))).scalar_one()
        now = game.trading_started_at + timedelta(seconds=3)
        snapshot = await capture_replay_execution_snapshot(
            db_session, game=game, stock=stock, reference_row=ref, now=now)
        replay = await playback_stock(db_session, game=game, stock=stock,
            elapsed_sec=market_elapsed_seconds(game, now), now=now, reference_row=ref, persist=False)
        assert snapshot.market_price == replay.market_price
        assert snapshot.sequence_no == replay.sequence_no
        assert snapshot.dataset_id == replay.dataset_id
        assert snapshot.source_sequence_no == replay.source_sequence_no
        with pytest.raises(FrozenInstanceError):
            snapshot.market_price = Decimal("1")
        with pytest.raises(OrderValidationError):
            replace(snapshot, market_price=Decimal("0")).validate_for(game, stock)
        with pytest.raises(OrderValidationError):
            replace(snapshot, symbol="OTHER").validate_for(game, stock)
        with pytest.raises(OrderValidationError):
            await capture_replay_execution_snapshot(db_session, game=game, stock=stock,
                reference_row=ref, now=datetime(2020, 1, 1))


@pytest.mark.asyncio
async def test_square_off_uses_one_capture_and_persists_its_provenance(db_session, monkeypatch):
    from app.models.order import OrderExecution
    from app.modules.matching import replay_snapshot
    from app.modules.matching.square_off import square_off_position
    from tests.test_square_off import _make_game

    captured = []
    real_capture = replay_snapshot.capture_replay_execution_snapshot

    async def capture_once(*args, **kwargs):
        snapshot = await real_capture(*args, **kwargs)
        captured.append(snapshot)
        return snapshot

    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=1)
        monkeypatch.setattr(replay_snapshot, "capture_replay_execution_snapshot", capture_once)
        result = await square_off_position(db_session, game_id=game.id,
            participant_id=seats[0].id, symbol="TATAMOTORS", position_side="LONG")
        rows = (await db_session.execute(select(OrderExecution).where(
            OrderExecution.order_id == result.order.id))).scalars().all()
        assert len(captured) == 1
        receipt = result.as_payload()
        assert Decimal(receipt["replay_price"]) == captured[0].market_price
        assert receipt["replay_sequence_no"] == captured[0].sequence_no
        assert receipt["replay_captured_at"] == captured[0].captured_at.isoformat()
        replay = await square_off_position(db_session, game_id=game.id,
            participant_id=seats[0].id, symbol="TATAMOTORS", position_side="LONG")
        assert replay.idempotent_replay
        assert replay.as_payload()["replay_sequence_no"] == receipt["replay_sequence_no"]
        assert replay.as_payload()["replay_captured_at"] == receipt["replay_captured_at"]
        assert rows and all(row.replay_price == captured[0].market_price
                            and row.replay_sequence_no == captured[0].sequence_no
                            and row.replay_captured_at == captured[0].captured_at
                            and row.replay_dataset_id == captured[0].dataset_id
                            and row.replay_source_sequence_no == captured[0].source_sequence_no
                            for row in rows)


@pytest.mark.asyncio
async def test_square_off_incomplete_result_rolls_back_financial_writes(db_session, monkeypatch):
    """Exercise the savepoint even if the caller catches an incomplete close."""
    from sqlalchemy import func
    from app.models.ledger import CashLedgerEntry, ShareLedgerEntry
    from app.models.order import Order, OrderExecution
    from app.models.portfolio import PlayerPortfolio, PlayerStockHolding
    from app.modules.matching import square_off
    from tests.test_square_off import _make_game

    async with db_session.begin():
        game, _, seats = await _make_game(db_session, n_players=1)
        seat = seats[0]
        stock = (await db_session.execute(select(Stock).where(
            Stock.game_id == game.id, Stock.symbol == "TATAMOTORS"))).scalar_one()
        holding = (await db_session.execute(select(PlayerStockHolding).where(
            PlayerStockHolding.game_participant_id == seat.id,
            PlayerStockHolding.stock_id == stock.id))).scalar_one()
        portfolio = (await db_session.execute(select(PlayerPortfolio).where(
            PlayerPortfolio.game_participant_id == seat.id))).scalar_one()
        before = (holding.available_shares, holding.reserved_shares, portfolio.available_cash)
        counts = []
        for model in (Order, OrderExecution, CashLedgerEntry, ShareLedgerEntry):
            counts.append((await db_session.execute(select(func.count()).select_from(model))).scalar_one())
        real_place_order = square_off.place_order

        async def incomplete_after_real_financial_execution(*args, **kwargs):
            response, notices, affected = await real_place_order(*args, **kwargs)
            assert response.filled_quantity > 0
            # Inject a failed completion after real database settlement writes.
            response.remaining_quantity = 1
            return response, notices, affected

        monkeypatch.setattr(square_off, "place_order", incomplete_after_real_financial_execution)
        with pytest.raises(OrderValidationError, match="entire position"):
            await square_off.square_off_position(db_session, game_id=game.id,
                participant_id=seat.id, symbol=stock.symbol, position_side="LONG")
        await db_session.refresh(holding)
        await db_session.refresh(portfolio)
        assert (holding.available_shares, holding.reserved_shares, portfolio.available_cash) == before
        for model, count in zip((Order, OrderExecution, CashLedgerEntry, ShareLedgerEntry), counts):
            assert (await db_session.execute(select(func.count()).select_from(model))).scalar_one() == count


@pytest.mark.asyncio
async def test_exhausted_replay_is_not_accepted_for_execution(db_session):
    async with db_session.begin():
        game, _, _, _ = await _csv_only_game(db_session, "snapshot_exhaust")
        stock = (await db_session.execute(select(Stock).where(
            Stock.game_id == game.id, Stock.symbol == "INFY"))).scalar_one()
        ref = (await db_session.execute(select(MarketReferencePrice).where(
            MarketReferencePrice.game_id == game.id, MarketReferencePrice.stock_id == stock.id))).scalar_one()
        # The replay clock normally clamps at the trading phase duration.
        game.trading_duration_sec = 1_000_000
        now = game.trading_started_at + timedelta(days=10)
        with pytest.raises(OrderValidationError, match="unavailable or exhausted"):
            await capture_replay_execution_snapshot(db_session, game=game, stock=stock,
                reference_row=ref, now=now)


@pytest.mark.asyncio
async def test_real_partial_p2p_without_dealer_rolls_back_both_accounts(db_session, monkeypatch):
    """An actual partial P2P close must not commit when the remainder cannot fill."""
    from sqlalchemy import func
    from app.models.ledger import CashLedgerEntry, ShareLedgerEntry
    from app.models.order import Order, OrderExecution, Trade
    from app.models.portfolio import PlayerPortfolio, PlayerStockHolding
    from app.modules.auth.schemas import RegisterPlayerRequest
    from app.modules.auth.service import register_player, get_user_by_id
    from app.modules.matching import replay_snapshot
    from app.modules.matching.schemas import PlaceOrderRequest
    from app.modules.matching.service import place_order
    from app.modules.matching.square_off import square_off_position
    from app.modules.tournament.service import join_and_initialize_participant

    monkeypatch.setattr(replay_snapshot, "market_elapsed_seconds", lambda game, now: 0)
    async with db_session.begin():
        game, _, seller, _ = await _csv_only_game(db_session, "p2p_rollback")
        reg = await register_player(db_session, RegisterPlayerRequest(
            email="buyer_p2p_rollback@mtt.in", username="buyer_p2p_rollback",
            password="Password123!", display_name="Buyer"))
        buyer = await join_and_initialize_participant(db_session, game_id=game.id,
            user=await get_user_by_id(db_session, reg.user.user_id))
        stock = (await db_session.execute(select(Stock).where(
            Stock.game_id == game.id, Stock.symbol == "INFY"))).scalar_one()
        ref = (await db_session.execute(select(MarketReferencePrice).where(
            MarketReferencePrice.game_id == game.id, MarketReferencePrice.stock_id == stock.id))).scalar_one()
        # Match the source dataset's cent precision so an exact-price resting
        # participant order can genuinely match the replay market order.
        stock.tick_size = Decimal("0.01")
        tape = await capture_replay_execution_snapshot(db_session, game=game, stock=stock, reference_row=ref)
        assert tape.market_price % stock.tick_size == 0
        game.dealer_primary_liquidity = False
        resting, _, _ = await place_order(db_session, game_id=game.id, game_participant_id=buyer.id,
            req=PlaceOrderRequest(symbol=stock.symbol, intent="BUY_LONG", price_type="LIMIT",
                                  quantity=10, limit_price=tape.market_price))
        assert resting.filled_quantity == 0
        await db_session.flush()
        balances = {}
        for seat in (seller, buyer):
            pf = (await db_session.execute(select(PlayerPortfolio).where(
                PlayerPortfolio.game_participant_id == seat.id))).scalar_one()
            holding = (await db_session.execute(select(PlayerStockHolding).where(
                PlayerStockHolding.game_participant_id == seat.id,
                PlayerStockHolding.stock_id == stock.id))).scalar_one()
            balances[seat.id] = (pf, holding, pf.available_cash, pf.order_reserved_cash,
                                 holding.available_shares, holding.reserved_shares)
        models = (Order, OrderExecution, Trade, CashLedgerEntry, ShareLedgerEntry)
        counts = [(await db_session.execute(select(func.count()).select_from(model))).scalar_one() for model in models]
        from app.modules.matching import square_off as square_off_module
        actual_place_order = square_off_module.place_order
        observed = []

        async def observe_partial(*args, **kwargs):
            result = await actual_place_order(*args, **kwargs)
            observed.append((result[0].filled_quantity, len(result[1])))
            return result

        monkeypatch.setattr(square_off_module, "place_order", observe_partial)
        with pytest.raises(OrderValidationError, match="entire position"):
            await square_off_position(db_session, game_id=game.id, participant_id=seller.id,
                                      symbol=stock.symbol, position_side="LONG")
        assert observed == [(10, 1)]
        for pf, holding, cash, reserved, available, shares_reserved in balances.values():
            await db_session.refresh(pf)
            await db_session.refresh(holding)
            assert (pf.available_cash, pf.order_reserved_cash, holding.available_shares,
                    holding.reserved_shares) == (cash, reserved, available, shares_reserved)
        for model, before in zip(models, counts):
            assert (await db_session.execute(select(func.count()).select_from(model))).scalar_one() == before
        row = await db_session.get(Order, resting.id, populate_existing=True)
        assert row.filled_quantity == 0 and row.remaining_quantity == 10
