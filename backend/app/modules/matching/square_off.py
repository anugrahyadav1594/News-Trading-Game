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
* **Replay-priced close.** Both long and short market executions use the captured
  forming candle close; the dealer quote is an independent validity gate.
* **Idempotent.** Concurrent/duplicate submissions (double click, retried request,
  two tabs) collapse onto the same ``client_order_id`` — chosen from the position
  and its full quantity — so the second request returns the first one's result
  instead of closing the position twice.
* **Failure never leaves a half-closed position.** All mutations run inside the
  caller's transaction; any error rolls the whole thing back and the position is
  untouched. An incomplete order is rejected within a nested transaction, so
  its settlement writes are rolled back.
"""

from __future__ import annotations

import uuid
import logging
from time import perf_counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.decimal_utils import ZERO, to_dec
from app.core.exceptions import (
    OrderValidationError,
    PositionSharesReservedError,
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
from app.modules.pricing.quote import quote_from_reference
from app.modules.matching.liquidity import (
    CloseLiquidityDecision,
    decide_close_liquidity,
)
from app.models.market import MarketReferencePrice
from app.models.order import Order, OrderExecution
from app.models.portfolio import PlayerPortfolio, PlayerStockHolding
from app.models.shorting import ShortPosition
from app.models.stock import Stock
from app.modules.accounting.service import compute_participant_valuation
from app.modules.matching.schemas import OrderResponse, PlaceOrderRequest
from app.modules.matching.service import place_order, serialize_order

logger = logging.getLogger(__name__)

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
    #: Which book this receipt closed. ``LONG`` and ``SHORT`` are independent
    #: positions, so the identity is (symbol, side) -- never a netted quantity.
    position_id: str | None = None
    position_side: str | None = None
    long_position_quantity_after: int = 0
    short_position_quantity_after: int = 0
    #: The close-liquidity policy that governed this execution. Reported so the
    #: receipt states WHY the fill was (or was not) complete.
    liquidity: CloseLiquidityDecision | None = None
    idempotent_replay: bool = False
    #: The executable price the confirmation dialog quoted, and the quote snapshot
    #: it came from. ``average_price`` is what actually printed. When the two differ
    #: the quote moved between confirmation and execution, and ``warnings`` says so.
    quoted_price: Decimal | None = None
    quoted_quote_fingerprint: str | None = None
    quote: dict = field(default_factory=dict)
    estimated_exit_fee: Decimal | None = None
    warnings: list[str] = field(default_factory=list)
    portfolio: dict = field(default_factory=dict)
    trades: list = field(default_factory=list)
    replay_price: Decimal | None = None
    replay_sequence_no: int | None = None
    replay_captured_at: datetime | None = None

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
            # The side that was closed and the state of *both* books afterwards.
            # ``fully_closed`` refers to the closed side only: the opposite side
            # is a separate position and is deliberately left alone.
            "position_id": self.position_id,
            "position_side": self.position_side or self.side,
            "long_position_quantity_after": self.long_position_quantity_after,
            "short_position_quantity_after": self.short_position_quantity_after,
            "liquidity": self.liquidity.as_payload() if self.liquidity is not None else None,
            # promise vs print: ``quoted_price`` was shown to the participant,
            # ``average_price`` is what the exchange actually filled at.
            "quoted_price": str(self.quoted_price) if self.quoted_price is not None else None,
            "quoted_quote_fingerprint": self.quoted_quote_fingerprint,
            "quote": dict(self.quote) if self.quote else None,
            "price_promised_honoured": (
                self.quoted_price is not None
                and self.average_price is not None
                and to_dec(self.quoted_price) == to_dec(self.average_price)
            ),
            "estimated_exit_fee": (
                str(self.estimated_exit_fee) if self.estimated_exit_fee is not None else None
            ),
            "realized_pnl_net_of_fees": str(self.realized_pnl),
            "fully_closed": self.net_position_quantity == 0,
            "idempotent_replay": self.idempotent_replay,
            "warnings": list(self.warnings),
            "order_id": str(order.id),
            "client_order_id": order.client_order_id,
            "sequence_num": order.sequence_num,
            "executed_at": order.updated_at.isoformat(),
            "replay_price": str(self.replay_price) if self.replay_price is not None else None,
            "replay_sequence_no": self.replay_sequence_no,
            "replay_captured_at": self.replay_captured_at.isoformat() if self.replay_captured_at else None,
            "portfolio": self.portfolio,
        }


def position_id_for(game_id: uuid.UUID, stock_id: uuid.UUID, side: str) -> str:
    """Stable identity of one side of one instrument's position.

    A long and a short in the same stock are two independent books, so the only
    safe key is ``(game, stock, side)``. This is what the client sends back when
    it asks to close a position: a symbol alone cannot say which book to close,
    and guessing from a net quantity is exactly the bug this replaces.
    """
    return f"{game_id.hex[:8]}:{stock_id.hex[:8]}:{(side or '').upper()}"


def _position_side_hint(
    position_side: str | None, expected_side: str | None, position_id: str | None
) -> str | None:
    """The side a request names, from the explicit field or the position id."""
    wanted = (position_side or expected_side or "").strip().upper() or None
    if wanted in ("LONG", "SHORT"):
        return wanted
    if position_id:
        tail = position_id.strip().upper().rsplit(":", 1)[-1]
        if tail in ("LONG", "SHORT"):
            return tail
    return None


def _position_quantities(holding, short_pos) -> tuple[int, int]:
    long_qty = (
        int(holding.available_shares) + int(holding.reserved_shares)
        if holding is not None
        else 0
    )
    short_qty = int(short_pos.borrowed_shares) if short_pos is not None else 0
    return long_qty, short_qty


def resolve_position_side(
    *,
    symbol: str,
    long_qty: int,
    short_qty: int,
    position_side: str | None = None,
    expected_side: str | None = None,
    position_id: str | None = None,
) -> str:
    """Decide which book a square-off should close -- or refuse to guess.

    * An explicit ``position_side`` (or the legacy ``expected_side``) wins, and is
      validated against the books that actually exist.
    * With **one** side open there is nothing to guess: that side is closed.
    * With **both** sides open and no explicit side, this raises instead of
      inventing a net. Netting ``long - short`` would silently close one side and
      leave the other, which is not what "square off this position" means.
    """
    available = {
        "LONG": int(long_qty) > 0,
        "SHORT": int(short_qty) > 0,
    }
    wanted = (position_side or expected_side or "").strip().upper() or None

    if position_id:
        # The id is opaque to this function, but its last segment is the side; a
        # mismatched id must not close the wrong book.
        tail = position_id.strip().upper().rsplit(":", 1)[-1]
        if tail in ("LONG", "SHORT"):
            if wanted is not None and tail != wanted:
                raise OrderValidationError(
                    f"position_id refers to the {tail} position but position_side is {wanted}."
                )
            wanted = tail

    if wanted is not None:
        if wanted not in ("LONG", "SHORT"):
            raise OrderValidationError(
                f"position_side must be LONG or SHORT, not '{wanted}'."
            )
        if not available[wanted]:
            other = "SHORT" if wanted == "LONG" else "LONG"
            if available[other]:
                raise OrderValidationError(
                    f"{symbol} has no open {wanted} position; the open position is {other}."
                )
            raise OrderValidationError(f"No open {symbol} position to square off.")
        return wanted

    if available["LONG"] and available["SHORT"]:
        raise OrderValidationError(
            f"{symbol} has both a long ({long_qty}) and a short ({short_qty}) position. "
            "Choose which one to square off: pass position_side='LONG' or 'SHORT' "
            "(or the position_id from the positions table)."
        )
    if available["LONG"]:
        return "LONG"
    if available["SHORT"]:
        return "SHORT"
    raise OrderValidationError(f"No open {symbol} position to square off.")


def square_off_client_order_id(
    *,
    game_id: uuid.UUID,
    participant_id: uuid.UUID,
    stock_id: uuid.UUID,
    side: str,
    quantity: int,
    lifecycle_anchor: int = 0,
) -> str:
    """Deterministic key: one square-off per *position lifecycle*.

    The key has to do two opposite jobs, and the previous version could only do
    one of them:

    * a retry, a double click or a client timeout must resolve to the SAME key, so
      the engine's idempotency guard replays the first close instead of executing
      a second one;
    * a genuinely new close must resolve to a DIFFERENT key, even when it closes
      the same instrument, on the same side, for the same quantity.

    ``(game, participant, stock, side, quantity)`` alone cannot express that: a
    participant who closes 100 shares, re-buys 100 and closes again produces an
    identical key, so the second close silently replays the first one's receipt
    and the new position is never closed.

    ``lifecycle_anchor`` is what separates the two cases. It is the sequence number
    of the position's *own* creation -- the most recent fill that opened quantity
    on this side. Within one lifecycle that number cannot change, so a retry
    reproduces the key exactly. A new lifecycle always has a later anchor, so it
    can never collide with the previous close.
    """
    identity = f"SQOFF-{game_id.hex[:8]}-{participant_id.hex[:8]}-{stock_id.hex[:8]}-{side}"
    # Quantity changes during a partial close; it cannot identify the lifecycle.
    # Preserve the legacy format for rows without a lifecycle ledger entry.
    if lifecycle_anchor <= 0:
        return f"{identity}-{quantity}"
    return f"{identity}-L{int(lifecycle_anchor)}"


def _tick_for(stock) -> Decimal:
    """Tick size of an instrument, with the exchange default when unset."""
    raw = getattr(stock, "tick_size", None)
    tick = to_dec(raw) if raw is not None else ZERO
    return tick if tick > ZERO else Decimal("0.05")


async def lifecycle_anchor_for(
    session: AsyncSession,
    *,
    participant_id: uuid.UUID,
    stock_id: uuid.UUID,
    side: str,
) -> int:
    """Ledger identity of the latest zero-to-positive position transition.

    Additional opening fills do not change the lifecycle identity. Ledger ids are
    durable and the position rows are locked by the caller during mutations.
    """
    from app.models.ledger import ShareLedgerEntry

    if (side or "").upper() == "LONG":
        after = ShareLedgerEntry.long_available_after + ShareLedgerEntry.long_reserved_after
        delta = ShareLedgerEntry.delta_long_available + ShareLedgerEntry.delta_long_reserved
    else:
        after = ShareLedgerEntry.short_borrowed_after
        delta = ShareLedgerEntry.delta_short_borrowed
    value = (await session.execute(
        select(func.max(ShareLedgerEntry.id)).where(
            ShareLedgerEntry.game_participant_id == participant_id,
            ShareLedgerEntry.stock_id == stock_id,
            after > 0,
            after - delta == 0,
        )
    )).scalar_one_or_none()
    return int(value) if value is not None else 0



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
        "replay_snapshot_versions": value.replay_snapshot_versions,
    }


def _exit_fee_for(game: Game, price: Decimal | None, quantity: int) -> Decimal | None:
    """The exit fee the close actually charged, from the game's own fee rate.

    One implementation for both sides: the matched path charges
    ``gross * transaction_fee_bps / 10000`` and the dealer path now charges the same,
    so this is a reporting helper rather than a second policy. Returns ``None``
    when no price printed, because a fee on an unfilled close is a fiction.
    """
    if price is None or quantity <= 0:
        return None
    rate = to_dec(game.transaction_fee_bps) / Decimal("10000")
    if rate <= ZERO:
        return ZERO
    return to_dec(to_dec(price * Decimal(quantity)) * rate)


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


async def _replay_exact_square_off(
    session: AsyncSession,
    *,
    game: Game,
    participant_id: uuid.UUID,
    stock,
    symbol_norm: str,
    requested_side: str | None,
    requested_position_id: str | None,
) -> SquareOffResult | None:
    """Return the receipt of *this exact* close if it already ran, else ``None``.

    Called only when the book is already flat. The question is narrow: "did the
    close identified by this request already execute?" -- never "was there any
    close recently?".

    How the identity is recovered without the position to read a quantity from:

    1. the side comes from the request (or from ``position_id``); when neither is
       given both sides are considered;
    2. the lifecycle anchor for that side is recomputed from the fill history, and
       it is *still* the anchor of the closed position because closing a book does
       not create an opening fill;
    3. each candidate square-off order is re-hashed from its own quantity and that
       same anchor. Only an order whose key reproduces exactly is replayed.

    Because an older lifecycle has a different anchor, its order can never satisfy
    step 3. That is what stops a receipt for a previous position being returned for
    a new request -- the failure the 120-second lookup caused.
    """
    candidates: list[str] = []
    hint = (requested_side or "").strip().upper()
    if requested_position_id:
        tail = requested_position_id.strip().upper().rsplit(":", 1)[-1]
        if tail in ("LONG", "SHORT") and not hint:
            hint = tail
    if hint in ("LONG", "SHORT"):
        candidates = [hint]
    else:
        candidates = ["LONG", "SHORT"]

    for side in candidates:
        anchor = await lifecycle_anchor_for(
            session, participant_id=participant_id, stock_id=stock.id, side=side
        )
        if anchor <= 0:
            # No opening fill on record, so this position was seeded rather than
            # traded. Its closes were keyed without an anchor; fall through to the
            # un-anchored key below.
            anchor = 0
        closing_side = OrderSide.SELL.value if side == "LONG" else OrderSide.BUY.value
        # Look up the deterministic lifecycle key directly. Legacy seeded books
        # encode quantity in the key, so narrow that lookup by its exact prefix and
        # verify each full key below; never cap recovery at an arbitrary order count.
        identity = square_off_client_order_id(
            game_id=game.id, participant_id=participant_id, stock_id=stock.id,
            side=closing_side, quantity=0, lifecycle_anchor=anchor,
        )
        key_filter = (Order.client_order_id == identity if anchor > 0 else
                      Order.client_order_id.startswith(identity[:-1], autoescape=True))
        recent = (
            await session.execute(
                select(Order).where(
                    Order.game_participant_id == participant_id,
                    Order.stock_id == stock.id,
                    Order.side == closing_side,
                    key_filter,
                ).order_by(Order.sequence_num.desc())
            )
        ).scalars().all()
        for order in recent:
            expected = square_off_client_order_id(
                game_id=game.id,
                participant_id=participant_id,
                stock_id=stock.id,
                side=closing_side,
                quantity=int(order.quantity),
                lifecycle_anchor=anchor,
            )
            # ``remark`` is written after the engine returns (it is a label on the
            # receipt, not part of the submission), so it is not used to select the
            # candidate. The client order id is the identity, and it must match
            # exactly -- that is the whole point of the anchor.
            if expected != order.client_order_id:
                continue
            if order.remark not in (None, SQUARE_OFF_REMARK):
                continue
            # A close that did not execute must not be reported as one.
            if order.filled_quantity <= 0:
                continue
            realized = await _realized_pnl_for_order(
                session, order_id=order.id, participant_id=participant_id
            )
            # Read the books as they are NOW rather than assuming both are flat: a
            # retry of a long close must report the short that is still open, or the
            # receipt would tell the participant they are flat when they are not.
            holding_now, short_now = await _load_position(
                session, participant_id=participant_id, stock_id=stock.id
            )
            long_now, short_now_qty = _position_quantities(holding_now, short_now)
            closed_side_after = long_now if side == "LONG" else short_now_qty

            # A replay reports the SAME published policy the original close used,
            # recomputed from the current quote. A retry must never look like a
            # different decision, and it must never look like a fresh fill either.
            replay_ref = (
                await session.execute(
                    select(MarketReferencePrice).where(
                        MarketReferencePrice.game_id == game.id,
                        MarketReferencePrice.stock_id == stock.id,
                    )
                )
            ).scalar_one_or_none()
            # Retry reporting may describe current liquidity, but it must not
            # reconstruct a market mark from a legacy reference column.
            from app.modules.matching.replay_snapshot import load_committed_replay_snapshot
            try:
                current_replay = load_committed_replay_snapshot(ref=replay_ref, game=game, stock=stock)
            except OrderValidationError:
                current_replay = None
            replay_liquidity = decide_close_liquidity(
                side=side,
                quantity=int(order.quantity),
                best_bid=(
                    to_dec(replay_ref.best_bid)
                    if replay_ref is not None and replay_ref.best_bid is not None
                    else None
                ),
                best_ask=(
                    to_dec(replay_ref.best_ask)
                    if replay_ref is not None and replay_ref.best_ask is not None
                    else None
                ),
                reference_price=(
                    current_replay.market_price if current_replay is not None else None
                ),
                tick=_tick_for(stock),
            )
            provenance = (await session.execute(
                select(OrderExecution).where(OrderExecution.order_id == order.id)
                .order_by(OrderExecution.executed_at, OrderExecution.id).limit(1)
            )).scalar_one_or_none()
            return SquareOffResult(
                replay_price=provenance.replay_price if provenance else None,
                replay_sequence_no=provenance.replay_sequence_no if provenance else None,
                replay_captured_at=provenance.replay_captured_at if provenance else None,
                symbol=symbol_norm,
                side=side,
                closing_side=order.side,
                intent=order.intent,
                order=serialize_order(order, stock.symbol),
                requested_quantity=order.quantity,
                filled_quantity=order.filled_quantity,
                remaining_quantity=order.remaining_quantity,
                average_price=(
                    to_dec(order.avg_fill_price) if order.avg_fill_price is not None else None
                ),
                realized_pnl=realized,
                net_position_quantity=closed_side_after,
                position_id=order.position_id or position_id_for(game.id, stock.id, side),
                position_side=side,
                long_position_quantity_after=long_now,
                short_position_quantity_after=short_now_qty,
                idempotent_replay=True,
                portfolio=await _portfolio_snapshot(
                    session, game=game, participant_id=participant_id
                ),
                liquidity=replay_liquidity,
            )
    return None


async def square_off_position(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    participant_id: uuid.UUID,
    symbol: str,
    note: str | None = None,
    expected_side: str | None = None,
    position_side: str | None = None,
    position_id: str | None = None,
) -> SquareOffResult:
    """Close an entire open long or short position at the executable market price.

    Raises ``OrderValidationError`` when there is nothing to square off, and the
    usual exchange errors (halted stock, invalid phase, insufficient liquidity) when
    the close cannot be executed — in which case nothing is mutated.
    """
    started = perf_counter()
    symbol_norm = (symbol or "").strip().upper()
    if not symbol_norm:
        raise OrderValidationError("A symbol is required to square off a position.")

    game = (
        await session.execute(select(Game).where(Game.id == game_id).with_for_update(read=True))
    ).scalar_one_or_none()
    if game is None:
        raise ResourceNotFoundError("Game not found.")

    # Match the submit/worker lock order: discover the stock, take the
    # instrument advisory lock, then lock its row. Reversing those two locks
    # can deadlock against the worker, which takes advisory locks first.
    stock = (
        await session.execute(
            select(Stock).where(Stock.game_id == game_id, Stock.symbol == symbol_norm)
        )
    ).scalar_one_or_none()
    if stock is None:
        raise ResourceNotFoundError(f"Stock '{symbol_norm}' does not exist in this game.")
    await acquire_stock_matching_lock(session, game_id, stock.id)
    stock = (await session.execute(
        select(Stock).where(Stock.id == stock.id).with_for_update()
    )).scalar_one()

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

    # Cash and positions are locked in the canonical order: portfolio, then the long
    # holding, then the short. The close reports a portfolio snapshot and the nested
    # order entry locks these same rows, so taking them here -- in the right order --
    # is what keeps two concurrent closes from interleaving differently from an
    # ordinary BUY. Skipping it let the nested entry lock the portfolio AFTER this
    # function had already locked the short position.
    await session.execute(
        select(PlayerPortfolio)
        .where(
            PlayerPortfolio.game_participant_id == participant_id,
            PlayerPortfolio.game_id == game_id,
        )
        .with_for_update()
    )


    holding, short_pos = await _load_position(session, participant_id=participant_id, stock_id=stock.id)
    logger.info("SQUARE_OFF_STAGE stage=locks_acquired game_id=%s participant_id=%s stock_id=%s elapsed_ms=%.1f",
                game_id, participant_id, stock.id, (perf_counter() - started) * 1000)

    long_qty = (
        int(holding.available_shares) + int(holding.reserved_shares) if holding is not None else 0
    )
    short_qty = int(short_pos.borrowed_shares) if short_pos is not None else 0

    # ------------------------------------------------------------------
    # Already flat on the requested side? Then this is either a retry of a close
    # that succeeded (replay its receipt, execute nothing) or a request against a
    # position that does not exist (refuse).
    #
    # The exact operation identity decides between the two. The previous
    # implementation looked up "any square-off on this instrument in the last 120
    # seconds", which is not an identity: it could return a receipt for a
    # *different* position lifecycle and report a successful close that never
    # happened for this request.
    #
    # This runs when the named side is flat, even if the OTHER book is still open:
    # a double click on a long close must replay the long receipt rather than fail
    # because a short happens to exist. When no side is named, both books must be
    # flat before a replay is considered -- otherwise the request is ambiguous and
    # ``resolve_position_side`` below is the right place to refuse it.
    # ------------------------------------------------------------------
    requested = _position_side_hint(position_side, expected_side, position_id)
    side_is_flat = (
        (requested == "LONG" and long_qty <= 0)
        or (requested == "SHORT" and short_qty <= 0)
    )
    if side_is_flat or (long_qty <= 0 and short_qty <= 0):
        replayed = await _replay_exact_square_off(
            session,
            game=game,
            participant_id=participant_id,
            stock=stock,
            symbol_norm=symbol_norm,
            requested_side=requested,
            requested_position_id=position_id,
        )
        if replayed is not None:
            return replayed
    if long_qty <= 0 and short_qty <= 0:
        raise OrderValidationError(f"No open {symbol_norm} position to square off.")

    # ------------------------------------------------------------------
    # Which book is being closed?
    #
    # A long and a short in the same stock are two independent positions with
    # their own cost basis, borrow, margin and P&L. They are NEVER netted: the
    # previous ``net_qty = long - short`` reading could close the long *and*
    # leave a short behind (or refuse to act at all when the two happened to
    # offset exactly), which is the reported symptom. The side is now explicit,
    # or inferred only when exactly one side is open.
    # ------------------------------------------------------------------
    wanted_side = resolve_position_side(
        symbol=symbol_norm,
        long_qty=long_qty,
        short_qty=short_qty,
        position_side=position_side,
        expected_side=expected_side,
        position_id=position_id,
    )
    label = wanted_side
    position_id_value = position_id_for(game_id, stock.id, wanted_side)

    if wanted_side == "LONG":
        position_side_enum = OrderSide.SELL.value
        intent = OrderIntent.SELL_LONG.value
        quantity = long_qty
    else:
        position_side_enum = OrderSide.BUY.value
        intent = OrderIntent.BUY_TO_COVER.value
        quantity = short_qty

    if quantity <= 0:  # defensive: resolve_position_side already checked
        raise OrderValidationError(f"No open {symbol_norm} {label} position to square off.")

    # ------------------------------------------------------------------
    # Some of this position may be held by the participant's OWN resting orders.
    #
    # A close must deliver the whole quantity, so the engine will refuse a SELL of
    # `quantity` when only `available_shares` are free. That refusal used to arrive
    # as a bare INSUFFICIENT_SHARES, which reads like a data defect: the position is
    # plainly visible in the blotter, yet the exchange says the participant does not
    # have it. Diagnose it here, while the position is locked, and name the orders
    # that are blocking the close. The orders are NOT cancelled -- see
    # ``PositionSharesReservedError``.
    # ------------------------------------------------------------------
    if label == "LONG":
        reserved_for_close = (
            int(holding.reserved_shares) if holding is not None else 0
        )
        free_for_close = (
            int(holding.available_shares) if holding is not None else 0
        )
    else:
        # Buying to cover needs no inventory; it needs cash, which the engine checks.
        reserved_for_close = 0
        free_for_close = quantity

    if reserved_for_close > 0 and free_for_close < quantity:
        blocking = (
            await session.execute(
                select(Order)
                .where(
                    Order.game_participant_id == participant_id,
                    Order.stock_id == stock.id,
                    Order.status.in_(
                        [OrderStatus.OPEN.value, OrderStatus.PARTIALLY_FILLED.value]
                    ),
                )
                .order_by(Order.sequence_num)
            )
        ).scalars().all()
        raise PositionSharesReservedError(
            f"{reserved_for_close} of the {quantity} share {label} position in "
            f"{symbol_norm} are reserved by your own open order(s). Cancel "
            f"{reserved_for_close} share(s) of resting {label.lower()} orders, then "
            "square off again.",
            details={
                "symbol": symbol_norm,
                "position_id": position_id_value,
                "position_side": label,
                "position_quantity": quantity,
                "available_quantity": free_for_close,
                "reserved_quantity": reserved_for_close,
                "blocking_orders": [
                    {
                        "order_id": str(o.id),
                        "sequence_num": o.sequence_num,
                        "side": o.side,
                        "intent": o.intent,
                        "status": o.status,
                        "quantity": o.quantity,
                        "remaining_quantity": o.remaining_quantity,
                        "limit_price": str(o.limit_price) if o.limit_price is not None else None,
                    }
                    for o in blocking
                ],
                "remediation": "CANCEL_RESTING_ORDERS",
            },
        )

    # The close is identified by the position lifecycle it is closing, not just by
    # its shape. ``lifecycle_anchor`` is the sequence number of the fill that opened
    # this book, which is stable across retries of the same close and different for
    # a close of a position opened later. This is what makes item 11 of the
    # phase-7 matrix correct: close, reopen the same quantity, close again.
    lifecycle_anchor = await lifecycle_anchor_for(
        session,
        participant_id=participant_id,
        stock_id=stock.id,
        side=label,
    )
    client_oid = square_off_client_order_id(
        game_id=game_id,
        participant_id=participant_id,
        stock_id=stock.id,
        side=position_side_enum,
        quantity=quantity,
        lifecycle_anchor=lifecycle_anchor,
    )

    # Read the live quote while holding the instrument lock. It is read BEFORE the
    # idempotency pre-check so a replay and a fresh close are priced by the same
    # policy against the same row, and the receipt can say "this is the price you
    # saw" rather than a stale mark.
    ref_row = (
        await session.execute(
            select(MarketReferencePrice).where(
                MarketReferencePrice.game_id == game_id,
                MarketReferencePrice.stock_id == stock.id,
            )
        )
    ).scalar_one_or_none()

    from app.modules.matching.replay_snapshot import load_committed_replay_snapshot
    quote_now = datetime.now(timezone.utc)
    tape = load_committed_replay_snapshot(ref=ref_row, game=game, stock=stock)

    if ref_row is None:
        raise OrderValidationError("Dealer quote unavailable for square off.")
    from app.modules.pricing.execution_quote import validate_execution_quote
    quote_price, quote_reason = validate_execution_quote(
        ref=ref_row, stock=stock, side=position_side_enum, snapshot=tape, now=quote_now,
    )
    if quote_price is None:
        raise OrderValidationError(f"Dealer quote unavailable for square off: {quote_reason}.")

    # One published quote, read under the instrument lock. The policy, the promise
    # recorded on the order and the receipt all come from this single snapshot, so
    # the number the participant is shown is the number the order carries.
    quote = quote_from_reference(
        game_id=game.id,
        stock_id=stock.id,
        ref_row=ref_row,
        tick_size=_tick_for(stock),
    )

    # Apply the published close-liquidity policy. It is the same pure function the
    # preview used, so the confirmation dialog and this receipt cannot disagree.
    liquidity = decide_close_liquidity(
        side=label,
        quantity=quantity,
        best_bid=(
            to_dec(ref_row.best_bid)
            if ref_row is not None and ref_row.best_bid is not None
            else None
        ),
        best_ask=(
            to_dec(ref_row.best_ask)
            if ref_row is not None and ref_row.best_ask is not None
            else None
        ),
        reference_price=tape.market_price,
        tick=_tick_for(stock),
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
        # ``net_position_quantity`` is "how much of the closed book is still open".
        # The old code referenced ``net_qty`` (long - short), which Phase D deleted
        # along with the netting it came from -- every replay raised NameError and
        # became an HTTP 500. It must never be resurrected as a net: the two books
        # are independent, so the only honest value is the quantity still open on
        # the side being closed, measured from the locked rows we already hold.
        closed_side_remaining = long_qty if label == "LONG" else short_qty
        provenance = (await session.execute(
            select(OrderExecution).where(OrderExecution.order_id == prior.id)
            .order_by(OrderExecution.executed_at, OrderExecution.id).limit(1)
        )).scalar_one_or_none()
        return SquareOffResult(
            replay_price=provenance.replay_price if provenance else None,
            replay_sequence_no=provenance.replay_sequence_no if provenance else None,
            replay_captured_at=provenance.replay_captured_at if provenance else None,
            symbol=symbol_norm,
            side=label,
            closing_side=position_side_enum,
            intent=prior.intent,
            order=serialize_order(prior, stock.symbol),
            requested_quantity=prior.quantity,
            filled_quantity=prior.filled_quantity,
            remaining_quantity=prior.remaining_quantity,
            average_price=to_dec(prior.avg_fill_price) if prior.avg_fill_price is not None else None,
            realized_pnl=realized,
            net_position_quantity=closed_side_remaining,
            position_id=prior.position_id or position_id_value,
            position_side=label,
            long_position_quantity_after=long_qty,
            short_position_quantity_after=short_qty,
            idempotent_replay=True,
            warnings=(
                [
                    f"{prior.remaining_quantity} of {prior.quantity} shares were not executed "
                    "by the original close and the position keeps the unexecuted quantity."
                ]
                if prior.remaining_quantity > 0
                else []
            ),
            portfolio=await _portfolio_snapshot(session, game=game, participant_id=participant_id),
            liquidity=liquidity,
        )

    if not liquidity.fully_fillable and liquidity.expected_fill_quantity <= 0:
        # Nothing can be closed at a price the policy accepts. Refuse with the
        # reason instead of submitting an order that is certain to be cancelled.
        raise PositionSharesReservedError(
            f"The {label} position in {symbol_norm} cannot be closed right now: "
            f"{', '.join(liquidity.reasons) or 'no executable price'}.",
            details={
                "symbol": symbol_norm,
                "position_side": label,
                "position_quantity": quantity,
                "remediation": "RETRY_WHEN_QUOTED",
                "liquidity": liquidity.as_payload(),
            },
        )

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
    # The promise is what the participant confirmed, and the quote it was computed
    # from must survive the submission: publishing is held for this instrument so
    # ``place_order`` cannot re-frame the very bid/ask the promise refers to.
    # A nested transaction ensures even a caller that catches the refusal cannot
    # commit a partial close. Every P2P/dealer settlement and its ledger entries
    # are rolled back together if the order fails to complete.
    execution_started = perf_counter()
    async with session.begin_nested():
        order_resp, notices, _affected = await place_order(
            session,
            game_id=game_id,
            game_participant_id=participant_id,
            req=req,
            promised_price=liquidity.price,
            promised_quote_fingerprint=quote.fingerprint if liquidity.price is not None else None,
            hold_quote_publication=liquidity.price is not None,
            execution_snapshot=tape,
        )
        if order_resp.filled_quantity != quantity or order_resp.remaining_quantity != 0:
            raise OrderValidationError(
                "Square off could not close the entire position; no execution was committed."
            )

    logger.info("SQUARE_OFF_STAGE stage=execution game_id=%s participant_id=%s stock_id=%s elapsed_ms=%.1f",
                game_id, participant_id, stock.id, (perf_counter() - execution_started) * 1000)
    # Re-read the order from the database *forcibly*. ``place_order`` has already
    # loaded this row into the session's identity map, and a plain SELECT would
    # return those cached attributes -- which were captured before the fill. The
    # receipt would then report a stale ``remaining_quantity`` (and could claim a
    # close that never executed). ``populate_existing`` overwrites the cached
    # instance with what the database actually committed.
    order_row = (
        await session.execute(
            select(Order)
            .where(Order.id == order_resp.id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one()
    if order_row.remark != SQUARE_OFF_REMARK:
        order_row.remark = SQUARE_OFF_REMARK
    # Record which book this close was raised against, so the receipt and the
    # order history say LONG or SHORT instead of only BUY or SELL.
    order_row.position_side = label
    order_row.position_id = position_id_value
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
    # How much of the CLOSED side is left. The opposite side is a different
    # position and must never make a successful close look like a failure.
    closed_side_after = long_after if label == "LONG" else short_after_qty

    warnings: list[str] = []
    promised_price = (
        to_dec(order_row.promised_price) if order_row.promised_price is not None else None
    )
    if (
        promised_price is not None
        and exec_price is not None
        and to_dec(exec_price) != promised_price
    ):
        # The quote moved between confirmation and the print. Say so plainly: the
        # participant confirmed a price and got a different one.
        warnings.append(
            f"The quote changed before the close filled: you confirmed {promised_price} "
            f"and the exchange printed {exec_price}."
        )
    if order_row.remaining_quantity > 0:
        warnings.append(
            f"{order_row.remaining_quantity} of {order_row.quantity} shares could not be executed "
            "and the position keeps the unexecuted quantity."
        )
    if closed_side_after > 0:
        warnings.append(
            f"The {label} position is not fully flat; {closed_side_after} share(s) are still "
            "shown in the positions table."
        )

    from app.modules.observability import trading_events as obs

    obs.square_off(
        game_id=game_id, symbol=symbol_norm, participant_id=participant_id,
        position_side=label, position_id=position_id_value,
        order_id=order_row.id, requested=quantity,
        filled=order_row.filled_quantity, remaining=order_row.remaining_quantity,
        average_price=exec_price, realized_pnl=realized,
    )

    # The durable account-sync outbox is part of the financial transaction;
    # it rolls back if the close rolls back and is published only after commit.
    from app.modules.accounting.sync import record_account_change
    for affected_id in set(_affected) | {participant_id}:
        await record_account_change(
            session, game_id=game_id, participant_id=affected_id, reason="SQUARE_OFF",
        )

    valuation_started = perf_counter()
    portfolio = await _portfolio_snapshot(session, game=game, participant_id=participant_id)
    logger.info("SQUARE_OFF_STAGE stage=valuation game_id=%s participant_id=%s stock_id=%s elapsed_ms=%.1f",
                game_id, participant_id, stock.id, (perf_counter() - valuation_started) * 1000)
    return SquareOffResult(
        replay_price=tape.market_price,
        replay_sequence_no=tape.sequence_no,
        replay_captured_at=tape.captured_at,
        symbol=symbol_norm,
        side=label,
        closing_side=position_side_enum,
        intent=intent,
        order=serialize_order(order_row, stock.symbol),
        requested_quantity=quantity,
        filled_quantity=order_row.filled_quantity,
        remaining_quantity=order_row.remaining_quantity,
        average_price=exec_price,
        realized_pnl=realized,
        net_position_quantity=closed_side_after,
        position_id=position_id_value,
        position_side=label,
        long_position_quantity_after=long_after,
        short_position_quantity_after=short_after_qty,
        quoted_price=promised_price,
        quoted_quote_fingerprint=order_row.promised_quote_fingerprint,
        quote=quote.as_payload(),
        estimated_exit_fee=_exit_fee_for(game, exec_price, order_row.filled_quantity),
        warnings=warnings,
        portfolio=portfolio,
        trades=list(notices or []),
        liquidity=liquidity,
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
    #: Mark-to-market P&L at the official mark: "worth on paper".
    unrealized_pnl: Decimal
    #: What closing the whole position now would realise before fees, at the
    #: executable touch. Distinct from ``unrealized_pnl`` by design.
    executable_pnl: Decimal | None = None
    estimated_close_fee: Decimal | None = None
    estimated_net_close_pnl: Decimal | None = None
    mark_price: Decimal | None = None
    replay_snapshot_version: int | None = None
    quote_version: int = 0
    quote_timestamp: datetime | None = None
    quote_fingerprint: str | None = None
    net_position_quantity: int = 0
    position_id: str | None = None
    execution: str = "MARKET (IMMEDIATE)"
    remark: str = SQUARE_OFF_REMARK
    #: The published close-liquidity policy applied to this preview, so the dialog
    #: and the execution that follows it quote the same fill and the same price.
    liquidity: CloseLiquidityDecision | None = None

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
            # Three different questions, three different numbers. The client must
            # label them separately: only ``estimated_net_close_pnl`` answers
            # "what would I get if I square off right now?".
            "unrealized_pnl": str(self.unrealized_pnl),
            "executable_pnl": (
                str(self.executable_pnl) if self.executable_pnl is not None else None
            ),
            "estimated_close_fee": (
                str(self.estimated_close_fee) if self.estimated_close_fee is not None else None
            ),
            "estimated_net_close_pnl": (
                str(self.estimated_net_close_pnl)
                if self.estimated_net_close_pnl is not None
                else None
            ),
            "mark_price": str(self.mark_price) if self.mark_price is not None else None,
            "replay_snapshot_version": self.replay_snapshot_version,
            "quote_version": self.quote_version,
            "quote_timestamp": (
                self.quote_timestamp.isoformat() if self.quote_timestamp else None
            ),
            "quote_fingerprint": self.quote_fingerprint,
            "net_position_quantity": self.net_position_quantity,
            "position_id": self.position_id,
            "position_side": self.side,
            "execution": self.execution,
            "remark": self.remark,
            "price_is_indicative": True,
            "liquidity": self.liquidity.as_payload() if self.liquidity is not None else None,
        }


async def quote_square_off(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    participant_id: uuid.UUID,
    symbol: str,
    position_side: str | None = None,
    position_id: str | None = None,
    expected_side: str | None = None,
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
    long_qty, short_qty = _position_quantities(holding, short_pos)
    # Same rule as the execution path: an explicit side, else the only open side,
    # else an error that asks which one -- never a guess from a net quantity.
    label = resolve_position_side(
        symbol=symbol_norm,
        long_qty=long_qty,
        short_qty=short_qty,
        position_side=position_side,
        expected_side=expected_side,
        position_id=position_id,
    )

    from app.modules.matching.replay_snapshot import load_committed_replay_snapshot
    quote_now = datetime.now(timezone.utc)
    tape = load_committed_replay_snapshot(ref=ref_row, game=game, stock=stock)
    best_bid = to_dec(ref_row.best_bid) if ref_row is not None and ref_row.best_bid is not None else None
    best_ask = to_dec(ref_row.best_ask) if ref_row is not None and ref_row.best_ask is not None else None

    # The official mark defines the MTM number; the touch defines the executable
    # one. They are reported side by side and never substituted for each other.
    mark_price = tape.market_price
    if label == "LONG":
        closing_side, intent, quantity = OrderSide.SELL.value, OrderIntent.SELL_LONG.value, long_qty
        estimated = best_bid
        mtm = to_dec((mark_price - to_dec(holding.avg_entry_price)) * Decimal(quantity))
    else:
        closing_side, intent, quantity = OrderSide.BUY.value, OrderIntent.BUY_TO_COVER.value, short_qty
        estimated = best_ask
        mtm = to_dec(
            (to_dec(short_pos.sale_proceeds_locked) - to_dec(mark_price * Decimal(quantity)))
        )

    spread = to_dec(best_ask - best_bid) if best_bid is not None and best_ask is not None else None

    # The published close-liquidity policy decides the fill and the price. The
    # preview must never promise something the execution would not do, so both
    # paths call the same pure function.
    liquidity = decide_close_liquidity(
        side=label,
        quantity=quantity,
        best_bid=best_bid,
        best_ask=best_ask,
        reference_price=tape.market_price,
        tick=_tick_for(stock),
    )
    # A preview is indicative, but must not claim a stale dealer quote is usable.
    if ref_row is not None:
        from app.modules.pricing.execution_quote import validate_execution_quote
        valid_quote, quote_reason = validate_execution_quote(
            ref=ref_row, stock=stock, side=closing_side, snapshot=tape, now=quote_now,
        )
    else:
        valid_quote, quote_reason = None, "NO_QUOTE"
    if valid_quote is None:
        from dataclasses import replace
        liquidity = replace(liquidity, expected_fill_quantity=0,
                            expected_remaining_quantity=quantity, price=None,
                            price_basis="NONE", reasons=(quote_reason,),
                            warnings=(f"Close unavailable: {quote_reason}.",))
        estimated = None

    # The executable (pre-fee) P&L at the policy price -- the number the dialog
    # should headline as "if you close now". ``liquidity.price`` is the policy price,
    # not the raw touch, so preview and execution cannot disagree.
    executable_pnl: Decimal | None = None
    fee: Decimal | None = None
    net_close: Decimal | None = None
    if liquidity.price is not None:
        estimated = liquidity.price
        if label == "LONG":
            executable_pnl = to_dec(
                (estimated - to_dec(holding.avg_entry_price)) * Decimal(quantity)
            )
        else:
            executable_pnl = to_dec(
                (to_dec(short_pos.weighted_avg_open_price) - estimated) * Decimal(quantity)
            )
        fee = _exit_fee_for(game, estimated, quantity)
        if fee is not None and executable_pnl is not None:
            net_close = to_dec(executable_pnl - fee)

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
        unrealized_pnl=mtm,
        executable_pnl=executable_pnl,
        estimated_close_fee=fee,
        estimated_net_close_pnl=net_close,
        mark_price=mark_price,
        replay_snapshot_version=tape.snapshot_version,
        quote_version=int(ref_row.quote_version or 0) if ref_row is not None else 0,
        quote_timestamp=ref_row.quote_published_at if ref_row is not None else None,
        quote_fingerprint=quote_from_reference(
            game_id=game_id, stock_id=stock.id, ref_row=ref_row,
            tick_size=_tick_for(stock),
        ).fingerprint,
        net_position_quantity=quantity,
        position_id=position_id_for(game_id, stock.id, label),
        liquidity=liquidity,
    )
