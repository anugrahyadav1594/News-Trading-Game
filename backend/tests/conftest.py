import os
import tempfile
from decimal import Decimal
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

os.environ["AUTO_SEED_DEMO"] = "false"
os.environ["USE_FAKE_REDIS_FALLBACK"] = "true"
os.environ["ORDER_RATE_LIMIT_PER_10S"] = "10000"

from app.core.redis_bus import redis_bus
from app.db.session import close_db_engine, get_session_factory, init_db_engine
from app.main import apply_alembic_migrations_async, create_app


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def test_app():
    tmp_pg = tempfile.mkdtemp(prefix="mtt_pg_pytest_")
    os.environ["EMBEDDED_POSTGRES_DIR"] = tmp_pg
    os.environ["USE_EMBEDDED_POSTGRES"] = "true"

    from app.core.config import get_settings
    get_settings.cache_clear()

    import pgserver
    pg_srv = pgserver.get_server(tmp_pg)
    async_uri = pg_srv.get_uri().replace("postgresql://", "postgresql+asyncpg://", 1)
    engine = init_db_engine(async_uri)
    await apply_alembic_migrations_async(engine)

    await redis_bus.connect()
    app = create_app()

    yield app

    await redis_bus.close()
    await close_db_engine()
    pg_srv.cleanup()


@pytest_asyncio.fixture(loop_scope="session")
async def db_session(test_app):
    factory = get_session_factory()
    async with factory() as session:
        yield session


