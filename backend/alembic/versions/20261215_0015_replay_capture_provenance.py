"""Add replay capture time and source provenance; historic values remain unknown.

Revision ID: 20261215_0015
Revises: 20261214_0014
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import UUID

revision = "20261215_0015"
down_revision = "20261214_0014"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for table in ("trades", "order_executions"):
        op.add_column(table, sa.Column("replay_captured_at", sa.DateTime(timezone=True), nullable=True))
        op.add_column(table, sa.Column("replay_dataset_id", UUID(as_uuid=True), nullable=True))
        op.add_column(table, sa.Column("replay_source_sequence_no", sa.BigInteger(), nullable=True))


def downgrade() -> None:
    for table in ("order_executions", "trades"):
        op.drop_column(table, "replay_source_sequence_no")
        op.drop_column(table, "replay_dataset_id")
        op.drop_column(table, "replay_captured_at")
