"""Complete, versioned account snapshots for one participant.

The incident requirement behind this module
-------------------------------------------
``PORTFOLIO_SYNC`` used to carry seven aggregate numbers and nothing else, so after
a fill the positions table, the quantity column and every per-position P&L on the
client were whatever they had been before. The client papered over the gap by
calling ``/portfolio`` again on every private frame, which is a REST storm in a
500-seat game and still leaves a window in which a stale REST response can land on
top of a newer socket frame.

This module makes one snapshot the only shape a private account update can take:

* it is **complete** -- every bucket, every position row and every derived P&L, all
  from one ``compute_participant_valuation`` call, so the summary and the rows
  cannot disagree;
* it is **versioned** -- ``portfolio_version`` is the locked portfolio row's
  monotonic counter, so a client can compare and reject an older frame;
* it is **post-commit** -- callers record a ``PortfolioSyncEvent`` inside the
  financial transaction and publish from ``publish_pending_account_syncs`` once the
  transaction is durable.

Two classes of state stay separate, exactly as the design requires:

* authoritative (cash, quantities, cost basis, collateral, realised P&L) is only
  ever written here, on the server, from the ledger;
* live mark-to-market (unrealised P&L, executable close P&L) is recomputed from the
  latest quote, and the browser may re-derive it locally between snapshots -- but
  it can never change an authoritative value.
"""

from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal
from typing import Any
import uuid

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.game import Game
from app.models.portfolio import PlayerPortfolio
from app.models.sync import PortfolioSyncEvent
from app.core.decimal_utils import ZERO
from app.modules.accounting.service import (
    ParticipantValuation,
    PositionValuation,
    compute_participant_valuation,
)
from app.models.market import MarketReferencePrice
from app.models.stock import Stock


def _zero_long_payload(
    *, stock_id: str, symbol: str, company_name: str, position_id: str,
    has_trades: bool, last_traded_price: str | None,
) -> dict[str, Any]:
    """A fully closed long book, kept in the payload at quantity 0."""
    return {
        "stock_id": stock_id,
        "symbol": symbol,
        "company_name": company_name,
        "position_id": position_id,
        "position_side": "LONG",
        "available_quantity": 0,
        "reserved_sell_quantity": 0,
        "total_quantity": 0,
        "total_shares": 0,
        "available_shares": 0,
        "reserved_shares": 0,
        "avg_entry_price": "0.0000",
        "mark_price": None,
        "mtm_price": None,
        "last_traded_price": last_traded_price,
        "has_trades": has_trades,
        "market_value": "0.0000",
        "unrealized_pnl": "0.0000",
        "realized_pnl": "0.0000",
        "best_bid": None,
        "best_ask": None,
        "estimated_close_price": None,
        "executable_pnl": None,
        "estimated_close_fee": None,
        "estimated_net_close_pnl": None,
        "quote_version": 0,
        "quote_timestamp": None,
        "quote_status": "NO_POSITION",
    }


def _zero_short_payload(
    *, stock_id: str, symbol: str, company_name: str, position_id: str,
    margin: dict[str, Any], has_trades: bool, last_traded_price: str | None,
) -> dict[str, Any]:
    """A fully covered short book, kept in the payload at quantity 0."""
    row = _zero_long_payload(
        stock_id=stock_id, symbol=symbol, company_name=company_name,
        position_id=position_id, has_trades=has_trades,
        last_traded_price=last_traded_price,
    )
    row.update({
        "position_side": "SHORT",
        "borrowed_quantity": 0,
        "borrowed_shares": 0,
        "pending_cover_shares": 0,
        "opening_price": "0.0000",
        "current_market_price": "0.0000",
        "sale_proceeds": "0.0000",
        "margin_collateral": "0.0000",
        "position_equity": "0.0000",
        "required_maintenance_collateral": "0.0000",
        "reserved_cover_quantity": 0,
        "avg_short_price": "0.0000",
        "short_liability": "0.0000",
        "sale_proceeds_locked": "0.0000",
        "margin_collateral_locked": "0.0000",
        "required_maintenance_margin": "0.0000",
        "margin_ratio": None,
        "margin_status": margin.get("margin_status", "HEALTHY"),
        "margin_call_deadline_at": None,
        "realized_pnl": margin.get("realized_pnl", "0.0000"),
    })
    return row