@pytest_asyncio.fixture(loop_scope="session")
async def api_client(test_app):
    transport = ASGITransport(app=test_app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        yield client


# ---------------------------------------------------------------------------
# CSV mapping helper
# ---------------------------------------------------------------------------
# A playable session must replay a validated dataset for every instrument: there
# is no synthetic fallback any more, so `start_main_trading` refuses a game whose
# stocks are unmapped. Tests that need a running session therefore map the shipped
# five CSV sets (one per stock, which is what the product does) instead of
# silently relying on generated prices.
import pathlib as _pathlib

HISTORICAL_DIR = _pathlib.Path(__file__).resolve().parents[2] / "data" / "market" / "historical"


async def map_datasets_for_game(session, game) -> dict[str, str]:
    """Import the shipped CSV sets and map one to each stock of ``game``.

    Returns ``{symbol: dataset_filename}``. Idempotent: the importer keys on the
    file hash, so repeated calls reuse the existing dataset rows.
    """
    from sqlalchemy import func, select

    from app.models.market import MarketDataRecord, MarketDataSet
    from app.models.stock import Stock
    from app.modules.market_data.configure import assign_dataset
    from app.modules.market_data.ingestion import import_market_data_directory

    await import_market_data_directory(session, HISTORICAL_DIR)
    # Longest first: the shipped 540-row sets are the intended fixtures, and a
    # short workbook (the 64-row beta file, also in this directory) cannot host a
    # useful 80-row historical split.
    datasets = sorted(
        (await session.execute(select(MarketDataSet))).scalars().all(),
        key=lambda d: (-int(d.valid_record_count or 0), d.source_filename),
    )
    if not datasets:
        raise RuntimeError(f"no market datasets found in {HISTORICAL_DIR}")
    stocks = list(
        (
            await session.execute(
                select(Stock).where(Stock.game_id == game.id).order_by(Stock.symbol)
            )
        ).scalars().all()
    )
    mapping: dict[str, str] = {}
    # One dataset per instrument, and a dataset may only drive one instrument of a
    # game, so the pairing is positional and stable.
    for index, stock in enumerate(stocks):
        dataset = datasets[index % len(datasets)]
        count = int(
            (
                await session.execute(
                    select(MarketDataRecord.id)
                    .where(MarketDataRecord.dataset_id == dataset.id)
                    .limit(1)
                )
            ).scalar_one_or_none()
            is not None
        )
        if not count:
            continue
        # The split must leave at least one row for live playback, so it is derived
        # from the file rather than hardcoded: shipped sets differ in length.
        total = int(
            (
                await session.execute(
                    select(func.count(MarketDataRecord.id)).where(
                        MarketDataRecord.dataset_id == dataset.id
                    )
                )
            ).scalar_one()
        )
        split = max(1, min(80, total - 1))
        await assign_dataset(
            session,
            game=game,
            symbol=stock.symbol,
            dataset_id=dataset.id,
            historical_record_count=split,
        )
        mapping[stock.symbol] = dataset.source_filename
    return mapping


async def map_datasets_via_api(api_client, game_id, admin_headers, *, split: int = 80) -> list[str]:
    """Map one shipped CSV set to each stock of ``game_id`` through the admin API.

    This is the path an administrator actually uses -- import, list, then PUT the
    mapping -- so tests that exercise HTTP fixtures validate the real workflow
    rather than reaching into the session. Returns the mapped symbols.
    """
    imported = await api_client.post("/api/v1/admin/market-data/import", headers=admin_headers)
    assert imported.status_code == 200, imported.text
    listed = await api_client.get("/api/v1/admin/market-data/datasets", headers=admin_headers)
    assert listed.status_code == 200, listed.text
    datasets = sorted(
        (d for d in listed.json()["datasets"] if d["valid_record_count"] >= split + 1),
        key=lambda d: (-int(d["valid_record_count"]), d["filename"]),
    )
    assert datasets, "no usable market dataset was imported"

    # ``/stocks`` returns a bare list, not an envelope.
    watchlist = await api_client.get(f"/api/v1/games/{game_id}/stocks", headers=admin_headers)
    assert watchlist.status_code == 200, watchlist.text
    body = watchlist.json()
    rows = body["stocks"] if isinstance(body, dict) else body
    symbols = sorted(item["symbol"] for item in rows)

    mapped: list[str] = []
    for index, symbol in enumerate(symbols):
        dataset = datasets[index % len(datasets)]
        # Never ask for more history than the file can give while still leaving a
        # live row: the shipped sets differ in length.
        usable = max(1, min(split, int(dataset["valid_record_count"]) - 1))
        response = await api_client.put(
            f"/api/v1/admin/games/{game_id}/market-data",
            headers=admin_headers,
            json={
                "symbol": symbol,
                "dataset_id": dataset["id"],
                "historical_record_count": usable,
                "reason": "test fixture: map CSV dataset",
            },
        )
        assert response.status_code == 200, response.text
        mapped.append(symbol)
    return mapped


async def map_flat_dataset_for_game(
    session,
    game,
    *,
    price: str = "1000.0000",
    rows: int = 300,
    historical: int = 80,
    later_price: str | None = None,
) -> str:
    """Map a synthetic FLAT dataset to every instrument of ``game``.

    Some regressions are about accounting arithmetic -- short proceeds, margin
    collateral, realised P&L -- and they assert exact rupee outcomes (₹50,000 of
    proceeds on 50 shares at ₹1,000). The tape is now the price source, so those
    assertions only hold if the tape really is flat at the price they assume.

    This builds a NEW dataset at that price rather than editing one of the shipped
    files: imported datasets are shared and hash-keyed, and rewriting a shared row
    would leak a fake price into every other test in the session (and would violate
    the rule that historical source OHLC is never mutated).

    Returns the synthetic dataset's filename.
    """
    import uuid as _uuid

    from app.models.market import MarketDataRecord, MarketDataSet
    from app.modules.market_data.configure import assign_dataset

    px = Decimal(price)
    # ``later_price`` makes the tape step to a different level part-way through the
    # historical block, so a test can exercise a genuine price move (a short covered
    # after the market fell) without pinning quotes by hand. The step is a real
    # source row, not a rewrite: the tape is still the only price source.
    later = Decimal(later_price) if later_price is not None else None
    # The step happens at the LIVE boundary: the historical block (which the opening
    # quote and the pre-session chart are built from) is flat at ``price``, and the
    # replay walks to ``later`` over the live rows. A sudden jump would be a genuine
    # discontinuity and the session-start gate refuses a spliced tape -- correctly --
    # so the walk is gradual, which is what a real file looks like.
    step_at = historical

    from sqlalchemy import select

    from app.models.stock import Stock

    filenames: list[str] = []
    # One dataset PER INSTRUMENT: ``assign_dataset`` deliberately un-maps any other
    # instrument using the same file (two equities must not share one trajectory),
    # so reusing a single flat file here would leave four instruments unmapped.
    for stock in (
        await session.execute(select(Stock).where(Stock.game_id == game.id))
    ).scalars().all():
        dataset = MarketDataSet(
            source_filename=f"flat_{stock.symbol}_{_uuid.uuid4().hex[:8]}.csv",
            source_path="/synthetic/flat.csv",
            sequence_column="Candle",
            source_format="csv",
            sha256=_uuid.uuid4().hex + _uuid.uuid4().hex,
            record_count=rows,
            valid_record_count=rows,
            rejected_record_count=0,
            validation_summary={"synthetic_test_fixture": True, "flat_price": str(px)},
        )
        session.add(dataset)
        await session.flush()
        for seq in range(1, rows + 1):
            if later is None:
                level = px
            elif seq <= step_at:
                level = px
            elif seq <= step_at + 2:
                # A short flat hold at the opening level, so orders placed at the
                # opening bell genuinely meet a ₹price quote before the move starts.
                level = px
            else:
                # Linear walk from px to later across the remaining rows, snapped to
                # a 0.05 grid so every row is still a valid tick-aligned price.
                span = max(1, 20)
                frac = min(Decimal(1), Decimal(min(seq - step_at - 2, span)) / Decimal(span))
                raw = px + (later - px) * frac
                level = (raw / Decimal("0.05")).to_integral_value(rounding="ROUND_FLOOR") * Decimal("0.05")
            session.add(
                MarketDataRecord(
                    dataset_id=dataset.id,
                    sequence_no=seq,
                    source_date_value=f"FLAT-{seq}",
                    open_price=level,
                    high_price=level,
                    low_price=level,
                    close_price=level,
                    source_values={"__source_row__": str(seq)},
                )
            )
        await session.flush()

        await assign_dataset(
            session,
            game=game,
            symbol=stock.symbol,
            dataset_id=dataset.id,
            historical_record_count=historical,
        )
        filenames.append(dataset.source_filename)
    await session.flush()
    return filenames[0] if filenames else ""
