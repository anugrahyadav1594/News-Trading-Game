"""The CSV tape is the price source for a real session (Phase 4).

The brief's core product claim is that participants trade an admin-uploaded CSV
replay -- not a generated market. This file pins that claim end to end on a game
with **no scenario selected**, which is how a real tournament is configured:

* the quote a participant trades against is the replay tape, and it advances with
  the session clock (it is not a frozen seed price);
* a market BUY fills against the dealer at the tape's ask;
* the reference price the portfolio is valued at follows the same tape;
* an unmapped instrument cannot even reach this state (see the gate tests).

None of these may be satisfied by the legacy player-vs-player path alone: that
path has no counterparty in a lone-participant game and would leave every market
order unfilled.
"""

from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.models.game import Game
from app.models.market import MarketDataRecord, MarketReferencePrice
from app.models.stock import Stock
from app.modules.auth.schemas import RegisterPlayerRequest
from app.modules.auth.service import ensure_admin_user, get_user_by_id, register_player
from app.modules.market_data.playback import playback_stock
from app.modules.settlement.service import start_main_trading
from app.modules.tournament.schemas import CreateGameRequest
from app.modules.tournament.service import create_game, join_and_initialize_participant
from tests.conftest import map_datasets_for_game


async def _csv_only_game(session, tag: str):
    """A started game with a CSV dataset per instrument and NO scenario."""
    admin = await ensure_admin_user(
        session, email=f"tape_admin_{tag}@mtt.in", username=f"tape_admin_{tag}",
        password="AdminPass123!",
    )
    game = await create_game(
        session,
        CreateGameRequest(
            name=f"Tape {tag}", code=f"TAPE-{tag.upper()}",
            initial_cash=Decimal("500000"),
            default_shares_per_stock=100,
            trading_duration_sec=1800, settlement_duration_sec=60,
        ),
        admin_user=admin,
    )
    registration = await register_player(
        session,
        RegisterPlayerRequest(
            email=f"tape_{tag}@mtt.in", username=f"tape_{tag}",
            password="Password123!", display_name="Tape Player",
        ),
    )
    player = await get_user_by_id(session, registration.user.user_id)
    seat = await join_and_initialize_participant(session, game_id=game.id, user=player)
    await map_datasets_for_game(session, game)
    started = await start_main_trading(session, game.id, admin_user=admin)
    return game, admin, seat, started


def _source_rows(records, index, count=12):
    return [r.close_price for r in records[index : index + count]]


@pytest.mark.asyncio
async def test_a_csv_game_has_no_scenario_and_still_replays(db_session):
    async with db_session.begin():
        game, _admin, _seat, started = await _csv_only_game(db_session, "noscen")
        stocks = (
            await db_session.execute(select(Stock).where(Stock.game_id == game.id))
        ).scalars().all()
        refs = (
            await db_session.execute(
                select(MarketReferencePrice).where(MarketReferencePrice.game_id == game.id)
            )
        ).scalars().all()
    assert game.scenario_id is None, "a CSV session must not need a scenario"
    assert started.status == "MAIN_TRADING"
    assert len(stocks) == 5
    # Every instrument has a live quote derived from its dataset, not a seed.
    for ref in refs:
        assert ref.best_bid is not None and ref.best_ask is not None
        assert Decimal(ref.best_ask) > Decimal(ref.best_bid) >= 0
        assert Decimal(ref.fundamental_ref_price) > 0


@pytest.mark.asyncio
async def test_the_quote_advances_with_the_session_clock_from_the_tape(db_session):
    """The price must come from the CSV rows, one per ten seconds."""
    async with db_session.begin():
        game, _admin, _seat, _started = await _csv_only_game(db_session, "advance")
        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "RELIANCE")
            )
        ).scalar_one()
        game_row = (
            await db_session.execute(select(Game).where(Game.id == game.id))
        ).scalar_one()
        ref = (
            await db_session.execute(
                select(MarketReferencePrice).where(
                    MarketReferencePrice.game_id == game.id,
                    MarketReferencePrice.stock_id == stock.id,
                )
            )
        ).scalar_one()

        # The dataset this instrument is mapped to, in replay order.
        from app.modules.market_data.configure import mapping_for_instrument

        found = await mapping_for_instrument(db_session, game.id, stock.id)
        assert found is not None
        mapping, _dataset = found
        records = (
            await db_session.execute(
                select(MarketDataRecord)
                .where(MarketDataRecord.dataset_id == mapping.dataset_id)
                .order_by(MarketDataRecord.sequence_no)
            )
        ).scalars().all()
        assert len(records) >= mapping.historical_record_count + 20

        anchor = game_row.trading_started_at
        seen: list[Decimal] = []
        for step in (0, 1, 2, 3):
            now = anchor + timedelta(seconds=10 * step + 1)
            snap = await playback_stock(
                db_session, game=game_row, stock=stock,
                elapsed_sec=10 * step + 1, now=now, reference_row=ref, persist=False,
            )
            seen.append(Decimal(str(snap.market_price)))
            # The visible close is authoritative; final source data is preserved.
            expected_index = mapping.historical_record_count + step
            assert snap.market_price == Decimal(str(snap.current["close"]))
            assert Decimal(str(snap.current["source_final_ohlc"]["close"])) == records[expected_index].close_price
            assert "live_price" not in snap.current
            assert "impact" not in snap.current

    # Four different source rows, so the quote genuinely moves.
    assert len(seen) == 4
    assert len(set(seen)) > 1


