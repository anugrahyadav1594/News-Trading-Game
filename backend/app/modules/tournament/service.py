import hashlib
import random
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.decimal_utils import ZERO, to_dec
from app.core.exceptions import (
    DuplicateAccountError,
    ForbiddenActionError,
    InvalidGamePhaseError,
    ResourceNotFoundError,
)
from app.db.locks import acquire_game_lifecycle_lock
from app.models.enums import (
    AssetType,
    CashLedgerType,
    GameStatus,
    MarginStatus,
    ShareLedgerType,
    UserRole,
)
from app.models.game import Game, GameParticipant, GamePhase, InitialAllocation
from app.models.market import MarketPriceHistory, MarketReferencePrice
from app.models.scenario import MarketScenario
from app.models.portfolio import PlayerPortfolio, PlayerStockHolding
from app.models.shorting import BorrowingPoolInventory, ShortPosition
from app.models.stock import CompanyProfile, Stock
from app.models.user import Participant, User
from app.modules.accounting.service import apply_cash_mutation, apply_share_mutation
from app.modules.audit.service import record_audit_event
from app.modules.tournament.schemas import (
    ClockStateSnapshot,
    CreateGameRequest,
    UpdateGameConfigRequest,
)
from app.modules.tournament.universe import INITIAL_INDIAN_STOCKS


