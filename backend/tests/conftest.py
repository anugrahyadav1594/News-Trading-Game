import os
import tempfile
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
