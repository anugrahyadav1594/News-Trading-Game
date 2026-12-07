import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any
from fastapi import APIRouter, Depends, Query
from sqlalchemy import asc, desc, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_active_participant_seat, get_current_user, require_admin
from app.core.decimal_utils import HUNDRED, ZERO, round_to_tick, to_dec
from app.core.exceptions import ResourceNotFoundError
from app.core.redis_bus import redis_bus
from app.db.session import atomic_tx, get_db_session
from app.models.enums import (
    GameStatus,
    LeaderboardSnapshotType,
    NewsApprovalStatus,
    OrderStatus,
    UserRole,
)
from app.models.game import Game, GameParticipant, InitialAllocation
from app.models.leaderboard import LeaderboardSnapshot
from app.models.market import MarketPriceHistory, MarketReferencePrice
from app.models.news import EventImpactMapping, NewsEvent, NewsRelease
from app.models.order import Order, Trade
from app.models.portfolio import PlayerPortfolio, PlayerStockHolding
from app.models.shorting import BorrowingPoolInventory, ShortPosition
from app.models.stock import CompanyProfile, Stock
from app.models.user import User
from app.modules.accounting.service import compute_participant_valuation
from app.modules.matching.service import get_order_book_depth, serialize_order
from app.modules.market_data.playback import (
    get_market_candle_series,
    market_elapsed_seconds,
    market_snapshot_for,
    playback_stock,
    snapshot_payload,
)
from app.modules.settlement.service import build_and_persist_leaderboard
from app.modules.shorting.service import compute_short_position_metrics
from app.modules.tournament.service import (
    compute_clock_state,
    join_and_initialize_participant,
)

router = APIRouter(prefix="/games", tags=["games & market"])


def _serialize_game_summary(game: Game, participant_count: int, joined: bool = False) -> dict[str, Any]:
    clock = compute_clock_state(game)
    return {
        "id": str(game.id),
        "code": game.code,
        "name": game.name,
        "status": game.status,
        "trading_duration_sec": game.trading_duration_sec,
        "settlement_duration_sec": game.settlement_duration_sec,
        "scheduled_start_at": game.scheduled_start_at.isoformat() if game.scheduled_start_at else None,
        "trading_started_at": game.trading_started_at.isoformat() if game.trading_started_at else None,
        "settlement_started_at": game.settlement_started_at.isoformat() if game.settlement_started_at else None,
        "completed_at": game.completed_at.isoformat() if game.completed_at else None,
        "initial_cash": str(game.initial_cash),
        "scenario_id": str(game.scenario_id) if game.scenario_id else None,
        "scenario_version": game.scenario_version,
        "scenario_seed": game.scenario_seed,
        "market_history_minutes": game.market_history_minutes,
        "default_opening_price": str(game.default_opening_price),
        "default_shares_per_stock": game.default_shares_per_stock,
        "initial_net_worth": str(game.initial_net_worth),
        "initial_margin_ratio": str(game.initial_margin_ratio),
        "maintenance_margin_ratio": str(game.maintenance_margin_ratio),
        "short_position_limit_per_stock": game.short_position_limit_per_stock,
        "default_short_pool_shares": game.default_short_pool_shares,
        "allow_simultaneous_long_short": game.allow_simultaneous_long_short,
        "market_order_collar_pct": str(game.market_order_collar_pct),
        "simulation_volatility_scale": str(game.simulation_volatility_scale),
        "simulation_sentiment_scale": str(game.simulation_sentiment_scale),
        "participant_count": participant_count,
        "joined": joined,
        "clock": clock.model_dump(mode="json"),
        "simulation_disclaimer": "MTT TOURNAMENT SIMULATION — ALL PRICES, NEWS & TRADES ARE 100% FICTIONAL.",
    }


