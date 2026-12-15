"""Add explicit dealer quote publication provenance.

Revision ID: 20261216_0016
Revises: 20261215_0015
"""
from alembic import op
import sqlalchemy as sa

revision = "20261216_0016"
down_revision = "20261215_0015"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("market_reference_prices", sa.Column("quote_published_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("market_reference_prices", sa.Column("quote_version", sa.BigInteger(), nullable=False, server_default="0"))
    op.add_column("market_reference_prices", sa.Column("quote_replay_sequence_no", sa.BigInteger(), nullable=True))
    op.add_column("market_reference_prices", sa.Column("quote_replay_price", sa.Numeric(18, 4), nullable=True))
    op.add_column("market_reference_prices", sa.Column("quote_fingerprint", sa.String(64), nullable=True))


def downgrade() -> None:
    for name in ("quote_fingerprint", "quote_replay_price", "quote_replay_sequence_no", "quote_version", "quote_published_at"):
        op.drop_column("market_reference_prices", name)
