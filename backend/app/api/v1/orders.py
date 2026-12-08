import uuid
from decimal import Decimal
from typing import Any
from fastapi import APIRouter, Depends, Query
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import (
    enforce_order_rate_limit,
    get_active_participant_seat,
    get_idempotency_key,
)
from app.core.decimal_utils import to_dec
from app.core.exceptions import (
    ExchangeError, ResourceNotFoundError, SellExceedsLongPositionError,
)
from app.db.retry import run_with_deadlock_retry
from app.db.session import atomic_tx, get_db_session
from app.models.enums import GameStatus
from app.models.game import Game, GameParticipant
from app.models.ledger import CashLedgerEntry, ShareLedgerEntry
from app.models.market import MarketReferencePrice
from app.models.order import Order, OrderExecution
from app.models.portfolio import PlayerStockHolding
from app.models.shorting import BorrowingPoolInventory, ShortPosition
from app.models.stock import Stock
from app.modules.accounting.service import compute_participant_valuation
from app.modules.matching.schemas import (
    ModifyOrderRequest,
    OrderResponse,
    PlaceOrderRequest,
    SquareOffRequest,
)
from app.modules.matching.square_off import (
    SQUARE_OFF_REMARK,
    position_id_for,
    quote_square_off,
    square_off_position,
)
from app.modules.matching.service import (
    cancel_order,
    modify_order_cancel_replace,
    place_order,
    resolve_sell_intent,
    serialize_order,
)
from app.modules.observability.trading_events import order_rejected
from app.modules.realtime.hub import ws_hub
from app.modules.shorting.service import compute_short_position_metrics
from app.modules.tournament.service import compute_clock_state

router = APIRouter(prefix="/games/{game_id}", tags=["orders & portfolio"])


async def _notify_after_order_change(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    submitter_pid: uuid.UUID,
    symbol: str,
    order_resp: OrderResponse,
    trades: list,
    affected_pids: set[uuid.UUID],
) -> None:
    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one()
    clock = compute_clock_state(game)
    ws_hub.mark_stock_dirty(game_id, symbol)

    await ws_hub.send_private_to_participant(
        game_id=game_id,
        game_participant_id=submitter_pid,
        event="ORDER_UPDATED",
        phase=game.status,
        game_elapsed_ms=clock.trading_elapsed_ms,
        payload={"order": order_resp.model_dump(mode="json")},
    )

    for tr in trades:
        await ws_hub.broadcast_public(
            game_id=game_id,
            channel=f"public:trades:{symbol}",
            event="TRADE_EXECUTED",
            phase=game.status,
            game_elapsed_ms=clock.trading_elapsed_ms,
            payload={
                "id": str(tr.id),
                "trade_seq": tr.trade_seq,
                "symbol": symbol,
                "price": str(to_dec(tr.price)),
                "quantity": tr.quantity,
                "notional_value": str(to_dec(tr.notional_value)),
                "aggressor_side": tr.aggressor_side,
                "executed_at": tr.executed_at.isoformat(),
            },
        )

    for pid in affected_pids:
        val = await compute_participant_valuation(
            session,
            game_id=game_id,
            game_participant_id=pid,
            initial_net_worth=game.initial_net_worth,
        )
        await ws_hub.send_private_to_participant(
            game_id=game_id,
            game_participant_id=pid,
            event="PORTFOLIO_SYNC",
            phase=game.status,
            game_elapsed_ms=clock.trading_elapsed_ms,
            payload={
                "available_cash": str(val.available_cash),
                "reserved_cash_total": str(val.reserved_cash_total),
                "long_market_value": str(val.long_market_value),
                "short_liability": str(val.short_liability),
                "net_worth": str(val.net_worth),
                "net_pnl": str(val.net_pnl),
                "return_pct": str(val.return_pct),
            },
        )


