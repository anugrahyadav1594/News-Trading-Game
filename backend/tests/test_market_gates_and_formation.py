"""The CSV-only session gate and the one-second candle contract.

Two rules from the brief that previously had no regression coverage:

1. a session must not start unless every instrument replays a validated CSV
   dataset (no synthetic fallback, and no unmapped instrument);
2. a ten-second candle must form over exactly ten one-second steps, be
   deterministic for every observer, stay inside the immutable source record,
   and finalise to that record exactly.
"""

from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.core.exceptions import InvalidGamePhaseError
from app.models.game import Game
from app.models.market import MarketCandle, MarketDataRecord
from app.models.stock import Stock
from app.modules.auth.service import ensure_admin_user
from app.modules.market_data.ohlc import (
    CANDLE_INTERVAL_SEC,
    CANDLE_PIPS,
    CANDLE_UPDATE_SEC,
    Ohlc,
    formation_ohlc,
    formation_volume,
)
from app.modules.market_data.playback import (
    formation_elapsed_sec,
    forming_candle_key,
    load_context,
    market_snapshot_for,
)
from app.modules.settlement.service import start_main_trading
from app.modules.tournament.schemas import CreateGameRequest
from app.modules.tournament.service import create_game, join_and_initialize_participant
from tests.conftest import HISTORICAL_DIR, map_datasets_for_game

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------


def test_one_second_updates_inside_a_ten_second_candle():
    assert CANDLE_INTERVAL_SEC == 10
    assert CANDLE_UPDATE_SEC == 1
    assert CANDLE_PIPS == 10
    # Ten provisional seconds: 0..9 map onto the window, 10 is the next candle.
    assert [formation_elapsed_sec(s) for s in range(12)] == [0,1,2,3,4,5,6,7,8,9,0,1]


def test_formation_produces_a_distinct_picture_on_every_second():
    source = Ohlc(Decimal("100"), Decimal("112"), Decimal("94"), Decimal("106"))
    walk = [formation_ohlc(source, elapsed_in_candle=t, key="k") for t in range(10)]
    # Every step is a different candle, so the chart genuinely forms.
    assert len({(c.open, c.high, c.low, c.close) for c in walk}) == 10
    # t=0 opens flat at the source open.
    assert walk[0] == Ohlc(source.open, source.open, source.open, source.open)


def test_formation_is_deterministic_and_identical_for_two_observers():
    source = Ohlc(Decimal("250"), Decimal("260"), Decimal("240"), Decimal("255"))
    for t in range(11):
        a = formation_ohlc(source, elapsed_in_candle=t, key="obs:A:3")
        b = formation_ohlc(source, elapsed_in_candle=t, key="obs:A:3")
        assert a == b


def test_formation_never_leaves_the_source_envelope_and_finalises_exactly():
    source = Ohlc(Decimal("500"), Decimal("520"), Decimal("480"), Decimal("510"))
    for t in range(10):
        candle = formation_ohlc(source, elapsed_in_candle=t, key="env")
        assert source.low <= candle.low <= candle.high <= source.high
        assert candle.open == source.open
        assert candle.high >= max(candle.open, candle.close)
        assert candle.low <= min(candle.open, candle.close)
    # The tenth second IS the record -- bit for bit.
    assert formation_ohlc(source, elapsed_in_candle=10, key="env") == source


def test_provisional_volume_grows_to_the_record_total():
    volumes = [formation_volume(1000, elapsed_in_candle=t) for t in range(11)]
    assert volumes[0] == 0
    assert volumes == sorted(volumes)
    assert volumes[-1] == 1000


def test_the_formation_key_is_stable_per_instrument_and_candle():
    class _Ctx:
        seed = 7

        class stock:  # noqa: N801 - tiny stand-in for the ORM row
            symbol = "RELIANCE"

    first = forming_candle_key(_Ctx, 5)
    assert first == forming_candle_key(_Ctx, 5)
    assert first != forming_candle_key(_Ctx, 6)


# ---------------------------------------------------------------------------
# Session start gates (integration)
# ---------------------------------------------------------------------------


