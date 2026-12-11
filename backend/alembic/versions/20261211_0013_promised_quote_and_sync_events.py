"""A promised close price, so the receipt matches the confirmation dialog.

Background
----------
A square-off is a two-step act: the server quotes a price, the participant
confirms, and an IOC order is submitted. The order used to be an *ordinary*
market order, so it was priced from scratch inside the matching engine -- which
re-derived the bid and ask from the tape around the mark, at twice the published
half-spread. The consequence was measurable and reported as an incident:

    preview 99.80  ->  printed 99.95  ->  realised -10.00 instead of -40.00

Three columns close that gap without a second accounting engine:

* ``orders.promised_price`` -- the price the participant was shown and confirmed.
* ``orders.promised_quote_fingerprint`` -- a content hash of the quote (bid, ask,
  mark, version) that price was computed from.
* ``portfolio_sync_events`` -- a durable record that a participant's account
  changed, used to publish one complete, versioned account snapshot *after* the
  financial transaction committed (see ``modules/accounting/sync.py``).

The dealer now prints at the promised price when the quote it re-reads under the
per-stock matching lock still hashes the same. When it does not, the fill takes the
live touch and the order records that the promise could not be kept; a stale quote
is never silently treated as current.

Backwards compatibility
-----------------------
All three additions are additive: nullable columns and a new table. Existing rows
keep NULL, which the engine already means by "no promise made". No column is
renamed, no row is deleted, and no historical execution is touched.

Revision ID: 20261211_0013
Revises: 20261209_0012
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "20261211_0013"
down_revision: Union[str, None] = "20261209_0012"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "orders",
        sa.Column("promised_price", sa.Numeric(18, 4), nullable=True),
    )
    op.add_column(
        "orders",
        sa.Column("promised_quote_fingerprint", sa.String(length=32), nullable=True),
    )

    op.create_table(
        "portfolio_sync_events",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            primary_key=True,
            server_default=sa.text("gen_random_uuid()"),
        ),
        sa.Column(
            "game_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("games.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "game_participant_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("game_participants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("portfolio_version", sa.BigInteger(), nullable=False),
        sa.Column("reason", sa.String(length=48), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
    )
    # The dispatcher polls by id, oldest first, so it can publish exactly the
    # events that no other process has published yet.
    op.create_index(
        "ix_portfolio_sync_events_created",
        "portfolio_sync_events",
        ["created_at", "id"],
    )
    op.create_index(
        "ix_portfolio_sync_events_participant",
        "portfolio_sync_events",
        ["game_participant_id", "portfolio_version"],
    )


def downgrade() -> None:
    op.drop_index("ix_portfolio_sync_events_participant", table_name="portfolio_sync_events")
    op.drop_index("ix_portfolio_sync_events_created", table_name="portfolio_sync_events")
    op.drop_table("portfolio_sync_events")
    op.drop_column("orders", "promised_quote_fingerprint")
    op.drop_column("orders", "promised_price")
