import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_DOWN
from sqlalchemy import asc, desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.decimal_utils import FOUR_DP, ONE, ZERO, is_valid_tick, round_to_tick, to_dec
from app.core.exceptions import (
    BorrowPoolExhaustedError,
    ForbiddenActionError,
    InsufficientSharesError,
    InvalidGamePhaseError,
    OrderValidationError,
    ResourceNotFoundError,
    SellExceedsLongPositionError,
    ShortPositionLimitError,
    StockHaltedError,
)
from app.db.locks import acquire_stock_matching_lock
from app.modules.matching.status_machine import assert_legal_transition, is_live
from app.modules.observability import trading_events as obs
from app.models.enums import (
    CashLedgerType,
    ExecutionKind,
    GameStatus,
    MarginStatus,
    OrderIntent,
    OrderPriceType,
    OrderSide,
    OrderStatus,
    ShareLedgerType,
    TimeInForce,
)
from app.models.game import Game, GameParticipant
from app.models.market import MarketReferencePrice
from app.models.order import Order, OrderExecution, Trade
from app.models.portfolio import PlayerPortfolio, PlayerStockHolding
from app.models.shorting import BorrowingPoolInventory, ShortPosition
from app.models.stock import Stock
from app.models.user import Participant
from app.modules.accounting.service import (
    apply_cash_mutation,
    apply_share_mutation,
    compute_participant_valuation,
    lock_portfolios_canonical,
)
from app.modules.matching.schemas import ModifyOrderRequest, OrderResponse, PlaceOrderRequest
from app.modules.market_data.configure import instrument_uses_market_data
from app.modules.matching.promised_book import (
    quote_publication_suspended,
    resume_quote_publication,
    suspend_quote_publication,
)
from app.modules.pricing.service import recompute_stock_market_metrics


def _floor_4dp(val: Decimal) -> Decimal:
    return val.quantize(FOUR_DP, rounding=ROUND_DOWN)


def _intent_to_side(intent: str) -> str:
    if intent in (OrderIntent.BUY_LONG.value, OrderIntent.BUY_TO_COVER.value):
        return OrderSide.BUY.value
    if intent in (OrderIntent.SELL_LONG.value, OrderIntent.SHORT_SELL.value):
        return OrderSide.SELL.value
    raise OrderValidationError(f"Unsupported order intent '{intent}'.")


#: Raised when a unified SELL asks for more shares than the long position holds.
#: Defined in ``app.core.exceptions`` so the API layer can map it without importing
#: the matching engine; re-exported here because this is where it is decided.
SellResolutionRequiredError = SellExceedsLongPositionError


async def resolve_sell_intent(
    session: AsyncSession,
    *,
    game: Game,
    game_participant_id: uuid.UUID,
    stock: Stock,
    quantity: int,
) -> tuple[str, str, int]:
    """Decide whether a SELL is a long sale or a short sale, server-side.

    Returns ``(intent, reason, long_available)``. The rule is the one the brief
    specifies, evaluated against the authoritative position under a row lock so a
    concurrent fill cannot make the decision stale:

    * long shares available  -> ``SELL_LONG`` (reduce the long position);
    * zero long shares       -> ``SHORT_SELL`` (open/extend a short position);
    * partially long but the quantity exceeds the long position -> reject. The
      excess is **never** silently converted into a short: closing a long and
      opening a short are different transactions and the participant must be able
      to tell them apart.
    """
    holding = (
        await session.execute(
            select(PlayerStockHolding)
            .where(
                PlayerStockHolding.game_participant_id == game_participant_id,
                PlayerStockHolding.stock_id == stock.id,
            )
            .with_for_update()
        )
    ).scalar_one_or_none()
    long_available = int(holding.available_shares) if holding is not None else 0
    long_total = (
        int(holding.available_shares + holding.reserved_shares) if holding is not None else 0
    )

    if long_available <= 0 and long_total <= 0:
        return (
            OrderIntent.SHORT_SELL.value,
            f"No {stock.symbol} long position, so this SELL opens a short position.",
            long_available,
        )

    if quantity <= long_available:
        return (
            OrderIntent.SELL_LONG.value,
            f"Selling {quantity} of {long_available} available {stock.symbol} long shares.",
            long_available,
        )

    if not game.allow_simultaneous_long_short and long_total > 0:
        raise SellExceedsLongPositionError(
            (
                f"You hold {long_total} {stock.symbol} share(s) and cannot sell {quantity}: "
                "simultaneous long and short positions are disabled, and the excess over your "
                "long position will not be converted into a short. Sell at most "
                f"{long_available} now, then SELL again once the position is zero to short."
            ),
            details={
                "symbol": stock.symbol,
                "requested_quantity": int(quantity),
                "long_available_quantity": int(long_available),
                "long_total_quantity": int(long_total),
                "resolved_intent": None,
                "excess_would_be_short": False,
            },
        )
    raise SellExceedsLongPositionError(
        (
            f"You can sell at most {long_available} {stock.symbol} share(s) from your long "
            f"position (requested {quantity}); the excess will not be converted into a short "
            "position. Sell the long first, then SELL again to open a short."
        ),
        details={
            "symbol": stock.symbol,
            "requested_quantity": int(quantity),
            "long_available_quantity": int(long_available),
            "long_total_quantity": int(long_total),
            "resolved_intent": None,
            "excess_would_be_short": False,
        },
    )


def _validate_phase_allows_intent(game: Game, intent: str, *, is_forced_liquidation: bool = False) -> None:
    if game.status == GameStatus.MAIN_TRADING.value:
        return
    if game.status == GameStatus.SHORT_SETTLEMENT.value:
        # Phase B (5-minute settlement): Only closing existing long or short positions is permitted!
        if intent in (OrderIntent.SELL_LONG.value, OrderIntent.BUY_TO_COVER.value):
            return
        raise InvalidGamePhaseError(
            "Settlement Phase active: opening new long or short positions is prohibited; only SELL_LONG and BUY_TO_COVER are allowed."
        )
    if is_forced_liquidation and game.status in (GameStatus.MAIN_TRADING.value, GameStatus.SHORT_SETTLEMENT.value):
        return
    raise InvalidGamePhaseError(f"Trading is not permitted while game is in '{game.status}' phase.")


def serialize_order(order: Order, symbol: str) -> OrderResponse:
    return OrderResponse(
        id=order.id,
        game_id=order.game_id,
        stock_id=order.stock_id,
        symbol=symbol,
        client_order_id=order.client_order_id,
        sequence_num=order.sequence_num,
        intent=order.intent,
        side=order.side,
        price_type=order.price_type,
        time_in_force=order.time_in_force,
        limit_price=order.limit_price,
        collar_price=order.collar_price,
        quantity=order.quantity,
        filled_quantity=order.filled_quantity,
        remaining_quantity=order.remaining_quantity,
        avg_fill_price=order.avg_fill_price,
        status=order.status,
        cancel_reason=order.cancel_reason,
        remark=getattr(order, "remark", None),
        sell_resolution=getattr(order, "sell_resolution", None),
        long_available_at_submit=getattr(order, "long_available_at_submit", None),
        is_forced_liquidation=order.is_forced_liquidation,
        expires_at=order.expires_at,
        created_at=order.created_at,
        updated_at=order.updated_at,
    )