async def build_stocks_watchlist(
    session: AsyncSession,
    game_id: uuid.UUID,
    *,
    now: datetime | None = None,
    game: Game | None = None,
    candle_states: dict[str, dict[str, Any]] | None = None,
    prefetched_rows: dict[uuid.UUID, tuple[Any, Any, Any, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Price strip for the terminal.

    ``candle_states`` lets a caller that already resolved the current candle (the
    authoritative one-second tick) reuse it instead of recomputing every instrument
    a second time; that duplicate pass was ~48 ms and 24 queries of every tick.
    """
    if game is None:
        game = (
            await session.execute(select(Game).where(Game.id == game_id))
        ).scalar_one_or_none()
    if game is None:
        return []
    now = now or datetime.now(timezone.utc)
    if prefetched_rows is not None:
        # The tick already loaded (and locked) these rows; re-reading them was the
        # second full join of every second.
        rows = [prefetched_rows[key] for key in sorted(prefetched_rows, key=lambda k: prefetched_rows[k][0].symbol)]
    else:
        rows = (
            await session.execute(
                select(Stock, MarketReferencePrice, BorrowingPoolInventory, CompanyProfile)
                .join(
                    MarketReferencePrice,
                    (MarketReferencePrice.stock_id == Stock.id) & (MarketReferencePrice.game_id == game_id),
                )
                .join(
                    BorrowingPoolInventory,
                    (BorrowingPoolInventory.stock_id == Stock.id) & (BorrowingPoolInventory.game_id == game_id),
                )
                .join(CompanyProfile, CompanyProfile.stock_id == Stock.id)
                .where(Stock.game_id == game_id)
                .order_by(Stock.symbol)
            )
        ).all()

    started_for_candles = game.trading_started_at is not None and game.status in (
        GameStatus.MAIN_TRADING.value,
        GameStatus.PAUSED.value,
        GameStatus.SHORT_SETTLEMENT.value,
    )
    out: list[dict[str, Any]] = []
    for st, ref, pool, prof in rows:
        open_px = to_dec(st.opening_price)
        # The official mark is the candle price published by the market-data engine
        # once per second by the worker; the read path never rewrites it.
        mtm = to_dec(ref.official_mtm_price)
        # The traded price shown to players is the authoritative market mark
        # (candle close / live formation price). The last traded price is a
        # separate field and is only present after a real execution.
        market_px = mtm
        chg = to_dec(market_px - open_px)
        chg_pct = to_dec((chg / open_px) * HUNDRED) if open_px > ZERO else ZERO
        candle_state = (candle_states or {}).get(st.symbol)
        if candle_state is None:
            candle_state = await market_snapshot_for(
                session,
                game=game,
                stock=st,
                now=now,
                reference_row=ref,
                persist_progress=started_for_candles,
            )
        # Publish the executable quote pair for exactly the price being displayed.
        # The worker settles the stored book once per second; deriving the displayed
        # pair from the same candle price removes any visible lag between the chart,
        # the price strip and the order book.
        # ``market_price`` on the candle is the *historical reference*: the exact
        # replayed source price. The executable price is the live simulation --
        # the reference plus this game's bounded participant-flow impact. The
        # frontend draws the immutable historical candles and overlays the live
        # price, so the two must never be conflated in one field.
        reference_px = to_dec(candle_state["market_price"])
        shown_px = to_dec(candle_state.get("live_price") or reference_px)
        spread_bps = Decimal("12")
        half_spread = shown_px * spread_bps / Decimal("20000")
        shown_bid = round_to_tick(max(to_dec(st.tick_size), shown_px - half_spread), st.tick_size)
        shown_ask = round_to_tick(shown_px + half_spread, st.tick_size)
        if shown_ask <= shown_bid:
            shown_ask = shown_bid + to_dec(st.tick_size)
        spread = to_dec(shown_ask - shown_bid)
        row = {
                "stock_id": str(st.id),
                "symbol": st.symbol,
                "company_name": st.company_name,
                "sector": st.sector,
                "sub_sectors": prof.sub_sectors,
                "opening_price": str(open_px),
                "initial_allocation_shares": st.initial_allocation_shares,
                "fundamental_ref_price": str(to_dec(ref.fundamental_ref_price)),
                "market_price": str(shown_px),
                "reference_price": str(reference_px),
                "live_price": str(shown_px),
                "impact": candle_state.get("impact"),
                "replay": candle_state.get("replay"),
                "candle_open": str(candle_state["candle_open"]),
                "last_price": str(shown_px),
                "candle_sequence_no": candle_state["sequence_no"],
                "candle_formation_sec": candle_state["formation_elapsed_sec"],
                "historical_record_count": candle_state["historical_record_count"],
                "candle_interval_sec": candle_state["candle_interval_sec"],
                "market_elapsed_sec": candle_state["market_elapsed_sec"],
                "last_traded_price": (
                    str(to_dec(ref.last_traded_price)) if ref.has_trades else None
                ),
                "has_trades": ref.has_trades,
                "best_bid": str(shown_bid),
                "best_ask": str(shown_ask),
                "spread": str(spread) if spread is not None else None,
                "official_mtm_price": str(mtm),
                "final_settlement_price": (
                    str(to_dec(ref.final_settlement_price)) if ref.final_settlement_price is not None else None
                ),
                "change": str(chg),
                "change_pct": str(chg_pct),
                "day_high": str(to_dec(ref.day_high)),
                "day_low": str(to_dec(ref.day_low)),
                "total_volume": ref.total_volume,
                "rolling_vwap": str(to_dec(ref.rolling_vwap)) if ref.rolling_vwap is not None else None,
                "realized_volatility_pct": str(to_dec(ref.realized_volatility_pct)),
                "trading_enabled": st.trading_enabled,
                "halt_reason": st.halt_reason,
                "tick_size": str(to_dec(st.tick_size)),
                "short_limit_per_player": st.short_limit_per_player,
                "borrowing_pool": {
                    "total_pool_shares": pool.total_pool_shares,
                    "available_pool_shares": pool.available_pool_shares,
                    "reserved_pool_shares": pool.reserved_pool_shares,
                    "borrowed_shares": pool.borrowed_shares,
                },
        }
        out.append(row)
    return out


@router.get("")
async def api_list_games(
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> list[dict[str, Any]]:
    games = (await session.execute(select(Game).order_by(desc(Game.created_at)))).scalars().all()
    counts = dict(
        (
            await session.execute(
                select(GameParticipant.game_id, func.count(GameParticipant.id))
                .where(GameParticipant.allocation_initialized.is_(True))
                .group_by(GameParticipant.game_id)
            )
        ).all()
    )
    joined_ids = set(
        (
            await session.execute(
                select(GameParticipant.game_id).where(
                    GameParticipant.user_id == user.id,
                    GameParticipant.allocation_initialized.is_(True),
                )
            )
        ).scalars().all()
    )
    return [_serialize_game_summary(g, int(counts.get(g.id, 0)), g.id in joined_ids) for g in games]


@router.post("/{game_id}/join")
async def api_join_game(
    game_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        gp = await join_and_initialize_participant(session, game_id=game_id, user=user)
        game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one()
        val = await compute_participant_valuation(
            session,
            game_id=game_id,
            game_participant_id=gp.id,
            initial_net_worth=game.initial_net_worth,
        )
        return {
            "game_participant_id": str(gp.id),
            "game_id": str(game_id),
            "allocation_initialized": gp.allocation_initialized,
            "initial_net_worth": str(val.net_worth),
            "available_cash": str(val.available_cash),
            "long_market_value": str(val.long_market_value),
        }


@router.get("/{game_id}/lobby")
async def api_game_lobby(
    game_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one_or_none()
    if game is None:
        raise ResourceNotFoundError("Game not found.")
    cnt = int(
        (
            await session.execute(
                select(func.count(GameParticipant.id)).where(
                    GameParticipant.game_id == game_id,
                    GameParticipant.allocation_initialized.is_(True),
                )
            )
        ).scalar_one()
    )
    gp = (
        await session.execute(
            select(GameParticipant).where(GameParticipant.game_id == game_id, GameParticipant.user_id == user.id)
        )
    ).scalar_one_or_none()

    allocs = []
    if gp is not None:
        rows = (
            await session.execute(
                select(InitialAllocation)
                .where(InitialAllocation.game_participant_id == gp.id)
                .order_by(InitialAllocation.allocation_key)
            )
        ).scalars().all()
        allocs = [
            {
                "asset_key": r.allocation_key,
                "asset_type": r.asset_type,
                "quantity": r.quantity,
                "cash_amount": str(r.cash_amount) if r.cash_amount is not None else None,
                "valuation_at_open": str(r.valuation_at_open),
            }
            for r in rows
        ]

    stocks = await build_stocks_watchlist(session, game_id)
    return {
        "game": _serialize_game_summary(game, cnt, gp is not None and gp.allocation_initialized),
        "seat": {
            "joined": gp is not None and gp.allocation_initialized,
            "game_participant_id": str(gp.id) if gp else None,
            "tournament_code": user.participant.tournament_code if user.participant else None,
            "display_name": user.participant.display_name if user.participant else user.username,
        },
        "initial_allocations": allocs,
        "stocks": stocks,
        "rules": {
            "phase_a_main_trading_min": game.trading_duration_sec // 60,
            "phase_b_short_settlement_min": game.settlement_duration_sec // 60,
            "initial_cash_inr": str(game.initial_cash),
            "shares_per_stock": game.default_shares_per_stock,
            "opening_price_inr": str(game.default_opening_price),
            "initial_net_worth_inr": str(game.initial_net_worth),
            "initial_margin_pct": str(to_dec(game.initial_margin_ratio * HUNDRED)),
            "maintenance_margin_pct": str(to_dec(game.maintenance_margin_ratio * HUNDRED)),
            "short_limit_shares": game.short_position_limit_per_stock,
        },
    }


@router.get("/{game_id}/stocks")
async def api_list_stocks(
    game_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> list[dict[str, Any]]:
    return await build_stocks_watchlist(session, game_id)


@router.get("/{game_id}/stocks/{symbol}")
async def api_stock_detail(
    game_id: uuid.UUID,
    symbol: str,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    sym = symbol.strip().upper()
    row = (
        await session.execute(
            select(Stock, CompanyProfile, MarketReferencePrice, BorrowingPoolInventory)
            .join(CompanyProfile, CompanyProfile.stock_id == Stock.id)
            .join(MarketReferencePrice, MarketReferencePrice.stock_id == Stock.id)
            .join(BorrowingPoolInventory, BorrowingPoolInventory.stock_id == Stock.id)
            .where(Stock.game_id == game_id, Stock.symbol == sym)
        )
    ).one_or_none()
    if row is None:
        raise ResourceNotFoundError(f"Stock '{sym}' not found.")

    st, prof, ref, pool = row
    now = datetime.now(timezone.utc)
    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one()
    book = await get_order_book_depth(session, game_id=game_id, stock_id=st.id, levels=20)

    recent_trades_rows = (
        await session.execute(
            select(Trade)
            .where(Trade.game_id == game_id, Trade.stock_id == st.id)
            .order_by(desc(Trade.trade_seq))
            .limit(40)
        )
    ).scalars().all()
    recent_trades = [
        {
            "id": str(t.id),
            "trade_seq": t.trade_seq,
            "price": str(to_dec(t.price)),
            "quantity": t.quantity,
            "notional_value": str(to_dec(t.notional_value)),
            "aggressor_side": t.aggressor_side,
            "executed_at": t.executed_at.isoformat(),
        }
        for t in recent_trades_rows
    ]

    # Released news affecting this company
    news_rows = (
        await session.execute(
            select(NewsEvent, EventImpactMapping)
            .join(EventImpactMapping, EventImpactMapping.news_event_id == NewsEvent.id)
            .where(
                NewsEvent.game_id == game_id,
                NewsEvent.approval_status == NewsApprovalStatus.RELEASED.value,
                EventImpactMapping.stock_id == st.id,
            )
            .order_by(desc(NewsEvent.released_at))
            .limit(30)
        )
    ).all()
    company_news = [
        {
            "id": str(ev.id),
            "event_code": ev.event_code,
            "category": ev.category,
            "news_type": ev.news_type,
            "headline": ev.headline,
            "body": ev.body,
            "direction": ev.direction,
            "released_at": ev.released_at.isoformat() if ev.released_at else None,
            "simulation_label": ev.simulation_label,
            "stock_estimated_pct_delta": str(to_dec(mp.estimated_pct_delta)),
        }
        for ev, mp in news_rows
        if abs(mp.raw_log_impulse) > Decimal("0.0001") or ev.primary_symbol == sym
    ]

    player_position = None
    if user.role == UserRole.PLAYER.value:
        gp = (
            await session.execute(
                select(GameParticipant).where(
                    GameParticipant.game_id == game_id,
                    GameParticipant.user_id == user.id,
                )
            )
        ).scalar_one_or_none()
        if gp and gp.allocation_initialized:
            holding = (
                await session.execute(
                    select(PlayerStockHolding).where(
                        PlayerStockHolding.game_participant_id == gp.id,
                        PlayerStockHolding.stock_id == st.id,
                    )
                )
            ).scalar_one()
            sp = (
                await session.execute(
                    select(ShortPosition).where(
                        ShortPosition.game_participant_id == gp.id,
                        ShortPosition.stock_id == st.id,
                    )
                )
            ).scalar_one()
            total_l = holding.available_shares + holding.reserved_shares
            mtm = to_dec(ref.official_mtm_price)
            if game.status in (GameStatus.MAIN_TRADING.value, GameStatus.SHORT_SETTLEMENT.value):
                snapshot = await market_snapshot_for(
                    session, game=game, stock=st, now=now, reference_row=ref
                )
                mtm = to_dec(snapshot["market_price"])
            player_position = {
                "long_available_shares": holding.available_shares,
                "long_reserved_shares": holding.reserved_shares,
                "long_total_shares": total_l,
                "long_avg_entry_price": str(to_dec(holding.avg_entry_price)),
                "long_market_value": str(to_dec(mtm * Decimal(total_l))),
                "long_unrealized_pnl": str(to_dec((mtm - holding.avg_entry_price) * Decimal(total_l))),
                "long_realized_pnl": str(to_dec(holding.realized_pnl)),
                "short": compute_short_position_metrics(sp, mtm, game.maintenance_margin_ratio),
            }

    watchlist = await build_stocks_watchlist(session, game_id, now=now)
    quote = next(x for x in watchlist if x["symbol"] == sym)

    return {
        "quote": quote,
        "profile": {
            "description": prof.description,
            "sub_sectors": prof.sub_sectors,
            "factor_exposures": prof.factor_exposures,
            "supply_chain_links": prof.supply_chain_links,
            "base_volatility": str(prof.base_volatility),
            "simulated_market_cap_cr": str(prof.simulated_market_cap_cr),
            "simulated_pe_ratio": str(prof.simulated_pe_ratio),
        },
        "order_book": book,
        "recent_trades": recent_trades,
        "company_news": company_news,
        "player_position": player_position,
    }


@router.get("/{game_id}/stocks/{symbol}/candles")
async def api_stock_candles(
    game_id: uuid.UUID,
    symbol: str,
    interval_sec: int = Query(default=60, description="Persisted 1-minute simulated reference-price samples"),
    window: str = Query(default="session", pattern="^(1m|5m|session)$"),
    limit: int = Query(default=1000, ge=10, le=2000),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> list[dict[str, Any]]:
    if interval_sec == 10:
        async with atomic_tx(session):
            game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one_or_none()
            stock = (await session.execute(select(Stock).where(
                Stock.game_id == game_id, Stock.symbol == symbol.strip().upper()
            ))).scalar_one_or_none()
            if game is None or stock is None:
                raise ResourceNotFoundError("Game or stock not found.")
            return await get_market_candle_series(session, game=game, stock=stock,
                now=datetime.now(timezone.utc), limit=limit)

    iv = 5 if window in ("1m", "5m") else 60
    stock = (
        await session.execute(
            select(Stock).where(Stock.game_id == game_id, Stock.symbol == symbol.strip().upper())
        )
    ).scalar_one_or_none()
    if stock is None:
        raise ResourceNotFoundError("Stock not found.")

    since = None
    if window == "1m":
        since = datetime.now(timezone.utc) - timedelta(minutes=1)
    elif window == "5m":
        since = datetime.now(timezone.utc) - timedelta(minutes=5)
    candle_stmt = select(MarketPriceHistory).where(
        MarketPriceHistory.game_id == game_id,
        MarketPriceHistory.stock_id == stock.id,
        MarketPriceHistory.interval_sec == iv,
    )
    if since is not None:
        candle_stmt = candle_stmt.where(MarketPriceHistory.bucket_start >= since)
    candles = (await session.execute(
        candle_stmt.order_by(desc(MarketPriceHistory.bucket_start)).limit(limit)
    )).scalars().all()
    # Pre-game history is sampled by minute. Use it as a fallback when the
    # requested short live window has no 5-second session points yet.
    if not candles and iv == 5:
        candles = (await session.execute(
            select(MarketPriceHistory).where(
                MarketPriceHistory.game_id == game_id,
                MarketPriceHistory.stock_id == stock.id,
                MarketPriceHistory.interval_sec == 60,
                MarketPriceHistory.bucket_start >= since,
            ).order_by(desc(MarketPriceHistory.bucket_start)).limit(limit)
        )).scalars().all()

    return [
        {
            "time": int(c.bucket_start.timestamp()),
            "bucket_start": c.bucket_start.isoformat(),
            "open": float(c.open_price),
            "high": float(c.high_price),
            "low": float(c.low_price),
            "close": float(c.close_price),
            "ref_price": float(c.ref_price_close),
            "mtm_price": float(c.mtm_price_close),
            "volume": c.volume,
            "trade_count": c.trade_count,
            "is_pre_session": c.is_pre_session,
            "event_markers": c.event_markers or [],
        }
        for c in reversed(candles)
    ]


@router.get("/{game_id}/news")
async def api_released_news(
    game_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> list[dict[str, Any]]:
    rows = (
        await session.execute(
            select(NewsEvent, NewsRelease)
            .join(NewsRelease, NewsRelease.news_event_id == NewsEvent.id)
            .where(
                NewsEvent.game_id == game_id,
                NewsEvent.approval_status == NewsApprovalStatus.RELEASED.value,
            )
            .order_by(desc(NewsRelease.released_at))
            .limit(100)
        )
    ).all()

    out = []
    for ev, rel in rows:
        out.append(
            {
                "id": str(ev.id),
                "event_code": ev.event_code,
                "chain_id": str(ev.chain_id) if ev.chain_id else None,
                "chain_name": ev.chain_name,
                "chain_stage": ev.chain_stage,
                "chain_total_stages": ev.chain_total_stages,
                "category": ev.category,
                "news_type": ev.news_type,
                "headline": ev.headline,
                "body": ev.body,
                "primary_symbol": ev.primary_symbol,
                "secondary_symbols": ev.secondary_symbols,
                "affected_sectors": ev.affected_sectors,
                "direction": ev.direction,
                "severity": str(ev.severity),
                "credibility": str(ev.credibility),
                "game_elapsed_sec": rel.game_elapsed_sec,
                "released_at": rel.released_at.isoformat(),
                "simulation_label": ev.simulation_label,
            }
        )
    return out


@router.get("/{game_id}/leaderboard")
async def api_leaderboard(
    game_id: uuid.UUID,
    user: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one_or_none()
        if game is None:
            raise ResourceNotFoundError("Game not found.")

        if game.status == GameStatus.COMPLETED.value:
            snaps = (
                await session.execute(
                    select(LeaderboardSnapshot)
                    .where(
                        LeaderboardSnapshot.game_id == game_id,
                        LeaderboardSnapshot.snapshot_type == LeaderboardSnapshotType.FINAL_OFFICIAL.value,
                    )
                    .order_by(asc(LeaderboardSnapshot.rank))
                )
            ).scalars().all()
            is_final = True
        else:
            snaps = await build_and_persist_leaderboard(
                session,
                game=game,
                snapshot_type=LeaderboardSnapshotType.LIVE.value,
                use_final_settlement_price=False,
                make_immutable=False,
            )
            is_final = False

        my_gp_id = None
        if user.role == UserRole.PLAYER.value:
            my_gp_id = (
                await session.execute(
                    select(GameParticipant.id).where(
                        GameParticipant.game_id == game_id,
                        GameParticipant.user_id == user.id,
                    )
                )
            ).scalar_one_or_none()

        entries = [
            {
                "rank": s.rank,
                "game_participant_id": str(s.game_participant_id),
                "tournament_code": s.tournament_code,
                "display_name": s.display_name,
                "final_net_worth": str(to_dec(s.final_net_worth)),
                "net_pnl": str(to_dec(s.net_pnl)),
                "return_pct": str(to_dec(s.return_pct)),
                "realized_pnl": str(to_dec(s.realized_pnl)),
                "is_me": (my_gp_id is not None and s.game_participant_id == my_gp_id),
            }
            for s in snaps
        ]
        return {
            "game_id": str(game_id),
            "status": game.status,
            "is_final_official": is_final,
            "initial_net_worth": str(to_dec(game.initial_net_worth)),
            "entries": entries,
        }


@router.get("/{game_id}/state")
async def api_full_resync_state(
    game_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    """Complete authoritative state snapshot used on page load and WebSocket reconnection."""
    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one_or_none()
    if game is None:
        raise ResourceNotFoundError("Game not found.")

    cnt = int(
        (
            await session.execute(
                select(func.count(GameParticipant.id)).where(
                    GameParticipant.game_id == game_id,
                    GameParticipant.allocation_initialized.is_(True),
                )
            )
        ).scalar_one()
    )
    now = datetime.now(timezone.utc)
    stock_rows = (
        await session.execute(
            select(Stock).where(Stock.game_id == game_id).order_by(Stock.symbol)
        )
    ).scalars().all()
    # One replay per instrument serves both the price strip and its chart series;
    # resolving the candle state twice made this snapshot ~4x more expensive than
    # it needed to be on every page load and socket reconnect.
    elapsed = market_elapsed_seconds(game, now)
    candle_states: dict[str, dict[str, Any]] = {}
    for stock in stock_rows:
        result = await playback_stock(
            session, game=game, stock=stock, elapsed_sec=elapsed, now=now, persist=False
        )
        candle_states[stock.symbol] = snapshot_payload(result, elapsed_sec=elapsed)
    stocks = await build_stocks_watchlist(
        session, game_id, now=now, game=game, candle_states=candle_states
    )
    market_candles = {stock.symbol: await get_market_candle_series(
        session, game=game, stock=stock, now=now, limit=2000
    ) for stock in stock_rows}
    news = await api_released_news(game_id, user, session)
    seq = await redis_bus.current_game_seq(game_id)

    gp = (
        await session.execute(
            select(GameParticipant).where(GameParticipant.game_id == game_id, GameParticipant.user_id == user.id)
        )
    ).scalar_one_or_none()

    open_orders_out = []
    if gp and gp.allocation_initialized:
        sym_map = {uuid.UUID(s["stock_id"]): s["symbol"] for s in stocks}
        ords = (
            await session.execute(
                select(Order)
                .where(
                    Order.game_participant_id == gp.id,
                    Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value]),
                )
                .order_by(desc(Order.created_at))
            )
        ).scalars().all()
        open_orders_out = [
            serialize_order(o, sym_map.get(o.stock_id, "UNKNOWN")).model_dump(mode="json")
            for o in ords
        ]

    portfolio_snapshot = None
    if gp and gp.allocation_initialized:
        valuation = await compute_participant_valuation(session, game_id=game_id,
            game_participant_id=gp.id, initial_net_worth=game.initial_net_worth,
            use_final_settlement_price=game.status == GameStatus.COMPLETED.value)
        portfolio_snapshot = {"available_cash": str(valuation.available_cash),
            "order_reserved_cash": str(valuation.order_reserved_cash),
            "net_worth": str(valuation.net_worth), "starting_net_worth": str(game.initial_net_worth)}
    await session.commit()
    return {
        "last_seq": seq,
        "game": _serialize_game_summary(game, cnt, gp is not None and gp.allocation_initialized),
        "server_time": now.isoformat(),
        "market_elapsed_sec": market_elapsed_seconds(game, now),
        "candle_interval_sec": 10,
        "candle_update_sec": 2,
        "market_candles": market_candles,
        "stocks": stocks,
        "portfolio": portfolio_snapshot,
        "news": news[:40],
        "open_orders": open_orders_out,
    }
