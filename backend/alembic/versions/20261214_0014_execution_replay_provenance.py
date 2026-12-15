"""Record replay provenance for executions; historical rows remain unknown.

Revision ID: 20261214_0014
Revises: 20261211_0013
"""
from alembic import op
import sqlalchemy as sa

revision = "20261214_0014"
down_revision = "20261211_0013"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for table in ("trades", "order_executions"):
        op.add_column(table, sa.Column("replay_sequence_no", sa.BigInteger(), nullable=True))
        op.add_column(table, sa.Column("replay_price", sa.Numeric(18, 4), nullable=True))


def downgrade() -> None:
    for table in ("order_executions", "trades"):
        op.drop_column(table, "replay_price")
        op.drop_column(table, "replay_sequence_no")
