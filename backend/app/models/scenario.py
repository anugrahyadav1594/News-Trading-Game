import uuid
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

from sqlalchemy import BigInteger, DateTime, ForeignKey, Index, Integer, Numeric, String, Text, UniqueConstraint
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class MarketScenario(Base):
    """Immutable, versioned scenario definition approved for future games."""

    __tablename__ = "market_scenarios"
    __table_args__ = (
        UniqueConstraint("scenario_key", "version", name="uq_market_scenario_version"),
        Index("ix_market_scenario_status", "status", "scenario_key"),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    scenario_key: Mapped[str] = mapped_column(String(80), nullable=False)
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    status: Mapped[str] = mapped_column(String(24), nullable=False, default="DRAFT")
    duration_sec: Mapped[int] = mapped_column(Integer, nullable=False)
    history_minutes: Mapped[int] = mapped_column(Integer, nullable=False, default=120)
    default_seed: Mapped[int] = mapped_column(BigInteger, nullable=False, default=1)
    definition: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, default=dict)
    created_by_admin_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id"), nullable=True)
    approved_by_admin_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class MarketTrajectoryPoint(Base):
    """A persisted point in a game's pre-generated, authoritative scenario path."""

    __tablename__ = "market_trajectory_points"
    __table_args__ = (
        UniqueConstraint("game_id", "stock_id", "elapsed_sec", name="uq_market_trajectory_game_stock_time"),
        Index("ix_market_trajectory_replay", "game_id", "elapsed_sec"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    game_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("games.id", ondelete="CASCADE"), nullable=False)
    stock_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("stocks.id", ondelete="CASCADE"), nullable=False)
    elapsed_sec: Mapped[int] = mapped_column(Integer, nullable=False)
    reference_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    volatility_regime: Mapped[str] = mapped_column(String(64), nullable=False, default="NORMAL")
    event_ids: Mapped[list[str]] = mapped_column(JSONB, nullable=False, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)


class ScenarioNewsSchedule(Base):
    """Scenario news is copied to a game at initialization; only released items are public."""

    __tablename__ = "scenario_news_schedule"
    __table_args__ = (
        UniqueConstraint("game_id", "event_key", name="uq_scenario_news_game_event"),
        Index("ix_scenario_news_due", "game_id", "scheduled_game_sec", "released_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    game_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("games.id", ondelete="CASCADE"), nullable=False)
    scenario_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("market_scenarios.id"), nullable=False)
    news_event_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("news_events.id"), nullable=True)
    event_key: Mapped[str] = mapped_column(String(96), nullable=False)
    scheduled_game_sec: Mapped[int] = mapped_column(Integer, nullable=False)
    event_snapshot: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, default=dict)
    released_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class MarketAdminOverride(Base):
    """Append-only audit trail for explicit administrator changes to a live scenario."""

    __tablename__ = "market_admin_overrides"
    __table_args__ = (Index("ix_market_override_game_time", "game_id", "created_at"),)

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    game_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("games.id", ondelete="CASCADE"), nullable=False)
    admin_user_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id"), nullable=False)
    override_type: Mapped[str] = mapped_column(String(48), nullable=False)
    reason: Mapped[str] = mapped_column(Text, nullable=False)
    before_state: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, default=dict)
    after_state: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
