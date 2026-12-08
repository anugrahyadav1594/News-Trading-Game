"""Positions: long and short in one stock are independent books.

Adds the two pieces the per-position square-off needs:

* ``games.allow_simultaneous_long_short`` now defaults to true -- the documented
  trading model lets a seat hold both sides, and they are accounted separately.
  Existing games are not rewritten: the column only changes its *default* for
  games created from now on. (An administrator can still turn it off per game.)
* ``orders.position_side`` records which book a closing order was raised against,
  so a square-off receipt is auditable and a later reconciliation can prove that
  the LONG close and the SHORT close were different positions rather than one
  netted quantity.

No new table: the two books already exist (``player_stock_holdings`` and
``short_positions``) and duplicating them would create a second accounting system.

Revision ID: 20261208_0011
Revises: 20261208_0010
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "20261208_0011"
down_revision: Union[str, None] = "20261208_0010"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.alter_column(
        "games",
        "allow_simultaneous_long_short",
        server_default=sa.true(),
        existing_type=sa.Boolean(),
        existing_nullable=False,
    )
    op.add_column(
        "orders",
        sa.Column("position_side", sa.String(length=8), nullable=True),
    )
    op.add_column(
        "orders",
        sa.Column("position_id", sa.String(length=64), nullable=True),
    )
    # Diagnostics lookup: "every close raised against this position".
    op.create_index(
        "ix_orders_position_id",
        "orders",
        ["position_id"],
        postgresql_where=sa.text("position_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_orders_position_id", table_name="orders")
    op.drop_column("orders", "position_id")
    op.drop_column("orders", "position_side")
    op.alter_column(
        "games",
        "allow_simultaneous_long_short",
        server_default=sa.false(),
        existing_type=sa.Boolean(),
        existing_nullable=False,
    )