@router.get("/positions/{symbol}/sell-preview")
async def api_sell_preview(
    game_id: uuid.UUID,
    symbol: str,
    quantity: int = Query(default=0, ge=0, le=1000000),
    seat: GameParticipant = Depends(get_active_participant_seat),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    """Explain what a SELL of ``quantity`` shares would do, decided by the server.

    This exists so the frontend never has to guess from its local copy of the
    portfolio whether "SELL" means selling a long position or opening a short. The
    preview and the execution use the same resolver; the execution is still the
    authoritative decision and re-resolves under a row lock.

    ``accepted`` is false (with a reason) when the quantity exceeds the long
    position: the excess is never silently converted into a short sale.
    """
    game = (
        await session.execute(select(Game).where(Game.id == game_id))
    ).scalar_one_or_none()
    if game is None:
        raise ResourceNotFoundError("Game not found.")
    stock = (
        await session.execute(
            select(Stock).where(
                Stock.game_id == game_id, Stock.symbol == symbol.strip().upper()
            )
        )
    ).scalar_one_or_none()
    if stock is None:
        raise ResourceNotFoundError(f"Stock '{symbol.upper()}' does not exist in this game.")

    holding = (
        await session.execute(
            select(PlayerStockHolding).where(
                PlayerStockHolding.game_participant_id == seat.id,
                PlayerStockHolding.stock_id == stock.id,
            )
        )
    ).scalar_one_or_none()
    long_available = int(holding.available_shares) if holding is not None else 0
    long_total = (
        int(holding.available_shares + holding.reserved_shares) if holding is not None else 0
    )
    short_row = (
        await session.execute(
            select(ShortPosition).where(
                ShortPosition.game_participant_id == seat.id,
                ShortPosition.stock_id == stock.id,
            )
        )
    ).scalar_one_or_none()
    short_open = int(short_row.borrowed_shares) if short_row is not None else 0

    requested = int(quantity)
    accepted = True
    resolved_intent: str | None = None
    reason = ""
    if requested > 0:
        try:
            resolved_intent, reason, long_available = await resolve_sell_intent(
                session,
                game=game,
                game_participant_id=seat.id,
                stock=stock,
                quantity=requested,
            )
        except SellExceedsLongPositionError as exc:
            accepted = False
            resolved_intent = None
            reason = exc.message
            long_available = int(
                (exc.details or {}).get("long_available_quantity", long_available)
            )
    else:
        resolved_intent = "SELL_LONG" if long_available > 0 else "SHORT_SELL"
        reason = (
            f"Selling from {long_available} available {stock.symbol} long share(s)."
            if long_available > 0
            else f"No {stock.symbol} long position; SELL opens a short position."
        )

    side_effect = (
        "SELL_POSITION"
        if resolved_intent == "SELL_LONG"
        else "SHORT_SELL"
        if resolved_intent == "SHORT_SELL"
        else None
    )
    return {
        "symbol": stock.symbol,
        "requested_quantity": requested,
        "accepted": accepted,
        "resolved_intent": resolved_intent,
        "side_effect": side_effect,
        # Publish exactly what the ticket must display, computed from the server's
        # position rather than the browser's.
        "long_available_quantity": int(long_available),
        "long_total_quantity": int(long_total),
        "short_open_quantity": int(short_open),
        "label": (
            "SELL POSITION"
            if side_effect == "SELL_POSITION"
            else "SHORT SELL"
            if side_effect == "SHORT_SELL"
            else "SELL"
        ),
        "minimum_quantity": 1,
        "maximum_long_quantity": int(long_available),
        "allow_simultaneous_long_short": bool(game.allow_simultaneous_long_short),
        "reason": reason,
        "short_limit_per_player": int(stock.short_limit_per_player),
        "borrow_pool_available": int(
            (
                await session.execute(
                    select(BorrowingPoolInventory.available_pool_shares).where(
                        BorrowingPoolInventory.game_id == game_id,
                        BorrowingPoolInventory.stock_id == stock.id,
                    )
                )
            ).scalar_one()
        ),
    }


@router.post("/orders", response_model=OrderResponse)
async def api_place_order(
    game_id: uuid.UUID,
    req: PlaceOrderRequest,
    seat: GameParticipant = Depends(get_active_participant_seat),
    _rl: None = Depends(enforce_order_rate_limit),
    idem_key: str | None = Depends(get_idempotency_key),
    session: AsyncSession = Depends(get_db_session),
) -> OrderResponse:
    # Read the seat id once, up front. A retry follows a rolled-back transaction,
    # and that rollback expires every attribute loaded through this session -- so
    # touching ``seat.id`` inside the retried block would trigger a lazy reload on
    # an async session it cannot perform.
    participant_id = seat.id

    # A deadlock with the authoritative tick is transient and safe to replay:
    # PostgreSQL has already rolled the aborted attempt back, and ``place_order``
    # is idempotent on ``idem_key``. Nothing else is retried.
    async def _submit():
        async with atomic_tx(session):
            return await place_order(
                session,
                game_id=game_id,
                game_participant_id=participant_id,
                req=req,
                idempotency_key=idem_key,
            )

    try:
        order_resp, trades, affected = await run_with_deadlock_retry(
            _submit, label=f"order submit {game_id}"
        )
    except ExchangeError as exc:
        # Every refusal the player actually sees is recorded with the same code
        # the API returns, so "why was my order rejected?" is answerable from the
        # log alone -- for validation, inventory, phase and margin alike.
        order_rejected(
            game_id=game_id, symbol=getattr(req, "symbol", "") or "",
            participant_id=participant_id, code=exc.code,
            reason=exc.message, quantity=getattr(req, "quantity", None),
            intent=getattr(req, "intent", None),
        )
        raise
    async with atomic_tx(session):
        affected_set = set(affected) | {participant_id}
        await _notify_after_order_change(
            session,
            game_id=game_id,
            submitter_pid=participant_id,
            symbol=order_resp.symbol,
            order_resp=order_resp,
            trades=trades,
            affected_pids=affected_set,
        )
    return order_resp


@router.put("/orders/{order_id}", response_model=OrderResponse)
async def api_modify_order(
    game_id: uuid.UUID,
    order_id: uuid.UUID,
    req: ModifyOrderRequest,
    seat: GameParticipant = Depends(get_active_participant_seat),
    _rl: None = Depends(enforce_order_rate_limit),
    idem_key: str | None = Depends(get_idempotency_key),
    session: AsyncSession = Depends(get_db_session),
) -> OrderResponse:
    async with atomic_tx(session):
        order_resp, trades, affected = await modify_order_cancel_replace(
            session,
            game_id=game_id,
            order_id=order_id,
            game_participant_id=seat.id,
            req=req,
            idempotency_key=idem_key,
        )
    async with atomic_tx(session):
        await _notify_after_order_change(
            session,
            game_id=game_id,
            submitter_pid=seat.id,
            symbol=order_resp.symbol,
            order_resp=order_resp,
            trades=trades,
            affected_pids=set(affected) | {seat.id},
        )
    return order_resp


@router.delete("/orders/{order_id}", response_model=OrderResponse)
async def api_cancel_order(
    game_id: uuid.UUID,
    order_id: uuid.UUID,
    seat: GameParticipant = Depends(get_active_participant_seat),
    session: AsyncSession = Depends(get_db_session),
) -> OrderResponse:
    async with atomic_tx(session):
        order_resp = await cancel_order(
            session,
            game_id=game_id,
            order_id=order_id,
            actor_participant_id=seat.id,
            reason="USER_CANCELLED",
        )
    async with atomic_tx(session):
        await _notify_after_order_change(
            session,
            game_id=game_id,
            submitter_pid=seat.id,
            symbol=order_resp.symbol,
            order_resp=order_resp,
            trades=[],
            affected_pids={seat.id},
        )
    return order_resp


@router.get("/positions/{symbol}/square-off")
async def api_square_off_preview(
    game_id: uuid.UUID,
    symbol: str,
    position_side: str | None = None,
    position_id: str | None = None,
    seat: GameParticipant = Depends(get_active_participant_seat),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    """Preview of a one-click close: whole quantity, the side to trade, indicative price.

    ``?position_side=LONG|SHORT`` (or ``?position_id=...``) selects which book when
    a seat holds both sides of the same instrument.
    """
    async with atomic_tx(session):
        quote = await quote_square_off(
            session,
            game_id=game_id,
            participant_id=seat.id,
            symbol=symbol,
            position_side=position_side,
            position_id=position_id,
        )
    return quote.as_payload()


@router.post("/positions/{symbol}/square-off")
async def api_square_off(
    game_id: uuid.UUID,
    symbol: str,
    req: SquareOffRequest | None = None,
    seat: GameParticipant = Depends(get_active_participant_seat),
    _rl: None = Depends(enforce_order_rate_limit),
    idem_key: str | None = Depends(get_idempotency_key),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    """Close one entire open position with one immediate market order.

    The quantity and order type are derived on the server from the locked row; the
    client cannot send a partial quantity, and it cannot choose a price. It *does*
    choose the position: ``position_side``/``position_id``. A long and a short in
    the same stock are separate books, so with both open the request must name one
    (the server will not net them). Duplicate submissions collapse onto one
    execution.
    """
    async def _square_off():
        async with atomic_tx(session):
            return await square_off_position(
                session,
                game_id=game_id,
                participant_id=seat.id,
                symbol=symbol,
                note=req.note if req is not None else None,
                expected_side=req.expected_side if req is not None else None,
                position_side=req.position_side if req is not None else None,
                position_id=req.position_id if req is not None else None,
            )

    # Same transient deadlock class as a manual order (see the submit endpoint);
    # the aborted attempt is already rolled back and the operation is idempotent.
    result = await run_with_deadlock_retry(
        _square_off, label=f"square off {game_id}"
    )
    # Publish only after the financial changes are durable, exactly like a manual
    # order, so a client that reacts to the frame always reads committed state.
    async with atomic_tx(session):
        await _notify_after_order_change(
            session,
            game_id=game_id,
            submitter_pid=seat.id,
            symbol=result.symbol,
            order_resp=result.order,
            trades=result.trades,
            affected_pids={seat.id},
        )
    return result.as_payload()


@router.get("/orders", response_model=list[OrderResponse])
async def api_list_my_orders(
    game_id: uuid.UUID,
    status: str | None = Query(default=None),
    limit: int = Query(default=100, ge=1, le=500),
    seat: GameParticipant = Depends(get_active_participant_seat),
    session: AsyncSession = Depends(get_db_session),
) -> list[OrderResponse]:
    stocks = {
        s.id: s.symbol
        for s in (await session.execute(select(Stock).where(Stock.game_id == game_id))).scalars().all()
    }
    stmt = select(Order).where(Order.game_participant_id == seat.id)
    if status == "ACTIVE":
        stmt = stmt.where(Order.status.in_(["OPEN", "PARTIALLY_FILLED"]))
    elif status:
        stmt = stmt.where(Order.status == status.upper())
    stmt = stmt.order_by(desc(Order.created_at)).limit(limit)
    orders = (await session.execute(stmt)).scalars().all()
    return [serialize_order(o, stocks.get(o.stock_id, "UNKNOWN")) for o in orders]


@router.get("/portfolio")
async def api_my_portfolio(
    game_id: uuid.UUID,
    seat: GameParticipant = Depends(get_active_participant_seat),
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one()
    use_final = game.status == GameStatus.COMPLETED.value
    val = await compute_participant_valuation(
        session,
        game_id=game_id,
        game_participant_id=seat.id,
        initial_net_worth=game.initial_net_worth,
        use_final_settlement_price=use_final,
    )

    rows = (
        await session.execute(
            select(Stock, MarketReferencePrice, PlayerStockHolding, ShortPosition)
            .join(MarketReferencePrice, MarketReferencePrice.stock_id == Stock.id)
            .join(
                PlayerStockHolding,
                (PlayerStockHolding.stock_id == Stock.id)
                & (PlayerStockHolding.game_participant_id == seat.id),
            )
            .join(
                ShortPosition,
                (ShortPosition.stock_id == Stock.id)
                & (ShortPosition.game_participant_id == seat.id),
            )
            .where(Stock.game_id == game_id)
            .order_by(Stock.symbol)
        )
    ).all()

    long_holdings = []
    short_positions = []
    for st, ref, h, sp in rows:
        mark_px = (
            to_dec(ref.final_settlement_price)
            if (use_final and ref.final_settlement_price is not None)
            else to_dec(ref.official_mtm_price)
        )
        total_l = h.available_shares + h.reserved_shares
        mkt_val = to_dec(mark_px * Decimal(total_l))
        unrl = to_dec((mark_px - h.avg_entry_price) * Decimal(total_l))
        long_holdings.append(
            {
                "symbol": st.symbol,
                # Identity of this book. A long and a short in the same stock are
                # independent positions, so the UI (and the square-off request)
                # keys on the position, never on the symbol alone.
                "position_id": position_id_for(game.id, st.id, "LONG"),
                "position_side": "LONG",
                "company_name": st.company_name,
                "available_shares": h.available_shares,
                "reserved_shares": h.reserved_shares,
                "total_shares": total_l,
                "avg_entry_price": str(to_dec(h.avg_entry_price)),
                "mark_price": str(mark_px),
                "last_traded_price": str(to_dec(ref.last_traded_price)) if ref.has_trades else None,
                "has_trades": ref.has_trades,
                "market_value": str(mkt_val),
                "unrealized_pnl": str(unrl),
                "realized_pnl": str(to_dec(h.realized_pnl)),
            }
        )
        short_info = compute_short_position_metrics(sp, mark_px, game.maintenance_margin_ratio)
        short_info["symbol"] = st.symbol
        short_info["company_name"] = st.company_name
        short_info["position_id"] = position_id_for(game.id, st.id, "SHORT")
        short_info["position_side"] = "SHORT"
        short_info["last_traded_price"] = str(to_dec(ref.last_traded_price)) if ref.has_trades else None
        short_info["has_trades"] = ref.has_trades
        short_positions.append(short_info)

    return {
        "game_participant_id": str(seat.id),
        "available_cash": str(val.available_cash),
        "order_reserved_cash": str(val.order_reserved_cash),
        "short_margin_locked": str(val.short_margin_locked),
        "short_proceeds_locked": str(val.short_proceeds_locked),
        "reserved_cash_total": str(val.reserved_cash_total),
        "unfunded_settlement_debt": str(val.unfunded_settlement_debt),
        "long_market_value": str(val.long_market_value),
        "short_liability": str(val.short_liability),
        "realized_pnl": str(val.realized_pnl),
        "unrealized_long_pnl": str(val.unrealized_long_pnl),
        "unrealized_short_pnl": str(val.unrealized_short_pnl),
        "unrealized_pnl_total": str(val.unrealized_pnl_total),
        "net_worth": str(val.net_worth),
        "initial_net_worth": str(to_dec(game.initial_net_worth)),
        "net_pnl": str(val.net_pnl),
        "return_pct": str(val.return_pct),
        "long_holdings": long_holdings,
        "short_positions": short_positions,
    }


@router.get("/trades")
async def api_my_trade_history(
    game_id: uuid.UUID,
    limit: int = Query(default=200, ge=1, le=1000),
    seat: GameParticipant = Depends(get_active_participant_seat),
    session: AsyncSession = Depends(get_db_session),
) -> list[dict[str, Any]]:
    rows = (
        await session.execute(
            select(OrderExecution, Stock.symbol, Order.remark)
            .join(Stock, Stock.id == OrderExecution.stock_id)
            .outerjoin(Order, Order.id == OrderExecution.order_id)
            .where(OrderExecution.game_participant_id == seat.id)
            .order_by(desc(OrderExecution.executed_at))
            .limit(limit)
        )
    ).all()
    return [
        {
            "id": str(ex.id),
            "order_id": str(ex.order_id) if ex.order_id else None,
            "trade_id": str(ex.trade_id) if ex.trade_id else None,
            "symbol": sym,
            "execution_kind": ex.execution_kind,
            "intent": ex.intent,
            "remark": remark,
            "side": ex.side,
            "quantity": ex.quantity,
            "price": str(to_dec(ex.price)),
            "gross_amount": str(to_dec(ex.gross_amount)),
            "fee_amount": str(to_dec(ex.fee_amount)),
            "realized_pnl_delta": str(to_dec(ex.realized_pnl_delta)),
            "counterparty_code": ex.counterparty_code,
            "status": "SETTLED",
            "executed_at": ex.executed_at.isoformat(),
        }
        for ex, sym, remark in rows
    ]


@router.get("/ledgers")
async def api_my_ledgers(
    game_id: uuid.UUID,
    ledger_type: str = Query(default="cash", description="cash | share"),
    limit: int = Query(default=150, ge=1, le=500),
    seat: GameParticipant = Depends(get_active_participant_seat),
    session: AsyncSession = Depends(get_db_session),
) -> list[dict[str, Any]]:
    if ledger_type.lower() == "share":
        rows = (
            await session.execute(
                select(ShareLedgerEntry, Stock.symbol)
                .join(Stock, Stock.id == ShareLedgerEntry.stock_id)
                .where(ShareLedgerEntry.game_participant_id == seat.id)
                .order_by(desc(ShareLedgerEntry.id))
                .limit(limit)
            )
        ).all()
        return [
            {
                "id": r.id,
                "symbol": sym,
                "entry_type": r.entry_type,
                "delta_long_available": r.delta_long_available,
                "delta_long_reserved": r.delta_long_reserved,
                "delta_short_borrowed": r.delta_short_borrowed,
                "long_available_after": r.long_available_after,
                "long_reserved_after": r.long_reserved_after,
                "short_borrowed_after": r.short_borrowed_after,
                "reference_type": r.reference_type,
                "created_at": r.created_at.isoformat(),
            }
            for r, sym in rows
        ]

    c_rows = (
        await session.execute(
            select(CashLedgerEntry)
            .where(CashLedgerEntry.game_participant_id == seat.id)
            .order_by(desc(CashLedgerEntry.id))
            .limit(limit)
        )
    ).scalars().all()
    return [
        {
            "id": r.id,
            "entry_type": r.entry_type,
            "delta_available": str(to_dec(r.delta_available)),
            "delta_order_reserved": str(to_dec(r.delta_order_reserved)),
            "delta_short_margin": str(to_dec(r.delta_short_margin)),
            "delta_short_proceeds": str(to_dec(r.delta_short_proceeds)),
            "delta_unfunded_debt": str(to_dec(r.delta_unfunded_debt)),
            "balance_available_after": str(to_dec(r.balance_available_after)),
            "balance_total_cash_after": str(to_dec(r.balance_total_cash_after)),
            "notes": r.notes,
            "created_at": r.created_at.isoformat(),
        }
        for r in c_rows
    ]
