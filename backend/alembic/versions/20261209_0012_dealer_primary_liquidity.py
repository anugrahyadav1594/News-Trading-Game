"""The simulated dealer is the price source for a CSV session.

Background
----------
A session is now priced by admin-uploaded CSV datasets, and the dealer publishes
the quote for every instrument from that tape. Player orders still meet each other
first (price-time priority on the real book), but the *residual* used to be
cancelled for want of liquidity. In a tournament with a few hundred participants
spread over five instruments that left most orders unfilled, and in a one-seat
game it left them all unfilled.

The engine now lets the dealer absorb the residual for a dataset-backed
instrument, at the published touch. That is a product decision about *liquidity*,
not about accounting: the fill still goes through the same ledger, share,
borrow-pool and margin routines as a player-versus-player trade.

Adds two knobs so the behaviour is explicit and can be audited per game rather
than living as a constant in the matching module:

* ``games.dealer_primary_liquidity`` (default true) -- whether the dealer absorbs
  the residual of an order on a dataset-backed instrument. Turning it off restores
  pure player-versus-player matching for a game.
* ``stocks.dealer_spread_bps`` (default 12) -- the half-spread the dealer quotes
  around the tape price for this instrument, in basis points.

Backwards compatibility
-----------------------
Both columns have server defaults and are nullable-free, so existing rows are
backfilled with the documented defaults and no application code has to handle
NULL. No table is dropped, no row is deleted, and no historical ledger entry is
touched.

Revision ID: 20261209_0012
Revises: 20261208_0011
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "20261209_0012"
down_revision: Union[str, None] = "20261208_0011"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "games",
        sa.Column(
            "dealer_primary_liquidity",
            sa.Boolean(),
            nullable=False,
            server_default=sa.true(),
        ),
    )
    op.add_column(
        "stocks",
        sa.Column(
            "dealer_spread_bps",
            sa.Numeric(8, 4),
            nullable=False,
            server_default="12.0000",
        ),
    )


def downgrade() -> None:
    op.drop_column("stocks", "dealer_spread_bps")
    op.drop_column("games", "dealer_primary_liquidity")
