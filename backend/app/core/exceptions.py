from typing import Any


class ExchangeError(Exception):
    status_code: int = 400
    code: str = "EXCHANGE_ERROR"

    def __init__(self, message: str, *, code: str | None = None, status_code: int | None = None, details: dict[str, Any] | None = None):
        super().__init__(message)
        self.message = message
        if code is not None:
            self.code = code
        if status_code is not None:
            self.status_code = status_code
        self.details = details or {}


class AuthenticationError(ExchangeError):
    status_code = 401
    code = "AUTHENTICATION_FAILED"


class ForbiddenActionError(ExchangeError):
    status_code = 403
    code = "FORBIDDEN_ACTION"


class ResourceNotFoundError(ExchangeError):
    status_code = 404
    code = "RESOURCE_NOT_FOUND"


class DuplicateAccountError(ExchangeError):
    status_code = 409
    code = "DUPLICATE_ACCOUNT_OR_SEAT"


class InvalidGamePhaseError(ExchangeError):
    status_code = 409
    code = "INVALID_GAME_PHASE"


class StockHaltedError(ExchangeError):
    status_code = 409
    code = "STOCK_TRADING_HALTED"


class InsufficientFundsError(ExchangeError):
    status_code = 422
    code = "INSUFFICIENT_FUNDS"


class InsufficientSharesError(ExchangeError):
    status_code = 422
    code = "INSUFFICIENT_SHARES"


class BorrowPoolExhaustedError(ExchangeError):
    status_code = 422
    code = "BORROW_POOL_EXHAUSTED"


class ShortPositionLimitError(ExchangeError):
    status_code = 422
    code = "SHORT_POSITION_LIMIT_EXCEEDED"


class MarginViolationError(ExchangeError):
    status_code = 422
    code = "MARGIN_REQUIREMENT_NOT_MET"


class OrderValidationError(ExchangeError):
    status_code = 422
    code = "ORDER_VALIDATION_FAILED"


class SellExceedsLongPositionError(ExchangeError):
    """A SELL asked for more shares than the long position holds.

    The excess is never silently converted into a short sale: closing a long and
    opening a short are separate transactions, and the participant must choose
    them explicitly. ``details`` carries the server's view of the position so the
    UI can say exactly how much is sellable right now.
    """

    status_code = 422
    code = "SELL_EXCEEDS_LONG_POSITION"


class PositionSharesReservedError(ExchangeError):
    """A square-off cannot proceed because resting orders hold the shares.

    A close is an obligation to deliver the whole position, so the matching engine
    correctly refuses when part of it is reserved by the participant's own resting
    orders. The old behaviour surfaced that as a generic "insufficient shares",
    which reads as a data bug and sends the participant hunting for a position
    that is plainly visible in their blotter.

    This is deliberately an *error*, not an automatic cancel: silently deleting a
    participant's live order to make a close succeed would trade their instruction
    away without consent. ``details`` names the reserved quantity and the blocking
    orders so the UI can tell them exactly what to cancel.
    """

    status_code = 409
    code = "POSITION_SHARES_RESERVED"


class RateLimitExceededError(ExchangeError):
    status_code = 429
    code = "RATE_LIMIT_EXCEEDED"


class StaleQuoteError(ExchangeError):
    """The quote a price was promised against moved before the print.

    A close must print at the price the participant was shown, or not at all.
    Raising this lets the caller re-price against the current quote (and show the
    new number) instead of executing at a price nobody promised.
    """

    status_code = 409
    code = "STALE_QUOTE"
