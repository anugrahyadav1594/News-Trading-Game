from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import logging
from decimal import Decimal

logger = logging.getLogger(__name__)

from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.decimal_utils import ONE, ZERO, round_to_tick, to_dec
from app.core.exceptions import (BorrowPoolExhaustedError, InsufficientFundsError,
    InsufficientSharesError, InvalidGamePhaseError, OrderValidationError,
    ResourceNotFoundError, StockHaltedError)
from app.db.locks import acquire_stock_matching_lock
from app.models.enums import (CashLedgerType, GameStatus, MarginStatus, OrderIntent,
    OrderPriceType, OrderSide, OrderStatus, ShareLedgerType, TimeInForce)
from app.models.game import Game, GameParticipant
from app.models.market import MarketReferencePrice
from app.models.order import Order, OrderExecution
from app.models.portfolio import PlayerPortfolio, PlayerStockHolding
from app.models.shorting import BorrowingPoolInventory, ShortPosition
from app.models.stock import Stock
from app.modules.accounting.service import (apply_cash_mutation, apply_share_mutation,
    compute_participant_valuation)
from app.modules.matching.schemas import OrderResponse, PlaceOrderRequest
from app.modules.matching.service import serialize_order
from app.modules.pricing.quote import quote_from_reference


# ---------------------------------------------------------------------------
# Emergency restriction: SELL LIMIT submissions.
#
# A kill switch for the SELL LIMIT product itself, enforced by the BACKEND. It
# exists so the venue can stay open -- SELL MARKET, BUY MARKET, BUY LIMIT all keep
# working -- while a SELL LIMIT defect is being investigated. It is a containment
# measure, never a fix: with the limit-integrity guard in place the switch should
# stay off.
#
# What "on" means, precisely:
#   * a new SELL LIMIT submission is refused with a clear, machine-readable code;
#   * a resting SELL LIMIT that was already in the book is NOT filled by the dealer
#     on the tick while the switch is on (it is also not cancelled or deleted --
#     the participant's order stays theirs, it simply cannot print through the
#     restricted path);
#   * SELL MARKET orders are unaffected, subject to their own checks;
#   * the switch is reported to the frontend (see ``sell_limit_gate_state``) and an
#     admin can see it is active.
# ---------------------------------------------------------------------------
SELL_LIMIT_EMERGENCY_ENV = "EMERGENCY_DISABLE_SELL_LIMIT"


def sell_limit_emergency_active() -> bool:
    """True when SELL LIMIT is switched off for this process.

    Read from the environment on every call rather than cached at import, so an
    operator can lift the restriction by restarting with the variable unset and a
    long-running worker cannot keep a stale value.
    """
    import os

    return os.getenv(SELL_LIMIT_EMERGENCY_ENV, "").strip().lower() in {
        "1", "true", "yes", "on",
    }


class SellLimitRestrictedError(OrderValidationError):
    """SELL LIMIT is temporarily disabled by the venue."""

    code = "SELL_LIMIT_TEMPORARILY_DISABLED"


def sell_limit_gate_state() -> dict:
    """What the API/frontend/admin show as the current SELL LIMIT availability."""
    active = sell_limit_emergency_active()
    return {
        "disabled": active,
        "detail": (
            "SELL LIMIT orders are temporarily disabled while an execution issue is "
            "investigated. SELL MARKET orders continue to work."
            if active
            else "SELL LIMIT orders are available."
        ),
        "scope": "SELL_LIMIT",
    }


def assert_sell_limit_allowed(*, price_type: str, side: str) -> None:
    """Refuse a SELL LIMIT submission while the emergency switch is on."""
    if not sell_limit_emergency_active():
        return
    if price_type == OrderPriceType.LIMIT.value and side == OrderSide.SELL.value:
        raise SellLimitRestrictedError(
            "SELL LIMIT orders are temporarily disabled. Use a SELL MARKET order, "
            "or try again shortly."
        )


@dataclass
class SimulatedTradeNotice:
    id: uuid.UUID
    trade_seq: int
    game_participant_id: uuid.UUID
    order_id: uuid.UUID
    price: Decimal
    quantity: int
    notional_value: Decimal
    aggressor_side: str
    executed_at: datetime


def _fill_price(order_side: str, price_type: str, limit: Decimal | None, quote: Decimal) -> Decimal:
    """The price a dealer fill prints at: ALWAYS the executable quote.

    A limit is a BOUND, never a price. The participant trades at the dealer's
    quote, which is the only price that exists; the limit can only decide whether
    the order may trade at all.

    This function used to answer differently -- ``min(quote, limit)`` for a buy and
    ``max(quote, limit)`` for a sell. On an eligible order that was already the same
    thing as the quote (a buy only triggers when ``ask <= limit``, a sell only when
    ``bid >= limit``). On an INELIGIBLE order it was catastrophic: with a bid of
    1,000 and a SELL LIMIT of 1,100, ``max(1000, 1100)`` returned 1,100 -- the limit
    itself, a price no counterparty was offering -- and the order printed there.
    That is a SELL LIMIT filling ~100 above the market, which is exactly how a
    participant can manufacture a price by typing a limit they know is untouchable.
    Because every caller had already checked eligibility, the bad branch was
    unreachable in the happy path and invisible in review; it only needed one caller
    to get the check slightly wrong or out of order.

    It is now impossible to return anything but the quote, and the eligibility and
    limit-integrity rules are enforced independently (``_is_triggered`` and
    ``assert_limit_integrity``), so no caller ordering can turn a limit into a price.
    """
    return quote


#: Execution routes, for diagnostics and for the limit guard's error record.
ROUTE_SUBMISSION = "SUBMISSION_DEALER"
ROUTE_RESTING_TICK = "RESTING_TICK_DEALER"
ROUTE_DEALER_TOPUP = "DEALER_TOPUP"
ROUTE_PARTICIPANT = "PARTICIPANT_BOOK"
ROUTE_PROMISED = "PROMISED"


class LimitPriceViolationError(OrderValidationError):
    """An execution would have printed on the wrong side of the order's limit.

    Fail-closed by design: the guard raises BEFORE any ledger row is written, so a
    violation leaves the order, the cash, the shares and the executions exactly as
    they were. It is never clamped -- a silently corrected price would still be a
    trade the participant did not have on the book.
    """

    code = "LIMIT_PRICE_VIOLATION"


