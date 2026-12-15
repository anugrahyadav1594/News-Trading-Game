"""Persist the worker-published replay execution snapshot.

Revision ID: 20261217_0017
Revises: 20261216_0016
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import UUID

revision = "20261217_0017"
down_revision = "20261216_0016"
branch_labels = None
depends_on = None


def upgrade() -> None:
    table = "market_reference_prices"
    for column in (
        sa.Column("replay_sequence_no", sa.BigInteger(), nullable=True),
        sa.Column("replay_price", sa.Numeric(18, 4), nullable=True),
        sa.Column("replay_captured_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("replay_dataset_id", UUID(as_uuid=True), nullable=True),
        sa.Column("replay_source_sequence_no", sa.BigInteger(), nullable=True),
        sa.Column("replay_market_elapsed_sec", sa.BigInteger(), nullable=True),
        sa.Column("replay_formation_elapsed_sec", sa.Integer(), nullable=True),
        sa.Column("replay_snapshot_version", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("quote_replay_snapshot_version", sa.BigInteger(), nullable=True),
    ):
        op.add_column(table, column)


def downgrade() -> None:
    for name in ("quote_replay_snapshot_version", "replay_snapshot_version",
                 "replay_formation_elapsed_sec", "replay_market_elapsed_sec",
                 "replay_source_sequence_no", "replay_dataset_id", "replay_captured_at",
                 "replay_price", "replay_sequence_no"):
        op.drop_column("market_reference_prices", name)