async def _release_order_reservations(
    session: AsyncSession,
    *,
    order: Order,
    portfolio: PlayerPortfolio,
    holding: PlayerStockHolding,
    short_pos: ShortPosition,
    pool: BorrowingPoolInventory,
    reason_tag: str,
) -> None:
    """Release any remaining cash, long share, borrow pool, or pending-cover reservations on an order."""
    if order.reserved_cash > ZERO:
        amt = to_dec(order.reserved_cash)
        order.reserved_cash = ZERO
        await apply_cash_mutation(
            session,
            portfolio,
            entry_type=CashLedgerType.ORDER_CASH_RELEASE.value,
            reference_type="ORDER",
            reference_id=order.id,
            idempotency_key=f"ord:rel:cash:{order.id}:{reason_tag}",
            delta_available=amt,
            delta_order_reserved=-amt,
            notes=f"Release order cash reservation ({reason_tag})",
        )

    if order.reserved_short_margin > ZERO:
        m_amt = to_dec(order.reserved_short_margin)
        order.reserved_short_margin = ZERO
        await apply_cash_mutation(
            session,
            portfolio,
            entry_type=CashLedgerType.SHORT_MARGIN_RELEASE.value,
            reference_type="ORDER",
            reference_id=order.id,
            idempotency_key=f"ord:rel:smargin:{order.id}:{reason_tag}",
            delta_available=m_amt,
            delta_short_margin=-m_amt,
            notes=f"Release unfilled short margin reservation ({reason_tag})",
        )

    if order.reserved_long_shares > 0:
        qty = order.reserved_long_shares
        order.reserved_long_shares = 0
        await apply_share_mutation(
            session,
            game_id=order.game_id,
            game_participant_id=order.game_participant_id,
            stock_id=order.stock_id,
            holding=holding,
            short_pos=short_pos,
            entry_type=ShareLedgerType.SELL_ORDER_RELEASE.value,
            reference_type="ORDER",
            reference_id=order.id,
            idempotency_key=f"ord:rel:lshare:{order.id}:{reason_tag}",
            delta_long_available=qty,
            delta_long_reserved=-qty,
        )

    if order.reserved_borrow_shares > 0:
        b_qty = order.reserved_borrow_shares
        order.reserved_borrow_shares = 0
        pool.reserved_pool_shares -= b_qty
        pool.available_pool_shares += b_qty

    if order.reserved_cover_shares > 0:
        c_qty = order.reserved_cover_shares
        order.reserved_cover_shares = 0
        short_pos.pending_cover_shares -= c_qty