def _floor_bucket(ts: datetime, interval_sec: int) -> datetime:
    epoch = int(ts.timestamp())
    floored = (epoch // interval_sec) * interval_sec
    return datetime.fromtimestamp(floored, tz=timezone.utc)


async def ensure_pre_session_history(
    session: AsyncSession,
    *,
    game: Game,
    stock: Stock,
    session_start: datetime | None = None,
) -> None:
    """Backfill a stable two-hour simulated history for pre-migration games."""
    existing = (await session.execute(
        select(MarketPriceHistory).where(
            MarketPriceHistory.game_id == game.id,
            MarketPriceHistory.stock_id == stock.id,
            MarketPriceHistory.interval_sec == 60,
            MarketPriceHistory.is_pre_session.is_(True),
        )
    )).scalars().all()
    if len(existing) >= 100:
        return
    profile = (await session.execute(
        select(CompanyProfile).where(CompanyProfile.stock_id == stock.id)
    )).scalar_one_or_none()
    if profile is None:
        raise InvalidGamePhaseError(f"Missing market profile for {stock.symbol}.")

    anchor_time = session_start or datetime.now(timezone.utc)
    latest = _floor_bucket(anchor_time, 60) - timedelta(minutes=1)
    first = latest - timedelta(minutes=119)
    seed = int.from_bytes(hashlib.sha256(f"{game.id}:{stock.symbol}:history".encode()).digest()[:8], "big")
    rng = random.Random(seed)
    raw_path = [1.0]
    sigma_per_minute = float(profile.base_volatility) / (60.0 ** 0.5)
    for _ in range(119):
        step = max(-0.025, min(0.025, rng.gauss(0.0, sigma_per_minute)))
        raw_path.append(raw_path[-1] * (1.0 + step))
    normalizer = raw_path[-1]
    existing_by_time = {
        row.bucket_start: row for row in (await session.execute(
            select(MarketPriceHistory).where(
                MarketPriceHistory.game_id == game.id,
                MarketPriceHistory.stock_id == stock.id,
                MarketPriceHistory.interval_sec == 60,
                MarketPriceHistory.bucket_start >= first,
                MarketPriceHistory.bucket_start <= latest,
            )
        )).scalars().all()
    }
    tick = Decimal(stock.tick_size)
    for idx, raw_value in enumerate(raw_path):
        px = (stock.opening_price * Decimal(str(raw_value / normalizer)) / tick).quantize(Decimal("1")) * tick
        px = max(tick, px)
        timestamp = first + timedelta(seconds=60 * idx)
        row = existing_by_time.get(timestamp)
        if row is None:
            session.add(MarketPriceHistory(
                game_id=game.id, stock_id=stock.id, interval_sec=60, bucket_start=timestamp,
                open_price=px, high_price=px, low_price=px, close_price=px,
                ref_price_close=px, mtm_price_close=px, volume=0, trade_count=0,
                is_pre_session=True, event_markers=[],
            ))
        else:
            row.open_price = px
            row.high_price = px
            row.low_price = px
            row.close_price = px
            row.ref_price_close = px
            row.mtm_price_close = px
            row.is_pre_session = True
    await session.flush()


async def ensure_legacy_market_histories(session: AsyncSession) -> None:
    games = (await session.execute(select(Game))).scalars().all()
    for game in games:
        stocks = (await session.execute(select(Stock).where(Stock.game_id == game.id))).scalars().all()
        anchor = game.trading_started_at or datetime.now(timezone.utc)
        for stock in stocks:
            await ensure_pre_session_history(session, game=game, stock=stock, session_start=anchor)


def compute_clock_state(game: Game, now: datetime | None = None) -> ClockStateSnapshot:
    now_ts = now or datetime.now(timezone.utc)
    trading_total_ms = game.trading_duration_sec * 1000
    settlement_total_ms = game.settlement_duration_sec * 1000

    is_paused = game.status == GameStatus.PAUSED.value
    effective_now = game.paused_at if (is_paused and game.paused_at is not None) else now_ts

    if game.trading_started_at is None:
        trading_elapsed_ms = 0
    else:
        raw_ms = int((effective_now - game.trading_started_at).total_seconds() * 1000) - game.accumulated_pause_ms
        trading_elapsed_ms = max(0, min(trading_total_ms, raw_ms))

    trading_remaining_ms = max(0, trading_total_ms - trading_elapsed_ms)

    if game.settlement_started_at is None:
        settlement_elapsed_ms = 0
    else:
        raw_s_ms = int((effective_now - game.settlement_started_at).total_seconds() * 1000) - game.settlement_pause_ms
        settlement_elapsed_ms = max(0, min(settlement_total_ms, raw_s_ms))

    settlement_remaining_ms = max(0, settlement_total_ms - settlement_elapsed_ms)

    active_phase = game.previous_active_phase if is_paused else game.status
    if active_phase == GameStatus.MAIN_TRADING.value:
        phase_remaining_ms = trading_remaining_ms
    elif active_phase == GameStatus.SHORT_SETTLEMENT.value:
        phase_remaining_ms = settlement_remaining_ms
    else:
        phase_remaining_ms = 0

    return ClockStateSnapshot(
        game_id=game.id,
        status=game.status,
        server_ts=now_ts,
        trading_elapsed_ms=trading_elapsed_ms,
        trading_remaining_ms=trading_remaining_ms,
        settlement_elapsed_ms=settlement_elapsed_ms,
        settlement_remaining_ms=settlement_remaining_ms,
        phase_remaining_ms=phase_remaining_ms,
        is_paused=is_paused,
        news_halted=game.news_halted,
    )


async def create_game(
    session: AsyncSession,
    req: CreateGameRequest,
    *,
    admin_user: User | None = None,
) -> Game:
    if req.maintenance_margin_ratio >= req.initial_margin_ratio:
        raise InvalidGamePhaseError("maintenance_margin_ratio must be strictly less than initial_margin_ratio.")

    code = (req.code or f"MTT-{secrets.token_hex(3).upper()}").strip().upper()
    exists = (await session.execute(select(Game.id).where(Game.code == code))).scalar_one_or_none()
    if exists is not None:
        raise DuplicateAccountError(f"Game code '{code}' already exists.")

    open_px = to_dec(req.default_opening_price)
    init_cash = to_dec(req.initial_cash)
    # Distinct fictional opening prices are independent of participant holdings.
    # New games default to cash-only accounts; shares are granted only when the
    # administrator explicitly configures default_shares_per_stock > 0.
    allocation_quantities = [50, 80, 100, 125, 160, 200]
    allocation_rng = secrets.SystemRandom()
    allocation_rng.shuffle(allocation_quantities)
    opening_allocations = {
        item["symbol"]: (Decimal("100000.0000") / Decimal(qty), qty)
        for item, qty in zip(INITIAL_INDIAN_STOCKS, allocation_quantities[:len(INITIAL_INDIAN_STOCKS)])
    }
    init_net_worth = to_dec(init_cash + sum(
        (allocation[0] * Decimal(req.default_shares_per_stock) for allocation in opening_allocations.values()),
        start=ZERO,
    ))
    # ------------------------------------------------------------------
    # No scenario by default.
    #
    # A real session is priced by the admin-uploaded CSV datasets mapped to each
    # instrument, so a game no longer needs a scenario at all. Previously this
    # silently attached the MIXED scenario to every new game, which meant the
    # synthetic trajectory became the price source even when an administrator had
    # mapped CSV data -- the exact defect phase 4 removes.
    #
    # An explicit ``scenario_id`` is still honoured for archived/legacy games, and
    # must then be approved.
    # ------------------------------------------------------------------
    selected_scenario = None
    if req.scenario_id is not None:
        selected_scenario = (await session.execute(
            select(MarketScenario).where(MarketScenario.id == req.scenario_id)
        )).scalar_one_or_none()
        if selected_scenario is None:
            raise InvalidGamePhaseError("The selected market scenario no longer exists.")
        if selected_scenario.status != "APPROVED":
            raise InvalidGamePhaseError("Select an approved market scenario before creating this game.")

    game = Game(
        code=code,
        name=req.name.strip(),
        status=GameStatus.LOBBY.value,
        trading_duration_sec=req.trading_duration_sec,
        settlement_duration_sec=req.settlement_duration_sec,
        scheduled_start_at=req.scheduled_start_at,
        scenario_id=selected_scenario.id if selected_scenario is not None else None,
        scenario_version=selected_scenario.version if selected_scenario is not None else None,
        scenario_seed=(
            req.scenario_seed
            if req.scenario_seed is not None
            else (selected_scenario.default_seed if selected_scenario is not None else None)
        ),
        initial_cash=init_cash,
        default_opening_price=open_px,
        default_shares_per_stock=req.default_shares_per_stock,
        initial_net_worth=init_net_worth,
        initial_margin_ratio=to_dec(req.initial_margin_ratio),
        maintenance_margin_ratio=to_dec(req.maintenance_margin_ratio),
        critical_margin_ratio=to_dec(req.critical_margin_ratio),
        margin_call_grace_sec=req.margin_call_grace_sec,
        default_short_pool_shares=req.default_short_pool_shares,
        short_position_limit_per_stock=req.short_position_limit_per_stock,
        allow_simultaneous_long_short=req.allow_simultaneous_long_short,
        market_order_collar_pct=to_dec(req.market_order_collar_pct),
        settlement_vwap_window_sec=req.settlement_vwap_window_sec,
        settlement_liquidity_pivot_shares=req.settlement_liquidity_pivot_shares,
        settlement_collar_pct=to_dec(req.settlement_collar_pct),
        transaction_fee_bps=to_dec(req.transaction_fee_bps),
        simulation_volatility_scale=to_dec(req.simulation_volatility_scale),
        simulation_sentiment_scale=to_dec(req.simulation_sentiment_scale),
        created_by_admin_id=admin_user.id if admin_user else None,
    )
    session.add(game)
    await session.flush()

    now = datetime.now(timezone.utc)
    session.add(
        GamePhase(
            game_id=game.id,
            phase=GameStatus.LOBBY.value,
            entered_at=now,
            triggered_by="ADMIN_MANUAL" if admin_user else "SYSTEM_INIT",
            actor_user_id=admin_user.id if admin_user else None,
            notes="Game created and lobby opened with 5-stock Indian tournament universe.",
        )
    )

    historical_start = _floor_bucket(now - timedelta(minutes=119), 60)
    for item in INITIAL_INDIAN_STOCKS:
        stock_open_px, _ = opening_allocations[item["symbol"]]
        stock_shares = req.default_shares_per_stock
        stock = Stock(
            game_id=game.id,
            symbol=item["symbol"],
            company_name=item["company_name"],
            sector=item["sector"],
            opening_price=stock_open_px,
            initial_allocation_shares=stock_shares,
            tick_size=Decimal("0.0500"),
            lot_size=1,
            short_limit_per_player=req.short_position_limit_per_stock,
            trading_enabled=True,
        )
        session.add(stock)
        await session.flush()

        profile = CompanyProfile(
            stock_id=stock.id,
            sub_sectors=item["sub_sectors"],
            description=item["description"],
            factor_exposures=item["factor_exposures"],
            competitor_symbols=[],
            supply_chain_links=item["supply_chain_links"],
            base_volatility=item["base_volatility"],
            simulated_market_cap_cr=item["simulated_market_cap_cr"],
            simulated_pe_ratio=item["simulated_pe_ratio"],
        )
        session.add(profile)

        pool = BorrowingPoolInventory(
            game_id=game.id,
            stock_id=stock.id,
            total_pool_shares=req.default_short_pool_shares,
            available_pool_shares=req.default_short_pool_shares,
            reserved_pool_shares=0,
            borrowed_shares=0,
        )
        session.add(pool)

        ref_price = MarketReferencePrice(
            game_id=game.id,
            stock_id=stock.id,
            fundamental_ref_price=stock_open_px,
            last_traded_price=stock_open_px,
            has_trades=False,
            official_mtm_price=stock_open_px,
            day_high=stock_open_px,
            day_low=stock_open_px,
        )
        session.add(ref_price)

        # Stable synthetic pre-session history, persisted once per game. Seed is
        # game/stock-specific so refreshes and all participants see identical data.
        seed = int.from_bytes(hashlib.sha256(f"{game.id}:{stock.symbol}:history".encode()).digest()[:8], "big")
        history_rng = random.Random(seed)
        raw_path = [1.0]
        sigma_per_minute = float(profile.base_volatility) / (60.0 ** 0.5)
        for _ in range(119):
            step = max(-0.025, min(0.025, history_rng.gauss(0.0, sigma_per_minute)))
            raw_path.append(raw_path[-1] * (1.0 + step))
        normalizer = raw_path[-1]
        for idx, raw_value in enumerate(raw_path):
            hist_price = (stock_open_px * Decimal(str(raw_value / normalizer)) / Decimal("0.05")).quantize(Decimal("1")) * Decimal("0.05")
            hist_price = max(Decimal("0.05"), hist_price)
            hist_time = historical_start + timedelta(seconds=60 * idx)
            session.add(
                MarketPriceHistory(
                    game_id=game.id,
                    stock_id=stock.id,
                    interval_sec=60,
                    bucket_start=hist_time,
                    open_price=hist_price,
                    high_price=hist_price,
                    low_price=hist_price,
                    close_price=hist_price,
                    ref_price_close=hist_price,
                    mtm_price_close=hist_price,
                    volume=0,
                    trade_count=0,
                    is_pre_session=True,
                    event_markers=[],
                )
            )
        # Keep a live 5-second bucket ready at the opening reference price.
        session.add(MarketPriceHistory(
            game_id=game.id, stock_id=stock.id, interval_sec=5,
            bucket_start=_floor_bucket(now, 5), open_price=stock_open_px,
            high_price=stock_open_px, low_price=stock_open_px, close_price=stock_open_px,
            ref_price_close=stock_open_px, mtm_price_close=stock_open_px,
            volume=0, trade_count=0, is_pre_session=False, event_markers=[],
        ))

    await record_audit_event(
        session,
        actor_user_id=admin_user.id if admin_user else None,
        actor_role=admin_user.role if admin_user else "SYSTEM",
        action_type="GAME_CREATED",
        target_type="GAME",
        target_id=str(game.id),
        game_id=game.id,
        after_state={"code": game.code, "name": game.name, "initial_net_worth": str(init_net_worth)},
        reason="Initial tournament game configuration",
    )
    await session.flush()
    return game


async def update_pregame_config(
    session: AsyncSession,
    game_id: uuid.UUID,
    req: UpdateGameConfigRequest,
    *,
    admin_user: User,
) -> Game:
    await acquire_game_lifecycle_lock(session, game_id)
    game = (await session.execute(select(Game).where(Game.id == game_id).with_for_update())).scalar_one_or_none()
    if game is None:
        raise ResourceNotFoundError("Game not found.")
    if game.status not in (GameStatus.DRAFT.value, GameStatus.LOBBY.value):
        raise InvalidGamePhaseError("Financial & allocation parameters can only be edited before trading starts.")
    if req.default_opening_price is not None or req.default_shares_per_stock is not None:
        raise InvalidGamePhaseError("Opening prices and whole-share quantities are generated per stock and cannot be overridden.")

    has_initialized = (
        await session.execute(
            select(GameParticipant.id)
            .where(GameParticipant.game_id == game_id, GameParticipant.allocation_initialized.is_(True))
            .limit(1)
        )
    ).scalar_one_or_none()
    if has_initialized is not None and any(
        v is not None for v in (req.initial_cash, req.default_opening_price, req.default_shares_per_stock)
    ):
        raise InvalidGamePhaseError(
            "Participants have already received initial allocations; opening price/allocation cannot be altered."
        )

    if req.scenario_id is not None:
        scenario = (await session.execute(select(MarketScenario).where(
            MarketScenario.id == req.scenario_id,
            MarketScenario.status == "APPROVED",
        ))).scalar_one_or_none()
        if scenario is None:
            raise InvalidGamePhaseError("Selected market scenario must be approved.")
        game.scenario_id = scenario.id
        game.scenario_version = scenario.version
        game.scenario_seed = scenario.default_seed
    if req.scenario_seed is not None:
        game.scenario_seed = req.scenario_seed

    before = {
        "scenario_id": str(game.scenario_id) if game.scenario_id else None,
        "initial_margin_ratio": str(game.initial_margin_ratio),
        "maintenance_margin_ratio": str(game.maintenance_margin_ratio),
        "default_short_pool_shares": game.default_short_pool_shares,
        "short_position_limit_per_stock": game.short_position_limit_per_stock,
    }

    for field, val in req.model_dump(exclude_none=True).items():
        setattr(game, field, to_dec(val) if isinstance(val, Decimal) else val)

    if game.maintenance_margin_ratio >= game.initial_margin_ratio:
        raise InvalidGamePhaseError("maintenance_margin_ratio must be strictly less than initial_margin_ratio.")

    stocks = (await session.execute(select(Stock).where(Stock.game_id == game_id))).scalars().all()
    if req.initial_cash is not None:
        stock_opening_value = sum(
            (to_dec(st.opening_price) * Decimal(st.initial_allocation_shares) for st in stocks),
            start=ZERO,
        )
        game.initial_net_worth = to_dec(game.initial_cash + stock_opening_value)

    if req.short_position_limit_per_stock is not None:
        for st in stocks:
            st.short_limit_per_player = req.short_position_limit_per_stock

    if req.default_short_pool_shares is not None:
        pools = (
            await session.execute(
                select(BorrowingPoolInventory).where(BorrowingPoolInventory.game_id == game_id).with_for_update()
            )
        ).scalars().all()
        for bp in pools:
            delta = req.default_short_pool_shares - bp.total_pool_shares
            if bp.available_pool_shares + delta < 0:
                raise InvalidGamePhaseError("Cannot shrink borrowing pool below already reserved/borrowed shares.")
            bp.total_pool_shares = req.default_short_pool_shares
            bp.available_pool_shares += delta

    await record_audit_event(
        session,
        actor_user_id=admin_user.id,
        actor_role=admin_user.role,
        action_type="GAME_CONFIG_UPDATED",
        target_type="GAME",
        target_id=str(game.id),
        game_id=game.id,
        before_state=before,
        after_state=req.model_dump(exclude_none=True),
        reason="Pre-game configuration update",
    )
    await session.flush()
    return game


async def join_and_initialize_participant(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    user: User,
) -> GameParticipant:
    """
    Atomically and idempotently seat a player in a game and grant identical initial allocations:
      - 100 shares of each of the 5 stocks (@ ₹1,000 = ₹5,00,000)
      - ₹5,00,000 available cash
      - Total initial net worth = ₹10,00,000
    Calling this function multiple times for the same (game_id, user_id) is 100% idempotent
    and never duplicates cash or share grants.
    """
    if user.role != UserRole.PLAYER.value or user.participant is None:
        raise ForbiddenActionError("Only registered player accounts can join a tournament seat.")

    await acquire_game_lifecycle_lock(session, game_id)
    game = (await session.execute(select(Game).where(Game.id == game_id).with_for_update())).scalar_one_or_none()
    if game is None:
        raise ResourceNotFoundError("Game not found.")

    participant: Participant = user.participant
    existing_gp = (
        await session.execute(
            select(GameParticipant)
            .where(GameParticipant.game_id == game_id, GameParticipant.user_id == user.id)
            .with_for_update()
        )
    ).scalar_one_or_none()

    if existing_gp is not None and existing_gp.allocation_initialized:
        return existing_gp

    if game.status not in (GameStatus.DRAFT.value, GameStatus.LOBBY.value, GameStatus.MAIN_TRADING.value):
        raise InvalidGamePhaseError(f"Cannot join game in phase '{game.status}'.")

    if existing_gp is None:
        existing_gp = GameParticipant(
            game_id=game_id,
            participant_id=participant.id,
            user_id=user.id,
            allocation_initialized=False,
            allocation_idempotency_key=f"init:{game_id}:{participant.id}",
        )
        session.add(existing_gp)
        await session.flush()

    now = datetime.now(timezone.utc)
    portfolio = PlayerPortfolio(
        game_id=game_id,
        game_participant_id=existing_gp.id,
        available_cash=ZERO,
        order_reserved_cash=ZERO,
        short_margin_locked=ZERO,
        short_proceeds_locked=ZERO,
        unfunded_settlement_debt=ZERO,
        realized_pnl=ZERO,
        last_net_worth=game.initial_net_worth,
        net_worth_achieved_at=now,
    )
    session.add(portfolio)
    await session.flush()

    cash_alloc = InitialAllocation(
        game_id=game_id,
        game_participant_id=existing_gp.id,
        stock_id=None,
        allocation_key="CASH",
        asset_type=AssetType.CASH.value,
        quantity=None,
        cash_amount=game.initial_cash,
        valuation_at_open=game.initial_cash,
    )
    session.add(cash_alloc)
    await session.flush()

    await apply_cash_mutation(
        session,
        portfolio,
        entry_type=CashLedgerType.INITIAL_GRANT.value,
        reference_type="INIT",
        reference_id=cash_alloc.id,
        idempotency_key=f"init:cash:{existing_gp.id}",
        delta_available=game.initial_cash,
        notes="Initial tournament cash allocation",
    )

    stocks = (
        await session.execute(select(Stock).where(Stock.game_id == game_id).order_by(Stock.symbol))
    ).scalars().all()

    for st in stocks:
        holding = PlayerStockHolding(
            game_id=game_id,
            game_participant_id=existing_gp.id,
            stock_id=st.id,
            available_shares=0,
            reserved_shares=0,
            avg_entry_price=st.opening_price,
            realized_pnl=ZERO,
        )
        session.add(holding)

        short_pos = ShortPosition(
            game_id=game_id,
            game_participant_id=existing_gp.id,
            stock_id=st.id,
            borrowed_shares=0,
            pending_cover_shares=0,
            weighted_avg_open_price=ZERO,
            sale_proceeds_locked=ZERO,
            margin_collateral_locked=ZERO,
            realized_pnl=ZERO,
            margin_status=MarginStatus.HEALTHY.value,
        )
        session.add(short_pos)
        await session.flush()

        stock_val = to_dec(st.opening_price * Decimal(st.initial_allocation_shares))
        stock_alloc = InitialAllocation(
            game_id=game_id,
            game_participant_id=existing_gp.id,
            stock_id=st.id,
            allocation_key=st.symbol,
            asset_type=AssetType.STOCK.value,
            quantity=st.initial_allocation_shares,
            cash_amount=None,
            valuation_at_open=stock_val,
        )
        session.add(stock_alloc)
        await session.flush()

        if st.initial_allocation_shares > 0:
            await apply_share_mutation(
                session,
                game_id=game_id,
                game_participant_id=existing_gp.id,
                stock_id=st.id,
                holding=holding,
                short_pos=short_pos,
                entry_type=ShareLedgerType.INITIAL_GRANT.value,
                reference_type="INIT",
                reference_id=stock_alloc.id,
                idempotency_key=f"init:stock:{existing_gp.id}:{st.symbol}",
                delta_long_available=st.initial_allocation_shares,
            )

    # Dynamically scale borrowing pool if needed (50 * participant_count >= default_short_pool_shares)
    init_count_rows = (
        await session.execute(
            select(GameParticipant.id).where(
                GameParticipant.game_id == game_id,
                GameParticipant.allocation_initialized.is_(True),
            )
        )
    ).scalars().all()
    next_player_count = len(init_count_rows) + 1
    scaled_target = max(int(game.default_short_pool_shares), next_player_count * 50)
    if scaled_target > game.default_short_pool_shares:
        pools = (
            await session.execute(
                select(BorrowingPoolInventory).where(BorrowingPoolInventory.game_id == game_id).with_for_update()
            )
        ).scalars().all()
        for bp in pools:
            if bp.total_pool_shares < scaled_target:
                inc = scaled_target - bp.total_pool_shares
                bp.total_pool_shares = scaled_target
                bp.available_pool_shares += inc

    existing_gp.allocation_initialized = True
    await session.flush()
    return existing_gp