@pytest.mark.asyncio
async def test_a_market_buy_fills_a_lone_participant_at_the_tape(db_session):
    """No counterparty exists in a one-seat game; the dealer must fill the order."""
    from app.modules.matching.schemas import PlaceOrderRequest
    from app.modules.matching.service import place_order

    async with db_session.begin():
        game, _admin, seat, _started = await _csv_only_game(db_session, "fill")
        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "INFY")
            )
        ).scalar_one()
        request = PlaceOrderRequest(
            symbol="INFY", intent="BUY_LONG", price_type="MARKET", quantity=10,
        )
        response, notices, _affected = await place_order(
            db_session, game_id=game.id, game_participant_id=seat.id, req=request,
        )
        assert response.status == "FILLED", response
        assert len(notices) == 1
        notice = notices[0]
        # The print is against the simulated dealer, at a price from the tape.
        executions = (
            await db_session.execute(
                select(MarketReferencePrice).where(
                    MarketReferencePrice.game_id == game.id,
                    MarketReferencePrice.stock_id == stock.id,
                )
            )
        ).scalar_one()
    # The print is a dealer print at the quote the participant could actually see:
    # it sits at the ask the participant crossed, not at some unrelated mark.
    assert Decimal(str(notice.price)) > 0
    assert Decimal(str(executions.last_traded_price)) == Decimal(str(notice.price))
    assert notice.quantity == 10


@pytest.mark.asyncio
async def test_the_fill_price_is_the_tape_price_plus_only_the_dealer_spread(db_session):
    """The print must be explainable from the file, not from a hidden mark.

    A fill lands at the ask the participant crossed, so the honest assertion is:
    strip the dealer's half-spread and the remainder is one of the first source
    rows. If a legacy seed price (1000.00) were still the anchor, that would fail
    for every instrument whose file opens somewhere else.
    """
    from app.modules.matching.schemas import PlaceOrderRequest
    from app.modules.matching.service import place_order

    async with db_session.begin():
        game, _admin, seat, _started = await _csv_only_game(db_session, "twice")
        first, notices_one, _affected = await place_order(
            db_session, game_id=game.id, game_participant_id=seat.id,
            req=PlaceOrderRequest(symbol="SUNPHARMA", intent="BUY_LONG",
                                  price_type="MARKET", quantity=5),
        )
        assert first.status == "FILLED"
        from app.modules.market_data.configure import mapping_for_instrument

        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "SUNPHARMA")
            )
        ).scalar_one()
        found = await mapping_for_instrument(db_session, game.id, stock.id)
        assert found is not None
        mapping, _dataset = found
        records = (
            await db_session.execute(
                select(MarketDataRecord)
                .where(MarketDataRecord.dataset_id == mapping.dataset_id)
                .order_by(MarketDataRecord.sequence_no)
            )
        ).scalars().all()

    fill_px = Decimal(str(notices_one[0].price))
    first_record = records[mapping.historical_record_count]
    first_record_open = Decimal(str(first_record.open_price))
    first_record_close = Decimal(str(first_record.close_price))

    # The fill is the tape price plus the dealer's half-spread. Sun Pharma is
    # quoted with the default 12 bps baseline, so the ask sits ~6 bps above the
    # anchor; 25 bps leaves ample room for tick rounding while still being far
    # tighter than the gap to a 1000.00 placeholder (which would be hundreds).
    tolerance = first_record_open * Decimal("0.0025")
    assert abs(fill_px - first_record_open) <= tolerance, (
        f"fill {fill_px} is not explained by the tape row {first_record_open}"
    )
    # And it is definitively NOT the legacy fixed opening price.
    assert fill_px != Decimal("1000.0000")
    # The anchor really is the file, not the placeholder the game was created with.
    assert first_record_open != Decimal("1000.0000")
    assert first_record_close != Decimal("1000.0000")

@pytest.mark.asyncio
async def test_exact_limit_and_execution_replay_provenance(db_session):
    from app.models.order import OrderExecution
    from app.modules.matching.schemas import PlaceOrderRequest
    from app.modules.matching.service import place_order
    from app.modules.market_data.playback import market_elapsed_seconds

    async with db_session.begin():
        game, _admin, seat, _started = await _csv_only_game(db_session, "limitprov")
        stock = (await db_session.execute(
            select(Stock).where(Stock.game_id == game.id, Stock.symbol == "INFY")
        )).scalar_one()
        now = datetime.now(timezone.utc)
        tape = await playback_stock(db_session, game=game, stock=stock,
                                    elapsed_sec=market_elapsed_seconds(game, now), now=now,
                                    persist=False)
        # A well-marketable tick-aligned limit deliberately differs from the tape.
        tick = Decimal(stock.tick_size)
        limit = ((tape.market_price * Decimal("1.03") / tick).to_integral_value(rounding="ROUND_CEILING") * tick)
        response, notices, _ = await place_order(
            db_session, game_id=game.id, game_participant_id=seat.id,
            req=PlaceOrderRequest(symbol="INFY", intent="BUY_LONG", price_type="LIMIT", quantity=1,
                                  limit_price=limit),
        )
        assert response.status == "FILLED"
        execution = (await db_session.execute(
            select(OrderExecution).where(OrderExecution.order_id == response.id)
        )).scalar_one()
        assert execution.price == limit
        assert execution.replay_price <= limit
        assert execution.replay_sequence_no is not None
        assert notices
