import uuid
from datetime import datetime, timezone
from pathlib import Path
from decimal import Decimal
from typing import Any
from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import asc, desc, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import require_admin
from app.modules.market_data.audit import TickAudit, recent_ticks, summarise
from app.api.v1.games import _serialize_game_summary, build_stocks_watchlist
from app.core.config import get_settings
from app.core.decimal_utils import to_dec
from app.core.exceptions import (
    InvalidGamePhaseError,
    OrderValidationError,
    ResourceNotFoundError,
)
from app.db.locks import acquire_game_lifecycle_lock, acquire_stock_matching_lock
from app.db.session import atomic_tx, get_db_session
from app.models.audit import AuditLog
from app.models.enums import OrderStatus, UserRole
from app.models.game import Game, GameParticipant
from app.models.market import GameStockMarketData, MarketDataRecord, MarketDataSet, MarketReferencePrice
from app.models.scenario import MarketScenario
from app.models.news import EventImpactMapping, NewsCategoryRecord, NewsEvent
from app.models.order import Order, Trade
from app.models.shorting import ShortPosition
from app.models.stock import Stock
from app.models.user import Participant, User
from app.modules.accounting.reconcile import verify_game_accounting_invariants
from app.modules.audit.service import record_audit_event
from app.modules.auth.schemas import RegisterPlayerRequest
from app.modules.auth.service import get_user_by_id, register_player
from app.modules.matching.service import cancel_order, get_order_book_depth
from app.modules.market_data.configure import (
    MarketDataConfigurationError,
    assign_dataset,
    clear_dataset_assignment,
    dataset_continuity_report,
    describe_assignment,
    unreviewed_continuity_blocks,
)
from app.modules.market_data.continuity import ContinuityThresholds
from app.modules.market_data.playback import (
    market_elapsed_seconds,
    playback_stock,
    snapshot_payload,
)
from app.modules.market_data.ingestion import (
    source_workbooks,
    DEFAULT_HISTORICAL_DIR,
    describe_dataset,
    import_market_data_directory,
)
from app.modules.news.schemas import (
    ApproveNewsRequest,
    CreateCustomNewsRequest,
    CreateNewsCategoryRequest,
    CreateReversalEventRequest,
    GenerateNewsBatchRequest,
    ReleaseNewsRequest,
    UpdateNewsEventRequest,
)
from app.modules.news.service import (
    create_custom_news_category,
    create_custom_news_event,
    create_event_reversal,
    ensure_builtin_news_categories,
    generate_news_library_for_game,
    release_or_schedule_news_event,
    set_news_approval,
    update_news_event,
)
from app.modules.realtime.hub import ws_hub
from app.modules.settlement.service import (
    build_and_persist_leaderboard,
    enter_short_settlement_phase,
    finalize_settlement_and_complete_game,
    pause_game,
    resume_game,
    start_main_trading,
)
from app.modules.shorting.service import compute_short_position_metrics
from app.modules.tournament.schemas import (
    BulkParticipantImportRequest,
    CreateGameRequest,
    UpdateGameConfigRequest,
)
from app.modules.scenarios.engine import generate_price_trajectory
from app.modules.tournament.service import (
    compute_clock_state,
    create_game,
    join_and_initialize_participant,
    update_pregame_config,
)

router = APIRouter(prefix="/admin", tags=["admin control room"])


class LifecycleActionRequest(BaseModel):
    reason: str = Field(default="Administrator control room action", max_length=300)


class ScenarioVariationRequest(BaseModel):
    name: str | None = Field(default=None, max_length=160)
    seed: int = Field(ge=0, le=9223372036854775807)
    market_sentiment: float | None = Field(default=None, ge=-2.0, le=2.0)
    volatility_scale: float | None = Field(default=None, ge=0.1, le=5.0)


class MarketDataMappingRequest(BaseModel):
    symbol: str = Field(min_length=1, max_length=20)
    dataset_id: uuid.UUID
    # Upper bound is validated against the dataset's own row count, not a constant.
    historical_record_count: int = Field(default=80, ge=1)
    reason: str = Field(min_length=3, max_length=300)


class MarketDataResetRequest(BaseModel):
    symbol: str | None = Field(default=None, max_length=20)
    reason: str = Field(min_length=3, max_length=300)


class ScenarioSelectionRequest(BaseModel):
    scenario_id: uuid.UUID
    seed: int | None = Field(default=None, ge=0, le=9223372036854775807)
    reason: str = Field(default="Administrator selected a market scenario", min_length=3, max_length=300)


class ToggleStockTradingRequest(BaseModel):
    trading_enabled: bool
    reason: str = Field(min_length=3, max_length=255)


class EmergencyCancelOrdersRequest(BaseModel):
    symbol: str | None = None
    reason: str = Field(min_length=3, max_length=255)


class ToggleNewsHaltRequest(BaseModel):
    news_halted: bool
    reason: str = Field(min_length=3, max_length=255)