def assert_limit_integrity(
    *,
    order: Order,
    execution_price: Decimal,
    route: str,
    executable_quote: Decimal | None = None,
    promised_price: Decimal | None = None,
    reference_price: Decimal | None = None,
) -> None:
    """THE LAST LINE OF DEFENCE: no LIMIT order may print outside its limit.

    Called immediately before the money moves, on EVERY execution route -- immediate
    dealer fill, resting-order tick, dealer top-up, participant matching and a
    promised-price fill. It re-reads nothing and trusts nothing: it compares the
    price that is about to be booked against the order's own stored limit, in
    ``Decimal``.

        BUY  LIMIT:  execution_price <= limit_price
        SELL LIMIT:  execution_price >= limit_price

    There is deliberately no tolerance. A clock tick, a rounding step or a spread
    can never legitimately push a print through its own limit, so a violation is a
    defect to stop, not to smooth over.
    """
    if order.price_type != OrderPriceType.LIMIT.value:
        return
    limit = to_dec(order.limit_price) if order.limit_price is not None else None
    if limit is None:
        raise LimitPriceViolationError(
            "A LIMIT order reached execution without a limit price.",
            details={"order_id": str(order.id), "route": route},
        )
    price = to_dec(execution_price)
    side_ok = (
        price <= limit if order.side == OrderSide.BUY.value else price >= limit
    )
    if side_ok:
        return
    details = {
        "order_id": str(order.id),
        "game_participant_id": str(order.game_participant_id),
        "symbol": getattr(order, "_symbol", None),
        "side": order.side,
        "intent": order.intent,
        "price_type": order.price_type,
        "limit_price": str(limit),
        "execution_price": str(price),
        "executable_quote": str(executable_quote) if executable_quote is not None else None,
        "promised_price": str(promised_price) if promised_price is not None else None,
        "reference_price": str(reference_price) if reference_price is not None else None,
        "execution_path": route,
    }
    logger.error("LIMIT_PRICE_VIOLATION %s", details)
    from app.modules.observability import trading_events as obs

    try:
        obs.order_rejected(
            game_id=order.game_id,
            symbol=str(details["symbol"] or ""),
            participant_id=order.game_participant_id,
            code="LIMIT_PRICE_VIOLATION",
            reason=(
                f"{order.side} LIMIT at {limit} cannot print at {price} on route {route}"
            ),
            quantity=order.remaining_quantity,
            intent=order.intent,
        )
    except Exception:  # noqa: BLE001 - logging must never mask the refusal
        pass
    raise LimitPriceViolationError(
        (
            f"Execution refused: a {order.side} LIMIT at {limit} cannot print at {price} "
            f"(route {route})."
        ),
        details=details,
    )


def fee_for(game: Game, gross: Decimal) -> Decimal:
    """The exchange transaction fee for one print.

    This is the same rate the player-vs-player path charges
    (``game.transaction_fee_bps``), so a dealer fill and a matched fill of the same
    size at the same price cost the participant the same. Zero-fee games stay
    exactly zero: the default configuration is 0 bps, and this returns ZERO for it
    rather than a rounded-down epsilon.
    """
    rate = to_dec(game.transaction_fee_bps) / Decimal("10000")
    if rate <= ZERO:
        return ZERO
    return to_dec(to_dec(gross) * rate)


def _is_triggered(
    intent: str,
    price_type: str,
    limit: Decimal | None,
    bid: Decimal,
    ask: Decimal,
    *,
    side: str | None = None,
) -> bool:
    """Is this order eligible to trade against the dealer's touch right now?

    A BUY is eligible when the offer is at or below its limit; a SELL when the bid
    is at or above its limit. Market orders have no limit to test.

    The side is resolved from ``side`` when given, otherwise from ``intent``. It is
    resolved the same way the EXECUTION path resolves it -- a trigger tested on one
    side and filled on the other is how a sell gets measured against the wrong
    quote. The only case where ``intent`` alone is not enough is a unified SELL
    whose intent has not been resolved yet (it is empty at that point); callers that
    can be in that state pass ``side`` explicitly.
    """
    if price_type == OrderPriceType.MARKET.value:
        return True
    if limit is None:
        return False
    if side is not None:
        is_buy = side == OrderSide.BUY.value
    else:
        is_buy = intent in (OrderIntent.BUY_LONG.value, OrderIntent.BUY_TO_COVER.value)
    return ask <= limit if is_buy else bid >= limit


async def _accounts(session: AsyncSession, pid: uuid.UUID, sid: uuid.UUID):
    pf = (await session.execute(select(PlayerPortfolio).where(
        PlayerPortfolio.game_participant_id == pid).with_for_update())).scalar_one()
    holding = (await session.execute(select(PlayerStockHolding).where(
        PlayerStockHolding.game_participant_id == pid, PlayerStockHolding.stock_id == sid
    ).with_for_update())).scalar_one()
    short = (await session.execute(select(ShortPosition).where(
        ShortPosition.game_participant_id == pid, ShortPosition.stock_id == sid
    ).with_for_update())).scalar_one()
    return pf, holding, short


async def _pool(session: AsyncSession, gid: uuid.UUID, sid: uuid.UUID):
    return (await session.execute(select(BorrowingPoolInventory).where(
        BorrowingPoolInventory.game_id == gid, BorrowingPoolInventory.stock_id == sid
    ).with_for_update())).scalar_one()


async def _reserve(session: AsyncSession, order: Order, game: Game, stock: Stock,
                   pf: PlayerPortfolio, holding: PlayerStockHolding, short: ShortPosition,
                   pool: BorrowingPoolInventory, reserve_px: Decimal) -> None:
    qty, intent = order.quantity, order.intent
    if intent == OrderIntent.BUY_LONG.value:
        cash = to_dec(reserve_px * qty)
        order.reserved_cash = cash
        await apply_cash_mutation(session, pf, entry_type=CashLedgerType.ORDER_CASH_RESERVE.value,
            reference_type="ORDER", reference_id=order.id, idempotency_key=f"sim:reserve:buy:{order.id}",
            delta_available=-cash, delta_order_reserved=cash, notes="Reserve simulated exchange buy")
    elif intent == OrderIntent.SELL_LONG.value:
        if holding.available_shares < qty:
            raise InsufficientSharesError(f"Insufficient available {stock.symbol} shares.")
        order.reserved_long_shares = qty
        await apply_share_mutation(session, game_id=game.id, game_participant_id=order.game_participant_id,
            stock_id=stock.id, holding=holding, short_pos=short,
            entry_type=ShareLedgerType.SELL_ORDER_RESERVE.value, reference_type="ORDER", reference_id=order.id,
            idempotency_key=f"sim:reserve:sell:{order.id}", delta_long_available=-qty, delta_long_reserved=qty)
    elif intent == OrderIntent.SHORT_SELL.value:
        if not game.allow_simultaneous_long_short and holding.available_shares + holding.reserved_shares > 0:
            raise OrderValidationError("Simultaneous long and short positions are disabled for this game.")
        pending = int((await session.execute(select(func.coalesce(func.sum(Order.reserved_borrow_shares), 0)).where(
            Order.game_participant_id == order.game_participant_id, Order.stock_id == stock.id,
            Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value])
        ))).scalar_one())
        if short.borrowed_shares + pending + qty > stock.short_limit_per_player:
            raise OrderValidationError(f"Short position limit exceeded for {stock.symbol}.")
        if pool.available_pool_shares < qty:
            raise BorrowPoolExhaustedError(f"Simulated borrow inventory exhausted for {stock.symbol}.")
        margin = to_dec(reserve_px * qty * to_dec(game.initial_margin_ratio))
        if pf.available_cash < margin:
            raise InsufficientFundsError("Insufficient available cash for short-sale initial margin.")
        order.reserved_short_margin, order.reserved_borrow_shares = margin, qty
        pool.available_pool_shares -= qty
        pool.reserved_pool_shares += qty
        await apply_cash_mutation(session, pf, entry_type=CashLedgerType.SHORT_MARGIN_RESERVE.value,
            reference_type="ORDER", reference_id=order.id, idempotency_key=f"sim:reserve:short:{order.id}",
            delta_available=-margin, delta_short_margin=margin, notes="Reserve simulated short margin")
    elif intent == OrderIntent.BUY_TO_COVER.value:
        if qty > short.borrowed_shares - short.pending_cover_shares:
            raise OrderValidationError(f"Cover quantity exceeds open {stock.symbol} short shares.")
        short.pending_cover_shares += qty
        order.reserved_cover_shares = qty
        total_collateral = to_dec(short.sale_proceeds_locked + short.margin_collateral_locked)
        cover_collateral = total_collateral if qty == short.borrowed_shares else to_dec(total_collateral * qty / short.borrowed_shares)
        extra = max(ZERO, to_dec(reserve_px * qty - cover_collateral))
        order.reserved_cash = extra
        if extra > ZERO:
            await apply_cash_mutation(session, pf, entry_type=CashLedgerType.ORDER_CASH_RESERVE.value,
                reference_type="ORDER", reference_id=order.id, idempotency_key=f"sim:reserve:cover:{order.id}",
                delta_available=-extra, delta_order_reserved=extra, notes="Reserve short-cover cash")


