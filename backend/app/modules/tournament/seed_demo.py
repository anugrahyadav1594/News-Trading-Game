import logging
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.models.game import Game
from app.models.user import User
from app.modules.auth.schemas import RegisterPlayerRequest
from app.modules.auth.service import ensure_admin_user, get_user_by_id, register_player
from app.modules.news.service import ensure_builtin_news_categories
from app.modules.settlement.service import start_main_trading
from app.modules.tournament.schemas import CreateGameRequest
from app.modules.tournament.service import create_game, join_and_initialize_participant

logger = logging.getLogger(__name__)

DEMO_PLAYERS = [
    ("aarav@mtt.in", "aarav_mehta", "Aarav Mehta", "IIT Bombay"),
    ("diya@mtt.in", "diya_kulkarni", "Diya Kulkarni", "IIM Ahmedabad"),
    ("rohan@mtt.in", "rohan_deshmukh", "Rohan Deshmukh", "VJTI Mumbai"),
    ("ananya@mtt.in", "ananya_iyer", "Ananya Iyer", "ISI Kolkata"),
    ("kabir@mtt.in", "kabir_shah", "Kabir Shah", "JBIMS Mumbai"),
    ("meera@mtt.in", "meera_nair", "Meera Nair", "BITS Pilani"),
]


async def ensure_demo_tournament_seeded(session: AsyncSession) -> None:
    """
    Development-only idempotent seed for built-in news categories, a demo admin and
    six demo player accounts, plus one active scenario game and one lobby game.
    Market paths and news for the active game come exclusively from its persisted
    approved scenario; no participant fills or unrelated headlines are fabricated.
    """
    settings = get_settings()
    await ensure_builtin_news_categories(session)

    admin = await ensure_admin_user(
        session,
        email=settings.DEFAULT_ADMIN_EMAIL,
        username="mtt_director",
        password=settings.DEFAULT_ADMIN_PASSWORD,
    )

    # Keep demo credentials provisioned even when a previous startup already
    # created the game. The old early-return skipped account creation entirely.
    for email, uname, dname, inst in DEMO_PLAYERS:
        existing_user = (await session.execute(select(User).where(User.email == email))).scalar_one_or_none()
        if existing_user is None:
            await register_player(
                session,
                RegisterPlayerRequest(
                    email=email,
                    username=uname,
                    password="MttPlayer@2026!",
                    display_name=dname,
                    institution=inst,
                ),
            )

    existing_live = (
        await session.execute(select(Game).where(Game.code == "MTT-ROUND1"))
    ).scalar_one_or_none()
    if existing_live is not None:
        return

    # 1. Create active tournament game MTT-ROUND1
    live_game = await create_game(
        session,
        CreateGameRequest(
            name="Mumbai Trading Tournament — Round 1 Live Championship",
            code="MTT-ROUND1",
            trading_duration_sec=2700,
            settlement_duration_sec=300,
        ),
        admin_user=admin,
    )

    # 2. Create upcoming lobby game MTT-LOBBY
    lobby_game = await create_game(
        session,
        CreateGameRequest(
            name="Mumbai Trading Tournament — Evening Qualifier Heat",
            code="MTT-LOBBY",
            trading_duration_sec=2700,
            settlement_duration_sec=300,
        ),
        admin_user=admin,
    )

    for email, uname, dname, inst in DEMO_PLAYERS:
        u = (await session.execute(select(User).where(User.email == email))).scalar_one_or_none()
        if u is None:
            reg = await register_player(
                session,
                RegisterPlayerRequest(
                    email=email,
                    username=uname,
                    password="MttPlayer@2026!",
                    display_name=dname,
                    institution=inst,
                ),
            )
            u = await get_user_by_id(session, reg.user.user_id)
        else:
            u = await get_user_by_id(session, u.id)

        await join_and_initialize_participant(session, game_id=live_game.id, user=u)
        await join_and_initialize_participant(session, game_id=lobby_game.id, user=u)

    # A playable session replays validated CSV data, so the demo games are mapped
    # to the shipped five sets before they start. Without this the seeder would
    # create a running tournament with nothing to replay -- which the start gate
    # now refuses (correctly).
    from app.modules.market_data.configure import assign_dataset
    from app.modules.market_data.ingestion import DEFAULT_HISTORICAL_DIR, import_market_data_directory
    from app.models.market import MarketDataRecord, MarketDataSet
    from app.models.stock import Stock

    await import_market_data_directory(session, DEFAULT_HISTORICAL_DIR)
    datasets = list(
        (
            await session.execute(select(MarketDataSet).order_by(MarketDataSet.source_filename))
        )
        .scalars()
        .all()
    )
    for demo_game in (live_game, lobby_game):
        stocks = list(
            (
                await session.execute(
                    select(Stock).where(Stock.game_id == demo_game.id).order_by(Stock.symbol)
                )
            )
            .scalars()
            .all()
        )
        for index, stock in enumerate(stocks):
            if not datasets:
                break
            dataset = datasets[index % len(datasets)]
            has_rows = (
                await session.execute(
                    select(MarketDataRecord.id)
                    .where(MarketDataRecord.dataset_id == dataset.id)
                    .limit(1)
                )
            ).scalar_one_or_none() is not None
            if not has_rows:
                continue
            await assign_dataset(
                session,
                game=demo_game,
                symbol=stock.symbol,
                dataset_id=dataset.id,
                historical_record_count=80,
            )

    # Starting this game persists its complete seeded trajectory and its
    # scenario-aligned news schedule. The worker advances both independently
    # of connected players; the seed process does not create executions.
    await start_main_trading(session, live_game.id, admin_user=admin)

    logger.info(
        "Seeded demo MTT tournament games (MTT-ROUND1 live & MTT-LOBBY)",
        extra={"structured": {"live_game_id": str(live_game.id), "lobby_game_id": str(lobby_game.id)}},
    )
