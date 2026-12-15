"""Publication and fail-closed validation of replay-backed dealer quotes."""
from dataclasses import replace
import hashlib
from datetime import datetime
from decimal import Decimal

from app.core.config import get_settings
from app.modules.matching.replay_snapshot import ReplayExecutionSnapshot


def _fingerprint(ref) -> str:
    def price(value):
        return "" if value is None else format(Decimal(value), ".4f")

    timestamp = ref.quote_published_at.isoformat() if ref.quote_published_at else ""
    material = "|".join(str(value) for value in (
        ref.game_id, ref.stock_id, ref.quote_version, ref.quote_replay_sequence_no,
        price(ref.quote_replay_price), price(ref.best_bid), price(ref.best_ask), timestamp,
    ))
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


def publish_execution_quote(*, ref, stock, game, snapshot: ReplayExecutionSnapshot, now: datetime):
    """Tag a freshly calculated quote while its instrument lock is held."""
    snapshot.validate_for(game, stock)
    if ref.game_id != game.id or ref.stock_id != stock.id:
        raise ValueError("Quote belongs to another game or instrument")
    # Existing clients saw millisecond-based revisions before this column existed.
    # Keep new revisions monotonic across the migration as well as within a tick.
    ref.quote_version = max(int(ref.quote_version or 0) + 1, int(now.timestamp() * 1000) + 1)
    ref.quote_published_at = now
    ref.quote_replay_sequence_no = snapshot.sequence_no
    ref.quote_replay_price = snapshot.market_price
    ref.quote_fingerprint = _fingerprint(ref)
    return replace(snapshot, quote_version=ref.quote_version)


def validate_execution_quote(*, ref, stock, side: str, snapshot: ReplayExecutionSnapshot, now: datetime):
    """Return replay price only when the dealer quote matches this execution."""
    if ref.game_id != snapshot.game_id or ref.stock_id != snapshot.stock_id or stock.id != snapshot.stock_id:
        return None, "QUOTE_IDENTITY_MISMATCH"
    if side not in ("BUY", "SELL"):
        return None, "INVALID_SIDE"
    timestamp = ref.quote_published_at
    if (timestamp is None or timestamp.tzinfo is None or timestamp.utcoffset() is None
            or now.tzinfo is None or now.utcoffset() is None):
        return None, "QUOTE_TIMESTAMP_MISSING"
    age = (now - timestamp).total_seconds()
    if age < 0 or age > get_settings().DEALER_QUOTE_MAX_AGE_SEC:
        return None, "STALE_QUOTE"
    if (not ref.quote_fingerprint or ref.quote_fingerprint != _fingerprint(ref)
            or not ref.quote_version or snapshot.quote_version != ref.quote_version
            or ref.quote_replay_sequence_no != snapshot.sequence_no
            or ref.quote_replay_price != snapshot.market_price):
        return None, "QUOTE_PROVENANCE_MISMATCH"
    bid, ask, mark = ref.best_bid, ref.best_ask, snapshot.market_price
    if bid is None or ask is None:
        return None, "NO_QUOTE"
    bid, ask, mark = Decimal(bid), Decimal(ask), Decimal(mark)
    if not all(value.is_finite() and value > 0 for value in (bid, ask, mark)):
        return None, "INVALID_QUOTE"
    if bid > ask:
        return None, "CROSSED_QUOTE"
    # Each dealer side must be within the existing five-percent integrity bound.
    if any(abs(value - mark) * Decimal(100) / mark > Decimal("5") for value in (bid, ask)):
        return None, "STALE_QUOTE"
    return mark, "OK"