async def _release(session: AsyncSession, order: Order, game: Game, stock: Stock,
                   pf: PlayerPortfolio, holding: PlayerStockHolding, short: ShortPosition,
                   pool: BorrowingPoolInventory, why: str) -> None:
    if order.reserved_cash > ZERO:
        value = to_dec(order.reserved_cash); order.reserved_cash = ZERO
        await apply_cash_mutation(session, pf, entry_type=CashLedgerType.ORDER_CASH_RELEASE.value,
            reference_type="ORDER", reference_id=order.id, idempotency_key=f"sim:release:cash:{order.id}:{why}",
            delta_available=value, delta_order_reserved=-value, notes=f"Release simulated order cash ({why})")
    if order.reserved_short_margin > ZERO:
        value = to_dec(order.reserved_short_margin); order.reserved_short_margin = ZERO
        await apply_cash_mutation(session, pf, entry_type=CashLedgerType.SHORT_MARGIN_RELEASE.value,
            reference_type="ORDER", reference_id=order.id, idempotency_key=f"sim:release:margin:{order.id}:{why}",
            delta_available=value, delta_short_margin=-value, notes=f"Release short margin ({why})")
    if order.reserved_long_shares > 0:
        qty = order.reserved_long_shares; order.reserved_long_shares = 0
        await apply_share_mutation(session, game_id=game.id, game_participant_id=order.game_participant_id,
            stock_id=stock.id, holding=holding, short_pos=short,
            entry_type=ShareLedgerType.SELL_ORDER_RELEASE.value, reference_type="ORDER", reference_id=order.id,
            idempotency_key=f"sim:release:shares:{order.id}:{why}", delta_long_available=qty, delta_long_reserved=-qty)
    if order.reserved_borrow_shares > 0:
        qty = order.reserved_borrow_shares; order.reserved_borrow_shares = 0
        pool.reserved_pool_shares -= qty; pool.available_pool_shares += qty
    if order.reserved_cover_shares > 0:
        short.pending_cover_shares -= order.reserved_cover_shares; order.reserved_cover_shares = 0


async def _cancel_unfunded_short(session: AsyncSession, order: Order, game: Game, stock: Stock,
                                 pf: PlayerPortfolio, holding: PlayerStockHolding, short: ShortPosition,
                                 pool: BorrowingPoolInventory, price: Decimal, now: datetime) -> bool:
    if order.intent != OrderIntent.SHORT_SELL.value:
        return False
    required = to_dec(price * order.remaining_quantity * to_dec(game.initial_margin_ratio))
    extra = max(ZERO, required - to_dec(order.reserved_short_margin))
    if extra <= pf.available_cash:
        return False
    await _release(session, order, game, stock, pf, holding, short, pool, "margin_at_trigger")
    order.status = OrderStatus.CANCELLED.value
    order.cancel_reason = "INSUFFICIENT_MARGIN_AT_TRIGGER"
    order.updated_at = now
    return True


