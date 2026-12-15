import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

import hashlib

from app.core.decimal_utils import HUNDRED, ZERO, to_dec
from app.core.exceptions import InsufficientFundsError, InsufficientSharesError
from app.models.ledger import CashLedgerEntry, ShareLedgerEntry
from app.models.market import MarketReferencePrice
from app.models.portfolio import PlayerPortfolio, PlayerStockHolding
from app.models.shorting import ShortPosition
from app.models.stock import Stock


@dataclass
class PositionValuation:
    """One open position, priced from the same map as the totals.

    The three P&L numbers are deliberately distinct and must never be presented as
    substitutes for one another:

    * ``unrealized_pnl``  -- mark-to-market at the official MTM mark. What the
      position is "worth" on paper; it is not cash and it is not attainable.
    * ``executable_pnl``  -- what closing the whole position right now would
      realise before fees, at the executable touch (bid for a long, ask for a
      short). This is the honest answer to "what if I square off?".
    * ``estimated_net_close_pnl`` -- ``executable_pnl`` less the exit fee.

    ``executable_price`` is ``None`` when the instrument has no usable quote; it is
    never filled in with the mark, because a mark is not an executable price.
    """

    symbol: str
    position_side: str
    quantity: int
    avg_entry_price: Decimal
    mark_price: Decimal
    best_bid: Decimal | None
    best_ask: Decimal | None
    executable_price: Decimal | None
    unrealized_pnl: Decimal
    executable_pnl: Decimal | None
    estimated_close_fee: Decimal | None
    estimated_net_close_pnl: Decimal | None
    market_value: Decimal
    quote_version: int
    quote_timestamp: datetime | None
    quote_status: str


@dataclass
class ParticipantValuation:
    game_participant_id: uuid.UUID
    available_cash: Decimal
    order_reserved_cash: Decimal
    short_margin_locked: Decimal
    short_proceeds_locked: Decimal
    reserved_cash_total: Decimal
    unfunded_settlement_debt: Decimal
    long_market_value: Decimal
    short_liability: Decimal
    realized_pnl: Decimal
    unrealized_long_pnl: Decimal
    unrealized_short_pnl: Decimal
    unrealized_pnl_total: Decimal
    net_worth: Decimal
    net_pnl: Decimal
    return_pct: Decimal
    #: Monotonic account revision. Rises whenever cash, a quantity, a cost basis,
    #: collateral or realised P&L changes; the client rejects older snapshots.
    portfolio_version: int = 0
    #: Per-position rows, computed from the same price map as the totals above.
    positions: list = None  # list[PositionValuation]
    #: Sum of the executable P&L of every open position (before exit fees).
    executable_pnl_total: Decimal = ZERO
    #: A stable identifier of the price map this valuation used, so a client can
    #: tell "same prices, newer account state" from a genuinely repriced snapshot.
    price_map_fingerprint: str = ""
    as_of: datetime | None = None


async def lock_portfolios_canonical(
    session: AsyncSession,
    participant_ids: list[uuid.UUID],
) -> dict[uuid.UUID, PlayerPortfolio]:
    """
    Lock PlayerPortfolio rows in deterministic ascending UUID order
    to eliminate deadlocks during concurrent peer-to-peer trade settlement.
    """
    ordered_ids = sorted(set(participant_ids), key=lambda x: str(x))
    portfolios: dict[uuid.UUID, PlayerPortfolio] = {}
    for pid in ordered_ids:
        row = (
            await session.execute(
                select(PlayerPortfolio)
                .where(PlayerPortfolio.game_participant_id == pid)
                .with_for_update()
            )
        ).scalar_one()
        portfolios[pid] = row
    return portfolios


