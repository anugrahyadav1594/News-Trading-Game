"""Add an order remark so closing executions can be labelled (e.g. SQUARE OFF).

Revision ID: 20261206_0008
Revises: 20261205_0007
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "20261206_0008"
down_revision: Union[str, None] = "20261205_0007"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # Nullable on purpose: every historical order keeps a NULL remark and renders
    # exactly as it did before, while square-off closings can carry "SQUARE OFF".
    op.add_column("orders", sa.Column("remark", sa.String(length=32), nullable=True))


def downgrade() -> None:
    op.drop_column("orders", "remark")
