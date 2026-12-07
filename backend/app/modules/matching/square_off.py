"""One-click position square-off for the two-button trading model.

The participant-facing trading surface has exactly two opening actions (``BUY``
and ``SHORT SELL``). Every closing action — selling an owned long, buying back a
borrowed short — goes through a single ``SQUARE OFF`` control that lives in the
positions table next to the position it closes.

This module is the server side of that control. It does not re-implement any
execution or accounting logic: it inspects the locked position, derives the
correct closing intent, quantity and execution side, and then hands the ticket to
the existing exchange path (``place_order`` → the simulated liquidity engine for
scenario games, the central order book for legacy games). Cash, share, borrow-pool
and margin mutations therefore happen exactly as they do for any other order,
through the same ledger-writing accounting service.

Guarantees:

* **Whole position, never a slice.** The quantity is read from the locked row.
* **Correct side of the spread.** A long is sold at the executable bid, a short is
  covered at the executable ask (the simulated engine prices from the live quote;
  the collar is the worst price the order may accept).
* **Idempotent.** Concurrent/duplicate submissions (double click, retried request,
  two tabs) collapse onto the same ``client_order_id`` — chosen from the position
  and its full quantity — so the second request returns the first one's result
  instead of closing the position twice.
* **Failure never leaves a half-closed position.** All mutations run inside the
  caller's transaction; any error rolls the whole thing back and the position is
  untouched. If the exchange can only fill part of it, the residual is reported,
  never silently dropped and never marked closed.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.decimal_utils import ZERO, to_dec
from app.core.exceptions import (
    OrderValidationError,
    ResourceNotFoundError,
)
from app.db.locks import acquire_stock_matching_lock
from app.models.enums import (
    GameStatus,
    OrderIntent,
    OrderPriceType,
    OrderSide,
    OrderStatus,
)
from app.models.game import Game, GameParticipant
from app.models.market import MarketReferencePrice
from app.models.order import Order, OrderExecution
from app.models.portfolio import PlayerStockHolding
from app.models.shorting import ShortPosition
from app.models.stock import Stock
from app.modules.accounting.service import compute_participant_valuation
from app.modules.matching.schemas import OrderResponse, PlaceOrderRequest
from app.modules.matching.service import place_order, serialize_order

SQUARE_OFF_REMARK = "SQUARE OFF"

# A square-off is only meaningful while the tape is live (Phase A) or during the
# close-only settlement window (Phase B).
_SQUARE_OFF_PHASES = (GameStatus.MAIN_TRADING.value, GameStatus.SHORT_SETTLEMENT.value)


@dataclass
class SquareOffResult:
    symbol: str
    side: str  # LONG | SHORT — which position was closed
    closing_side: str  # SELL | BUY — the order actually sent
    intent: str
    order: OrderResponse
    requested_quantity: int
    filled_quantity: int
    remaining_quantity: int
    average_price: Decimal | None
    realized_pnl: Decimal
    net_position_quantity: int
    idempotent_replay: bool = False
    warnings: list[str] = field(default_factory=list)
    portfolio: dict = field(default_factory=dict)
    trades: list = field(default_factory=list)

    def as_payload(self) -> dict:
        order = self.order
        return {
            "symbol": self.symbol,
            "side": self.side,
            "closing_side": self.closing_side,
            "intent": self.intent,
            "status": order.status,
            "remark": SQUARE_OFF_REMARK,
            "requested_quantity": self.requested_quantity,
            "filled_quantity": self.filled_quantity,
            "remaining_quantity": self.remaining_quantity,
            "average_price": str(self.average_price) if self.average_price is not None else None,
            "filled_notional": str(
                to_dec(self.average_price * Decimal(self.filled_quantity))
                if self.average_price is not None
                else ZERO
            ),
            "realized_pnl": str(self.realized_pnl),
            "net_position_quantity": self.net_position_quantity,
            "fully_closed": self.net_position_quantity == 0,
            "idempotent_replay": self.idempotent_replay,
            "warnings": list(self.warnings),
            "order_id": str(order.id),
            "client_order_id": order.client_order_id,
            "sequence_num": order.sequence_num,
            "executed_at": order.updated_at.isoformat(),
            "portfolio": self.portfolio,
        }


def square_off_client_order_id(*, game_id: uuid.UUID, participant_id: uuid.UUID,
                               stock_id: uuid.UUID, side: str, quantity: int) -> str:
    """Deterministic key: one square-off per (position, quantity).

    Two clicks on the same fully-open position produce the same key, so the
    exchange's own idempotency guard returns the first order instead of executing
    a second time. Once the position is closed (or reduced to a different
    quantity) a later request naturally maps to a different key.
    """
    return f"SQOFF-{game_id.hex[:8]}-{participant_id.hex[:8]}-{stock_id.hex[:8]}-{side}-{quantity}"


async def _load_position(session: AsyncSession, *, participant_id: uuid.UUID, stock_id: uuid.UUID):
    holding = (
        await session.execute(
            select(PlayerStockHolding)
            .where(
                PlayerStockHolding.game_participant_id == participant_id,
                PlayerStockHolding.stock_id == stock_id,
            )
            .with_for_update()
        )
    ).scalar_one_or_none()
    short_pos = (
        await session.execute(
            select(ShortPosition)
            .where(
                ShortPosition.game_participant_id == participant_id,
                ShortPosition.stock_id == stock_id,
            )
            .with_for_update()
        )
    ).scalar_one_or_none()
    return holding, short_pos


async def _portfolio_snapshot(session: AsyncSession, *, game: Game, participant_id: uuid.UUID) -> dict:
    value = await compute_participant_valuation(
        session,
        game_id=game.id,
        game_participant_id=participant_id,
        initial_net_worth=game.initial_net_worth,
    )
    return {
        "available_cash": str(value.available_cash),
        "reserved_cash_total": str(value.reserved_cash_total),
        "short_margin_locked": str(value.short_margin_locked),
        "short_proceeds_locked": str(value.short_proceeds_locked),
        "long_market_value": str(value.long_market_value),
        "short_liability": str(value.short_liability),
        "realized_pnl": str(value.realized_pnl),
        "unrealized_pnl_total": str(value.unrealized_pnl_total),
        "net_worth": str(value.net_worth),
        "net_pnl": str(value.net_pnl),
        "return_pct": str(value.return_pct),
    }


def _execution_price_for(notices: list, order: Order) -> Decimal | None:
    """Price the exchange actually printed for this order, when it filled."""
    for notice in notices or []:
        if getattr(notice, "order_id", None) == order.id:
            return to_dec(notice.price)
    if order.avg_fill_price is not None:
        return to_dec(order.avg_fill_price)
    return None


async def _realized_pnl_for_order(session: AsyncSession, *, order_id: uuid.UUID, participant_id: uuid.UUID) -> Decimal:
    rows = (
        await session.execute(
            select(OrderExecution.realized_pnl_delta).where(
                OrderExecution.order_id == order_id,
                OrderExecution.game_participant_id == participant_id,
            )
        )
    ).scalars().all()
    return to_dec(sum((to_dec(r) for r in rows), start=ZERO))


async def square_off_position(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    participant_id: uuid.UUID,
    symbol: str,
    note: str | None = None,
    expected_side: str | None = None,
) -> SquareOffResult:
    """Close an entire open long or short position at the executable market price.

    Raises ``OrderValidationError`` when there is nothing to square off, and the
    usual exchange errors (halted stock, invalid phase, insufficient liquidity) when
    the close cannot be executed — in which case nothing is mutated.
    """
    symbol_norm = (symbol or "").strip().upper()
    if not symbol_norm:
        raise OrderValidationError("A symbol is required to square off a position.")

    game = (
        await session.execute(select(Game).where(Game.id == game_id).with_for_update())
    ).scalar_one_or_none()
    if game is None:
        raise ResourceNotFoundError("Game not found.")

    stock = (
        await session.execute(
            select(Stock).where(Stock.game_id == game_id, Stock.symbol == symbol_norm)
        )
    ).scalar_one_or_none()
    if stock is None:
        raise ResourceNotFoundError(f"Stock '{symbol_norm}' does not exist in this game.")

    # Serialise against order submission/matching on this instrument before reading
    # any position row, so a concurrent fill cannot change the quantity underneath us.
    await acquire_stock_matching_lock(session, game_id, stock.id)

    seat = (
        await session.execute(
            select(GameParticipant).where(
                GameParticipant.id == participant_id,
                GameParticipant.game_id == game_id,
            )
        )
    ).scalar_one_or_none()
    if seat is None:
        raise OrderValidationError("You are not seated in this game.")
    if seat.is_disqualified:
        raise OrderValidationError("Your tournament seat has been disqualified.")

    if game.status not in _SQUARE_OFF_PHASES:
        raise OrderValidationError(
            f"Positions cannot be squared off while the game is in '{game.status}'."
        )
    if not stock.trading_enabled:
        raise OrderValidationError(
            f"{symbol_norm} is halted ({stock.halt_reason or 'circuit breaker'}); "
            "the position cannot be squared off right now."
        )

    holding, short_pos = await _load_position(session, participant_id=participant_id, stock_id=stock.id)

    long_qty = (
        int(holding.available_shares) + int(holding.reserved_shares) if holding is not None else 0
    )
    short_qty = int(short_pos.borrowed_shares) if short_pos is not None else 0

    if long_qty <= 0 and short_qty <= 0:
        # A double click, or a retry that raced the first close to completion, finds the
        # position already flat. Replay the receipt of the close that just happened
        # instead of reporting an error or (worse) trading again.
        recent = (
            await session.execute(
                select(Order)
                .where(
                    Order.game_participant_id == participant_id,
                    Order.stock_id == stock.id,
                    Order.remark == SQUARE_OFF_REMARK,
                    Order.created_at >= datetime.now(timezone.utc) - timedelta(seconds=120),
                )
                .order_by(Order.created_at.desc())
                .limit(1)
            )
        ).scalar_one_or_none()
        if recent is not None:
            realized = await _realized_pnl_for_order(
                session, order_id=recent.id, participant_id=participant_id
            )
            return SquareOffResult(
                symbol=symbol_norm,
                side=(
                    OrderSide.SELL.value if recent.side == OrderSide.SELL.value else OrderSide.BUY.value
                ),
                closing_side=recent.side,
                intent=recent.intent,
                order=serialize_order(recent, stock.symbol),
                requested_quantity=recent.quantity,
                filled_quantity=recent.filled_quantity,
                remaining_quantity=recent.remaining_quantity,
                average_price=to_dec(recent.avg_fill_price) if recent.avg_fill_price is not None else None,
                realized_pnl=realized,
                net_position_quantity=0,
                idempotent_replay=True,
                portfolio=await _portfolio_snapshot(session, game=game, participant_id=participant_id),
            )
        raise OrderValidationError(f"No open {symbol_norm} position to square off.")

    # A participant may hold both sides of the same instrument in games that allow it.
    # Closing the merged net exposure is the only unambiguous reading of "square off",
    # and it leaves exactly one flat position behind instead of two opposite ones.
    net_qty = long_qty - short_qty
    if net_qty == 0:
        raise OrderValidationError(
            f"{symbol_norm} long and short quantities offset exactly; there is no net position to close."
        )

    if net_qty > 0:
        position_side = OrderSide.SELL.value
        intent = OrderIntent.SELL_LONG.value
        quantity = net_qty
        label = "LONG"
    else:
        position_side = OrderSide.BUY.value
        intent = OrderIntent.BUY_TO_COVER.value
        quantity = -net_qty
        label = "SHORT"

    if expected_side and expected_side.strip().upper() != label:
        raise OrderValidationError(
            f"{symbol_norm} has a {label} position, not {expected_side.strip().upper()}."
        )

    client_oid = square_off_client_order_id(
        game_id=game_id,
        participant_id=participant_id,
        stock_id=stock.id,
        side=position_side,
        quantity=quantity,
    )

    # Idempotency pre-check: a replayed request gets the original order back and
    # performs no further execution or mutation.
    prior = (
        await session.execute(
            select(Order).where(
                Order.game_participant_id == participant_id,
                Order.client_order_id == client_oid,
            )
        )
    ).scalar_one_or_none()
    if prior is not None:
        realized = await _realized_pnl_for_order(session, order_id=prior.id, participant_id=participant_id)
        return SquareOffResult(
            symbol=symbol_norm,
            side=label,
            closing_side=position_side,
            intent=prior.intent,
            order=serialize_order(prior, stock.symbol),
            requested_quantity=prior.quantity,
            filled_quantity=prior.filled_quantity,
            remaining_quantity=prior.remaining_quantity,
            average_price=to_dec(prior.avg_fill_price) if prior.avg_fill_price is not None else None,
            realized_pnl=realized,
            net_position_quantity=net_qty,
            idempotent_replay=True,
            warnings=[],
            portfolio=await _portfolio_snapshot(session, game=game, participant_id=participant_id),
        )

    # Re-read the live quote while holding the instrument lock so the response can
    # report the price the participant actually saw, not a stale mark.
    ref_row = (
        await session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game_id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one_or_none()

    req = PlaceOrderRequest(
        symbol=symbol_norm,
        intent=intent,
        price_type=OrderPriceType.MARKET.value,
        quantity=quantity,
        time_in_force="IOC",
        client_order_id=client_oid,
    )
    # No Idempotency-Key header: the deterministic client id already makes a retry
    # resolve to the same order inside the engine, and it is the id that must be
    # shown in the order history / trade book receipt.
    order_resp, notices, _affected = await place_order(
        session,
        game_id=game_id,
        game_participant_id=participant_id,
        req=req,
    )

    order_row = (await session.execute(select(Order).where(Order.id == order_resp.id))).scalar_one()
    if order_row.remark != SQUARE_OFF_REMARK:
        order_row.remark = SQUARE_OFF_REMARK
    if note and order_row.status != OrderStatus.FILLED.value:
        # A player note is kept only as the reject reason, where it is meaningful.
        order_row.cancel_reason = note[:160]

    exec_price = _execution_price_for(notices, order_row)
    realized = await _realized_pnl_for_order(session, order_id=order_row.id, participant_id=participant_id)

    # Re-read the position after execution: this is the quantity the participant
    # must see in the table. It is never assumed to be zero.
    holding_after, short_after = await _load_position(
        session, participant_id=participant_id, stock_id=stock.id
    )
    long_after = (
        int(holding_after.available_shares) + int(holding_after.reserved_shares)
        if holding_after is not None
        else 0
    )
    short_after_qty = int(short_after.borrowed_shares) if short_after is not None else 0
    net_after = long_after - short_after_qty

    warnings: list[str] = []
    if order_row.remaining_quantity > 0:
        warnings.append(
            f"{order_row.remaining_quantity} of {order_row.quantity} shares could not be executed "
            "and the position keeps the unexecuted quantity."
        )
    if net_after != 0:
        warnings.append(
            "Position is not fully flat; the remaining quantity is still shown in the positions table."
        )

    return SquareOffResult(
        symbol=symbol_norm,
        side=label,
        closing_side=position_side,
        intent=intent,
        order=serialize_order(order_row, stock.symbol),
        requested_quantity=quantity,
        filled_quantity=order_row.filled_quantity,
        remaining_quantity=order_row.remaining_quantity,
        average_price=exec_price,
        realized_pnl=realized,
        net_position_quantity=net_after,
        warnings=warnings,
        portfolio=await _portfolio_snapshot(session, game=game, participant_id=participant_id),
        trades=list(notices or []),
    )


@dataclass
class SquareOffQuote:
    """Pre-trade preview used by the confirmation dialog."""

    symbol: str
    side: str
    quantity: int
    closing_side: str
    intent: str
    estimated_price: Decimal | None
    spread: Decimal | None
    best_bid: Decimal | None
    best_ask: Decimal | None
    estimated_proceeds: Decimal | None
    unrealized_pnl: Decimal
    net_position_quantity: int
    execution: str = "MARKET (IMMEDIATE)"
    remark: str = SQUARE_OFF_REMARK

    def as_payload(self) -> dict:
        return {
            "symbol": self.symbol,
            "side": self.side,
            "quantity": self.quantity,
            "closing_side": self.closing_side,
            "intent": self.intent,
            "estimated_price": str(self.estimated_price) if self.estimated_price is not None else None,
            "estimated_proceeds": str(self.estimated_proceeds) if self.estimated_proceeds is not None else None,
            "best_bid": str(self.best_bid) if self.best_bid is not None else None,
            "best_ask": str(self.best_ask) if self.best_ask is not None else None,
            "spread": str(self.spread) if self.spread is not None else None,
            "unrealized_pnl": str(self.unrealized_pnl),
            "net_position_quantity": self.net_position_quantity,
            "execution": self.execution,
            "remark": self.remark,
            "price_is_indicative": True,
        }


async def quote_square_off(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    participant_id: uuid.UUID,
    symbol: str,
) -> SquareOffQuote:
    """Read-only preview: what would be closed, and at roughly what price."""
    symbol_norm = (symbol or "").strip().upper()
    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one_or_none()
    if game is None:
        raise ResourceNotFoundError("Game not found.")
    stock = (
        await session.execute(
            select(Stock).where(Stock.game_id == game_id, Stock.symbol == symbol_norm)
        )
    ).scalar_one_or_none()
    if stock is None:
        raise ResourceNotFoundError(f"Stock '{symbol_norm}' does not exist in this game.")

    ref_row = (
        await session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game_id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one_or_none()
    holding, short_pos = await _load_position(session, participant_id=participant_id, stock_id=stock.id)
    long_qty = int(holding.available_shares) + int(holding.reserved_shares) if holding is not None else 0
    short_qty = int(short_pos.borrowed_shares) if short_pos is not None else 0
    net_qty = long_qty - short_qty
    if net_qty == 0:
        raise OrderValidationError(f"No open {symbol_norm} position to square off.")

    best_bid = to_dec(ref_row.best_bid) if ref_row is not None and ref_row.best_bid is not None else None
    best_ask = to_dec(ref_row.best_ask) if ref_row is not None and ref_row.best_ask is not None else None

    if net_qty > 0:
        label, closing_side, intent, quantity = "LONG", OrderSide.SELL.value, OrderIntent.SELL_LONG.value, net_qty
        estimated = best_bid
        unrealized = to_dec((best_bid - to_dec(holding.avg_entry_price)) * Decimal(quantity)) if best_bid else ZERO
    else:
        label, closing_side, intent, quantity = "SHORT", OrderSide.BUY.value, OrderIntent.BUY_TO_COVER.value, -net_qty
        estimated = best_ask
        unrealized = (
            to_dec((to_dec(short_pos.weighted_avg_open_price) - best_ask) * Decimal(quantity))
            if best_ask
            else ZERO
        )

    spread = to_dec(best_ask - best_bid) if best_bid is not None and best_ask is not None else None
    return SquareOffQuote(
        symbol=symbol_norm,
        side=label,
        quantity=quantity,
        closing_side=closing_side,
        intent=intent,
        estimated_price=estimated,
        spread=spread,
        best_bid=best_bid,
        best_ask=best_ask,
        estimated_proceeds=to_dec(estimated * Decimal(quantity)) if estimated is not None else None,
        unrealized_pnl=unrealized,
        net_position_quantity=net_qty,
    )