async def place_order(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    game_participant_id: uuid.UUID,
    req: PlaceOrderRequest,
    idempotency_key: str | None = None,
    is_forced_liquidation: bool = False,
    #: The executable price this order was promised (a square-off quoting its
    #: confirmation dialog), plus the fingerprint of the quote it came from. The
    #: promise is stored on the order so the dealer can print it, and publication is
    #: held so this call cannot re-frame the quote the promise refers to.
    promised_price: Decimal | None = None,
    promised_quote_fingerprint: str | None = None,
    hold_quote_publication: bool = False,
    execution_snapshot=None,
) -> tuple[OrderResponse, list[Trade], set[uuid.UUID]]:
    """
    Submit an order into the Central Continuous Double Auction (CDA) order book,
    reserve balances, execute any immediate price-time priority matches at resting prices,
    and update market metrics.
    Returns (order_response, executed_trades, affected_participant_ids).
    """
    # The request-level idempotency key wins, then the caller-supplied client id.
    # A closing flow (square-off) passes a deterministic client_order_id here so a
    # retried request can never execute the same close twice.
    stored_oid = (idempotency_key or req.client_order_id or str(uuid.uuid4())).strip()

    # 1. Fast Idempotency Check before taking heavy locks
    existing_order = (
        await session.execute(
            select(Order).where(
                Order.game_participant_id == game_participant_id,
                Order.client_order_id == stored_oid,
            )
        )
    ).scalar_one_or_none()
    if existing_order is not None:
        # One statement instead of two: the retry path is the one place a warm
        # client hits repeatedly, and it should not cost an extra round trip.
        symbol = (
            await session.execute(
                select(Stock.symbol).where(Stock.id == existing_order.stock_id)
            )
        ).scalar_one()
        return serialize_order(existing_order, symbol), [], set()

    if not isinstance(req.quantity, int) or req.quantity <= 0:
        raise OrderValidationError("Order quantity must be a strictly positive integer.")

    # ``intent`` may be absent: a unified SELL is resolved against the locked
    # position further down (see ``resolve_sell_intent``), never on the client.
    intent = (req.intent or "").strip().upper()
    if not intent:
        action = req.resolved_action()
        if action == "BUY":
            intent = OrderIntent.BUY_LONG.value
        elif action != "SELL":
            raise OrderValidationError(
                "An order needs action='BUY' or action='SELL' (or an explicit intent)."
            )
    deferred_sell = req.is_sell_action
    side = OrderSide.SELL.value if deferred_sell else _intent_to_side(intent)
    price_type = req.price_type.upper()
    if price_type not in (OrderPriceType.MARKET.value, OrderPriceType.LIMIT.value):
        raise OrderValidationError(f"Unsupported price_type '{req.price_type}'.")

    tif = req.time_in_force.upper()
    if price_type == OrderPriceType.MARKET.value:
        tif = TimeInForce.IOC.value
    elif tif not in (TimeInForce.GTC.value, TimeInForce.IOC.value, TimeInForce.GTD.value):
        raise OrderValidationError(f"Unsupported time_in_force '{req.time_in_force}'.")

    # Emergency restriction on SELL LIMIT, enforced by the backend on BOTH order
    # paths. Refused here, before the game row or any account is touched, so a
    # refused submission has no side effects at all. Flagged for the import cycle.
    from app.modules.scenarios.exchange import assert_sell_limit_allowed

    assert_sell_limit_allowed(price_type=price_type, side=side)

    # The game row is the ROOT of the canonical lock order, so it is taken here
    # before the instrument, the book or any participant row. Every other path
    # (cancel, square-off, expiry) does the same, which is what makes the order
    # identical for all of them.
    #
    # It is taken FOR SHARE, not FOR UPDATE. Order entry only READS the row -- the
    # session's status and phase decide whether the intent is allowed -- and the
    # exclusive lock was the single biggest capacity limit in the system: every
    # order in a game queued behind every other order, so measured throughput
    # flattened at ~37 orders/s and stayed there from 50 to 500 participants
    # (docs/LOAD_TEST_RESULTS.md). A shared lock gives exactly the guarantee that is
    # actually needed -- no phase transition or settlement can complete while an
    # order is being validated -- while letting orders proceed in parallel and
    # serialise on the real resource, the per-(game, stock) book lock below.
    #
    # ``FOR SHARE`` still appears to ``lock_order.locked_table_names`` (it is a
    # ``with_for_update(read=True)``), so the canonical-order audit keeps seeing
    # ``games`` at rank 0 and the deadlock guarantee is unchanged.
    game = (
        await session.execute(
            select(Game).where(Game.id == game_id).with_for_update(read=True)
        )
    ).scalar_one_or_none()
    if game is None:
        raise ResourceNotFoundError("Game not found.")
    if game.scenario_id is not None and game.trajectory_generated_at is not None:
        from app.modules.scenarios.exchange import place_scenario_order
        return await place_scenario_order(
            session, game_id=game_id, game_participant_id=game_participant_id,
            req=req, idempotency_key=idempotency_key,
            is_forced_liquidation=is_forced_liquidation,
            execution_snapshot=execution_snapshot,
        )
    if not deferred_sell:
        _validate_phase_allows_intent(game, intent, is_forced_liquidation=is_forced_liquidation)

    gp = (
        await session.execute(
            select(GameParticipant).where(
                GameParticipant.id == game_participant_id,
                GameParticipant.game_id == game_id,
            )
        )
    ).scalar_one_or_none()
    if gp is None or not gp.allocation_initialized or gp.is_disqualified:
        raise ForbiddenActionError("Participant is not active/initialized in this game.")

    symbol_norm = req.symbol.strip().upper()
    stock = (
        await session.execute(
            select(Stock).where(Stock.game_id == game_id, Stock.symbol == symbol_norm)
        )
    ).scalar_one_or_none()
    if stock is None:
        raise ResourceNotFoundError(f"Stock '{symbol_norm}' does not exist in this game.")

    # 2. Acquire per-stock transaction-scoped advisory serialization lock
    await acquire_stock_matching_lock(session, game_id, stock.id)

    # Re-check idempotency inside lock
    existing_inside = (
        await session.execute(
            select(Order).where(
                Order.game_participant_id == game_participant_id,
                Order.client_order_id == stored_oid,
            )
        )
    ).scalar_one_or_none()
    if existing_inside is not None:
        return serialize_order(existing_inside, stock.symbol), [], set()

    # Reload stock, ref_row, pool with FOR UPDATE inside per-stock lock
    stock = (await session.execute(select(Stock).where(Stock.id == stock.id).with_for_update())).scalar_one()
    if not stock.trading_enabled:
        raise StockHaltedError(f"Trading in {stock.symbol} is currently halted: {stock.halt_reason or 'Circuit breaker'}")

    ref_row = (
        await session.execute(
            select(MarketReferencePrice)
            .where(MarketReferencePrice.game_id == game_id, MarketReferencePrice.stock_id == stock.id)
            .with_for_update()
        )
    ).scalar_one()

    # The borrow pool is NOT locked here any more.
    #
    # It used to be taken before the submitter's portfolio, long and short rows,
    # which is the inverse of the canonical order and the exact shape of an ABBA
    # deadlock: an order that then locked the portfolio was waiting on a lock held
    # by a transaction doing the opposite. The pool is only needed when a short is
    # actually opened or covered, so it is read (unlocked) here for the reservation
    # maths and locked later, next to the position rows that justify it, via
    # ``lock_borrow_pool``.
    pool = (
        await session.execute(
            select(BorrowingPoolInventory)
            .where(BorrowingPoolInventory.game_id == game_id, BorrowingPoolInventory.stock_id == stock.id)
        )
    ).scalar_one()

    now = datetime.now(timezone.utc)
    # Expire any stale GTD orders on this stock before matching
    await expire_stale_orders_for_stock(session, game=game, stock=stock, pool=pool, now=now)
    # Resolve the forming close under the matching lock for every submission.
    # A promised quote can be stale; it must never override the current replay.
    from app.modules.matching.replay_snapshot import require_published_snapshot
    tape = require_published_snapshot(ref=ref_row, game=game, stock=stock,
                                      snapshot=execution_snapshot)

    limit_px: Decimal | None = None
    collar_px: Decimal | None = None
    if price_type == OrderPriceType.LIMIT.value:
        if req.limit_price is None:
            raise OrderValidationError("limit_price is required for LIMIT orders.")
        limit_px = to_dec(req.limit_price)
        if not is_valid_tick(limit_px, stock.tick_size):
            raise OrderValidationError(
                f"limit_price {limit_px} must be a positive multiple of tick size {stock.tick_size}."
            )
    else:
        collar = to_dec(game.market_order_collar_pct)
        if side == OrderSide.BUY.value:
            anchor = tape.market_price
            if is_forced_liquidation:
                collar = max(collar, Decimal("0.2500"))
            collar_px = round_to_tick(anchor * (ONE + collar), stock.tick_size)
        else:
            anchor = tape.market_price
            collar_px = round_to_tick(anchor * (ONE - collar), stock.tick_size)

    # 3. Lock submitter's portfolio, holding, and short position
    submitter_pf = (
        await session.execute(
            select(PlayerPortfolio)
            .where(PlayerPortfolio.game_participant_id == game_participant_id)
            .with_for_update()
        )
    ).scalar_one()
    submitter_holding = (
        await session.execute(
            select(PlayerStockHolding)
            .where(
                PlayerStockHolding.game_participant_id == game_participant_id,
                PlayerStockHolding.stock_id == stock.id,
            )
            .with_for_update()
        )
    ).scalar_one()
    submitter_short = (
        await session.execute(
            select(ShortPosition)
            .where(
                ShortPosition.game_participant_id == game_participant_id,
                ShortPosition.stock_id == stock.id,
            )
            .with_for_update()
        )
    ).scalar_one()

    # ---- Unified SELL -------------------------------------------------------
    # Only now, with the submitter's position locked, is a SELL turned into a
    # concrete intent. This is the authoritative decision: the frontend's copy of
    # the position may be a second old, and it is never consulted.
    sell_resolution: str | None = None
    long_available_at_submit: int | None = None
    if deferred_sell:
        # ``Order`` is constructed below; resolve into locals and pass them in.
        intent, sell_resolution, long_available_at_submit = await resolve_sell_intent(
            session,
            game=game,
            game_participant_id=game_participant_id,
            stock=stock,
            quantity=req.quantity,
        )
        _validate_phase_allows_intent(
            game, intent, is_forced_liquidation=is_forced_liquidation
        )

    fee_rate = to_dec(game.transaction_fee_bps) / Decimal("10000")
    seq_num = stock.next_order_seq
    stock.next_order_seq += 1

    expires_at = now + timedelta(seconds=req.expires_in_sec) if req.expires_in_sec else None
    order = Order(
        game_id=game_id,
        game_participant_id=game_participant_id,
        stock_id=stock.id,
        client_order_id=stored_oid,
        sequence_num=seq_num,
        intent=intent,
        side=side,
        price_type=price_type,
        time_in_force=tif,
        limit_price=limit_px,
        collar_price=collar_px,
        promised_price=to_dec(promised_price) if promised_price is not None else None,
        promised_quote_fingerprint=promised_quote_fingerprint,
        quantity=req.quantity,
        filled_quantity=0,
        remaining_quantity=req.quantity,
        status=OrderStatus.OPEN.value,
        is_forced_liquidation=is_forced_liquidation,
        expires_at=expires_at,
        sell_resolution=sell_resolution,
        long_available_at_submit=long_available_at_submit,
    )
    session.add(order)
    await session.flush()

    obs.order_submitted(
        game_id=game_id, symbol=stock.symbol, participant_id=game_participant_id,
        order_id=order.id, side=side, intent=intent, quantity=order.quantity,
        price=limit_px if limit_px is not None else collar_px,
    )

    # 4. Pre-Trade Validation & Balance/Inventory Reservation
    qty = req.quantity
    if intent == OrderIntent.BUY_LONG.value:
        unit_px = limit_px if limit_px is not None else collar_px
        assert unit_px is not None
        req_cash = to_dec(Decimal(qty) * unit_px * (ONE + fee_rate))
        order.reserved_cash = req_cash
        await apply_cash_mutation(
            session,
            submitter_pf,
            entry_type=CashLedgerType.ORDER_CASH_RESERVE.value,
            reference_type="ORDER",
            reference_id=order.id,
            idempotency_key=f"ord:res:cash:{order.id}",
            delta_available=-req_cash,
            delta_order_reserved=req_cash,
            notes=f"Reserve cash for BUY_LONG {qty} {stock.symbol}",
        )

    elif intent == OrderIntent.SELL_LONG.value:
        if submitter_holding.available_shares < qty:
            raise InsufficientSharesError(
                f"Insufficient available {stock.symbol} shares: have {submitter_holding.available_shares}, tried to sell {qty}."
            )
        order.reserved_long_shares = qty
        await apply_share_mutation(
            session,
            game_id=game_id,
            game_participant_id=game_participant_id,
            stock_id=stock.id,
            holding=submitter_holding,
            short_pos=submitter_short,
            entry_type=ShareLedgerType.SELL_ORDER_RESERVE.value,
            reference_type="ORDER",
            reference_id=order.id,
            idempotency_key=f"ord:res:lshare:{order.id}",
            delta_long_available=-qty,
            delta_long_reserved=qty,
        )

    elif intent == OrderIntent.SHORT_SELL.value:
        if not game.allow_simultaneous_long_short:
            if submitter_holding.available_shares + submitter_holding.reserved_shares > 0:
                raise OrderValidationError(
                    f"Simultaneous long and short positions are disabled; sell your existing {stock.symbol} long holdings before shorting."
                )

        pending_short_orders = (
            await session.execute(
                select(Order.reserved_borrow_shares).where(
                    Order.game_participant_id == game_participant_id,
                    Order.stock_id == stock.id,
                    Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value]),
                    Order.id != order.id,
                )
            )
        ).scalars().all()
        total_player_short = submitter_short.borrowed_shares + sum(pending_short_orders) + qty
        if total_player_short > stock.short_limit_per_player:
            raise ShortPositionLimitError(
                f"Short position limit exceeded for {stock.symbol}: limit is {stock.short_limit_per_player} shares."
            )

        # Lock the pool for the mutation, in the canonical order (after the
        # submitter's own position rows, which are already held).
        pool = await lock_borrow_pool(session, game_id=game_id, stock_id=stock.id)
        if pool.available_pool_shares < qty:
            raise BorrowPoolExhaustedError(
                f"Central borrowing pool exhausted for {stock.symbol}: {pool.available_pool_shares} shares available, requested {qty}."
            )

        pool.available_pool_shares -= qty
        pool.reserved_pool_shares += qty
        order.reserved_borrow_shares = qty

        base_px = limit_px if limit_px is not None else tape.market_price
        margin_anchor_px = max(base_px, tape.market_price)
        req_margin = to_dec(Decimal(qty) * margin_anchor_px * to_dec(game.initial_margin_ratio))
        order.reserved_short_margin = req_margin
        await apply_cash_mutation(
            session,
            submitter_pf,
            entry_type=CashLedgerType.SHORT_MARGIN_RESERVE.value,
            reference_type="ORDER",
            reference_id=order.id,
            idempotency_key=f"ord:res:smargin:{order.id}",
            delta_available=-req_margin,
            delta_short_margin=req_margin,
            notes=f"Reserve initial margin for SHORT_SELL {qty} {stock.symbol}",
        )

    elif intent == OrderIntent.BUY_TO_COVER.value:
        coverable = submitter_short.borrowed_shares - submitter_short.pending_cover_shares
        if coverable <= 0 or qty > coverable:
            raise OrderValidationError(
                f"BUY_TO_COVER quantity ({qty}) exceeds open uncovered short shares ({coverable}) in {stock.symbol}."
            )
        submitter_short.pending_cover_shares += qty
        order.reserved_cover_shares = qty

        unit_px = limit_px if limit_px is not None else collar_px
        assert unit_px is not None
        worst_cost = to_dec(Decimal(qty) * unit_px * (ONE + fee_rate))
        b_cur = submitter_short.borrowed_shares
        collat_total = to_dec(submitter_short.sale_proceeds_locked + submitter_short.margin_collateral_locked)
        collat_slice = collat_total if qty == b_cur else _floor_4dp(collat_total * Decimal(qty) / Decimal(b_cur))
        extra_cash = max(ZERO, to_dec(worst_cost - collat_slice))
        if extra_cash > ZERO:
            if is_forced_liquidation and submitter_pf.available_cash < extra_cash:
                # Cap P2P forced cover quantity to maximum cash-solvent shares so P2P cash stays strictly zero-sum;
                # any insolvent residual shares are handled by audited administrative settlement debt accounting.
                per_share_collat = collat_total / Decimal(b_cur)
                per_share_cost = unit_px * (ONE + fee_rate)
                shortfall_per_share = max(Decimal("0.0001"), per_share_cost - per_share_collat)
                affordable_qty = min(qty, int(submitter_pf.available_cash // shortfall_per_share))
                if affordable_qty <= 0:
                    submitter_short.pending_cover_shares -= qty
                    order.reserved_cover_shares = 0
                    order.status = OrderStatus.CANCELLED.value
                    order.cancel_reason = "INSUFFICIENT_SOLVENCY_FOR_P2P_COVER_AWAITING_ADMIN_SETTLEMENT"
                    await session.flush()
                    return serialize_order(order, stock.symbol), [], {game_participant_id}
                diff_qty = qty - affordable_qty
                submitter_short.pending_cover_shares -= diff_qty
                qty = affordable_qty
                order.quantity = qty
                order.remaining_quantity = qty
                order.reserved_cover_shares = qty
                worst_cost = to_dec(Decimal(qty) * unit_px * (ONE + fee_rate))
                collat_slice = collat_total if qty == b_cur else _floor_4dp(collat_total * Decimal(qty) / Decimal(b_cur))
                extra_cash = max(ZERO, to_dec(worst_cost - collat_slice))

            order.reserved_cash = extra_cash
            if extra_cash > ZERO:
                await apply_cash_mutation(
                    session,
                    submitter_pf,
                    entry_type=CashLedgerType.ORDER_CASH_RESERVE.value,
                    reference_type="ORDER",
                    reference_id=order.id,
                    idempotency_key=f"ord:res:covercash:{order.id}",
                    delta_available=-extra_cash,
                    delta_order_reserved=extra_cash,
                    notes=f"Reserve supplemental cash for BUY_TO_COVER {qty} {stock.symbol}",
                )

    # 5. Query opposite-side order book in strict Price-Time Priority
    if side == OrderSide.BUY.value:
        bound_px = limit_px if price_type == OrderPriceType.LIMIT.value else collar_px
        assert bound_px is not None
        book_stmt = (
            select(Order)
            .where(
                Order.game_id == game_id,
                Order.stock_id == stock.id,
                Order.side == OrderSide.SELL.value,
                Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value]),
                Order.limit_price <= bound_px,
            )
            .order_by(asc(Order.limit_price), asc(Order.sequence_num))
            .with_for_update()
        )
    else:
        bound_px = limit_px if price_type == OrderPriceType.LIMIT.value else collar_px
        assert bound_px is not None
        book_stmt = (
            select(Order)
            .where(
                Order.game_id == game_id,
                Order.stock_id == stock.id,
                Order.side == OrderSide.BUY.value,
                Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value]),
                Order.limit_price >= bound_px,
            )
            .order_by(desc(Order.limit_price), asc(Order.sequence_num))
            .with_for_update()
        )

    resting_orders = (await session.execute(book_stmt)).scalars().all()

    trades_executed: list[Trade] = []
    affected_participants: set[uuid.UUID] = {game_participant_id}
    fill_notional_accum = ZERO

    # Pre-fetch tournament codes for counterparty execution records
    part_ids_needed = {o.game_participant_id for o in resting_orders} | {game_participant_id}
    tcode_rows = (
        await session.execute(
            select(GameParticipant.id, Participant.tournament_code)
            .join(Participant, Participant.id == GameParticipant.participant_id)
            .where(GameParticipant.id.in_(part_ids_needed))
        )
    ).all()
    tcode_map = {r[0]: r[1] for r in tcode_rows}

    for resting in resting_orders:
        if order.remaining_quantity <= 0:
            break
        # Belt and braces: the query filters on live statuses, but a terminal
        # order must never be allowed to trade even if it slips through.
        if not is_live(resting.status) or not is_live(order.status):
            continue

        # Self-Trade Prevention (STP): cancel own resting order & release its reservations
        if resting.game_participant_id == game_participant_id:
            await _release_order_reservations(
                session,
                order=resting,
                portfolio=submitter_pf,
                holding=submitter_holding,
                short_pos=submitter_short,
                pool=pool,
                reason_tag="stp_cancel",
            )
            resting.status = OrderStatus.CANCELLED.value
            resting.cancel_reason = "SELF_TRADE_PREVENTION"
            resting.updated_at = now
            continue

        # Exact prices on both legs must agree: a balanced trade cannot settle
        # two different submitted limits without inventing or destroying cash.
        from app.modules.matching.replay_pricing import participant_price
        exec_price = participant_price(order, resting, tape.market_price)
        if exec_price is None:
            continue
        fill_qty = min(order.remaining_quantity, resting.remaining_quantity)
        if (fill_qty <= 0 or tape.symbol != stock.symbol
                or not isinstance(tape.sequence_no, int) or tape.sequence_no < 1):
            raise OrderValidationError("Invalid replay context or no remaining order quantity.")
        # ---- the one invariant that must hold on the participant route too -----
        #
        # The book query already bounds each side (a BUY only meets a resting SELL
        # at or below its bound; a SELL only meets a resting BUY at or above it), so
        # this can only fire if that query is ever wrong. That is exactly when a
        # silent print would be catastrophic, so the bound is re-asserted here,
        # against BOTH orders, before a single ledger row is written.
        #
        # A genuine participant counterparty is still executable liquidity at its
        # own resting price. This is not the dealer stale-quote rule; it is only the
        # limit invariant, which no counterparty can waive.
        from app.modules.scenarios.exchange import ROUTE_PARTICIPANT, assert_limit_integrity

        assert_limit_integrity(order=order, execution_price=exec_price, route=ROUTE_PARTICIPANT, reference_price=tape.market_price)
        assert_limit_integrity(order=resting, execution_price=exec_price, route=ROUTE_PARTICIPANT, reference_price=tape.market_price)
        gross_val = to_dec(exec_price * Decimal(fill_qty))

        buy_order = order if side == OrderSide.BUY.value else resting
        sell_order = resting if side == OrderSide.BUY.value else order
        buyer_pid = buy_order.game_participant_id
        seller_pid = sell_order.game_participant_id

        # Canonical lock ordering across buyer and seller portfolios
        locked_pfs = await lock_portfolios_canonical(session, [buyer_pid, seller_pid])
        buyer_pf = locked_pfs[buyer_pid]
        seller_pf = locked_pfs[seller_pid]

        other_pid = resting.game_participant_id
        other_holding = (
            await session.execute(
                select(PlayerStockHolding)
                .where(
                    PlayerStockHolding.game_participant_id == other_pid,
                    PlayerStockHolding.stock_id == stock.id,
                )
                .with_for_update()
            )
        ).scalar_one()
        other_short = (
            await session.execute(
                select(ShortPosition)
                .where(
                    ShortPosition.game_participant_id == other_pid,
                    ShortPosition.stock_id == stock.id,
                )
                .with_for_update()
            )
        ).scalar_one()

        buyer_holding = submitter_holding if side == OrderSide.BUY.value else other_holding
        buyer_short = submitter_short if side == OrderSide.BUY.value else other_short
        seller_holding = other_holding if side == OrderSide.BUY.value else submitter_holding
        seller_short = other_short if side == OrderSide.BUY.value else submitter_short

        # The locked order quantities and the common replay price are checked again
        # immediately before creating the trade or touching either participant leg.
        tape.validate_for(game, stock)
        if (fill_qty <= 0 or fill_qty > order.remaining_quantity
                or fill_qty > resting.remaining_quantity
                or participant_price(order, resting, tape.market_price) != exec_price):
            raise OrderValidationError("Participant match no longer satisfies replay execution policy.")
        assert_limit_integrity(order=order, execution_price=exec_price, route=ROUTE_PARTICIPANT,
                               reference_price=tape.market_price)
        assert_limit_integrity(order=resting, execution_price=exec_price, route=ROUTE_PARTICIPANT,
                               reference_price=tape.market_price)

        #For forced liquidation cover where extra cash might be constrained, ensure solvency check
        buyer_fee = to_dec(gross_val * fee_rate)
        seller_fee = to_dec(gross_val * fee_rate)

        trade_seq = stock.next_trade_seq
        stock.next_trade_seq += 1
        trade = Trade(
            game_id=game_id,
            stock_id=stock.id,
            trade_seq=trade_seq,
            buy_order_id=buy_order.id,
            sell_order_id=sell_order.id,
            buyer_participant_id=buyer_pid,
            seller_participant_id=seller_pid,
            aggressor_side=side,
            price=exec_price,
            replay_price=tape.market_price,
            replay_sequence_no=tape.sequence_no,
            replay_captured_at=tape.captured_at,
            replay_dataset_id=tape.dataset_id,
            replay_source_sequence_no=tape.source_sequence_no,
            quantity=fill_qty,
            notional_value=gross_val,
            executed_at=now,
        )
        session.add(trade)
        await session.flush()

        # --- Settle BUYER leg ---
        buyer_rpnl = ZERO
        if buy_order.intent == OrderIntent.BUY_LONG.value:
            is_last_buy = fill_qty == buy_order.remaining_quantity
            rel_ord_cash = (
                to_dec(buy_order.reserved_cash)
                if is_last_buy
                else _floor_4dp(buy_order.reserved_cash * Decimal(fill_qty) / Decimal(buy_order.remaining_quantity))
            )
            total_buyer_cost = to_dec(gross_val + buyer_fee)
            refund_avail = to_dec(rel_ord_cash - total_buyer_cost)
            buy_order.reserved_cash = to_dec(buy_order.reserved_cash - rel_ord_cash)

            await apply_cash_mutation(
                session,
                buyer_pf,
                entry_type=CashLedgerType.BUY_SETTLEMENT.value,
                reference_type="TRADE",
                reference_id=trade.id,
                idempotency_key=f"trd:buy:cash:{trade.id}",
                delta_available=refund_avail,
                delta_order_reserved=-rel_ord_cash,
                notes=f"BUY_LONG fill {fill_qty} {stock.symbol} @ {exec_price}",
            )

            old_total_qty = buyer_holding.available_shares + buyer_holding.reserved_shares
            new_total_qty = old_total_qty + fill_qty
            buyer_holding.avg_entry_price = to_dec(
                ((buyer_holding.avg_entry_price * Decimal(old_total_qty)) + gross_val) / Decimal(new_total_qty)
            )
            await apply_share_mutation(
                session,
                game_id=game_id,
                game_participant_id=buyer_pid,
                stock_id=stock.id,
                holding=buyer_holding,
                short_pos=buyer_short,
                entry_type=ShareLedgerType.BUY_FILL_CREDIT.value,
                reference_type="TRADE",
                reference_id=trade.id,
                idempotency_key=f"trd:buy:share:{trade.id}",
                delta_long_available=fill_qty,
            )

        elif buy_order.intent == OrderIntent.BUY_TO_COVER.value:
            b_cur = buyer_short.borrowed_shares
            is_full_pos_cover = fill_qty == b_cur
            proc_slice = (
                to_dec(buyer_short.sale_proceeds_locked)
                if is_full_pos_cover
                else _floor_4dp(buyer_short.sale_proceeds_locked * Decimal(fill_qty) / Decimal(b_cur))
            )
            margin_slice = (
                to_dec(buyer_short.margin_collateral_locked)
                if is_full_pos_cover
                else _floor_4dp(buyer_short.margin_collateral_locked * Decimal(fill_qty) / Decimal(b_cur))
            )
            is_last_buy = fill_qty == buy_order.remaining_quantity
            rel_ord_cash = (
                to_dec(buy_order.reserved_cash)
                if is_last_buy
                else _floor_4dp(buy_order.reserved_cash * Decimal(fill_qty) / Decimal(buy_order.remaining_quantity))
            )
            buy_order.reserved_cash = to_dec(buy_order.reserved_cash - rel_ord_cash)
            buy_order.reserved_cover_shares -= fill_qty
            buyer_short.pending_cover_shares -= fill_qty

            total_buyer_cost = to_dec(gross_val + buyer_fee)
            unlocked = to_dec(proc_slice + margin_slice + rel_ord_cash)
            net_to_avail = to_dec(unlocked - total_buyer_cost)
            buyer_rpnl = to_dec(proc_slice - total_buyer_cost)

            buyer_short.sale_proceeds_locked = to_dec(buyer_short.sale_proceeds_locked - proc_slice)
            buyer_short.margin_collateral_locked = to_dec(buyer_short.margin_collateral_locked - margin_slice)
            buyer_short.realized_pnl = to_dec(buyer_short.realized_pnl + buyer_rpnl)

            await apply_cash_mutation(
                session,
                buyer_pf,
                entry_type=CashLedgerType.SHORT_COVER_SETTLEMENT.value,
                reference_type="TRADE",
                reference_id=trade.id,
                idempotency_key=f"trd:cover:cash:{trade.id}",
                delta_available=net_to_avail,
                delta_order_reserved=-rel_ord_cash,
                delta_short_margin=-margin_slice,
                delta_short_proceeds=-proc_slice,
                realized_pnl_delta=buyer_rpnl,
                notes=f"BUY_TO_COVER fill {fill_qty} {stock.symbol} @ {exec_price}",
            )

            await apply_share_mutation(
                session,
                game_id=game_id,
                game_participant_id=buyer_pid,
                stock_id=stock.id,
                holding=buyer_holding,
                short_pos=buyer_short,
                entry_type=ShareLedgerType.SHORT_COVER_RETURN.value,
                reference_type="TRADE",
                reference_id=trade.id,
                idempotency_key=f"trd:cover:share:{trade.id}",
                delta_short_borrowed=-fill_qty,
            )
            if buyer_short.borrowed_shares == 0:
                buyer_short.weighted_avg_open_price = ZERO
                buyer_short.margin_status = MarginStatus.HEALTHY.value
                buyer_short.margin_call_triggered_at = None

            pool.borrowed_shares -= fill_qty
            pool.available_pool_shares += fill_qty

        # --- Settle SELLER leg ---
        seller_rpnl = ZERO
        if sell_order.intent not in (
            OrderIntent.SELL_LONG.value,
            OrderIntent.SHORT_SELL.value,
        ):
            # Neither a covered long nor a fresh short: the form exists only so the
            # database's balanced-ledger check constraint can be satisfied. No cash,
            # share or P&L movement is created for this side, otherwise the game's
            # zero-sum conservation invariants would be broken by a phantom leg.
            pass
        elif sell_order.intent == OrderIntent.SELL_LONG.value:
            net_proceeds = to_dec(gross_val - seller_fee)
            seller_rpnl = to_dec(((exec_price - seller_holding.avg_entry_price) * Decimal(fill_qty)) - seller_fee)
            sell_order.reserved_long_shares -= fill_qty
            seller_holding.realized_pnl = to_dec(seller_holding.realized_pnl + seller_rpnl)

            await apply_cash_mutation(
                session,
                seller_pf,
                entry_type=CashLedgerType.SELL_SETTLEMENT.value,
                reference_type="TRADE",
                reference_id=trade.id,
                idempotency_key=f"trd:sell:cash:{trade.id}",
                delta_available=net_proceeds,
                realized_pnl_delta=seller_rpnl,
                notes=f"SELL_LONG fill {fill_qty} {stock.symbol} @ {exec_price}",
            )
            await apply_share_mutation(
                session,
                game_id=game_id,
                game_participant_id=seller_pid,
                stock_id=stock.id,
                holding=seller_holding,
                short_pos=seller_short,
                entry_type=ShareLedgerType.SELL_FILL_DEBIT.value,
                reference_type="TRADE",
                reference_id=trade.id,
                idempotency_key=f"trd:sell:share:{trade.id}",
                delta_long_reserved=-fill_qty,
            )

        elif sell_order.intent == OrderIntent.SHORT_SELL.value:
            is_last_sell = fill_qty == sell_order.remaining_quantity
            rel_ord_margin = (
                to_dec(sell_order.reserved_short_margin)
                if is_last_sell
                else _floor_4dp(
                    sell_order.reserved_short_margin * Decimal(fill_qty) / Decimal(sell_order.remaining_quantity)
                )
            )
            sell_order.reserved_short_margin = to_dec(sell_order.reserved_short_margin - rel_ord_margin)
            sell_order.reserved_borrow_shares -= fill_qty

            req_fill_margin = to_dec(gross_val * to_dec(game.initial_margin_ratio))
            # If rel_ord_margin > req_fill_margin, refund excess margin to available_cash
            margin_excess_refund = to_dec(rel_ord_margin - req_fill_margin)
            net_short_proceeds = to_dec(gross_val - seller_fee)
            seller_rpnl = -seller_fee

            old_short_qty = seller_short.borrowed_shares
            new_short_qty = old_short_qty + fill_qty
            seller_short.weighted_avg_open_price = to_dec(
                ((seller_short.weighted_avg_open_price * Decimal(old_short_qty)) + gross_val)
                / Decimal(new_short_qty)
            )
            seller_short.sale_proceeds_locked = to_dec(seller_short.sale_proceeds_locked + net_short_proceeds)
            seller_short.margin_collateral_locked = to_dec(seller_short.margin_collateral_locked + req_fill_margin)

            await apply_cash_mutation(
                session,
                seller_pf,
                entry_type=CashLedgerType.SHORT_PROCEEDS_LOCK.value,
                reference_type="TRADE",
                reference_id=trade.id,
                idempotency_key=f"trd:short:cash:{trade.id}",
                delta_available=margin_excess_refund,
                delta_short_margin=-margin_excess_refund,
                delta_short_proceeds=net_short_proceeds,
                realized_pnl_delta=seller_rpnl,
                notes=f"SHORT_SELL fill {fill_qty} {stock.symbol} @ {exec_price}",
            )
            await apply_share_mutation(
                session,
                game_id=game_id,
                game_participant_id=seller_pid,
                stock_id=stock.id,
                holding=seller_holding,
                short_pos=seller_short,
                entry_type=ShareLedgerType.SHORT_BORROW_OPEN.value,
                reference_type="TRADE",
                reference_id=trade.id,
                idempotency_key=f"trd:short:share:{trade.id}",
                delta_short_borrowed=fill_qty,
            )
            pool.reserved_pool_shares -= fill_qty
            pool.borrowed_shares += fill_qty

        # Update both orders' fill counters & average fill prices
        for ord_obj in (buy_order, sell_order):
            prev_filled = ord_obj.filled_quantity
            prev_avg = ord_obj.avg_fill_price or ZERO
            new_filled = prev_filled + fill_qty
            ord_obj.avg_fill_price = to_dec(
                ((prev_avg * Decimal(prev_filled)) + gross_val) / Decimal(new_filled)
            )
            ord_obj.filled_quantity = new_filled
            ord_obj.remaining_quantity -= fill_qty
            next_status = (
                OrderStatus.FILLED.value
                if ord_obj.remaining_quantity == 0
                else OrderStatus.PARTIALLY_FILLED.value
            )
            assert_legal_transition(ord_obj.status, next_status, order_id=ord_obj.id)
            ord_obj.status = next_status
            ord_obj.updated_at = now

        # Position changes, per side, with the book's before/after quantity.
        # ``position_side`` is explicit because long and short are separate books.
        if buy_order.intent == OrderIntent.BUY_LONG.value:
            obs.position_changed(
                game_id=game_id, symbol=stock.symbol, participant_id=buyer_pid,
                position_side="LONG",
                before_quantity=buyer_holding.available_shares + buyer_holding.reserved_shares - fill_qty,
                after_quantity=buyer_holding.available_shares + buyer_holding.reserved_shares,
                reason="BUY_LONG_FILL", price=exec_price,
                position_id=f"{game_id.hex[:8]}:{stock.id.hex[:8]}:LONG",
            )
        elif buy_order.intent == OrderIntent.BUY_TO_COVER.value:
            obs.position_changed(
                game_id=game_id, symbol=stock.symbol, participant_id=buyer_pid,
                position_side="SHORT",
                before_quantity=buyer_short.borrowed_shares + fill_qty,
                after_quantity=buyer_short.borrowed_shares,
                reason="BUY_TO_COVER_FILL", price=exec_price,
                realized_pnl=buyer_rpnl,
                position_id=f"{game_id.hex[:8]}:{stock.id.hex[:8]}:SHORT",
            )
        if sell_order.intent == OrderIntent.SELL_LONG.value:
            obs.position_changed(
                game_id=game_id, symbol=stock.symbol, participant_id=seller_pid,
                position_side="LONG",
                before_quantity=seller_holding.available_shares + seller_holding.reserved_shares + fill_qty,
                after_quantity=seller_holding.available_shares + seller_holding.reserved_shares,
                reason="SELL_LONG_FILL", price=exec_price,
                realized_pnl=seller_rpnl,
                position_id=f"{game_id.hex[:8]}:{stock.id.hex[:8]}:LONG",
            )
        elif sell_order.intent == OrderIntent.SHORT_SELL.value:
            obs.position_changed(
                game_id=game_id, symbol=stock.symbol, participant_id=seller_pid,
                position_side="SHORT",
                before_quantity=seller_short.borrowed_shares - fill_qty,
                after_quantity=seller_short.borrowed_shares,
                reason="SHORT_SELL_FILL", price=exec_price,
                position_id=f"{game_id.hex[:8]}:{stock.id.hex[:8]}:SHORT",
            )

        # Record per-participant OrderExecution legs
        session.add(
            OrderExecution(
                game_id=game_id,
                stock_id=stock.id,
                game_participant_id=buyer_pid,
                order_id=buy_order.id,
                trade_id=trade.id,
                execution_kind=ExecutionKind.P2P_TRADE.value,
                intent=buy_order.intent,
                side=OrderSide.BUY.value,
                price=exec_price,
                replay_price=tape.market_price,
                replay_sequence_no=tape.sequence_no,
                replay_captured_at=tape.captured_at,
                replay_dataset_id=tape.dataset_id,
                replay_source_sequence_no=tape.source_sequence_no,
                quantity=fill_qty,
                gross_amount=gross_val,
                fee_amount=buyer_fee,
                realized_pnl_delta=buyer_rpnl,
                counterparty_code=tcode_map.get(seller_pid, "MTT-ANON"),
                executed_at=now,
            )
        )
        session.add(
            OrderExecution(
                game_id=game_id,
                stock_id=stock.id,
                game_participant_id=seller_pid,
                order_id=sell_order.id,
                trade_id=trade.id,
                execution_kind=ExecutionKind.P2P_TRADE.value,
                intent=sell_order.intent,
                side=OrderSide.SELL.value,
                price=exec_price,
                replay_price=tape.market_price,
                replay_sequence_no=tape.sequence_no,
                replay_captured_at=tape.captured_at,
                replay_dataset_id=tape.dataset_id,
                replay_source_sequence_no=tape.source_sequence_no,
                quantity=fill_qty,
                gross_amount=gross_val,
                fee_amount=seller_fee,
                realized_pnl_delta=seller_rpnl,
                counterparty_code=tcode_map.get(buyer_pid, "MTT-ANON"),
                executed_at=now,
            )
        )

        obs.execution(
            game_id=game_id, symbol=stock.symbol, participant_id=buyer_pid,
            order_id=buy_order.id, trade_id=trade.id, side=OrderSide.BUY.value,
            price=exec_price, quantity=fill_qty, gross=gross_val, fee=buyer_fee,
            executed_at=now, filled_quantity=buy_order.filled_quantity,
            remaining_quantity=buy_order.remaining_quantity,
            counterparty_code=tcode_map.get(seller_pid),
        )
        obs.execution(
            game_id=game_id, symbol=stock.symbol, participant_id=seller_pid,
            order_id=sell_order.id, trade_id=trade.id, side=OrderSide.SELL.value,
            price=exec_price, quantity=fill_qty, gross=gross_val, fee=seller_fee,
            executed_at=now, filled_quantity=sell_order.filled_quantity,
            remaining_quantity=sell_order.remaining_quantity,
            counterparty_code=tcode_map.get(buyer_pid),
        )

        fill_notional_accum = to_dec(fill_notional_accum + gross_val)
        trades_executed.append(trade)
        affected_participants.add(buyer_pid)
        affected_participants.add(seller_pid)

    # 6a. Dealer liquidity for a dataset-backed instrument.
    #
    # A CSV session is priced by its tape, and the participant trades against the
    # dealer that publishes that quote -- the same simulated counterparty a
    # scenario game uses. Without this, a lone participant in a quiet instrument
    # had no counterparty at all, so a market order was cancelled for want of
    # liquidity even though the UI showed a firm bid and ask.
    #
    # This runs AFTER the player-vs-player walk, so genuine participant orders
    # still meet each other first; the dealer only absorbs what the book left. It
    # reuses the exchange's own fill routine -- the ledger, reservations, borrow
    # pool and margin accounting are the existing ones, not a second system.
    dealer_notice = None
    # A MARKET order must never rest, whatever the instrument is backed by: it was
    # submitted to trade *now*, and an empty book is not a reason to leave it open.
    # LIMIT orders stay in the book untouched, which is what makes a resting order
    # rest. (The CSV fixtures in these tests use MARKET orders precisely so that the
    # dealer -- not a lucky counterparty -- is what fills them.)
    dealer_eligible = getattr(game, "dealer_primary_liquidity", True) and (
        order.price_type == OrderPriceType.MARKET.value
        or await instrument_uses_market_data(session, game_id, stock.id)
    )
    if order.remaining_quantity > 0 and dealer_eligible:
        from app.modules.scenarios.exchange import try_dealer_fill

        dealer_notice = await try_dealer_fill(
            session,
            game=game,
            stock=stock,
            ref=ref_row,
            order=order,
            submitter_pf=submitter_pf,
            submitter_holding=submitter_holding,
            submitter_short=submitter_short,
            pool=pool,
            now=now,
            tape=tape,
        )
        if dealer_notice is not None:
            # The print is a real trade for this participant: it must appear in the
            # trade book and drive the mark, exactly like a player-vs-player fill.
            affected_participants.add(game_participant_id)
            fill_notional_accum = to_dec(fill_notional_accum + dealer_notice.notional_value)
            if is_live(order.status) and order.time_in_force == TimeInForce.IOC.value:
                # A market order is IOC; an unfilled remainder of a market order is
                # cancelled by section 6b. If the dealer took everything, the order
                # is already FILLED, and 6b is a no-op.
                pass

    # The promise has been consumed (or the order was refused) by this point; the
    # instrument may publish quotes again.
    if hold_quote_publication:
        resume_quote_publication(game_id, stock.id)

    # 6b. Post-Walk Remainder Handling (IOC / Market unfilled cancellation)
    if order.remaining_quantity > 0 and order.time_in_force == TimeInForce.IOC.value:
        await _release_order_reservations(
            session,
            order=order,
            portfolio=submitter_pf,
            holding=submitter_holding,
            short_pos=submitter_short,
            pool=pool,
            reason_tag="ioc_remainder",
        )
        assert_legal_transition(
            order.status, OrderStatus.CANCELLED.value, order_id=order.id
        )
        order.status = OrderStatus.CANCELLED.value
        if order.filled_quantity > 0:
            # Keep status CANCELLED with a distinct reason so the filled quantity
            # is preserved and the terminal state is honest: the order did not
            # complete, part of it was cancelled.
            order.cancel_reason = "IOC_UNFILLED_REMAINDER_CANCELLED"
        else:
            order.cancel_reason = "NO_OPPOSITE_LIQUIDITY_WITHIN_COLLAR"
        order.updated_at = now

    if is_live(order.status):
        obs.order_resting(
            game_id=game_id, symbol=stock.symbol,
            participant_id=game_participant_id, order_id=order.id, side=side,
            quantity=order.quantity, remaining=order.remaining_quantity,
            limit_price=order.limit_price,
        )

    # 7. Update stock quotes, VWAP, Official MTM and trade aggregates.
    #
    # ONCE, at the end, with the LAST print -- not once per print. Every call
    # re-reads the trade tape to rebuild the trailing VWAP, the realised
    # volatility and the trade aggregates, so recomputing after each individual
    # fill of a multi-fill sweep did the same aggregate query N times for an
    # answer that only the final state matters for. Ordering is preserved:
    # ``trades_executed`` is in execution order, so the last trade is the latest
    # price and the quantity is the sum of what actually printed.
    traded_quantity = sum(
        int(getattr(tr, "quantity", 0) or 0) for tr in trades_executed
    )
    last_trade_price = trades_executed[-1].price if trades_executed else None
    await recompute_stock_market_metrics(
        session,
        game=game,
        stock=stock,
        ref_row=ref_row,
        now=now,
        latest_trade_price=last_trade_price,
        latest_trade_qty=traded_quantity,
        preserve_dealer_quote=True,
    )

    # Refresh net_worth_achieved_at tie-breaker timestamps for affected players
    for pid in affected_participants:
        pf = (
            await session.execute(
                select(PlayerPortfolio).where(PlayerPortfolio.game_participant_id == pid).with_for_update()
            )
        ).scalar_one()
        val = await compute_participant_valuation(
            session,
            game_id=game_id,
            game_participant_id=pid,
            initial_net_worth=game.initial_net_worth,
        )
        if val.net_worth != pf.last_net_worth:
            pf.last_net_worth = val.net_worth
            pf.net_worth_achieved_at = now

    await session.flush()
    if dealer_notice is not None:
        trades_executed.append(dealer_notice)
    return serialize_order(order, stock.symbol), trades_executed, affected_participants