async def _execute(session: AsyncSession, order: Order, game: Game, stock: Stock,
                   ref: MarketReferencePrice, pf: PlayerPortfolio, holding: PlayerStockHolding,
                   short: ShortPosition, pool: BorrowingPoolInventory,
                   price: Decimal, now: datetime, *,
                   route: str = "UNKNOWN",
                   executable_quote: Decimal | None = None,
                   promised_price: Decimal | None = None) -> SimulatedTradeNotice:
    # ---- THE LIMIT GUARD, before a single financial row is touched ----------
    #
    # This is the one place every dealer execution funnels through, so it is where
    # the invariant is enforced unconditionally. ``assert_limit_integrity`` raises
    # on a violation -- nothing below this line has run yet, so cash, reservations,
    # shares, short inventory, margin collateral, filled quantity, average fill,
    # the trade row and the execution row are all untouched.
    assert_limit_integrity(
        order=order,
        execution_price=price,
        route=route,
        executable_quote=executable_quote,
        promised_price=promised_price,
        reference_price=(
            to_dec(ref.fundamental_ref_price) if ref.fundamental_ref_price is not None else None
        ),
    )
    # One structured record per dealer print, BEFORE the mutation. When a price is
    # ever questioned this line already holds every number needed to answer it,
    # including the quote revision the fill was priced against.
    logger.info(
        "DEALER_FILL_ATTEMPT order_id=%s participant_id=%s symbol=%s side=%s intent=%s "
        "price_type=%s limit=%s tape_ref=%s best_bid=%s best_ask=%s executable_quote=%s "
        "promised=%s exec_price=%s route=%s quote_version=%s quote_ts=%s",
        order.id, order.game_participant_id, stock.symbol, order.side, order.intent,
        order.price_type, order.limit_price, ref.fundamental_ref_price,
        ref.best_bid, ref.best_ask, executable_quote,
        promised_price if promised_price is not None else order.promised_price,
        price, route, getattr(ref, "updated_at", None), getattr(ref, "updated_at", None),
    )
    qty = order.remaining_quantity; gross = to_dec(price * qty); realized = ZERO
    # One ledger entry per fill, not per order: a partial fill followed by another
    # fill must produce two entries, and a retried call for the same fill must
    # produce none. ``fill_seq`` gives each fill a stable identity.
    fill_seq = order.filled_quantity
    fill_tag = f"{order.id}:{fill_seq}"
    fee = fee_for(game, gross)
    if order.intent == OrderIntent.BUY_LONG.value:
        reserved = to_dec(order.reserved_cash); order.reserved_cash = ZERO
        # The reservation was sized as ``qty * price * (1 + fee_rate)`` at submit
        # time, so the fee is paid out of it and the refund is what is left. The
        # fee is never silently dropped: it appears in the ledger note and in the
        # execution record below.
        await apply_cash_mutation(session, pf, entry_type=CashLedgerType.BUY_SETTLEMENT.value,
            reference_type="ORDER", reference_id=order.id, idempotency_key=f"sim:fill:buy:{fill_tag}",
            delta_available=to_dec(reserved-gross-fee), delta_order_reserved=-reserved,
            notes=f"Simulated buy {qty} {stock.symbol} @ {price} (fee {fee})")
        old = holding.available_shares + holding.reserved_shares
        holding.avg_entry_price = price if old == 0 else to_dec((holding.avg_entry_price*old+gross)/(old+qty))
        await apply_share_mutation(session, game_id=game.id, game_participant_id=order.game_participant_id,
            stock_id=stock.id, holding=holding, short_pos=short,
            entry_type=ShareLedgerType.BUY_FILL_CREDIT.value, reference_type="ORDER", reference_id=order.id,
            idempotency_key=f"sim:fill:buy:shares:{fill_tag}", delta_long_available=qty)
    elif order.intent == OrderIntent.SELL_LONG.value:
        order.reserved_long_shares = 0
        # Realised P&L is net of the exit fee, exactly as the matched path computes
        # it ((price - cost) * qty - fee). Cash receives proceeds - fee.
        realized = to_dec(((price-holding.avg_entry_price)*qty) - fee); holding.realized_pnl = to_dec(holding.realized_pnl+realized)
        await apply_cash_mutation(session, pf, entry_type=CashLedgerType.SELL_SETTLEMENT.value,
            reference_type="ORDER", reference_id=order.id, idempotency_key=f"sim:fill:sell:{fill_tag}",
            delta_available=to_dec(gross-fee), realized_pnl_delta=realized,
            notes=f"Simulated sell {qty} {stock.symbol} @ {price} (fee {fee})")
        await apply_share_mutation(session, game_id=game.id, game_participant_id=order.game_participant_id,
            stock_id=stock.id, holding=holding, short_pos=short,
            entry_type=ShareLedgerType.SELL_FILL_DEBIT.value, reference_type="ORDER", reference_id=order.id,
            idempotency_key=f"sim:fill:sell:shares:{fill_tag}", delta_long_reserved=-qty)
    elif order.intent == OrderIntent.SHORT_SELL.value:
        margin_reserved = to_dec(order.reserved_short_margin)
        actual_margin = to_dec(gross*to_dec(game.initial_margin_ratio))
        refund = to_dec(margin_reserved-actual_margin); order.reserved_short_margin = ZERO; order.reserved_borrow_shares = 0
        old_qty = short.borrowed_shares; new_qty = old_qty+qty
        short.weighted_avg_open_price = price if old_qty == 0 else to_dec((short.weighted_avg_open_price*old_qty+gross)/new_qty)
        net_proceeds = to_dec(gross-fee)
        short.sale_proceeds_locked = to_dec(short.sale_proceeds_locked+net_proceeds)
        short.margin_collateral_locked = to_dec(short.margin_collateral_locked+actual_margin)
        await apply_cash_mutation(session, pf, entry_type=CashLedgerType.SHORT_PROCEEDS_LOCK.value,
            reference_type="ORDER", reference_id=order.id, idempotency_key=f"sim:fill:short:{fill_tag}",
            delta_available=refund, delta_short_margin=-refund, delta_short_proceeds=net_proceeds,
            realized_pnl_delta=to_dec(ZERO-fee),
            notes=f"Simulated short sale {qty} {stock.symbol} @ {price} (fee {fee})")
        await apply_share_mutation(session, game_id=game.id, game_participant_id=order.game_participant_id,
            stock_id=stock.id, holding=holding, short_pos=short,
            entry_type=ShareLedgerType.SHORT_BORROW_OPEN.value, reference_type="ORDER", reference_id=order.id,
            idempotency_key=f"sim:fill:short:shares:{fill_tag}", delta_short_borrowed=qty)
        pool.reserved_pool_shares -= qty; pool.borrowed_shares += qty
    else:  # BUY_TO_COVER
        open_qty = short.borrowed_shares
        collat = to_dec(short.sale_proceeds_locked+short.margin_collateral_locked)
        cover_collat = collat if qty == open_qty else to_dec(collat*qty/open_qty)
        proceeds = to_dec(short.sale_proceeds_locked if qty == open_qty else short.sale_proceeds_locked*qty/open_qty)
        margin = to_dec(cover_collat-proceeds); reserve = to_dec(order.reserved_cash); order.reserved_cash = ZERO
        short.sale_proceeds_locked = to_dec(short.sale_proceeds_locked-proceeds)
        short.margin_collateral_locked = to_dec(short.margin_collateral_locked-margin)
        short.pending_cover_shares = max(0, short.pending_cover_shares-qty); order.reserved_cover_shares = 0
        realized = to_dec(((short.weighted_avg_open_price-price)*qty) - fee)
        short.realized_pnl = to_dec(short.realized_pnl+realized)
        await apply_cash_mutation(session, pf, entry_type=CashLedgerType.SHORT_COVER_SETTLEMENT.value,
            reference_type="ORDER", reference_id=order.id, idempotency_key=f"sim:fill:cover:{fill_tag}",
            delta_available=to_dec(cover_collat+reserve-gross-fee), delta_order_reserved=-reserve,
            delta_short_margin=-margin, delta_short_proceeds=-proceeds, realized_pnl_delta=realized,
            notes=f"Simulated short cover {qty} {stock.symbol} @ {price} (fee {fee})")
        await apply_share_mutation(session, game_id=game.id, game_participant_id=order.game_participant_id,
            stock_id=stock.id, holding=holding, short_pos=short,
            entry_type=ShareLedgerType.SHORT_COVER_RETURN.value, reference_type="ORDER", reference_id=order.id,
            idempotency_key=f"sim:fill:cover:shares:{fill_tag}", delta_short_borrowed=-qty)
        pool.borrowed_shares -= qty; pool.available_pool_shares += qty
        if short.borrowed_shares == 0:
            short.weighted_avg_open_price = ZERO; short.margin_status = MarginStatus.HEALTHY.value
            short.margin_call_triggered_at = None
    from app.modules.matching.status_machine import assert_legal_transition

    # Keep ``filled + remaining == quantity`` exactly. The dealer fills the whole
    # remaining quantity in one print (its documented fill policy), so the
    # remainder is zero -- but it is computed, never assumed, because a partial
    # print would otherwise silently break the table's check constraint.
    prev_filled = order.filled_quantity
    prev_avg = order.avg_fill_price or ZERO
    order.filled_quantity = prev_filled + qty
    order.remaining_quantity = order.quantity - order.filled_quantity
    next_status = (
        OrderStatus.FILLED.value
        if order.remaining_quantity == 0
        else OrderStatus.PARTIALLY_FILLED.value
    )
    assert_legal_transition(order.status, next_status, order_id=order.id)
    order.status = next_status
    order.avg_fill_price = to_dec(
        ((prev_avg * Decimal(prev_filled)) + gross) / Decimal(order.filled_quantity)
    )
    order.updated_at = now
    ref.last_traded_price = price; ref.has_trades = True
    from app.modules.observability import trading_events as obs

    obs.execution(
        game_id=game.id, symbol=stock.symbol,
        participant_id=order.game_participant_id, order_id=order.id,
        trade_id=None, side=order.side, price=price, quantity=qty, gross=gross,
        fee=fee, executed_at=now, filled_quantity=order.filled_quantity,
        remaining_quantity=order.remaining_quantity,
        counterparty_code="SIMULATED-LIQUIDITY",
    )
    obs.position_changed(
        game_id=game.id, symbol=stock.symbol,
        participant_id=order.game_participant_id,
        position_side="LONG" if order.intent in (
            OrderIntent.BUY_LONG.value, OrderIntent.SELL_LONG.value
        ) else "SHORT",
        before_quantity=0, after_quantity=qty, reason=f"{order.intent}_FILL",
        price=price, realized_pnl=realized,
    )
    ex = OrderExecution(game_id=game.id, stock_id=stock.id, game_participant_id=order.game_participant_id,
        order_id=order.id, trade_id=None, execution_kind="SIMULATED_LIQUIDITY_TRADE", intent=order.intent,
        side=order.side, price=price, quantity=qty, gross_amount=gross, fee_amount=fee,
        realized_pnl_delta=realized, counterparty_code="SIMULATED-LIQUIDITY", executed_at=now)
    session.add(ex); await session.flush()
    from app.modules.pricing.service import recompute_stock_market_metrics
    await recompute_stock_market_metrics(session, game=game, stock=stock, ref_row=ref, now=now,
        latest_trade_price=price, latest_trade_qty=qty)
    return SimulatedTradeNotice(ex.id, order.sequence_num, order.game_participant_id, order.id,
                                price, qty, gross, order.side, now)


