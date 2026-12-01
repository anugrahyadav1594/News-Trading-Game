"""Add administrator-configurable stochastic simulation controls.

Revision ID: 20261112_0004
Revises: 20261112_0003
Create Date: 2026-11-12
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "20261112_0004"
down_revision: Union[str, None] = "20261112_0003"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("games", sa.Column("simulation_volatility_scale", sa.Numeric(8, 4), nullable=False, server_default="1.0000"))
    op.add_column("games", sa.Column("simulation_sentiment_scale", sa.Numeric(8, 4), nullable=False, server_default="1.0000"))
    op.alter_column("games", "simulation_volatility_scale", server_default=None)
    op.alter_column("games", "simulation_sentiment_scale", server_default=None)


def downgrade() -> None:
    op.drop_column("games", "simulation_sentiment_scale")
    op.drop_column("games", "simulation_volatility_scale")