async def cancel_order(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    order_id: uuid.UUID,
    actor_participant_id: uuid.UUID | None = None,
    is_admin_or_system: bool = False,
    reason: str = "USER_CANCELLED",
) -> OrderResponse:
    """Atomically cancel an open or partially-filled order and release all reservations."""
    ord_peek = (
        await session.execute(select(Order).where(Order.id == order_id, Order.game_id == game_id))
    ).scalar_one_or_none()
    if ord_peek is None:
        raise ResourceNotFoundError("Order not found.")
    if not is_admin_or_system and ord_peek.game_participant_id != actor_participant_id:
        raise ForbiddenActionError("Cannot cancel another participant's order.")

    await acquire_stock_matching_lock(session, game_id, ord_peek.stock_id)

    order = (await session.execute(select(Order).where(Order.id == order_id).with_for_update())).scalar_one()
    stock = (await session.execute(select(Stock).where(Stock.id == order.stock_id).with_for_update())).scalar_one()
    if order.status not in (OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value):
        raise OrderValidationError(f"Order cannot be cancelled in status '{order.status}'.")

    pf = (
        await session.execute(
            select(PlayerPortfolio)
            .where(PlayerPortfolio.game_participant_id == order.game_participant_id)
            .with_for_update()
        )
    ).scalar_one()
    holding = (
        await session.execute(
            select(PlayerStockHolding)
            .where(
                PlayerStockHolding.game_participant_id == order.game_participant_id,
                PlayerStockHolding.stock_id == stock.id,
            )
            .with_for_update()
        )
    ).scalar_one()
    short_pos = (
        await session.execute(
            select(ShortPosition)
            .where(
                ShortPosition.game_participant_id == order.game_participant_id,
                ShortPosition.stock_id == stock.id,
            )
            .with_for_update()
        )
    ).scalar_one()
    pool = (
        await session.execute(
            select(BorrowingPoolInventory)
            .where(BorrowingPoolInventory.game_id == game_id, BorrowingPoolInventory.stock_id == stock.id)
            .with_for_update()
        )
    ).scalar_one()
    ref_row = (
        await session.execute(
            select(MarketReferencePrice)
            .where(MarketReferencePrice.game_id == game_id, MarketReferencePrice.stock_id == stock.id)
            .with_for_update()
        )
    ).scalar_one()
    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one()

    await _release_order_reservations(
        session,
        order=order,
        portfolio=pf,
        holding=holding,
        short_pos=short_pos,
        pool=pool,
        reason_tag="cancel",
    )
    assert_legal_transition(order.status, OrderStatus.CANCELLED.value, order_id=order.id)
    previous_status = order.status
    order.status = OrderStatus.CANCELLED.value
    order.cancel_reason = reason
    obs.order_status_changed(
        game_id=game_id, symbol=stock.symbol, order_id=order.id,
        previous=previous_status, status=order.status, reason=reason,
    )
    order.updated_at = datetime.now(timezone.utc)

    await recompute_stock_market_metrics(session, game=game, stock=stock, ref_row=ref_row)
    await session.flush()
    return serialize_order(order, stock.symbol)


