"""Add versioned scenario definitions, deterministic trajectories, and event schedules.

Revision ID: 20261112_0005
Revises: 20261112_0004
Create Date: 2026-11-12
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = "20261112_0005"
down_revision: Union[str, None] = "20261112_0004"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "market_scenarios",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("scenario_key", sa.String(length=80), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(length=160), nullable=False),
        sa.Column("description", sa.Text(), nullable=False),
        sa.Column("status", sa.String(length=24), nullable=False),
        sa.Column("duration_sec", sa.Integer(), nullable=False),
        sa.Column("history_minutes", sa.Integer(), nullable=False),
        sa.Column("default_seed", sa.BigInteger(), nullable=False),
        sa.Column("definition", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("created_by_admin_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("approved_by_admin_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("approved_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(["created_by_admin_id"], ["users.id"]),
        sa.ForeignKeyConstraint(["approved_by_admin_id"], ["users.id"]),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_market_scenarios")),
        sa.UniqueConstraint("scenario_key", "version", name="uq_market_scenario_version"),
    )
    op.create_index("ix_market_scenario_status", "market_scenarios", ["status", "scenario_key"], unique=False)

    op.add_column("games", sa.Column("scenario_id", postgresql.UUID(as_uuid=True), nullable=True))
    op.add_column("games", sa.Column("scenario_version", sa.Integer(), nullable=True))
    op.add_column("games", sa.Column("scenario_seed", sa.BigInteger(), nullable=True))
    op.add_column("games", sa.Column("trajectory_generated_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("games", sa.Column("market_history_minutes", sa.Integer(), server_default="120", nullable=False))
    op.create_foreign_key("fk_games_scenario_id_market_scenarios", "games", "market_scenarios", ["scenario_id"], ["id"])
    op.alter_column("games", "market_history_minutes", server_default=None)

    op.create_table(
        "market_trajectory_points",
        sa.Column("id", sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column("game_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("stock_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("elapsed_sec", sa.Integer(), nullable=False),
        sa.Column("reference_price", sa.Numeric(18, 4), nullable=False),
        sa.Column("volatility_regime", sa.String(length=64), nullable=False),
        sa.Column("event_ids", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["game_id"], ["games.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["stock_id"], ["stocks.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_market_trajectory_points")),
        sa.UniqueConstraint("game_id", "stock_id", "elapsed_sec", name="uq_market_trajectory_game_stock_time"),
    )
    op.create_index("ix_market_trajectory_replay", "market_trajectory_points", ["game_id", "elapsed_sec"], unique=False)

    op.create_table(
        "scenario_news_schedule",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("game_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("scenario_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("news_event_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("event_key", sa.String(length=96), nullable=False),
        sa.Column("scheduled_game_sec", sa.Integer(), nullable=False),
        sa.Column("event_snapshot", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("released_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(["game_id"], ["games.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["scenario_id"], ["market_scenarios.id"]),
        sa.ForeignKeyConstraint(["news_event_id"], ["news_events.id"]),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_scenario_news_schedule")),
        sa.UniqueConstraint("game_id", "event_key", name="uq_scenario_news_game_event"),
    )
    op.create_index("ix_scenario_news_due", "scenario_news_schedule", ["game_id", "scheduled_game_sec", "released_at"], unique=False)

    op.create_table(
        "market_admin_overrides",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("game_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("admin_user_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("override_type", sa.String(length=48), nullable=False),
        sa.Column("reason", sa.Text(), nullable=False),
        sa.Column("before_state", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("after_state", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["game_id"], ["games.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["admin_user_id"], ["users.id"]),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_market_admin_overrides")),
    )
    op.create_index("ix_market_override_game_time", "market_admin_overrides", ["game_id", "created_at"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_market_override_game_time", table_name="market_admin_overrides")
    op.drop_table("market_admin_overrides")
    op.drop_index("ix_scenario_news_due", table_name="scenario_news_schedule")
    op.drop_table("scenario_news_schedule")
    op.drop_index("ix_market_trajectory_replay", table_name="market_trajectory_points")
    op.drop_table("market_trajectory_points")
    op.drop_constraint("fk_games_scenario_id_market_scenarios", "games", type_="foreignkey")
    op.drop_column("games", "market_history_minutes")
    op.drop_column("games", "trajectory_generated_at")
    op.drop_column("games", "scenario_seed")
    op.drop_column("games", "scenario_version")
    op.drop_column("games", "scenario_id")
    op.drop_index("ix_market_scenario_status", table_name="market_scenarios")
    op.drop_table("market_scenarios")