def _long_payload(p: PositionValuation, *, stock_id: str, company_name: str,
                   position_id: str, available: int, reserved: int,
                   has_trades: bool, last_traded_price: str | None) -> dict[str, Any]:
    """A long row: the established keys, plus the executable-close fields.

    Additive on purpose. Every key the positions table and the API contract already
    publish stays exactly as it was; the new fields sit alongside them, so a client
    that has not been updated keeps working and a client that has can finally
    distinguish "worth on paper" from "what a close would realise".
    """
    return {
        "stock_id": stock_id,
        "symbol": p.symbol,
        "company_name": company_name,
        "position_id": position_id,
        "position_side": "LONG",
        "available_quantity": available,
        "reserved_sell_quantity": reserved,
        "total_quantity": p.quantity,
        "total_shares": p.quantity,
        "available_shares": available,
        "reserved_shares": reserved,
        "avg_entry_price": str(p.avg_entry_price),
        "mark_price": str(p.mark_price),
        "mtm_price": str(p.mark_price),
        "last_traded_price": last_traded_price,
        "has_trades": has_trades,
        "market_value": str(p.market_value),
        "unrealized_pnl": str(p.unrealized_pnl),
        "realized_pnl": "0.0000",
        "best_bid": str(p.best_bid) if p.best_bid is not None else None,
        "best_ask": str(p.best_ask) if p.best_ask is not None else None,
        "estimated_close_price": str(p.executable_price) if p.executable_price is not None else None,
        "executable_pnl": str(p.executable_pnl) if p.executable_pnl is not None else None,
        "estimated_close_fee": str(p.estimated_close_fee) if p.estimated_close_fee is not None else None,
        "estimated_net_close_pnl": (
            str(p.estimated_net_close_pnl) if p.estimated_net_close_pnl is not None else None
        ),
        "quote_version": p.quote_version,
        "quote_timestamp": p.quote_timestamp.isoformat() if p.quote_timestamp else None,
        "quote_status": p.quote_status,
    }


def _short_payload(p: PositionValuation, *, stock_id: str, company_name: str,
                    position_id: str, margin: dict[str, Any],
                    has_trades: bool, last_traded_price: str | None) -> dict[str, Any]:
    """A short row: the established keys, plus the executable-close fields.

    ``executable_pnl`` here is the buyback outcome at the ask -- the number that
    matters when covering -- while ``unrealized_pnl`` stays the mark-to-market view
    the existing screens already show.
    """
    row = {
        "stock_id": stock_id,
        "symbol": p.symbol,
        "company_name": company_name,
        "position_id": position_id,
        "position_side": "SHORT",
        "borrowed_quantity": p.quantity,
        "reserved_cover_quantity": margin.get("pending_cover_shares", 0),
        "avg_short_price": str(p.avg_entry_price),
        "mark_price": str(p.mark_price),
        "mtm_price": str(p.mark_price),
        "last_traded_price": last_traded_price,
        "has_trades": has_trades,
        "short_liability": str(p.market_value),
        "current_liability": str(p.market_value),
        "borrowed_shares": p.quantity,
        "pending_cover_shares": margin.get("pending_cover_shares", 0),
        "opening_price": str(p.avg_entry_price),
        "current_market_price": str(p.mark_price),
        "sale_proceeds": margin.get("sale_proceeds", "0"),
        "margin_collateral": margin.get("margin_collateral", "0"),
        "position_equity": margin.get("position_equity", "0"),
        "required_maintenance_collateral": margin.get("required_maintenance_collateral", "0"),
        "sale_proceeds_locked": margin.get("sale_proceeds", "0"),
        "margin_collateral_locked": margin.get("margin_collateral", "0"),
        "required_maintenance_margin": margin.get("required_maintenance_collateral", "0"),
        "margin_ratio": margin.get("margin_ratio"),
        "margin_status": margin.get("margin_status", "HEALTHY"),
        "margin_call_deadline_at": None,
        "unrealized_pnl": str(p.unrealized_pnl),
        "realized_pnl": margin.get("realized_pnl", "0.0000"),
        "best_bid": str(p.best_bid) if p.best_bid is not None else None,
        "best_ask": str(p.best_ask) if p.best_ask is not None else None,
        "estimated_close_price": str(p.executable_price) if p.executable_price is not None else None,
        "executable_pnl": str(p.executable_pnl) if p.executable_pnl is not None else None,
        "estimated_close_fee": str(p.estimated_close_fee) if p.estimated_close_fee is not None else None,
        "estimated_net_close_pnl": (
            str(p.estimated_net_close_pnl) if p.estimated_net_close_pnl is not None else None
        ),
        "quote_version": p.quote_version,
        "quote_timestamp": p.quote_timestamp.isoformat() if p.quote_timestamp else None,
        "quote_status": p.quote_status,
    }
    row.update({k: margin[k] for k in (
        "borrowed_shares", "pending_cover_shares", "opening_price", "current_market_price",
        "sale_proceeds", "margin_collateral", "position_equity",
        "required_maintenance_collateral", "margin_ratio_pct",
    ) if k in margin})
    return row