def _promised_price_or_touch(
    order: Order, ref: MarketReferencePrice, touch: Decimal, stock: Stock
) -> Decimal:
    """Print at the price this order was promised, when the promise still holds.

    A closing order is submitted on the strength of a number the participant was
    shown and confirmed. Honouring that number is what makes the receipt reconcile
    with the dialog; the only condition is that the quote has not moved since,
    verified by re-hashing the live row *inside* the matching lock that was taken
    before this call.

    If the quote did move, the promise is void by definition: the print takes the
    current touch (never a stale one) and the caller reports the new price as the
    actual fill. Nothing here invents a price, and nothing silently executes at a
    price the participant never saw.

    A PROMISE MAY NOT OVERRIDE A LIMIT BOUND. The promise exists only to stop the
    quote being re-framed under a closing MARKET order; it was never a licence to
    print outside a participant's own limit. A promise on a LIMIT order returns
    the touch (the limit bound still governs, via the caller and the guard), and a
    promised price that would violate the limit is refused outright at the guard
    rather than clamped to it.
    """
    promised = to_dec(order.promised_price) if order.promised_price is not None else None
    if promised is None or promised <= ZERO:
        return touch
    if order.price_type == OrderPriceType.LIMIT.value and order.limit_price is not None:
        # A LIMIT order's price is the quote, bounded by its limit -- a promise adds
        # nothing and could only move the print off the executable price.
        return touch
    fingerprint = order.promised_quote_fingerprint
    if fingerprint is not None:
        live = quote_from_reference(
            game_id=order.game_id,
            stock_id=order.stock_id,
            ref_row=ref,
            tick_size=to_dec(stock.tick_size) if getattr(stock, "tick_size", None) else Decimal("0.05"),
        )
        if live.fingerprint != fingerprint:
            logger.warning(
                "promised quote for order %s moved (%s -> %s); printing the live touch %s "
                "instead of the promised %s",
                order.id, fingerprint, live.fingerprint, touch, promised,
            )
            return touch
    return promised


def executable_edges(
    ref: MarketReferencePrice,
) -> tuple[Decimal | None, Decimal | None]:
    """``(best_bid, best_ask)`` — the prices a resting order can actually trade against.

    The published quote is the simulated dealer's, and it is the exchange's firm,
    executable liquidity in this simulation. That is the whole of it, deliberately:

    *A participant's resting order is NOT an executable edge for the tick.* The tick is
    not an aggressor with a counterparty to hand the other side to. If it treated
    another participant's price as executable, then a crossed participant book would be
    "resolvable" — and the only counterparty available to it is the dealer, so BOTH
    sides would print against the dealer at prices no quote ever published. That is
    invented liquidity (see ``tests/test_crossed_book_no_invented_liquidity.py``).

    Player-vs-player trading happens at submission, where the aggressor walks the real
    opposite book in price-time priority. The tick only ever completes an order against
    the dealer's published quote.

    A quote that is missing on a side is returned as ``None`` for that side: there is
    nothing to trade against *now*, which is not a fill.
    """
    # Deliberately no ``session`` and no order-book query: the signature says what the
    # rule is. Reading the book here is exactly the mistake this function exists to
    # prevent, so it is not possible to make it.
    best_bid = to_dec(ref.best_bid) if ref.best_bid is not None else None
    best_ask = to_dec(ref.best_ask) if ref.best_ask is not None else None
    return best_bid, best_ask


#: How far the DEALER's side of the quote may sit from the tape reference before it
#: is treated as stale and refused as an execution counterparty.
#:
#: This is not a market-data tolerance; it is a sanity bound on the dealer's own
#: quote, and it is deliberately the same number the close-liquidity policy already
#: publishes (``liquidity.STALE_QUOTE_TOLERANCE_PCT``): the dealer quotes off the
#: tape at a spread of tens of basis points, so anything past 5 % is a quote
#: defect, never a market move. A participant's own resting order is NOT subject to
#: this rule -- a real counterparty is executable liquidity at its own price.
DEALER_QUOTE_MAX_DEVIATION_PCT = Decimal("5.0")


def dealer_quote_is_executable(
    *,
    ref: MarketReferencePrice,
    stock: Stock,
    side: str,
    now: datetime,
) -> tuple[Decimal | None, str]:
    """``(executable_price, reason)`` for a DEALER execution on ``side``.

    A SELL meets the dealer's BID; a BUY meets the dealer's ASK. Never the other
    side -- using the wrong side is how a sell gets the offer's price.

    The returned price is ``None`` (with a reason) when the dealer cannot be
    traded against right now:

      * that side of the quote is missing or not positive -> ``NO_QUOTE``;
      * the quote is crossed beyond one tick -> ``CROSSED_QUOTE``;
      * that side sits further than ``DEALER_QUOTE_MAX_DEVIATION_PCT`` from the
        tape reference -> ``STALE_QUOTE``.

    A refusal leaves the order resting; it is never a reason to substitute another
    price (the mark, the reference, or the participant's limit).
    """
    bid_raw = to_dec(ref.best_bid) if ref.best_bid is not None else None
    ask_raw = to_dec(ref.best_ask) if ref.best_ask is not None else None
    tick = to_dec(stock.tick_size) if getattr(stock, "tick_size", None) else Decimal("0.05")
    quote = bid_raw if side == OrderSide.SELL.value else ask_raw
    other = ask_raw if side == OrderSide.SELL.value else bid_raw
    if quote is None or quote <= ZERO:
        return None, "NO_QUOTE"
    if bid_raw is not None and ask_raw is not None and bid_raw - ask_raw > tick:
        return None, "CROSSED_QUOTE"
    reference = (
        to_dec(ref.fundamental_ref_price)
        if getattr(ref, "fundamental_ref_price", None) is not None
        else None
    )
    if reference is not None and reference > ZERO:
        deviation_pct = abs(quote - reference) / reference * Decimal("100")
        if deviation_pct > DEALER_QUOTE_MAX_DEVIATION_PCT:
            return None, "STALE_QUOTE"
    return quote, "OK"


