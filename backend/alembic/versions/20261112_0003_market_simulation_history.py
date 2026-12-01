"""Persist simulated price series metadata and market tick cursor.

Revision ID: 20261112_0003
Revises: 20261112_0002
Create Date: 2026-11-12
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = "20261112_0003"
down_revision: Union[str, None] = "20261112_0002"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("market_reference_prices", sa.Column("last_simulation_bucket", sa.DateTime(timezone=True), nullable=True))
    op.add_column("market_price_history", sa.Column("is_pre_session", sa.Boolean(), nullable=False, server_default=sa.false()))
    op.add_column("market_price_history", sa.Column("event_markers", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default=sa.text("'[]'::jsonb")))
    op.alter_column("market_price_history", "is_pre_session", server_default=None)
    op.alter_column("market_price_history", "event_markers", server_default=None)


def downgrade() -> None:
    op.drop_column("market_price_history", "event_markers")
    op.drop_column("market_price_history", "is_pre_session")
    op.drop_column("market_reference_prices", "last_simulation_bucket")