def _position_payload(p: PositionValuation) -> dict[str, Any]:
    """One row, with every price field named for what it is."""
    return {
        "symbol": p.symbol,
        "position_side": p.position_side,
        "quantity": p.quantity,
        "avg_entry_price": str(p.avg_entry_price),
        "mark_price": str(p.mark_price),
        "best_bid": str(p.best_bid) if p.best_bid is not None else None,
        "best_ask": str(p.best_ask) if p.best_ask is not None else None,
        # For a LONG this is the bid, for a SHORT the ask: the price a close would
        # actually print at. ``None`` means "not executable right now", and a client
        # must render that as such rather than falling back to the mark.
        "estimated_close_price": str(p.executable_price) if p.executable_price is not None else None,
        "unrealized_pnl": str(p.unrealized_pnl),
        "executable_pnl": str(p.executable_pnl) if p.executable_pnl is not None else None,
        "estimated_close_fee": (
            str(p.estimated_close_fee) if p.estimated_close_fee is not None else None
        ),
        "estimated_net_close_pnl": (
            str(p.estimated_net_close_pnl) if p.estimated_net_close_pnl is not None else None
        ),
        "market_value": str(p.market_value),
        "quote_version": p.quote_version,
        "quote_timestamp": p.quote_timestamp.isoformat() if p.quote_timestamp else None,
        "quote_status": p.quote_status,
    }