async def modify_order_cancel_replace(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    order_id: uuid.UUID,
    game_participant_id: uuid.UUID,
    req: ModifyOrderRequest,
    idempotency_key: str | None = None,
) -> tuple[OrderResponse, list[Trade], set[uuid.UUID]]:
    """
    Atomic cancel-and-replace inside one transaction:
      1. Cancels the resting order (releasing unused reservations).
      2. Places the replacement LIMIT order for the requested remaining/new quantity & price.
      3. Links replaces_order_id <-> replaced_by_order_id.
    """
    old_resp = await cancel_order(
        session,
        game_id=game_id,
        order_id=order_id,
        actor_participant_id=game_participant_id,
        reason="REPLACED_BY_MODIFY",
    )
    old_order = (await session.execute(select(Order).where(Order.id == order_id))).scalar_one()
    new_req = PlaceOrderRequest(
        symbol=old_resp.symbol,
        intent=old_order.intent,
        price_type=OrderPriceType.LIMIT.value,
        quantity=req.quantity,
        limit_price=req.limit_price,
        time_in_force=old_order.time_in_force,
        client_order_id=req.client_order_id or idempotency_key or f"replace:{order_id}:{uuid.uuid4().hex[:8]}",
    )
    new_resp, trades, affected = await place_order(
        session,
        game_id=game_id,
        game_participant_id=game_participant_id,
        req=new_req,
    )
    new_order = (await session.execute(select(Order).where(Order.id == new_resp.id))).scalar_one()
    new_order.replaces_order_id = old_order.id
    old_order.replaced_by_order_id = new_order.id
    await session.flush()
    return new_resp, trades, affected