async def _serialize_news_event_admin(
    session: AsyncSession,
    ev: NewsEvent,
) -> dict[str, Any]:
    mappings = (
        await session.execute(
            select(EventImpactMapping)
            .where(EventImpactMapping.news_event_id == ev.id)
            .order_by(EventImpactMapping.symbol)
        )
    ).scalars().all()
    return {
        "id": str(ev.id),
        "event_code": ev.event_code,
        "chain_id": str(ev.chain_id) if ev.chain_id else None,
        "chain_name": ev.chain_name,
        "chain_stage": ev.chain_stage,
        "chain_total_stages": ev.chain_total_stages,
        "parent_event_id": str(ev.parent_event_id) if ev.parent_event_id else None,
        "reverses_event_id": str(ev.reverses_event_id) if ev.reverses_event_id else None,
        "category": ev.category,
        "news_type": ev.news_type,
        "headline": ev.headline,
        "body": ev.body,
        "primary_symbol": ev.primary_symbol,
        "secondary_symbols": ev.secondary_symbols,
        "affected_sectors": ev.affected_sectors,
        "factor_shocks": ev.factor_shocks,
        "direct_weights": ev.direct_weights,
        "indirect_weights": ev.indirect_weights,
        "direction": ev.direction,
        "severity": str(ev.severity),
        "credibility": str(ev.credibility),
        "surprise_factor": str(ev.surprise_factor),
        "impact_magnitude": str(ev.impact_magnitude),
        "permanent_fraction": str(ev.permanent_fraction),
        "expected_duration_sec": ev.expected_duration_sec,
        "approval_status": ev.approval_status,
        "scheduled_game_sec": ev.scheduled_game_sec,
        "released_at": ev.released_at.isoformat() if ev.released_at else None,
        "simulation_label": ev.simulation_label,
        "impacts": [
            {
                "symbol": m.symbol,
                "direct_exposure": str(m.direct_exposure),
                "indirect_exposure": str(m.indirect_exposure),
                "macro_sensitivity": str(m.macro_sensitivity),
                "combined_exposure": str(m.combined_exposure),
                "estimated_pct_delta": str(m.estimated_pct_delta),
                "applied_log_impulse": str(m.applied_log_impulse),
            }
            for m in mappings
        ],
    }