async def try_dealer_fill(
    session: AsyncSession,
    *,
    game: Game,
    stock: Stock,
    ref: MarketReferencePrice,
    order: Order,
    submitter_pf: PlayerPortfolio,
    submitter_holding: PlayerStockHolding,
    submitter_short: ShortPosition,
    pool: BorrowingPoolInventory,
    now: datetime,
) -> SimulatedTradeNotice | None:
    """Fill an order's remainder against the simulated dealer.

    Used by the player-vs-player path when the instrument is backed by a CSV
    dataset: the dealer that publishes the quote is also the counterparty, exactly
    as in a scenario game. That is what makes a dataset-mapped session tradable
    without inventing a synthetic market -- and it deliberately reuses `_execute`,
    so the cash ledger, share ledger, borrow pool and margin collateral are
    updated by the ONE existing accounting path, not a parallel one.

    Returns the notice when a print happened, ``None`` when the order was not
    executable (no quote, price outside its limit, or nothing left to fill).
    """
    if order.remaining_quantity <= 0:
        return None
    if ref.best_bid is None or ref.best_ask is None:
        # The quote is refreshed from the tape immediately before this call, so a
        # missing quote at this point is a real condition worth reporting (it is
        # what a halted or unmapped instrument looks like), not routine chatter.
        logger.warning(
            "dealer fill declined for %s: no quote (bid=%s ask=%s)",
            stock.symbol, ref.best_bid, ref.best_ask,
        )
        return None
    side = order.side
    # THE DEALER'S EXECUTABLE SIDE. A SELL meets the bid, a BUY meets the ask, and
    # that side has to be a live quote -- not missing, not crossed, not stale.
    quote, why = dealer_quote_is_executable(ref=ref, stock=stock, side=side, now=now)
    if quote is None:
        logger.warning(
            "dealer fill declined for %s order %s: %s (bid=%s ask=%s ref=%s)",
            stock.symbol, order.id, why, ref.best_bid, ref.best_ask,
            ref.fundamental_ref_price,
        )
        return None
    limit = to_dec(order.limit_price) if order.limit_price is not None else None
    if order.price_type == OrderPriceType.LIMIT.value:
        if limit is None:
            return None
        # The limit bound, checked on the side that will actually trade.
        if side == OrderSide.BUY.value and quote > limit:
            return None
        if side == OrderSide.SELL.value and quote < limit:
            return None
    price = _fill_price(side, order.price_type, limit, quote)
    promised = to_dec(order.promised_price) if order.promised_price is not None else None
    price = _promised_price_or_touch(order, ref, price, stock)
    return await _execute(
        session, order, game, stock, ref, submitter_pf,
        submitter_holding, submitter_short, pool, price, now,
        route=ROUTE_DEALER_TOPUP,
        executable_quote=quote,
        promised_price=promised,
    )