async def lock_borrow_pool(session: AsyncSession, *, game_id, stock_id):
    """Lock the borrow pool for this instrument, in the canonical order.

    Called only where the pool is about to be MUTATED (opening or covering a short),
    so it is taken after the portfolio, holding and short rows it depends on and
    never before them.
    """
    return (
        await session.execute(
            select(BorrowingPoolInventory)
            .where(
                BorrowingPoolInventory.game_id == game_id,
                BorrowingPoolInventory.stock_id == stock_id,
            )
            .with_for_update()
        )
    ).scalar_one()


async def expire_stale_orders_for_stock(
    session: AsyncSession,
    *,
    game: Game,
    stock: Stock,
    pool: BorrowingPoolInventory,
    now: datetime,
) -> list[Order]:
    """Expire any resting orders on a stock whose expires_at <= now, releasing reservations."""
    stale_orders = (
        await session.execute(
            select(Order)
            .where(
                Order.game_id == game.id,
                Order.stock_id == stock.id,
                Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value]),
                Order.expires_at.is_not(None),
                Order.expires_at <= now,
            )
            .with_for_update()
        )
    ).scalars().all()

    for ord_obj in stale_orders:
        pf = (
            await session.execute(
                select(PlayerPortfolio)
                .where(PlayerPortfolio.game_participant_id == ord_obj.game_participant_id)
                .with_for_update()
            )
        ).scalar_one()
        holding = (
            await session.execute(
                select(PlayerStockHolding)
                .where(
                    PlayerStockHolding.game_participant_id == ord_obj.game_participant_id,
                    PlayerStockHolding.stock_id == stock.id,
                )
                .with_for_update()
            )
        ).scalar_one()
        short_pos = (
            await session.execute(
                select(ShortPosition)
                .where(
                    ShortPosition.game_participant_id == ord_obj.game_participant_id,
                    ShortPosition.stock_id == stock.id,
                )
                .with_for_update()
            )
        ).scalar_one()
        await _release_order_reservations(
            session,
            order=ord_obj,
            portfolio=pf,
            holding=holding,
            short_pos=short_pos,
            pool=pool,
            reason_tag="expired",
        )
        ord_obj.status = OrderStatus.EXPIRED.value
        ord_obj.cancel_reason = "ORDER_EXPIRED"
        ord_obj.updated_at = now

    return list(stale_orders)