@router.get("/market-data/datasets")
async def api_admin_list_market_datasets(
    admin: User = Depends(require_admin), session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    """Imported datasets with record counts, validation results and source extremes."""
    datasets = (
        await session.execute(select(MarketDataSet).order_by(desc(MarketDataSet.imported_at)))
    ).scalars().all()
    settings = get_settings()
    directory = Path(settings.MARKET_DATA_DIR) if settings.MARKET_DATA_DIR else DEFAULT_HISTORICAL_DIR
    present = sorted(path.name for path in source_workbooks(directory))
    return {
        "directory": str(directory),
        "files_on_disk": present,
        "workbook_present": any(name.lower().startswith("mtt beta data") for name in present),
        "datasets": [await describe_dataset(session, item) for item in datasets],
    }


@router.post("/market-data/import")
async def api_admin_import_market_datasets(
    admin: User = Depends(require_admin), session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    settings = get_settings()
    data_dir = Path(settings.MARKET_DATA_DIR) if settings.MARKET_DATA_DIR else DEFAULT_HISTORICAL_DIR
    async with atomic_tx(session):
        result = await import_market_data_directory(session, data_dir)
    return result


@router.get("/games/{game_id}/market-data")
async def api_admin_game_market_data(
    game_id: uuid.UUID,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    """Current dataset-to-equity assignment for a game."""
    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one_or_none()
    if game is None:
        raise ResourceNotFoundError("Game not found.")
    return await describe_assignment(session, game)


@router.put("/games/{game_id}/market-data")
async def api_admin_map_market_dataset(
    game_id: uuid.UUID, req: MarketDataMappingRequest,
    admin: User = Depends(require_admin), session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        await acquire_game_lifecycle_lock(session, game_id)
        game = (await session.execute(select(Game).where(Game.id == game_id).with_for_update())).scalar_one_or_none()
        if game is None:
            raise ResourceNotFoundError("Game not found.")
        before = await describe_assignment(session, game)
        try:
            result = await assign_dataset(
                session,
                game=game,
                symbol=req.symbol,
                dataset_id=req.dataset_id,
                historical_record_count=req.historical_record_count,
            )
        except MarketDataConfigurationError as exc:
            raise InvalidGamePhaseError(str(exc)) from exc
        await record_audit_event(
            session, actor_user_id=admin.id, actor_role=admin.role,
            action_type="MARKET_DATASET_MAPPED", target_type="GAME_STOCK",
            target_id=f"{game_id}:{result['symbol']}", game_id=game_id,
            before_state=before, after_state=result, reason=req.reason,
        )
        return result


@router.delete("/games/{game_id}/market-data")
async def api_admin_clear_market_dataset(
    game_id: uuid.UUID, req: MarketDataResetRequest,
    admin: User = Depends(require_admin), session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    """Detach an Excel mapping so the equity returns to synthetic generation."""
    async with atomic_tx(session):
        await acquire_game_lifecycle_lock(session, game_id)
        game = (await session.execute(select(Game).where(Game.id == game_id).with_for_update())).scalar_one_or_none()
        if game is None:
            raise ResourceNotFoundError("Game not found.")
        before = await describe_assignment(session, game)
        try:
            result = await clear_dataset_assignment(session, game=game, symbol=req.symbol)
        except MarketDataConfigurationError as exc:
            raise InvalidGamePhaseError(str(exc)) from exc
        await record_audit_event(
            session, actor_user_id=admin.id, actor_role=admin.role,
            action_type="MARKET_DATASET_CLEARED", target_type="GAME",
            target_id=str(game_id), game_id=game_id,
            before_state=before, after_state=result, reason=req.reason,
        )
        return result


@router.get("/games/{game_id}/market-data/diagnostics")
async def api_admin_market_diagnostics(
    game_id: uuid.UUID,
    symbol: str | None = None,
    limit: int = 200,
    anomalies_only: bool = False,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    """Explain every recent price on the tape, one row per instrument per tick.

    Answers "was that the data or the engine?" without asking anyone to read logs:
    each row carries the dataset, source sequence, previous close, current OHLC,
    reference price, live price, the executed flow that moved it, the impact
    fraction and the replay tick + worker that wrote it. ``summary.engine_defects``
    is the number that must be zero; ``summary.source_gaps`` are gaps that are
    already in the imported file and are informational only.
    """
    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one_or_none()
    if game is None:
        raise ResourceNotFoundError("Game not found.")

    stock_id = None
    if symbol:
        stock = (
            await session.execute(
                select(Stock).where(Stock.symbol == symbol.upper())
            )
        ).scalar_one_or_none()
        if stock is None:
            raise ResourceNotFoundError(f"Unknown symbol {symbol}.")
        stock_id = stock.id

    rows = await recent_ticks(
        session, game_id=game_id, stock_id=stock_id,
        limit=limit, only_anomalies=anomalies_only,
    )
    return {
        "game_id": str(game_id),
        "symbol": symbol.upper() if symbol else None,
        "summary": summarise(rows),
        "ticks": [
            {
                **TickAudit(
                    game_id=r.game_id, stock_id=r.stock_id, symbol=r.symbol,
                    dataset_id=r.dataset_id, replay_tick=r.replay_tick,
                    simulated_at=r.simulated_at, source_sequence=r.source_sequence,
                    previous_sequence=r.previous_sequence, previous_close=r.previous_close,
                    current_open=r.current_open, current_high=r.current_high,
                    current_low=r.current_low, current_close=r.current_close,
                    reference_price=r.reference_price, live_price=r.live_price,
                    net_executed_flow=r.net_executed_flow,
                    impact_fraction=r.impact_fraction, impact_alpha=r.impact_alpha,
                    gap_pct=r.gap_pct, anomaly=r.anomaly,
                    anomaly_detail=r.anomaly_detail,
                ).as_payload(),
                "simulation_worker_id": r.simulation_worker_id,
            }
            for r in rows
        ],
    }


@router.get("/market-data/datasets/{dataset_id}/continuity")
async def api_admin_dataset_continuity(
    dataset_id: uuid.UUID,
    limit: int = 200,
    notice_pct: float | None = None,
    warn_pct: float | None = None,
    block_pct: float | None = None,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    """Continuity report: every open/previous-close discontinuity in a dataset.

    The numbers an administrator needs to decide whether a file may be replayed:
    ``gap = current_open - previous_close`` and its percentage, banded by the
    configurable thresholds. Nothing is repaired and no row is modified -- a file
    that fails is rejected or the thresholds are widened deliberately.
    """
    dataset = (
        await session.execute(select(MarketDataSet).where(MarketDataSet.id == dataset_id))
    ).scalar_one_or_none()
    if dataset is None:
        raise ResourceNotFoundError("Market dataset not found.")

    thresholds = None
    if any(value is not None for value in (notice_pct, warn_pct, block_pct)):
        defaults = ContinuityThresholds()
        thresholds = ContinuityThresholds(
            notice_pct=to_dec(notice_pct) if notice_pct is not None else defaults.notice_pct,
            warn_pct=to_dec(warn_pct) if warn_pct is not None else defaults.warn_pct,
            block_pct=to_dec(block_pct) if block_pct is not None else defaults.block_pct,
        )
        if not (thresholds.notice_pct <= thresholds.warn_pct <= thresholds.block_pct):
            raise OrderValidationError(
                "Continuity thresholds must satisfy notice_pct <= warn_pct <= block_pct."
            )

    report = await dataset_continuity_report(session, dataset_id, thresholds=thresholds)
    return {
        "dataset_id": str(dataset.id),
        "filename": dataset.source_filename,
        "sha256": dataset.sha256,
        "imported_at": dataset.imported_at.isoformat(),
        **report.as_payload(limit=max(1, min(limit, 5000))),
    }


@router.get("/games/{game_id}/market-data/continuity")
async def api_admin_game_continuity(
    game_id: uuid.UUID,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    """Whether this game's mappings can start a session, and why not if they can't.

    Mirrors the gate in ``start_main_trading`` exactly, so an administrator sees the
    same verdict before pressing Start instead of discovering it from a refusal.
    """
    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one_or_none()
    if game is None:
        raise ResourceNotFoundError("Game not found.")
    blocking = await unreviewed_continuity_blocks(session, game)
    instruments = []
    for symbol, dataset_id in (
        await session.execute(
            select(Stock.symbol, GameStockMarketData.dataset_id)
            .join(GameStockMarketData, GameStockMarketData.stock_id == Stock.id)
            .where(GameStockMarketData.game_id == game_id)
            .order_by(Stock.symbol)
        )
    ).all():
        report = await dataset_continuity_report(session, dataset_id)
        instruments.append(
            {
                "symbol": symbol,
                "dataset_id": str(dataset_id),
                "worst_severity": report.worst_severity,
                "blocks_session_start": report.blocks_session_start,
                "gap_count": len(report.gaps),
                "max_abs_gap_pct": str(report.max_abs_gap_pct),
            }
        )
    return {
        "game_id": str(game_id),
        "game_status": game.status,
        "can_start": not blocking,
        "blocking": blocking,
        "instruments": instruments,
    }


@router.get("/scenarios")
async def api_admin_list_scenarios(
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> list[dict[str, Any]]:
    scenarios = (await session.execute(
        select(MarketScenario).order_by(MarketScenario.scenario_key, desc(MarketScenario.version))
    )).scalars().all()
    return [{
        "id": str(s.id), "scenario_key": s.scenario_key, "version": s.version,
        "name": s.name, "description": s.description, "status": s.status,
        "duration_sec": s.duration_sec, "history_minutes": s.history_minutes,
        "default_seed": s.default_seed, "definition": s.definition,
    } for s in scenarios]


@router.get("/scenarios/{scenario_id}/preview")
async def api_admin_preview_scenario(
    scenario_id: uuid.UUID,
    seed: int | None = Query(default=None, ge=0, le=9223372036854775807),
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    scenario = (await session.execute(select(MarketScenario).where(MarketScenario.id == scenario_id))).scalar_one_or_none()
    if scenario is None:
        raise ResourceNotFoundError("Scenario not found.")
    opening = Decimal("1000.0000")
    trajectories = {}
    for symbol in ("RELIANCE", "ICICIBANK", "TATAMOTORS", "SUNPHARMA", "INFY"):
        points = generate_price_trajectory(
            symbol=symbol, opening_price=opening, tick_size=Decimal("0.0500"),
            duration_sec=scenario.duration_sec, seed=int(seed if seed is not None else scenario.default_seed),
            definition=scenario.definition,
        )
        trajectories[symbol] = [{"elapsed_sec": p["elapsed_sec"], "price": str(p["price"]), "regime": p["regime"]} for p in points[::max(1, len(points)//100)]]
    return {
        "scenario_id": str(scenario.id), "version": scenario.version,
        "name": scenario.name, "seed": int(seed if seed is not None else scenario.default_seed),
        "market_conditions": scenario.definition,
        "trajectories": trajectories,
        "news_schedule": scenario.definition.get("events", []),
    }


@router.post("/scenarios/{scenario_id}/variations")
async def api_admin_create_scenario_variation(
    scenario_id: uuid.UUID,
    req: ScenarioVariationRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        source = (await session.execute(select(MarketScenario).where(MarketScenario.id == scenario_id))).scalar_one_or_none()
        if source is None:
            raise ResourceNotFoundError("Source scenario not found.")
        definition = dict(source.definition or {})
        if req.market_sentiment is not None:
            definition["market_sentiment"] = req.market_sentiment
            macro = dict(definition.get("macroeconomic_conditions", {}))
            macro["market_sentiment"] = req.market_sentiment
            definition["macroeconomic_conditions"] = macro
        if req.volatility_scale is not None:
            for stock_cfg in definition.get("stocks", {}).values():
                stock_cfg["volatility_pct_per_hour"] = float(stock_cfg.get("volatility_pct_per_hour", 1.0)) * req.volatility_scale
        new_version = int((await session.execute(select(func.max(MarketScenario.version)).where(
            MarketScenario.scenario_key == source.scenario_key
        ))).scalar_one() or source.version) + 1
        variation = MarketScenario(
            scenario_key=source.scenario_key, version=new_version,
            name=req.name or f"{source.name} Variation {new_version}",
            description=source.description, status="DRAFT", duration_sec=source.duration_sec,
            history_minutes=source.history_minutes, default_seed=req.seed,
            definition=definition, created_by_admin_id=admin.id,
        )
        session.add(variation)
        await session.flush()
        return {"id": str(variation.id), "scenario_key": variation.scenario_key,
                "version": variation.version, "name": variation.name, "status": variation.status,
                "seed": variation.default_seed}


@router.post("/scenarios/{scenario_id}/approve")
async def api_admin_approve_scenario(
    scenario_id: uuid.UUID,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        scenario = (await session.execute(select(MarketScenario).where(
            MarketScenario.id == scenario_id
        ).with_for_update())).scalar_one_or_none()
        if scenario is None:
            raise ResourceNotFoundError("Scenario not found.")
        if set((scenario.definition or {}).get("stocks", {})) != {"RELIANCE", "ICICIBANK", "TATAMOTORS", "SUNPHARMA", "INFY"}:
            raise InvalidGamePhaseError("Scenario must define trajectories for all five configured equities.")
        scenario.status = "APPROVED"
        scenario.approved_by_admin_id = admin.id
        scenario.approved_at = datetime.now(timezone.utc)
        return {"id": str(scenario.id), "status": scenario.status, "approved_at": scenario.approved_at.isoformat()}


@router.put("/games/{game_id}/scenario")
async def api_admin_select_scenario(
    game_id: uuid.UUID,
    req: ScenarioSelectionRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        game = (await session.execute(select(Game).where(Game.id == game_id).with_for_update())).scalar_one_or_none()
        scenario = (await session.execute(select(MarketScenario).where(
            MarketScenario.id == req.scenario_id, MarketScenario.status == "APPROVED"
        ))).scalar_one_or_none()
        if game is None:
            raise ResourceNotFoundError("Game not found.")
        if scenario is None:
            raise InvalidGamePhaseError("Only an approved scenario can be selected.")
        if game.status not in ("DRAFT", "LOBBY") or game.trajectory_generated_at is not None:
            raise InvalidGamePhaseError("Scenario selection is locked after market initialization.")
        before = {"scenario_id": str(game.scenario_id) if game.scenario_id else None,
                  "scenario_version": game.scenario_version, "seed": game.scenario_seed}
        game.scenario_id = scenario.id
        game.scenario_version = scenario.version
        game.scenario_seed = int(req.seed if req.seed is not None else scenario.default_seed)
        await record_audit_event(session, actor_user_id=admin.id, actor_role=admin.role,
            action_type="MARKET_SCENARIO_SELECTED", target_type="GAME", target_id=str(game.id),
            game_id=game.id, before_state=before,
            after_state={"scenario_id": str(scenario.id), "scenario_version": scenario.version,
                         "seed": game.scenario_seed}, reason=req.reason)
        return {"game_id": str(game.id), "scenario_id": str(scenario.id),
                "scenario_version": scenario.version, "scenario_seed": game.scenario_seed}


@router.post("/games")
async def api_admin_create_game(
    req: CreateGameRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        game = await create_game(session, req, admin_user=admin)
        return _serialize_game_summary(game, 0, False)


@router.patch("/games/{game_id}/config")
async def api_admin_update_config(
    game_id: uuid.UUID,
    req: UpdateGameConfigRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        game = await update_pregame_config(session, game_id, req, admin_user=admin)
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
        return _serialize_game_summary(game, cnt, False)


@router.post("/games/{game_id}/participants/import")
async def api_admin_import_participants(
    game_id: uuid.UUID,
    req: BulkParticipantImportRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    seated: list[dict[str, str]] = []
    async with atomic_tx(session):
        for item in req.participants:
            existing_u = (
                await session.execute(select(User).where(func.lower(User.email) == item.email.strip().lower()))
            ).scalar_one_or_none()
            if existing_u is None:
                reg = await register_player(
                    session,
                    RegisterPlayerRequest(
                        email=item.email,
                        username=item.username,
                        password=item.password,
                        display_name=item.display_name,
                        institution=item.institution,
                    ),
                )
                u = await get_user_by_id(session, reg.user.user_id)
            else:
                u = await get_user_by_id(session, existing_u.id)
            if u.role == UserRole.PLAYER.value:
                gp = await join_and_initialize_participant(session, game_id=game_id, user=u)
                seated.append(
                    {
                        "game_participant_id": str(gp.id),
                        "email": u.email,
                        "tournament_code": u.participant.tournament_code if u.participant else "",
                        "display_name": u.participant.display_name if u.participant else u.username,
                    }
                )
        await record_audit_event(
            session,
            actor_user_id=admin.id,
            actor_role=admin.role,
            action_type="PARTICIPANTS_IMPORTED",
            target_type="GAME",
            target_id=str(game_id),
            game_id=game_id,
            after_state={"imported_count": len(seated)},
        )
    return {"imported_count": len(seated), "participants": seated}


@router.post("/games/{game_id}/lifecycle/{action}")
async def api_admin_lifecycle_action(
    game_id: uuid.UUID,
    action: str,
    req: LifecycleActionRequest = LifecycleActionRequest(),
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    act = action.strip().lower()
    async with atomic_tx(session):
        if act == "start":
            game = await start_main_trading(session, game_id, admin_user=admin)
        elif act == "pause":
            game = await pause_game(session, game_id, admin_user=admin, reason=req.reason)
        elif act == "resume":
            game = await resume_game(session, game_id, admin_user=admin, reason=req.reason)
        elif act == "start-settlement":
            game, _ = await enter_short_settlement_phase(
                session, game_id, triggered_by="ADMIN_MANUAL", admin_user=admin
            )
        elif act in ("finalize", "emergency-settle"):
            game, _ = await finalize_settlement_and_complete_game(
                session,
                game_id,
                triggered_by="EMERGENCY" if act == "emergency-settle" else "ADMIN_MANUAL",
                admin_user=admin,
                reason=req.reason,
            )
        else:
            raise InvalidGamePhaseError(f"Unsupported lifecycle action '{action}'.")

        clock = compute_clock_state(game)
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
        summary = _serialize_game_summary(game, cnt, False)

    await ws_hub.broadcast_public(
        game_id=game_id,
        channel="public:clock",
        event="GAME_STARTED" if act == "start" else "PHASE_CHANGED",
        phase=game.status,
        game_elapsed_ms=clock.trading_elapsed_ms,
        payload={"status": game.status, "clock": clock.model_dump(mode="json")},
    )
    return summary


# --- Admin News Studio ---

@router.get("/news/categories")
async def api_admin_list_categories(
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> list[dict[str, Any]]:
    async with atomic_tx(session):
        cats = await ensure_builtin_news_categories(session)
        return [
            {
                "code": c.code,
                "display_name": c.display_name,
                "domain_group": c.domain_group,
                "default_factors": c.default_factors,
                "is_builtin": c.is_builtin,
            }
            for c in cats
        ]


@router.post("/news/categories")
async def api_admin_create_category(
    req: CreateNewsCategoryRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        c = await create_custom_news_category(session, req, admin_user=admin)
        return {
            "code": c.code,
            "display_name": c.display_name,
            "domain_group": c.domain_group,
            "default_factors": c.default_factors,
            "is_builtin": c.is_builtin,
        }


@router.post("/games/{game_id}/news/generate")
async def api_admin_generate_news(
    game_id: uuid.UUID,
    req: GenerateNewsBatchRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        events = await generate_news_library_for_game(
            session, game_id=game_id, req=req, admin_user=admin
        )
        serialized = [await _serialize_news_event_admin(session, ev) for ev in events]
    return {"generated_count": len(serialized), "events": serialized}


@router.post("/games/{game_id}/news/custom")
async def api_admin_create_custom_news(
    game_id: uuid.UUID,
    req: CreateCustomNewsRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        ev = await create_custom_news_event(session, game_id=game_id, req=req, admin_user=admin)
        return await _serialize_news_event_admin(session, ev)


@router.get("/games/{game_id}/news")
async def api_admin_list_news(
    game_id: uuid.UUID,
    status: str | None = Query(default=None),
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> list[dict[str, Any]]:
    stmt = select(NewsEvent).where(NewsEvent.game_id == game_id)
    if status:
        stmt = stmt.where(NewsEvent.approval_status == status.upper())
    stmt = stmt.order_by(asc(NewsEvent.event_code))
    events = (await session.execute(stmt)).scalars().all()
    return [await _serialize_news_event_admin(session, ev) for ev in events]


@router.patch("/games/{game_id}/news/{event_id}")
async def api_admin_update_news(
    game_id: uuid.UUID,
    event_id: uuid.UUID,
    req: UpdateNewsEventRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        ev = await update_news_event(session, game_id=game_id, event_id=event_id, req=req, admin_user=admin)
        return await _serialize_news_event_admin(session, ev)


@router.post("/games/{game_id}/news/{event_id}/approve")
async def api_admin_approve_news(
    game_id: uuid.UUID,
    event_id: uuid.UUID,
    req: ApproveNewsRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        ev = await set_news_approval(
            session, game_id=game_id, event_id=event_id, approve=req.approve, admin_user=admin
        )
        return await _serialize_news_event_admin(session, ev)


@router.post("/games/{game_id}/news/{event_id}/release")
async def api_admin_release_news(
    game_id: uuid.UUID,
    event_id: uuid.UUID,
    req: ReleaseNewsRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        ev, rel = await release_or_schedule_news_event(
            session, game_id=game_id, event_id=event_id, req=req, admin_user=admin
        )
        game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one()
        clock = compute_clock_state(game)
        ev_data = await _serialize_news_event_admin(session, ev)

    if rel is not None:
        for sym in ("RELIANCE", "ICICIBANK", "TATAMOTORS", "SUNPHARMA", "INFY"):
            ws_hub.mark_stock_dirty(game_id, sym)
        await ws_hub.broadcast_public(
            game_id=game_id,
            channel="public:news",
            event="NEWS_RELEASED",
            phase=game.status,
            game_elapsed_ms=clock.trading_elapsed_ms,
            payload={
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
            },
        )
    return ev_data


@router.post("/games/{game_id}/news/{event_id}/reverse")
async def api_admin_reverse_news(
    game_id: uuid.UUID,
    event_id: uuid.UUID,
    req: CreateReversalEventRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        ev, rel = await create_event_reversal(
            session, game_id=game_id, target_event_id=event_id, req=req, admin_user=admin
        )
        game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one()
        clock = compute_clock_state(game)
        ev_data = await _serialize_news_event_admin(session, ev)

    if rel is not None:
        for sym in ("RELIANCE", "ICICIBANK", "TATAMOTORS", "SUNPHARMA", "INFY"):
            ws_hub.mark_stock_dirty(game_id, sym)
        await ws_hub.broadcast_public(
            game_id=game_id,
            channel="public:news",
            event="NEWS_RELEASED",
            phase=game.status,
            game_elapsed_ms=clock.trading_elapsed_ms,
            payload={
                "id": str(ev.id),
                "event_code": ev.event_code,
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
            },
        )
    return ev_data


# --- Exchange Surveillance & Emergency Controls ---

@router.get("/games/{game_id}/surveillance")
async def api_admin_surveillance(
    game_id: uuid.UUID,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one_or_none()
    if game is None:
        raise ResourceNotFoundError("Game not found.")

    # One replay gives both the price strip and the candle state it would
    # otherwise recompute a second time; the console polls this once per second.
    game_now = datetime.now(timezone.utc)
    stock_rows = (
        await session.execute(select(Stock).where(Stock.game_id == game_id).order_by(Stock.symbol))
    ).scalars().all()
    candle_states: dict[str, Any] = {}
    for stock in stock_rows:
        result = await playback_stock(
            session, game=game, stock=stock, elapsed_sec=market_elapsed_seconds(game, game_now),
            now=game_now, persist=False,
        )
        candle_states[stock.symbol] = snapshot_payload(result, elapsed_sec=result.market_elapsed_sec)
    stocks = await build_stocks_watchlist(
        session, game_id, now=game_now, game=game, candle_states=candle_states
    )
    books: dict[str, Any] = {}
    for s in stocks:
        books[s["symbol"]] = await get_order_book_depth(
            session, game_id=game_id, stock_id=uuid.UUID(s["stock_id"]), levels=10
        )

    open_orders_rows = (
        await session.execute(
            select(Order, Stock.symbol, Participant.tournament_code, Participant.display_name)
            .join(Stock, Stock.id == Order.stock_id)
            .join(GameParticipant, GameParticipant.id == Order.game_participant_id)
            .join(Participant, Participant.id == GameParticipant.participant_id)
            .where(
                Order.game_id == game_id,
                Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value]),
            )
            .order_by(desc(Order.created_at))
            .limit(100)
        )
    ).all()
    open_orders = [
        {
            "id": str(o.id),
            "symbol": sym,
            "tournament_code": tcode,
            "display_name": dname,
            "intent": o.intent,
            "side": o.side,
            "price_type": o.price_type,
            "limit_price": str(to_dec(o.limit_price)) if o.limit_price else None,
            "quantity": o.quantity,
            "remaining_quantity": o.remaining_quantity,
            "status": o.status,
            "created_at": o.created_at.isoformat(),
        }
        for o, sym, tcode, dname in open_orders_rows
    ]

    short_rows = (
        await session.execute(
            select(ShortPosition, Stock.symbol, MarketReferencePrice.official_mtm_price, Participant.tournament_code, Participant.display_name)
            .join(Stock, Stock.id == ShortPosition.stock_id)
            .join(MarketReferencePrice, MarketReferencePrice.stock_id == ShortPosition.stock_id)
            .join(GameParticipant, GameParticipant.id == ShortPosition.game_participant_id)
            .join(Participant, Participant.id == GameParticipant.participant_id)
            .where(ShortPosition.game_id == game_id, ShortPosition.borrowed_shares > 0)
            .order_by(desc(ShortPosition.borrowed_shares))
            .limit(100)
        )
    ).all()
    active_shorts = []
    for sp, sym, mtm, tcode, dname in short_rows:
        m = compute_short_position_metrics(sp, mtm, game.maintenance_margin_ratio)
        m["symbol"] = sym
        m["tournament_code"] = tcode
        m["display_name"] = dname
        active_shorts.append(m)

    async with session.begin_nested():
        snaps = await build_and_persist_leaderboard(session, game=game)
    rankings = [
        {
            "rank": s.rank,
            "tournament_code": s.tournament_code,
            "display_name": s.display_name,
            "final_net_worth": str(to_dec(s.final_net_worth)),
            "net_pnl": str(to_dec(s.net_pnl)),
            "return_pct": str(to_dec(s.return_pct)),
            "realized_pnl": str(to_dec(s.realized_pnl)),
        }
        for s in snaps[:50]
    ]

    invariants = await verify_game_accounting_invariants(session, game_id)
    total_trades = int(
        (await session.execute(select(func.count(Trade.id)).where(Trade.game_id == game_id))).scalar_one()
    )

    return {
        "game": _serialize_game_summary(game, invariants.participant_count, False),
        "stocks": stocks,
        "order_books": books,
        "open_orders": open_orders,
        "active_short_positions": active_shorts,
        "rankings": rankings,
        "total_trades": total_trades,
        "accounting_integrity": {
            "passed": invariants.passed,
            "participant_count": invariants.participant_count,
            "total_player_cash": str(invariants.total_player_cash),
            "expected_total_cash": str(invariants.expected_total_cash),
            "violations": invariants.violations,
        },
    }


@router.post("/games/{game_id}/emergency/stocks/{symbol}/toggle")
async def api_admin_toggle_stock_trading(
    game_id: uuid.UUID,
    symbol: str,
    req: ToggleStockTradingRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    sym = symbol.strip().upper()
    async with atomic_tx(session):
        st = (
            await session.execute(select(Stock).where(Stock.game_id == game_id, Stock.symbol == sym))
        ).scalar_one_or_none()
        if st is None:
            raise ResourceNotFoundError(f"Stock '{sym}' not found.")
        await acquire_stock_matching_lock(session, game_id, st.id)
        before = {"trading_enabled": st.trading_enabled, "halt_reason": st.halt_reason}
        st.trading_enabled = req.trading_enabled
        st.halt_reason = None if req.trading_enabled else req.reason
        await record_audit_event(
            session,
            actor_user_id=admin.id,
            actor_role=admin.role,
            action_type="STOCK_TRADING_ENABLED" if req.trading_enabled else "STOCK_TRADING_HALTED",
            target_type="STOCK",
            target_id=st.symbol,
            game_id=game_id,
            before_state=before,
            after_state={"trading_enabled": st.trading_enabled, "halt_reason": st.halt_reason},
            reason=req.reason,
        )
    ws_hub.mark_stock_dirty(game_id, sym)
    return {"symbol": sym, "trading_enabled": req.trading_enabled, "halt_reason": None if req.trading_enabled else req.reason}


@router.post("/games/{game_id}/emergency/cancel-orders")
async def api_admin_emergency_cancel_orders(
    game_id: uuid.UUID,
    req: EmergencyCancelOrdersRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        stmt = select(Order.id, Stock.symbol).join(Stock, Stock.id == Order.stock_id).where(
            Order.game_id == game_id,
            Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value]),
        )
        if req.symbol:
            stmt = stmt.where(Stock.symbol == req.symbol.strip().upper())
        rows = (await session.execute(stmt)).all()
        for oid, sym in rows:
            await cancel_order(
                session,
                game_id=game_id,
                order_id=oid,
                is_admin_or_system=True,
                reason=f"ADMIN_EMERGENCY_CANCEL: {req.reason}",
            )
            ws_hub.mark_stock_dirty(game_id, sym)

        await record_audit_event(
            session,
            actor_user_id=admin.id,
            actor_role=admin.role,
            action_type="EMERGENCY_ORDERS_CANCELLED",
            target_type="GAME",
            target_id=str(game_id),
            game_id=game_id,
            after_state={"cancelled_count": len(rows), "symbol_filter": req.symbol},
            reason=req.reason,
        )
    return {"cancelled_count": len(rows)}


@router.post("/games/{game_id}/emergency/news-halt")
async def api_admin_toggle_news_halt(
    game_id: uuid.UUID,
    req: ToggleNewsHaltRequest,
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    async with atomic_tx(session):
        await acquire_game_lifecycle_lock(session, game_id)
        game = (await session.execute(select(Game).where(Game.id == game_id).with_for_update())).scalar_one_or_none()
        if game is None:
            raise ResourceNotFoundError("Game not found.")
        prev = game.news_halted
        game.news_halted = req.news_halted
        game.updated_at = datetime.now(timezone.utc)
        await record_audit_event(
            session,
            actor_user_id=admin.id,
            actor_role=admin.role,
            action_type="NEWS_HALT_TOGGLED",
            target_type="GAME",
            target_id=str(game_id),
            game_id=game_id,
            before_state={"news_halted": prev},
            after_state={"news_halted": req.news_halted},
            reason=req.reason,
        )
    return {"game_id": str(game_id), "news_halted": req.news_halted}


@router.get("/games/{game_id}/audit-logs")
async def api_admin_audit_logs(
    game_id: uuid.UUID,
    limit: int = Query(default=150, ge=1, le=500),
    admin: User = Depends(require_admin),
    session: AsyncSession = Depends(get_db_session),
) -> list[dict[str, Any]]:
    logs = (
        await session.execute(
            select(AuditLog)
            .where(AuditLog.game_id == game_id)
            .order_by(desc(AuditLog.id))
            .limit(limit)
        )
    ).scalars().all()
    return [
        {
            "id": lg.id,
            "actor_user_id": str(lg.actor_user_id) if lg.actor_user_id else None,
            "actor_role": lg.actor_role,
            "action_type": lg.action_type,
            "target_type": lg.target_type,
            "target_id": lg.target_id,
            "before_state": lg.before_state,
            "after_state": lg.after_state,
            "reason": lg.reason,
            "prev_record_hash": lg.prev_record_hash,
            "record_hash": lg.record_hash,
            "created_at": lg.created_at.isoformat(),
        }
        for lg in logs
    ]