async def _lobby_game(session, tag: str):
    admin = await ensure_admin_user(
        session, email=f"gate_admin_{tag}@mtt.in", username=f"gate_admin_{tag}",
        password="AdminPass123!",
    )
    game = await create_game(
        session,
        CreateGameRequest(
            name=f"Gate {tag}", code=f"GATE-{tag.upper()}",
            trading_duration_sec=600, settlement_duration_sec=60,
        ),
        admin_user=admin,
    )
    # A session cannot start without a seat, so the gate fixtures seat one player.
    from app.modules.auth.schemas import RegisterPlayerRequest
    from app.modules.auth.service import get_user_by_id, register_player

    registration = await register_player(
        session,
        RegisterPlayerRequest(
            email=f"gate_player_{tag}@mtt.in", username=f"gate_player_{tag}",
            password="Password123!", display_name="Gate Player",
        ),
    )
    player = await get_user_by_id(session, registration.user.user_id)
    await join_and_initialize_participant(session, game_id=game.id, user=player)
    return admin, game


@pytest.mark.asyncio
async def test_session_start_is_refused_when_a_stock_has_no_dataset(db_session):
    """No synthetic fallback means no tape, so starting must fail loudly."""
    async with db_session.begin():
        admin, game = await _lobby_game(db_session, "nomap")
        with pytest.raises(InvalidGamePhaseError) as caught:
            await start_main_trading(db_session, game.id, admin_user=admin)
    message = str(caught.value)
    assert "no CSV dataset is mapped" in message
    # The message names the instruments so an administrator knows what to fix.
    assert "RELIANCE" in message


@pytest.mark.asyncio
async def test_session_starts_once_every_stock_is_mapped(db_session):
    async with db_session.begin():
        admin, game = await _lobby_game(db_session, "mapped")
        mapped = await map_datasets_for_game(db_session, game)
        assert len(mapped) >= 5
        started = await start_main_trading(db_session, game.id, admin_user=admin)
        stocks = (
            await db_session.execute(select(Stock).where(Stock.game_id == game.id))
        ).scalars().all()
    assert started.status == "MAIN_TRADING"
    assert len(stocks) == 5
    # Every instrument is backed by a dataset from the CSV directory.
    for filename in mapped.values():
        assert (HISTORICAL_DIR / filename).exists()


@pytest.mark.asyncio
async def test_a_spliced_dataset_blocks_the_session(db_session):
    """A valid-but-discontinuous file must be refused, not replayed.

    The corruption is written to a PRIVATE copy of a dataset, never to one of the
    shipped files' rows: imported datasets are shared, hash-keyed and cached, so
    editing a shared row in place would leak a fake 20 % gap into every later test
    in the session. Building the rows explicitly keeps this test hermetic.
    """
    from app.models.market import MarketDataSet
    from app.modules.market_data.configure import assign_dataset

    async with db_session.begin():
        admin, game = await _lobby_game(db_session, "spliced")
        await map_datasets_for_game(db_session, game)

        # A brand-new dataset object with hand-built rows: 30 records, one spliced.
        import uuid as _uuid

        dataset = MarketDataSet(
            source_filename=f"spliced_{_uuid.uuid4().hex[:8]}.csv",
            source_path="/synthetic/spliced.csv",
            sequence_column="Candle",
            source_format="csv",
            sha256=_uuid.uuid4().hex + _uuid.uuid4().hex,
            record_count=30,
            valid_record_count=30,
            rejected_record_count=0,
            validation_summary={"synthetic_test_fixture": True},
        )
        db_session.add(dataset)
        await db_session.flush()
        price = Decimal("1000.00")
        for seq in range(1, 31):
            opening = price
            if seq == 15:
                opening = price * Decimal("1.20")   # the splice
            closing = opening
            db_session.add(
                MarketDataRecord(
                    dataset_id=dataset.id,
                    sequence_no=seq,
                    source_date_value=f"SYNTH-{seq}",
                    open_price=opening,
                    high_price=max(opening, closing),
                    low_price=min(opening, closing),
                    close_price=closing,
                    source_values={"__source_row__": str(seq)},
                )
            )
            price = closing
        await db_session.flush()

        # Point one instrument of the game at the spliced file.
        victim = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "RELIANCE")
            )
        ).scalar_one()
        await assign_dataset(
            db_session, game=game, symbol=victim.symbol,
            dataset_id=dataset.id, historical_record_count=10,
        )

        with pytest.raises(InvalidGamePhaseError) as caught:
            await start_main_trading(db_session, game.id, admin_user=admin)
    message = str(caught.value)
    assert "not continuous" in message
    assert "RELIANCE" in message