async def get_order_book_depth(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    stock_id: uuid.UUID,
    levels: int = 15,
) -> dict:
    """Return scenario quotes for new games or aggregated player depth for legacy games."""
    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one_or_none()
    if game is not None and game.scenario_id is not None and game.trajectory_generated_at is not None:
        stock = (await session.execute(select(Stock).where(Stock.id == stock_id))).scalar_one()
        ref = (await session.execute(select(MarketReferencePrice).where(
            MarketReferencePrice.game_id == game_id, MarketReferencePrice.stock_id == stock_id
        ))).scalar_one()
        from app.modules.matching.replay_snapshot import load_committed_replay_snapshot
        from app.modules.pricing.execution_quote import validate_execution_quote
        try:
            snapshot = load_committed_replay_snapshot(ref=ref, game=game, stock=stock)
            quote, _ = validate_execution_quote(
                ref=ref, stock=stock, side="BUY", snapshot=snapshot,
                now=datetime.now(timezone.utc),
            )
        except OrderValidationError:
            snapshot, quote = None, None
        if quote is None:
            return {"stock_id": str(stock.id), "symbol": stock.symbol, "bids": [], "asks": [],
                    "best_bid": None, "best_ask": None, "spread": None,
                    "replay_snapshot_version": snapshot.snapshot_version if snapshot else None,
                    "liquidity_mode": "UNAVAILABLE"}
        bid, ask = to_dec(ref.best_bid), to_dec(ref.best_ask)
        tick = to_dec(stock.tick_size)
        depth = max(1, min(levels, 10))
        bids = [{"price": str(bid - tick * i), "quantity": None, "order_count": 1,
                 "simulated": True, "infinite": True} for i in range(depth)]
        asks = [{"price": str(ask + tick * i), "quantity": None, "order_count": 1,
                 "simulated": True, "infinite": True} for i in range(depth)]
        return {"stock_id": str(stock.id), "symbol": stock.symbol, "bids": bids, "asks": asks,
                "best_bid": str(bid), "best_ask": str(ask), "spread": str(ask - bid),
                "replay_snapshot_version": snapshot.snapshot_version,
                "liquidity_mode": "INFINITE_SIMULATED_COUNTERPARTY"}

    active_orders = (
        await session.execute(
            select(Order).where(
                Order.game_id == game_id,
                Order.stock_id == stock_id,
                Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value]),
                Order.limit_price.is_not(None),
            )
        )
    ).scalars().all()

    bid_buckets: dict[Decimal, list[int]] = {}
    ask_buckets: dict[Decimal, list[int]] = {}

    for o in active_orders:
        px = to_dec(o.limit_price)
        target = bid_buckets if o.side == OrderSide.BUY.value else ask_buckets
        if px not in target:
            target[px] = [0, 0]
        target[px][0] += o.remaining_quantity
        target[px][1] += 1

    sorted_bids = sorted(bid_buckets.items(), key=lambda kv: kv[0], reverse=True)[:levels]
    sorted_asks = sorted(ask_buckets.items(), key=lambda kv: kv[0])[:levels]

    bids = [
        {"price": str(px), "quantity": vals[0], "order_count": vals[1]}
        for px, vals in sorted_bids
    ]
    asks = [
        {"price": str(px), "quantity": vals[0], "order_count": vals[1]}
        for px, vals in sorted_asks
    ]
    best_bid = sorted_bids[0][0] if sorted_bids else None
    best_ask = sorted_asks[0][0] if sorted_asks else None
    spread = to_dec(best_ask - best_bid) if (best_bid is not None and best_ask is not None) else None

    return {
        "bids": bids,
        "asks": asks,
        "best_bid": str(best_bid) if best_bid is not None else None,
        "best_ask": str(best_ask) if best_ask is not None else None,
        "spread": str(spread) if spread is not None else None,
    }
