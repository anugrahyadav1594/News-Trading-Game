"""Persist the participant-driven live price next to the historical reference.

Two representations of the market, side by side and never merged:

* ``fundamental_ref_price`` stays the immutable historical reference derived from
  the replayed dataset record;
* the new ``order_flow_*`` columns hold the participant-impact overlay.

Keeping the overlay in its own columns means the reference cannot be overwritten
by trading, the live price is reproducible from (reference, fills, alpha), and the
frontend can draw historical candles plus a separate live overlay.

Revision ID: 20261207_0009
Revises: 20261206_0008
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "20261207_0009"
down_revision: Union[str, None] = "20261206_0008"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # Configurable impact coefficient, defaulting to the 2% the brief specifies.
    # Audit trail for the unified SELL decision (long sale vs short sale).
    op.add_column(
        "orders",
        sa.Column("sell_resolution", sa.String(length=240), nullable=True),
    )
    op.add_column(
        "orders",
        sa.Column("long_available_at_submit", sa.Integer(), nullable=True),
    )
    op.add_column(
        "games",
        sa.Column(
            "simulation_impact_alpha",
            sa.Numeric(8, 6),
            nullable=False,
            server_default="0.020000",
        ),
    )
    # Live simulated price = reference * (1 + alpha * tanh(decayed net flow)).
    op.add_column(
        "market_reference_prices",
        sa.Column("live_simulated_price", sa.Numeric(18, 4), nullable=True),
    )
    # Decayed executed flow, persisted so the value is auditable after the fact.
    op.add_column(
        "market_reference_prices",
        sa.Column("impact_net_quantity", sa.Numeric(20, 6), nullable=False, server_default="0"),
    )
    op.add_column(
        "market_reference_prices",
        sa.Column("impact_buy_quantity", sa.Numeric(20, 6), nullable=False, server_default="0"),
    )
    op.add_column(
        "market_reference_prices",
        sa.Column("impact_sell_quantity", sa.Numeric(20, 6), nullable=False, server_default="0"),
    )
    op.add_column(
        "market_reference_prices",
        sa.Column("impact_alpha", sa.Numeric(8, 6), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("orders", "long_available_at_submit")
    op.drop_column("orders", "sell_resolution")
    op.drop_column("games", "simulation_impact_alpha")
    for column in (
        "impact_alpha",
        "impact_sell_quantity",
        "impact_buy_quantity",
        "impact_net_quantity",
        "live_simulated_price",
    ):
        op.drop_column("market_reference_prices", column)
