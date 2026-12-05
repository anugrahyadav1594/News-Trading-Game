"""Persist immutable source OHLC per candle plus dataset validation audit fields.

Revision ID: 20261205_0007
Revises: 20261112_0006
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "20261205_0007"
down_revision: Union[str, None] = "20261112_0006"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # Dataset import audit (rejected rows are flagged, never repaired).
    op.add_column("market_data_sets", sa.Column("valid_record_count", sa.Integer(), nullable=False, server_default="0"))
    op.add_column("market_data_sets", sa.Column("rejected_record_count", sa.Integer(), nullable=False, server_default="0"))
    op.add_column(
        "market_data_sets",
        sa.Column("validation_summary", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default="{}"),
    )
    op.add_column("market_data_sets", sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=True))

    # Mapping provenance.
    op.add_column("game_stock_market_data", sa.Column("assigned_at", sa.DateTime(timezone=True), nullable=True))

    # Immutable per-candle source OHLC.
    for column in ("source_open", "source_high", "source_low", "source_close"):
        op.add_column("market_candles", sa.Column(column, sa.Numeric(18, 4), nullable=True))
    op.add_column("market_candles", sa.Column("source_volume", sa.BigInteger(), nullable=True))
    op.add_column("market_candles", sa.Column("finalized_at", sa.DateTime(timezone=True), nullable=True))
    op.create_index(
        "ix_market_candles_stock_final",
        "market_candles",
        ["game_id", "stock_id", "is_final", "candle_index"],
    )


def downgrade() -> None:
    op.drop_index("ix_market_candles_stock_final", table_name="market_candles")
    op.drop_column("market_candles", "finalized_at")
    op.drop_column("market_candles", "source_volume")
    for column in ("source_close", "source_low", "source_high", "source_open"):
        op.drop_column("market_candles", column)
    op.drop_column("game_stock_market_data", "assigned_at")
    op.drop_column("market_data_sets", "last_seen_at")
    op.drop_column("market_data_sets", "validation_summary")
    op.drop_column("market_data_sets", "rejected_record_count")
    op.drop_column("market_data_sets", "valid_record_count")
