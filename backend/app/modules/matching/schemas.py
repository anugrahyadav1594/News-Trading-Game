import uuid
from datetime import datetime
from decimal import Decimal
from pydantic import BaseModel, Field


#: The single order-entry action a participant presses. "SELL" is deliberately
#: ambiguous: the server resolves it against the live position (long sale when
#: shares are held, short sale when the position is flat) and never trusts the
#: client's view of its own holdings.
ORDER_ACTIONS = ("BUY", "SELL")

_ACTION_TO_INTENT = {
    "BUY": "BUY_LONG",
}


class PlaceOrderRequest(BaseModel):
    symbol: str = Field(min_length=1, max_length=20)
    #: Preferred field: BUY or SELL. ``intent`` stays supported for the internal
    #: closing flows (BUY_TO_COVER / SELL_LONG) and for existing clients.
    action: str | None = Field(default=None, description="BUY | SELL")
    intent: str | None = Field(
        default=None, description="BUY_LONG | SELL_LONG | SHORT_SELL | BUY_TO_COVER"
    )
    price_type: str = Field(description="MARKET | LIMIT")
    quantity: int = Field(gt=0, le=1000000)
    limit_price: Decimal | None = Field(default=None, gt=Decimal("0"))
    time_in_force: str = Field(default="GTC", description="GTC | IOC | GTD")
    expires_in_sec: int | None = Field(default=None, ge=5, le=2700)
    client_order_id: str | None = Field(default=None, max_length=128)

    @property
    def is_sell_action(self) -> bool:
        """True when the caller asked for a SELL without pinning an intent."""
        return (self.action or "").strip().upper() == "SELL" and not (self.intent or "").strip()

    def resolved_action(self) -> str:
        """BUY or SELL, from either ``action`` or an existing ``intent``."""
        action = (self.action or "").strip().upper()
        if action in ORDER_ACTIONS:
            return action
        intent = (self.intent or "").strip().upper()
        if intent in ("BUY_LONG", "BUY_TO_COVER"):
            return "BUY"
        if intent in ("SELL_LONG", "SHORT_SELL"):
            return "SELL"
        return action


class SquareOffRequest(BaseModel):
    """One-click close of an entire open position.

    Only ``note`` is player-supplied; the side, quantity, price type and time in
    force are all derived server-side from the locked position. A test/debug caller
    may pin the closing side to prove the server does not trust it, in which case
    a mismatch is rejected rather than obeyed.
    """

    note: str | None = Field(default=None, max_length=160)
    expected_side: str | None = Field(default=None, description="LONG | SHORT (optional assertion)")


class ModifyOrderRequest(BaseModel):
    quantity: int = Field(gt=0, le=1000000)
    limit_price: Decimal = Field(gt=Decimal("0"))
    client_order_id: str | None = Field(default=None, max_length=128)


class OrderResponse(BaseModel):
    id: uuid.UUID
    game_id: uuid.UUID
    stock_id: uuid.UUID
    symbol: str
    client_order_id: str
    sequence_num: int
    intent: str
    side: str
    price_type: str
    time_in_force: str
    limit_price: Decimal | None
    collar_price: Decimal | None
    quantity: int
    filled_quantity: int
    remaining_quantity: int
    avg_fill_price: Decimal | None
    status: str
    cancel_reason: str | None
    remark: str | None = None
    #: Set when the server resolved a unified SELL: why it chose a long sale or a
    #: short sale, and how much long quantity was available at that moment.
    sell_resolution: str | None = None
    long_available_at_submit: int | None = None
    is_forced_liquidation: bool
    expires_at: datetime | None
    created_at: datetime
    updated_at: datetime
