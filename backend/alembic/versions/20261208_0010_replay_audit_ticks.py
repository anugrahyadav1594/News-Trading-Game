"""Replay audit ledger: one row per instrument per replay tick.

Adds ``replay_audit_ticks`` so every price the engine serves can be explained
after the fact — dataset, source sequence, previous close, current OHLC,
reference, live price, applied flow/impact, tick number and the worker that wrote
it — together with a classification of any discontinuity.

Purely additive: no existing column or row is touched, and the worker prunes old
ticks, so the table stays small.

Revision ID: 20261208_0010
Revises: 20261207_0009
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "20261208_0010"
down_revision: Union[str, None] = "20261207_0009"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "replay_audit_ticks",
        sa.Column("id", sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column("game_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("stock_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("symbol", sa.String(length=32), nullable=False),
        sa.Column("dataset_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("replay_tick", sa.BigInteger(), nullable=False),
        sa.Column("simulation_worker_id", sa.String(length=64), nullable=False),
        sa.Column("simulated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("source_sequence", sa.Integer(), nullable=True),
        sa.Column("previous_sequence", sa.Integer(), nullable=True),
        sa.Column("previous_close", sa.Numeric(18, 4), nullable=True),
        sa.Column("current_open", sa.Numeric(18, 4), nullable=True),
        sa.Column("current_high", sa.Numeric(18, 4), nullable=True),
        sa.Column("current_low", sa.Numeric(18, 4), nullable=True),
        sa.Column("current_close", sa.Numeric(18, 4), nullable=True),
        sa.Column("reference_price", sa.Numeric(18, 4), nullable=True),
        sa.Column("live_price", sa.Numeric(18, 4), nullable=True),
        sa.Column("net_executed_flow", sa.Numeric(20, 6), nullable=True),
        sa.Column("impact_fraction", sa.Numeric(12, 8), nullable=True),
        sa.Column("impact_alpha", sa.Numeric(8, 6), nullable=True),
        sa.Column("gap_pct", sa.Numeric(12, 6), nullable=True),
        sa.Column("anomaly", sa.String(length=32), nullable=False, server_default="NONE"),
        sa.Column("anomaly_detail", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["game_id"], ["games.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["stock_id"], ["stocks.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["dataset_id"], ["market_data_sets.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "game_id", "stock_id", "replay_tick", name="uq_replay_audit_game_stock_tick"
        ),
    )
    op.create_index(
        "ix_replay_audit_game_stock",
        "replay_audit_ticks",
        ["game_id", "stock_id", "replay_tick"],
    )


def downgrade() -> None:
    op.drop_index("ix_replay_audit_game_stock", table_name="replay_audit_ticks")
    op.drop_table("replay_audit_ticks")