async def place_scenario_order(session: AsyncSession, *, game_id: uuid.UUID,
        game_participant_id: uuid.UUID, req: PlaceOrderRequest, idempotency_key: str | None = None,
        is_forced_liquidation: bool = False) -> tuple[OrderResponse, list[SimulatedTradeNotice], set[uuid.UUID]]:
    client_id = (idempotency_key or req.client_order_id or str(uuid.uuid4())).strip()
    existing = (await session.execute(select(Order).where(Order.game_participant_id == game_participant_id,
        Order.client_order_id == client_id))).scalar_one_or_none()
    if existing:
        stock = (await session.execute(select(Stock).where(Stock.id == existing.stock_id))).scalar_one()
        return serialize_order(existing, stock.symbol), [], set()
    if not isinstance(req.quantity, int) or req.quantity <= 0:
        raise OrderValidationError("Order quantity must be a positive whole number.")
    # A unified SELL arrives without an intent; it is resolved against the locked
    # position below, exactly as in the legacy CDA path.
    intent = (req.intent or "").strip().upper()
    deferred_sell = req.is_sell_action
    if not intent and not deferred_sell:
        action = req.resolved_action()
        if action == "BUY":
            intent = OrderIntent.BUY_LONG.value
        else:
            raise OrderValidationError("An order needs action='BUY' or action='SELL'.")
    price_type = req.price_type.upper()
    if price_type not in {v.value for v in OrderPriceType}:
        raise OrderValidationError("Unsupported price type.")
    if not deferred_sell and intent not in {v.value for v in OrderIntent}:
        raise OrderValidationError("Unsupported order intent.")
    side = (
        OrderSide.SELL.value
        if deferred_sell or intent in (OrderIntent.SELL_LONG.value, OrderIntent.SHORT_SELL.value)
        else OrderSide.BUY.value
    )
    tif = TimeInForce.IOC.value if price_type == OrderPriceType.MARKET.value else req.time_in_force.upper()
    if tif not in {v.value for v in TimeInForce}:
        raise OrderValidationError("Unsupported time-in-force.")
    # Emergency restriction. Refused here, before the game row or any account is
    # touched, so a refused submission has no side effects at all.
    assert_sell_limit_allowed(price_type=price_type, side=side)
    game = (await session.execute(select(Game).where(Game.id == game_id).with_for_update())).scalar_one_or_none()
    if game is None: raise ResourceNotFoundError("Game not found.")
    if game.status == GameStatus.SHORT_SETTLEMENT.value:
        if deferred_sell:
            pass  # resolved below; the closing check runs once the intent is known
        elif intent not in (OrderIntent.SELL_LONG.value, OrderIntent.BUY_TO_COVER.value):
            raise InvalidGamePhaseError("Settlement phase only permits closing positions.")
    elif game.status != GameStatus.MAIN_TRADING.value:
        raise InvalidGamePhaseError(f"Trading is not permitted in {game.status}.")
    seat = (await session.execute(select(GameParticipant).where(GameParticipant.id == game_participant_id,
        GameParticipant.game_id == game_id, GameParticipant.allocation_initialized.is_(True),
        GameParticipant.is_disqualified.is_(False)))).scalar_one_or_none()
    if seat is None: raise OrderValidationError("No active initialized participant seat.")
    stock = (await session.execute(select(Stock).where(Stock.game_id == game_id,
        Stock.symbol == req.symbol.strip().upper()))).scalar_one_or_none()
    if stock is None: raise ResourceNotFoundError("Stock not found.")
    await acquire_stock_matching_lock(session, game_id, stock.id)
    stock = (await session.execute(select(Stock).where(Stock.id == stock.id).with_for_update())).scalar_one()
    if not stock.trading_enabled: raise StockHaltedError(f"Trading in {stock.symbol} is halted.")
    # Serialise order submission per instrument so two simultaneous fills can never
    # both consume the same one-second quote snapshot, and re-read the quote while
    # holding the lock. This cannot deadlock with candle writes: the market-data
    # worker is the only candle writer and it takes no order lock.
    await session.execute(
        text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
        {"key": f"order:{game_id}:{stock.id}"},
    )
    ref = (await session.execute(select(MarketReferencePrice).where(MarketReferencePrice.game_id == game_id,
        MarketReferencePrice.stock_id == stock.id).with_for_update())).scalar_one()
    if ref.best_bid is None or ref.best_ask is None: raise OrderValidationError("Scenario quotes are unavailable.")
    # The quote a player can trade against is derived from the price currently on
    # the tape (the official mark the worker publishes every second), not from a
    # cached snapshot, so the order book, the price strip and any fill agree. This
    # keeps the stored order-book fields consistent with the candle clock.
    from app.modules.market_data.playback import market_elapsed_seconds, playback_stock
    from app.modules.pricing.service import recompute_stock_market_metrics

    order_now = datetime.now(timezone.utc)
    tape = await playback_stock(
        session, game=game, stock=stock,
        elapsed_sec=market_elapsed_seconds(game, now=order_now),
        now=order_now, reference_row=ref, persist=False,
    )
    ref.official_mtm_price = tape.market_price
    await recompute_stock_market_metrics(
        session, game=game, stock=stock, ref_row=ref, now=order_now,
        quote_anchor=tape.market_price,
    )
    if ref.best_bid is None or ref.best_ask is None: raise OrderValidationError("Scenario quotes are unavailable.")
    bid, ask = to_dec(ref.best_bid), to_dec(ref.best_ask)
    limit = to_dec(req.limit_price) if req.limit_price is not None else None
    if price_type == OrderPriceType.LIMIT.value:
        if limit is None or limit <= ZERO or limit % to_dec(stock.tick_size) != ZERO:
            raise OrderValidationError("A positive tick-aligned limit_price is required.")
    quote = ask if side == OrderSide.BUY.value else bid
    pct = to_dec(game.market_order_collar_pct)
    collar = round_to_tick(quote*(ONE+pct if side == OrderSide.BUY.value else ONE-pct), stock.tick_size)
    # Is this order eligible to trade against the dealer's touch right now? The
    # side that will trade is ``quote`` (ask for a buy, bid for a sell), and the
    # limit bound is checked on THAT side -- see ``_is_triggered``.
    triggered = _is_triggered(intent, price_type, limit, bid, ask, side=side)
    if triggered and limit is not None:
        if side == OrderSide.BUY.value and quote > limit: triggered = False
        if side == OrderSide.SELL.value and quote < limit: triggered = False
    # The price an eligible order prints at is the touch, NEVER the limit. This is
    # computed unconditionally so the value is well defined for the reservation
    # below, but it is only ever booked when ``triggered`` is true -- and even then
    # ``assert_limit_integrity`` re-checks it immediately before the ledger moves.
    execution_price = _fill_price(side, price_type, limit, quote)
    now = datetime.now(timezone.utc); seq = stock.next_order_seq; stock.next_order_seq += 1
    order = Order(game_id=game_id, game_participant_id=game_participant_id, stock_id=stock.id,
        client_order_id=client_id, sequence_num=seq, intent=intent, side=side, price_type=price_type,
        time_in_force=tif, limit_price=limit, collar_price=collar if price_type == OrderPriceType.MARKET.value else None,
        quantity=req.quantity, filled_quantity=0, remaining_quantity=req.quantity,
        status=OrderStatus.OPEN.value, is_forced_liquidation=is_forced_liquidation,
        expires_at=now+timedelta(seconds=req.expires_in_sec) if req.expires_in_sec else None)
    session.add(order); await session.flush()
    # Same event vocabulary as the legacy CDA path, so an operator reads one log
    # whichever kind of game is running.
    from app.modules.observability import trading_events as obs

    obs.order_submitted(
        game_id=game_id, symbol=stock.symbol, participant_id=game_participant_id,
        order_id=order.id, side=side, intent=intent, quantity=order.quantity,
        price=limit if limit is not None else collar,
    )
    pf, holding, short = await _accounts(session, game_participant_id, stock.id)
    pool = await _pool(session, game_id, stock.id)
    if deferred_sell:
        # Authoritative resolution against the locked position.
        from app.modules.matching.service import resolve_sell_intent

        resolved, reason, long_available = await resolve_sell_intent(
            session,
            game=game,
            game_participant_id=game_participant_id,
            stock=stock,
            quantity=req.quantity,
        )
        if game.status == GameStatus.SHORT_SETTLEMENT.value and resolved not in (
            OrderIntent.SELL_LONG.value,
            OrderIntent.BUY_TO_COVER.value,
        ):
            raise InvalidGamePhaseError("Settlement phase only permits closing positions.")
        intent = resolved
        order.intent = resolved
        order.sell_resolution = reason
        order.long_available_at_submit = long_available
    await _reserve(session, order, game, stock, pf, holding, short, pool, limit or collar)
    notices: list[SimulatedTradeNotice] = []
    if triggered:
        if await _cancel_unfunded_short(session, order, game, stock, pf, holding, short, pool, execution_price, now):
            pass
        else:
            notices.append(await _execute(
                session, order, game, stock, ref, pf, holding, short, pool,
                execution_price, now,
                route=ROUTE_SUBMISSION,
                executable_quote=quote,
                promised_price=to_dec(order.promised_price) if order.promised_price is not None else None,
            ))
    elif tif == TimeInForce.IOC.value:
        await _release(session, order, game, stock, pf, holding, short, pool, "ioc_unfilled")
        order.status = OrderStatus.CANCELLED.value; order.cancel_reason = "LIMIT_NOT_MARKETABLE"; order.updated_at = now
    else:
        order.status = OrderStatus.OPEN.value
        obs.order_resting(
            game_id=game_id, symbol=stock.symbol,
            participant_id=game_participant_id, order_id=order.id, side=side,
            quantity=order.quantity, remaining=order.remaining_quantity,
            limit_price=order.limit_price,
        )
    await session.flush()
    value = await compute_participant_valuation(session, game_id=game_id,
        game_participant_id=game_participant_id, initial_net_worth=game.initial_net_worth)
    if value.net_worth != pf.last_net_worth:
        pf.last_net_worth = value.net_worth; pf.net_worth_achieved_at = now
    return serialize_order(order, stock.symbol), notices, {game_participant_id}