def valuation_payload(
    val: ParticipantValuation,
    *,
    game: Game,
    server_timestamp: datetime | None = None,
    reason: str = "SNAPSHOT",
    long_rows: list[dict[str, Any]] | None = None,
    short_rows: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """The one account snapshot shape, used by both REST and the socket."""
    ts = server_timestamp or datetime.now(timezone.utc)
    return {
        "portfolio_version": int(val.portfolio_version),
        "server_timestamp": ts.isoformat(),
        "game_id": str(game.id),
        "game_participant_id": str(val.game_participant_id),
        "reason": reason,
        # --- authoritative cash buckets -------------------------------------
        "available_cash": str(val.available_cash),
        "order_reserved_cash": str(val.order_reserved_cash),
        "short_margin_locked": str(val.short_margin_locked),
        "short_proceeds_locked": str(val.short_proceeds_locked),
        "reserved_cash_total": str(val.reserved_cash_total),
        "unfunded_settlement_debt": str(val.unfunded_settlement_debt),
        # --- authoritative P&L ---------------------------------------------
        "realized_pnl": str(val.realized_pnl),
        # --- mark-to-market view -------------------------------------------
        "unrealized_long_pnl": str(val.unrealized_long_pnl),
        "unrealized_short_pnl": str(val.unrealized_short_pnl),
        "unrealized_pnl_total": str(val.unrealized_pnl_total),
        "long_market_value": str(val.long_market_value),
        "short_liability": str(val.short_liability),
        "executable_pnl_total": str(val.executable_pnl_total),
        "net_worth": str(val.net_worth),
        "initial_net_worth": str(game.initial_net_worth),
        "net_pnl": str(val.net_pnl),
        "return_pct": str(val.return_pct),
        # --- rows ----------------------------------------------------------
        "long_holdings": long_rows or [],
        "short_positions": short_rows or [],
        # --- freshness -----------------------------------------------------
        "replay_snapshot_versions": val.replay_snapshot_versions or {},
        "price_map_fingerprint": val.price_map_fingerprint,
        "as_of": (val.as_of or ts).isoformat(),
    }


async def build_account_snapshot(
    session: AsyncSession,
    *,
    game: Game,
    participant_id: uuid.UUID,
    reason: str = "SNAPSHOT",
    snapshot_map_override: dict | None = None,
) -> dict[str, Any]:
    """Compute the complete snapshot for one participant, from one price map.

    The tick passes its immutable versioned map; valuation revalidates it
    against committed reference rows before publishing an account snapshot.
    """
    use_final = game.status == "COMPLETED"
    val = await compute_participant_valuation(
        session,
        game_id=game.id,
        game_participant_id=participant_id,
        initial_net_worth=game.initial_net_worth,
        use_final_settlement_price=use_final,
        fee_bps=game.transaction_fee_bps,
        snapshot_map_override=snapshot_map_override,
    )
    long_rows, short_rows = await _position_rows(
        session, game=game, participant_id=participant_id, val=val
    )
    for row in long_rows + short_rows:
        row["replay_snapshot_version"] = (val.replay_snapshot_versions or {}).get(row["stock_id"])
    return valuation_payload(
        val, game=game, reason=reason, long_rows=long_rows, short_rows=short_rows
    )


async def _position_rows(
    session: AsyncSession,
    *,
    game: Game,
    participant_id: uuid.UUID,
    val: ParticipantValuation,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Join the valuation rows to the identity/quote columns the API publishes.

    One query for the whole account. The numbers in the rows come from ``val`` --
    the same valuation that produced the totals -- so a row can never disagree with
    the summary above it.
    """
    from app.models.portfolio import PlayerStockHolding
    from app.models.shorting import ShortPosition
    from app.modules.shorting.service import compute_short_position_metrics

    rows = (
        await session.execute(
            select(
                Stock.id, Stock.symbol, Stock.company_name,
                MarketReferencePrice.has_trades, MarketReferencePrice.last_traded_price,
                PlayerStockHolding.available_shares, PlayerStockHolding.reserved_shares,
                ShortPosition,
            )
            .join(MarketReferencePrice, MarketReferencePrice.stock_id == Stock.id)
            .outerjoin(
                PlayerStockHolding,
                (PlayerStockHolding.stock_id == Stock.id)
                & (PlayerStockHolding.game_participant_id == participant_id),
            )
            .outerjoin(
                ShortPosition,
                (ShortPosition.stock_id == Stock.id)
                & (ShortPosition.game_participant_id == participant_id),
            )
            .where(
                Stock.game_id == game.id,
                MarketReferencePrice.game_id == game.id,
                # Only instruments this participant could have a row for. The old
                # query scanned every stock in the game for every account, which
                # made a sync cost grow with the instrument list rather than with
                # the account.
                or_(
                    PlayerStockHolding.id.is_not(None),
                    ShortPosition.id.is_not(None),
                ),
            )
            .order_by(Stock.symbol)
        )
    ).all()

    long_rows: list[dict[str, Any]] = []
    short_rows: list[dict[str, Any]] = []
    for stock_id, symbol, company, has_trades, ltp, avail, res, short_pos in rows:
        ltp_str = str(ltp) if has_trades and ltp is not None else None
        # A symbol can hold both books; the valuation list has one entry per side.
        long_side = next(
            (p for p in (val.positions or []) if p.symbol == symbol and p.position_side == "LONG"),
            None,
        )
        short_side = next(
            (p for p in (val.positions or []) if p.symbol == symbol and p.position_side == "SHORT"),
            None,
        )
        if long_side is not None:
            long_rows.append(
                _long_payload(
                    long_side,
                    stock_id=str(stock_id),
                    company_name=company,
                    position_id=f"{game.id}:{stock_id}:LONG",
                    available=int(avail or 0),
                    reserved=int(res or 0),
                    has_trades=bool(has_trades),
                    last_traded_price=ltp_str,
                )
            )
        # A closed book stays in the payload with quantity 0. The positions table
        # filters it out, but "the position is now zero" is information the client
        # needs in order to delete the row -- and an absent row cannot be told apart
        # from "this instrument was never held".
        if long_side is None and avail is not None:
            long_rows.append(
                _zero_long_payload(
                    stock_id=str(stock_id),
                    symbol=symbol,
                    company_name=company,
                    position_id=f"{game.id}:{stock_id}:LONG",
                    has_trades=bool(has_trades),
                    last_traded_price=ltp_str,
                )
            )
        if short_side is None and short_pos is not None and short_pos.borrowed_shares <= 0:
            short_rows.append(
                _zero_short_payload(
                    stock_id=str(stock_id),
                    symbol=symbol,
                    company_name=company,
                    position_id=f"{game.id}:{stock_id}:SHORT",
                    margin=compute_short_position_metrics(
                        short_pos, ZERO, game.maintenance_margin_ratio
                    ),
                    has_trades=bool(has_trades),
                    last_traded_price=ltp_str,
                )
            )
        if short_side is not None:
            margin = compute_short_position_metrics(
                short_pos, short_side.mark_price, game.maintenance_margin_ratio
            ) if short_pos is not None else {}
            short_rows.append(
                _short_payload(
                    short_side,
                    stock_id=str(stock_id),
                    company_name=company,
                    position_id=f"{game.id}:{stock_id}:SHORT",
                    margin=margin,
                    has_trades=bool(has_trades),
                    last_traded_price=ltp_str,
                )
            )
    return long_rows, short_rows


async def record_account_change(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    participant_id: uuid.UUID,
    reason: str,
) -> PortfolioSyncEvent:
    """Record that an account changed, in the SAME transaction as the change.

    The version is read from the locked portfolio row, so it is the version the
    mutation produced. The row rolls back with the mutation: there is no event for
    money that did not move.
    """
    portfolio = (
        await session.execute(
            select(PlayerPortfolio).where(PlayerPortfolio.game_participant_id == participant_id)
        )
    ).scalar_one_or_none()
    version = int(portfolio.version or 0) if portfolio is not None else 0
    event = PortfolioSyncEvent(
        game_id=game_id,
        game_participant_id=participant_id,
        portfolio_version=version,
        reason=reason[:48],
    )
    session.add(event)
    await session.flush()
    return event


async def publish_pending_account_syncs(
    session: AsyncSession,
    *,
    game_id: uuid.UUID,
    hub,
    phase: str,
    game_elapsed_ms: int,
    limit: int = 500,
    snapshot_map_override: dict | None = None,
    budget_ms: float | None = 250.0,
) -> int:
    """Publish one complete snapshot per recorded change, newest version last.

    Called AFTER the financial transaction commits. Each event costs one valuation
    computation, which is a bounded read of the participant's own rows -- not a
    scan of the game -- so the cost is proportional to the number of accounts that
    actually changed, never to the number of participants or to the tick rate.
    Measured: 3.5-4.8 ms per account from 100 to 500 seated participants (see
    ``docs/LOAD_TEST_RESULTS.md``).

    ``budget_ms`` keeps a pathological tick (a liquidation wave, say) from
    overrunning the 1 s tick period: work stops when the budget is spent and the
    remaining events stay in the outbox for the next tick. That is safe because the
    snapshot is rebuilt from committed state, so a deferred event publishes the
    *current* account, not a stale one -- and because the client keeps only the
    newest version, collapsing several events for one participant into one snapshot
    loses nothing a participant could observe.

    Returns the number of snapshots published.
    """
    import time as _time

    started = _time.monotonic()
    events = (
        await session.execute(
            select(PortfolioSyncEvent)
            .where(PortfolioSyncEvent.game_id == game_id)
            .order_by(PortfolioSyncEvent.created_at, PortfolioSyncEvent.id)
            .limit(limit)
        )
    ).scalars().all()
    if not events:
        return 0

    game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one()
    published = 0
    # Publish in version order per participant; the client keeps the newest.
    latest: dict[uuid.UUID, PortfolioSyncEvent] = {}
    ordered: list[uuid.UUID] = []
    for event in events:
        current = latest.get(event.game_participant_id)
        if current is None:
            ordered.append(event.game_participant_id)
            latest[event.game_participant_id] = event
        elif event.portfolio_version >= current.portfolio_version:
            latest[event.game_participant_id] = event

    served: set[uuid.UUID] = set()
    for pid in ordered:
        event = latest[pid]
        if budget_ms is not None and served and (_time.monotonic() - started) * 1000.0 > budget_ms:
            break
        served.add(pid)
        snapshot = await build_account_snapshot(
            session,
            game=game,
            participant_id=pid,
            reason=event.reason,
            snapshot_map_override=snapshot_map_override,
        )
        await hub.send_private_to_participant(
            game_id=game_id,
            game_participant_id=pid,
            event="PORTFOLIO_SNAPSHOT",
            phase=phase,
            game_elapsed_ms=game_elapsed_ms,
            payload=snapshot,
        )
        published += 1

    # Remove exactly the events whose participant was served; anything deferred
    # stays queued for the next tick.
    for event in events:
        if event.game_participant_id in served:
            await session.delete(event)
    await session.flush()
    return published


async def quote_versions_for_game(
    session: AsyncSession, game_id: uuid.UUID, *, expected_versions: dict | None = None
) -> dict[str, Any]:
    """Quote metadata tied to the same replay revisions as the valuation."""
    rows = (
        await session.execute(
            select(
                Stock.id,
                Stock.symbol,
                MarketReferencePrice.replay_price,
                MarketReferencePrice.replay_snapshot_version,
                MarketReferencePrice.replay_captured_at,
                MarketReferencePrice.best_bid,
                MarketReferencePrice.best_ask,
                MarketReferencePrice.quote_published_at,
                MarketReferencePrice.quote_version,
                MarketReferencePrice.quote_replay_sequence_no,
            )
            .join(
                MarketReferencePrice,
                (MarketReferencePrice.stock_id == Stock.id)
                & (MarketReferencePrice.game_id == game_id),
            )
            .where(Stock.game_id == game_id)
        )
    ).all()
    out: dict[str, Any] = {}
    for stock_id, symbol, mark, snapshot_version, captured_at, bid, ask, updated, version, replay_sequence_no in rows:
        expected = (expected_versions or {}).get(str(stock_id))
        if expected is not None and (captured_at is None or expected != snapshot_version):
            from app.core.exceptions import OrderValidationError
            raise OrderValidationError("Quote replay snapshot was superseded.")
        out[symbol] = {
            "replay_snapshot_version": snapshot_version if captured_at else None,
            "quote_version": int(version or 0),
            "replay_sequence_no": replay_sequence_no,
            "mark_price": str(mark) if captured_at is not None and mark is not None else None,
            "best_bid": str(bid) if bid is not None else None,
            "best_ask": str(ask) if ask is not None else None,
            "quote_timestamp": updated.isoformat() if updated else None,
        }
    return out