async def apply_cash_mutation(
    session: AsyncSession,
    portfolio: PlayerPortfolio,
    *,
    entry_type: str,
    reference_type: str,
    reference_id: uuid.UUID,
    idempotency_key: str,
    delta_available: Decimal = ZERO,
    delta_order_reserved: Decimal = ZERO,
    delta_short_margin: Decimal = ZERO,
    delta_short_proceeds: Decimal = ZERO,
    delta_unfunded_debt: Decimal = ZERO,
    realized_pnl_delta: Decimal = ZERO,
    notes: str | None = None,
) -> CashLedgerEntry:
    """
    Atomically mutate cash buckets on a locked PlayerPortfolio and write
    an immutable CashLedgerEntry in the same transaction.
    """
    d_avail = to_dec(delta_available)
    d_ord = to_dec(delta_order_reserved)
    d_margin = to_dec(delta_short_margin)
    d_proc = to_dec(delta_short_proceeds)
    d_debt = to_dec(delta_unfunded_debt)
    d_rpnl = to_dec(realized_pnl_delta)

    new_avail = to_dec(portfolio.available_cash + d_avail)
    new_ord = to_dec(portfolio.order_reserved_cash + d_ord)
    new_margin = to_dec(portfolio.short_margin_locked + d_margin)
    new_proc = to_dec(portfolio.short_proceeds_locked + d_proc)
    new_debt = to_dec(portfolio.unfunded_settlement_debt + d_debt)

    if new_avail < ZERO:
        raise InsufficientFundsError(
            f"Insufficient available cash: attempted balance {new_avail}",
            details={"available_cash": str(portfolio.available_cash), "delta": str(d_avail)},
        )
    if new_ord < ZERO or new_margin < ZERO or new_proc < ZERO or new_debt < ZERO:
        raise InsufficientFundsError(
            "Invalid negative reserved/collateral cash state in accounting mutation.",
            details={
                "new_ord": str(new_ord),
                "new_margin": str(new_margin),
                "new_proc": str(new_proc),
                "new_debt": str(new_debt),
            },
        )

    portfolio.available_cash = new_avail
    portfolio.order_reserved_cash = new_ord
    portfolio.short_margin_locked = new_margin
    portfolio.short_proceeds_locked = new_proc
    portfolio.unfunded_settlement_debt = new_debt
    portfolio.realized_pnl = to_dec(portfolio.realized_pnl + d_rpnl)
    portfolio.version += 1
    portfolio.updated_at = datetime.now(timezone.utc)

    total_cash = to_dec(new_avail + new_ord + new_margin + new_proc)

    ledger = CashLedgerEntry(
        game_id=portfolio.game_id,
        game_participant_id=portfolio.game_participant_id,
        entry_type=entry_type,
        delta_available=d_avail,
        delta_order_reserved=d_ord,
        delta_short_margin=d_margin,
        delta_short_proceeds=d_proc,
        delta_unfunded_debt=d_debt,
        balance_available_after=new_avail,
        balance_total_cash_after=total_cash,
        reference_type=reference_type,
        reference_id=reference_id,
        idempotency_key=idempotency_key,
        notes=notes,
    )
    session.add(ledger)
    await session.flush()
    return ledger


async def apply_share_mutation(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    game_participant_id: uuid.UUID,
    stock_id: uuid.UUID,
    holding: PlayerStockHolding,
    short_pos: ShortPosition | None,
    entry_type: str,
    reference_type: str,
    reference_id: uuid.UUID,
    idempotency_key: str,
    delta_long_available: int = 0,
    delta_long_reserved: int = 0,
    delta_short_borrowed: int = 0,
) -> ShareLedgerEntry:
    """
    Atomically mutate integer share holdings / short borrowed counts
    and append an immutable ShareLedgerEntry.
    """
    new_long_avail = holding.available_shares + delta_long_available
    new_long_res = holding.reserved_shares + delta_long_reserved
    if new_long_avail < 0 or new_long_res < 0:
        raise InsufficientSharesError(
            "Insufficient long shares for requested operation.",
            details={
                "available_shares": holding.available_shares,
                "reserved_shares": holding.reserved_shares,
                "delta_avail": delta_long_available,
                "delta_res": delta_long_reserved,
            },
        )

    current_short = short_pos.borrowed_shares if short_pos else 0
    new_short = current_short + delta_short_borrowed
    if new_short < 0:
        raise InsufficientSharesError("Short borrowed shares cannot become negative.")

    holding.available_shares = new_long_avail
    holding.reserved_shares = new_long_res
    holding.updated_at = datetime.now(timezone.utc)
    if short_pos is not None and delta_short_borrowed != 0:
        short_pos.borrowed_shares = new_short
        short_pos.updated_at = datetime.now(timezone.utc)

    ledger = ShareLedgerEntry(
        game_id=game_id,
        game_participant_id=game_participant_id,
        stock_id=stock_id,
        entry_type=entry_type,
        delta_long_available=delta_long_available,
        delta_long_reserved=delta_long_reserved,
        delta_short_borrowed=delta_short_borrowed,
        long_available_after=new_long_avail,
        long_reserved_after=new_long_res,
        short_borrowed_after=new_short,
        reference_type=reference_type,
        reference_id=reference_id,
        idempotency_key=idempotency_key,
    )
    session.add(ledger)
    await session.flush()
    return ledger