async def process_scenario_open_orders(session: AsyncSession, *, game: Game, stock: Stock,
                                       now: datetime) -> list[SimulatedTradeNotice]:
    """Re-evaluate every resting order on this instrument against the current quote.

    This is the exchange's per-tick matching pass, and the ONLY thing that can fill
    an order which did not trade at submission. It runs against the committed book,
    inside the per-instrument advisory lock the runtime worker takes before it
    touches this game (see ``BackgroundEngineLoops._tick_game``), so it cannot
    interleave with a submission or a cancel for the same instrument.

    For each live order, in ``sequence_num`` order -- price-time priority, so an
    earlier order prints first when two become eligible on the same tick:

    1. **Expiry.** A time in force that has run out is retired and its reservations
       released. Before this check existed an order could neither be filled nor
       expire, so a GTD order rested for ever and its cash stayed frozen.

    2. **Eligibility against a real executable price.** A BUY needs an ask at or
       below its limit; a SELL needs a bid at or above its limit. The executable
       price is the tightest available: the dealer's published touch, or a better
       price another participant is resting. An ineligible order
       is left exactly as it is -- no fill, no state change.

    3. **Execution at the touch, never at the limit.** A limit is a bound, not a
       price. When the market has gapped through it the participant keeps the
       improvement; the dealer does not print at the limit and retain the
       difference.

    Historical replay remains the only thing that moves the tape: this function
    reads the quote and never writes one. No participant is invented and no tick is
    treated as a counterparty -- the counterparty is the dealer whose firm quote
    this is, or a participant whose order is already in this book.
    """
    ref = (await session.execute(select(MarketReferencePrice).where(MarketReferencePrice.game_id == game.id,
        MarketReferencePrice.stock_id == stock.id).with_for_update())).scalar_one()
    bid, ask = executable_edges(ref)
    if bid is None and ask is None:
        return []
    orders = (await session.execute(select(Order).where(Order.game_id == game.id, Order.stock_id == stock.id,
        Order.status.in_([OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value])
    ).order_by(Order.sequence_num).with_for_update())).scalars().all()
    if not orders:
        return []

    # ---- the accounts this pass needs, in four statements instead of four per order
    #
    # This loop used to call ``_accounts`` and ``_pool`` INSIDE itself: three
    # ``FOR UPDATE`` reads for the order's participant, plus one more for the borrow
    # pool, repeated for every resting order, every tick, on every instrument. With
    # one resting order per participant that is five statements per order on the
    # authoritative path -- and the per-tick statement count is what a tick's
    # latency is made of (each is a full round trip, and adjacent ones pay a
    # sequential fsync). Batched, the cost is four statements for the whole
    # instrument no matter how many orders rest on it.
    #
    # The locks are the same locks, taken in the same order, so the canonical lock
    # order and the transaction's isolation are untouched: the participant rows are
    # read in participant-id order and the pool once, all under the per-instrument
    # advisory lock the caller already holds. Nothing here can see a row the
    # per-order reads would not have seen, because a submission for this instrument
    # cannot be in flight while that advisory lock is held.
    participant_ids = list({order.game_participant_id for order in orders})
    portfolios = {
        row.game_participant_id: row
        for row in (
            await session.execute(
                select(PlayerPortfolio)
                .where(PlayerPortfolio.game_participant_id.in_(participant_ids))
                .order_by(PlayerPortfolio.game_participant_id)
                .with_for_update()
            )
        ).scalars().all()
    }
    holdings = {
        row.game_participant_id: row
        for row in (
            await session.execute(
                select(PlayerStockHolding)
                .where(
                    PlayerStockHolding.game_participant_id.in_(participant_ids),
                    PlayerStockHolding.stock_id == stock.id,
                )
                .order_by(PlayerStockHolding.game_participant_id)
                .with_for_update()
            )
        ).scalars().all()
    }
    shorts_by_participant = {
        row.game_participant_id: row
        for row in (
            await session.execute(
                select(ShortPosition)
                .where(
                    ShortPosition.game_participant_id.in_(participant_ids),
                    ShortPosition.stock_id == stock.id,
                )
                .order_by(ShortPosition.game_participant_id)
                .with_for_update()
            )
        ).scalars().all()
    }
    pool = await _pool(session, game.id, stock.id)

    out: list[SimulatedTradeNotice] = []
    for order in orders:
        # Every participant that can hold a resting order on this instrument has a
        # portfolio, holding and short row (they are created when the seat is
        # initialised). ``_accounts`` used ``scalar_one`` and raised if that were
        # ever untrue; keep the same guarantee so a missing row is still a loud
        # failure rather than a silent skip.
        pf = portfolios[order.game_participant_id]
        holding = holdings[order.game_participant_id]
        short = shorts_by_participant[order.game_participant_id]
        if order.expires_at is not None and order.expires_at <= now:
            await _release(session, order, game, stock, pf, holding, short, pool, "expired")
            previous_status = order.status
            order.status = OrderStatus.EXPIRED.value
            order.cancel_reason = "ORDER_EXPIRED"
            order.updated_at = now
            from app.modules.observability import trading_events as obs

            obs.order_status_changed(
                game_id=game.id, symbol=stock.symbol, order_id=order.id,
                previous=previous_status, status=order.status, reason="ORDER_EXPIRED",
            )
            continue
        if order.remaining_quantity <= 0:
            continue
        # EMERGENCY GATE: while SELL LIMIT is restricted, a resting SELL LIMIT does
        # not fill through the affected dealer path. It is left exactly as it is --
        # not cancelled, not erased -- and resumes when the restriction is lifted.
        if (
            sell_limit_emergency_active()
            and order.side == OrderSide.SELL.value
            and order.price_type == OrderPriceType.LIMIT.value
        ):
            continue
        # THE DEALER'S EXECUTABLE QUOTE FOR THIS ORDER'S SIDE, validated. A SELL
        # meets the bid, a BUY meets the ask; that side must exist, must not be
        # crossed and must not sit further from the tape reference than the dealer
        # quote policy allows. A quote that fails any of those is not an executable
        # price -- the order stays resting rather than printing against a quote that
        # is not live. (Participant orders are not subject to this rule: they are
        # real resting liquidity at their own price.)
        executable, why = dealer_quote_is_executable(
            ref=ref, stock=stock, side=order.side, now=now
        )
        if executable is None:
            if order.limit_price is not None:
                logger.info(
                    "resting order %s left unfilled on %s: dealer quote %s",
                    order.id, stock.symbol, why,
                )
            continue
        # The rule itself lives in ONE place, shared with the submission path: a BUY
        # needs ask <= limit, a SELL needs bid >= limit. A quote missing on a side is
        # passed through as that side's own executable price, which can only make the
        # test stricter, never looser.
        if not _is_triggered(
            order.intent,
            order.price_type,
            order.limit_price,
            bid if bid is not None else executable,
            executable,
            side=order.side,
        ):
            continue
        price = _fill_price(order.side, order.price_type, order.limit_price, executable)
        if await _cancel_unfunded_short(session, order, game, stock, pf, holding, short, pool, price, now):
            continue
        out.append(await _execute(
            session, order, game, stock, ref, pf, holding, short, pool, price, now,
            route=ROUTE_RESTING_TICK,
            executable_quote=executable,
        ))
    await session.flush()
    return out
