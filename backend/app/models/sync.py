"""Durable "this account changed" events.

Why a table rather than a direct broadcast
------------------------------------------
The private portfolio snapshot must reach the participant with a version the client
can compare, and it must be published **after** the financial transaction commits --
never before, because a client that reacts to a frame must be able to read the
committed state.

Writing a row in the same transaction as the mutation gives exactly those two
properties:

* the row exists if and only if the money moved (it rolls back with the mutation);
* a single dispatcher can publish each event once, in version order, after commit.

The (game, participant, version) triple is the identity the client uses to reject
out-of-order frames: a snapshot whose version is not newer than the one it already
holds is discarded rather than applied.
"""

import uuid
from datetime import datetime

from sqlalchemy import BigInteger, DateTime, ForeignKey, Index, String
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base
from app.models.market import utcnow


class PortfolioSyncEvent(Base):
    __tablename__ = "portfolio_sync_events"
    __table_args__ = (
        Index("ix_portfolio_sync_events_created", "created_at", "id"),
        Index("ix_portfolio_sync_events_participant", "game_participant_id", "portfolio_version"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    game_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("games.id", ondelete="CASCADE"), nullable=False
    )
    game_participant_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("game_participants.id", ondelete="CASCADE"),
        nullable=False,
    )
    portfolio_version: Mapped[int] = mapped_column(BigInteger, nullable=False)
    reason: Mapped[str] = mapped_column(String(48), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utcnow
    )