# ---------------------------------------------------------------------------
# The forming candle in the authoritative path
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_the_forming_candle_is_served_per_second_and_final_row_is_exact(db_session):
    async with db_session.begin():
        admin, game = await _lobby_game(db_session, "form")
        await map_datasets_for_game(db_session, game)
        await start_main_trading(db_session, game.id, admin_user=admin)
        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "RELIANCE")
            )
        ).scalar_one()
        game_row = (await db_session.execute(select(Game).where(Game.id == game.id))).scalar_one()
        ctx = await load_context(db_session, game_row, stock)
        anchor = game_row.trading_started_at
        assert anchor is not None

        target = 1
        source = ctx.live_sources[ctx.historical_record_count + target + 1][0]
        observed = []
        for within in range(CANDLE_INTERVAL_SEC):
            now = anchor + timedelta(seconds=target * CANDLE_INTERVAL_SEC + within + 0.001)
            snap = await market_snapshot_for(db_session, game=game_row, stock=stock, now=now)
            candle = snap["candle"]
            observed.append((candle["open"], candle["high"], candle["low"], candle["close"]))
            assert candle["formation_elapsed_sec"] == within
            assert Decimal(str(candle["open"])) == Decimal(str(source.open))
            # The immutable target travels beside the provisional candle.
            assert candle["source_final_ohlc"]["close"] == float(source.close)
        assert len(set(observed)) > 1, "the candle must form over its window"

        # Roll the clock past the boundary: the completed row is the source record.
        final_now = anchor + timedelta(seconds=(target + 1) * CANDLE_INTERVAL_SEC + 3)
        from app.modules.market_data.playback import playback_stock

        await playback_stock(
            db_session, game=game_row, stock=stock,
            elapsed_sec=(target + 1) * CANDLE_INTERVAL_SEC + 3, now=final_now,
        )
        await db_session.flush()
        stored = (
            await db_session.execute(
                select(MarketCandle).where(
                    MarketCandle.game_id == game.id,
                    MarketCandle.stock_id == stock.id,
                    MarketCandle.candle_index == target,
                )
            )
        ).scalar_one()
    assert stored.is_final is True
    # Finalised exactly: the source columns are the dataset row, unmodified.
    assert Decimal(stored.source_open) == source.open
    assert Decimal(stored.source_high) == source.high
    assert Decimal(stored.source_low) == source.low
    assert Decimal(stored.source_close) == source.close


@pytest.mark.asyncio
async def test_a_forming_candle_is_never_persisted(db_session):
    """Only a completed candle is written, so a provisional value cannot become history."""
    async with db_session.begin():
        admin, game = await _lobby_game(db_session, "nopersist")
        await map_datasets_for_game(db_session, game)
        await start_main_trading(db_session, game.id, admin_user=admin)
        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "INFY")
            )
        ).scalar_one()
        game_row = (await db_session.execute(select(Game).where(Game.id == game.id))).scalar_one()
        anchor = game_row.trading_started_at
        # Mid-window: pure read.
        now = anchor + timedelta(seconds=1 * CANDLE_INTERVAL_SEC + 4.001)
        await market_snapshot_for(db_session, game=game_row, stock=stock, now=now)
        rows = (
            await db_session.execute(
                select(MarketCandle).where(
                    MarketCandle.game_id == game.id,
                    MarketCandle.stock_id == stock.id,
                )
            )
        ).scalars().all()
    assert rows == [], "a read must never write a provisional candle"