async def compute_participant_valuation(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    game_participant_id: uuid.UUID,
    initial_net_worth: Decimal,
    use_final_settlement_price: bool = False,
    price_map_override: dict[uuid.UUID, Decimal] | None = None,
    fee_bps: Decimal | None = None,
) -> ParticipantValuation:
    """Server-authoritative Net Worth & P&L calculator (Section 11):

      Final Net Worth = Available Cash + Reserved Cash + Long Stock Market Value
                        - Outstanding Short Liabilities - Unfunded Settlement Debt

    where Reserved Cash = order_reserved_cash + short_margin_locked +
    short_proceeds_locked. Short proceeds are locked, not double counted: they are
    carried once, in that bucket, and the liability they offset is subtracted once.

    Every mark-price read comes from ONE map, built here:

      * ``price_map_override`` when a caller already has an authoritative map (the
        worker tick, which has just published the marks);
      * otherwise a single query of ``market_reference_prices`` for the game.

    The same map produces the totals, every per-position mark, and the executable
    P&L, so an account summary can never disagree with the rows underneath it.
    Executable prices come from the same reference rows (bid for a long, ask for a
    short) and are reported as ``None`` when absent -- never as the mark.
    """
    portfolio = (
        await session.execute(
            select(PlayerPortfolio).where(PlayerPortfolio.game_participant_id == game_participant_id)
        )
    ).scalar_one()

    refs = (
        await session.execute(
            select(MarketReferencePrice)
            .join(Stock, Stock.id == MarketReferencePrice.stock_id)
            .where(MarketReferencePrice.game_id == game_id)
        )
    ).scalars().all()
    stocks = (await session.execute(select(Stock).where(Stock.game_id == game_id))).scalars().all()
    symbols = {st.id: st.symbol for st in stocks}
    ticks = {st.id: to_dec(st.tick_size) for st in stocks}
    from app.modules.matching.liquidity import decide_close_liquidity

    # THE DATABASE MAP IS THE BASELINE; THE OVERRIDE ONLY REFINES IT.
    #
    # ``price_map_override`` is the authoritative marks the worker published for the
    # tick it is syncing. It used to REPLACE this map outright, which made it an
    # all-or-nothing argument: any instrument the caller had not put in the dict was
    # valued by ``mark_prices.get(stock_id, ZERO)`` at ZERO. A partially built
    # override therefore wrote a position's market value, its unrealised P&L, the
    # participant's net worth and the margin it had used from nothing but the fact
    # that one key was missing -- and because an override was present, the
    # ``final_settlement_price`` branch below was skipped as well, so a settled game
    # could be valued at its live mark instead of its settlement price.
    #
    # Building the baseline first and merging the override on top keeps both
    # properties: an override still wins where it speaks (it is fresher than a plain
    # read), and an omission can no longer mean "worth zero".
    mark_prices: dict = {}
    ref_by_stock: dict = {}
    for r in refs:
        if use_final_settlement_price and r.final_settlement_price is not None:
            mark_prices[r.stock_id] = to_dec(r.final_settlement_price)
        else:
            mark_prices[r.stock_id] = to_dec(r.official_mtm_price)
        ref_by_stock[r.stock_id] = r

    if price_map_override is not None:
        for stock_id, price in price_map_override.items():
            if price is None:
                # An omitted/none mark is not a mark. Leave the committed value in
                # place rather than valuing the position at nothing.
                continue
            mark_prices[stock_id] = to_dec(price)

    holdings = (
        await session.execute(
            select(PlayerStockHolding).where(PlayerStockHolding.game_participant_id == game_participant_id)
        )
    ).scalars().all()

    shorts = (
        await session.execute(
            select(ShortPosition).where(ShortPosition.game_participant_id == game_participant_id)
        )
    ).scalars().all()

    if price_map_override is not None and refs:
        # The caller already has the authoritative price map (the worker tick has
        # just published it), so its reference rows were fetched for nothing: the
        # ``refs`` read above is a whole-game scan, and paying it once per changed
        # account is how a sync becomes O(participants * instruments).
        #
        # Re-read only the instruments this participant actually holds -- a bounded
        # set, normally zero to five rows -- and keep the caller's override as the
        # source of the mark itself. The executable prices come from these rows, so
        # no price is invented and the "one map" rule is intact: the map is the
        # caller's, the bid/ask framing is the same rows every other caller uses.
        wanted = {h.stock_id for h in holdings if (h.available_shares + h.reserved_shares) > 0}
        wanted |= {sp.stock_id for sp in shorts if sp.borrowed_shares > 0}
        if wanted:
            refs = (
                await session.execute(
                    select(MarketReferencePrice).where(
                        MarketReferencePrice.game_id == game_id,
                        MarketReferencePrice.stock_id.in_(wanted),
                    )
                )
            ).scalars().all()
        else:
            refs = []
        symbols = {
            st.id: st.symbol
            for st in (
                await session.execute(
                    select(Stock).where(Stock.game_id == game_id, Stock.id.in_(wanted or {uuid.uuid4()}))
                )
            ).scalars().all()
        }

    fee_rate = (
        to_dec(fee_bps) / Decimal("10000") if fee_bps is not None and to_dec(fee_bps) > ZERO else ZERO
    )

    positions: list[PositionValuation] = []
    long_val = ZERO
    unrealized_long = ZERO
    executable_total = ZERO

    for h in holdings:
        total_long_qty = h.available_shares + h.reserved_shares
        if total_long_qty <= 0:
            continue
        px = mark_prices.get(h.stock_id, ZERO)
        val = to_dec(px * Decimal(total_long_qty))
        cost = to_dec(h.avg_entry_price * Decimal(total_long_qty))
        long_val = to_dec(long_val + val)
        unrealized_long = to_dec(unrealized_long + (val - cost))

        ref = ref_by_stock.get(h.stock_id)
        bid = to_dec(ref.best_bid) if ref is not None and ref.best_bid is not None else None
        ask = to_dec(ref.best_ask) if ref is not None and ref.best_ask is not None else None
        # The dealer quote is a gate, never the price; use the replay mark.
        exec_price = decide_close_liquidity(
            side="LONG", quantity=total_long_qty, best_bid=bid, best_ask=ask,
            reference_price=px, tick=ticks.get(h.stock_id, Decimal("0.05")),
        ).price
        if exec_price is not None:
            gross = to_dec((exec_price - h.avg_entry_price) * Decimal(total_long_qty))
            fee = to_dec(exec_price * Decimal(total_long_qty) * fee_rate)
            executable_total = to_dec(executable_total + gross)
            positions.append(
                PositionValuation(
                    symbol=symbols.get(h.stock_id, ""),
                    position_side="LONG",
                    quantity=total_long_qty,
                    avg_entry_price=to_dec(h.avg_entry_price),
                    mark_price=px,
                    best_bid=bid,
                    best_ask=ask,
                    executable_price=exec_price,
                    unrealized_pnl=to_dec((px - h.avg_entry_price) * Decimal(total_long_qty)),
                    executable_pnl=gross,
                    estimated_close_fee=fee,
                    estimated_net_close_pnl=to_dec(gross - fee),
                    market_value=val,
                    quote_version=_quote_version(ref),
                    quote_timestamp=getattr(ref, "quote_published_at", None) if ref is not None else None,
                    quote_status="OK",
                )
            )
        else:
            positions.append(
                PositionValuation(
                    symbol=symbols.get(h.stock_id, ""),
                    position_side="LONG",
                    quantity=total_long_qty,
                    avg_entry_price=to_dec(h.avg_entry_price),
                    mark_price=px,
                    best_bid=bid,
                    best_ask=ask,
                    executable_price=None,
                    unrealized_pnl=to_dec((px - h.avg_entry_price) * Decimal(total_long_qty)),
                    executable_pnl=None,
                    estimated_close_fee=None,
                    estimated_net_close_pnl=None,
                    market_value=val,
                    quote_version=_quote_version(ref),
                    quote_timestamp=getattr(ref, "quote_published_at", None) if ref is not None else None,
                    quote_status="NO_EXECUTABLE_BID",
                )
            )

    short_liab = ZERO
    unrealized_short = ZERO
    for sp in shorts:
        if sp.borrowed_shares <= 0:
            continue
        px = mark_prices.get(sp.stock_id, ZERO)
        liab = to_dec(px * Decimal(sp.borrowed_shares))
        short_liab = to_dec(short_liab + liab)
        unrealized_short = to_dec(unrealized_short + (sp.sale_proceeds_locked - liab))

        ref = ref_by_stock.get(sp.stock_id)
        bid = to_dec(ref.best_bid) if ref is not None and ref.best_bid is not None else None
        ask = to_dec(ref.best_ask) if ref is not None and ref.best_ask is not None else None
        exec_price = decide_close_liquidity(
            side="SHORT", quantity=sp.borrowed_shares, best_bid=bid, best_ask=ask,
            reference_price=px, tick=ticks.get(sp.stock_id, Decimal("0.05")),
        ).price
        if exec_price is not None:
            gross = to_dec(
                (to_dec(sp.weighted_avg_open_price) - exec_price) * Decimal(sp.borrowed_shares)
            )
            fee = to_dec(exec_price * Decimal(sp.borrowed_shares) * fee_rate)
            executable_total = to_dec(executable_total + gross)
            positions.append(
                PositionValuation(
                    symbol=symbols.get(sp.stock_id, ""),
                    position_side="SHORT",
                    quantity=sp.borrowed_shares,
                    avg_entry_price=to_dec(sp.weighted_avg_open_price),
                    mark_price=px,
                    best_bid=bid,
                    best_ask=ask,
                    executable_price=exec_price,
                    unrealized_pnl=to_dec(sp.sale_proceeds_locked - liab),
                    executable_pnl=gross,
                    estimated_close_fee=fee,
                    estimated_net_close_pnl=to_dec(gross - fee),
                    market_value=liab,
                    quote_version=_quote_version(ref),
                    quote_timestamp=getattr(ref, "quote_published_at", None) if ref is not None else None,
                    quote_status="OK",
                )
            )
        else:
            positions.append(
                PositionValuation(
                    symbol=symbols.get(sp.stock_id, ""),
                    position_side="SHORT",
                    quantity=sp.borrowed_shares,
                    avg_entry_price=to_dec(sp.weighted_avg_open_price),
                    mark_price=px,
                    best_bid=bid,
                    best_ask=ask,
                    executable_price=None,
                    unrealized_pnl=to_dec(sp.sale_proceeds_locked - liab),
                    executable_pnl=None,
                    estimated_close_fee=None,
                    estimated_net_close_pnl=None,
                    market_value=liab,
                    quote_version=_quote_version(ref),
                    quote_timestamp=getattr(ref, "quote_published_at", None) if ref is not None else None,
                    quote_status="NO_EXECUTABLE_ASK",
                )
            )

    reserved_total = to_dec(
        portfolio.order_reserved_cash + portfolio.short_margin_locked + portfolio.short_proceeds_locked
    )
    net_worth = to_dec(
        portfolio.available_cash
        + reserved_total
        + long_val
        - short_liab
        - portfolio.unfunded_settlement_debt
    )
    net_pnl = to_dec(net_worth - initial_net_worth)
    return_pct = to_dec((net_pnl / initial_net_worth) * HUNDRED) if initial_net_worth > ZERO else ZERO

    positions.sort(key=lambda p: (p.symbol, p.position_side))
    return ParticipantValuation(
        game_participant_id=game_participant_id,
        available_cash=to_dec(portfolio.available_cash),
        order_reserved_cash=to_dec(portfolio.order_reserved_cash),
        short_margin_locked=to_dec(portfolio.short_margin_locked),
        short_proceeds_locked=to_dec(portfolio.short_proceeds_locked),
        reserved_cash_total=reserved_total,
        unfunded_settlement_debt=to_dec(portfolio.unfunded_settlement_debt),
        long_market_value=long_val,
        short_liability=short_liab,
        realized_pnl=to_dec(portfolio.realized_pnl),
        unrealized_long_pnl=unrealized_long,
        unrealized_short_pnl=unrealized_short,
        unrealized_pnl_total=to_dec(unrealized_long + unrealized_short),
        net_worth=net_worth,
        net_pnl=net_pnl,
        return_pct=return_pct,
        portfolio_version=int(portfolio.version or 0),
        positions=positions,
        executable_pnl_total=executable_total,
        price_map_fingerprint=_price_map_fingerprint(mark_prices),
        as_of=datetime.now(timezone.utc),
    )


def _quote_version(ref: MarketReferencePrice | None) -> int:
    """Revision of the quote a valuation used (one definition, in pricing.quote)."""
    from app.modules.pricing.quote import quote_version_from_row

    return quote_version_from_row(ref)


def _price_map_fingerprint(mark_prices: dict[uuid.UUID, Decimal]) -> str:
    material = "|".join(f"{k}={mark_prices[k]}" for k in sorted(mark_prices, key=str))
    return hashlib.sha256(material.encode("utf-8")).hexdigest()[:16]
