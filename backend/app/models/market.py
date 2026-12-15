import uuid
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any
from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class MarketReferencePrice(Base):
    __tablename__ = "market_reference_prices"
    __table_args__ = (UniqueConstraint("game_id", "stock_id", name="uq_market_ref_game_stock"),)

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    game_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("games.id", ondelete="CASCADE"), nullable=False)
    stock_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("stocks.id", ondelete="CASCADE"), nullable=False)

    fundamental_ref_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False, default=Decimal("1000.0000"))
    permanent_log_shift: Mapped[Decimal] = mapped_column(Numeric(12, 6), nullable=False, default=Decimal("0.000000"))
    transient_impulses: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, nullable=False, default=list)
    chain_priced_impulses: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, default=dict)
    event_applied_impulses: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, default=dict)

    last_traded_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False, default=Decimal("1000.0000"))
    has_trades: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    best_bid: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    best_ask: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    official_mtm_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False, default=Decimal("1000.0000"))
    final_settlement_price: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)

    day_high: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False, default=Decimal("1000.0000"))
    day_low: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False, default=Decimal("1000.0000"))
    total_volume: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    total_notional: Mapped[Decimal] = mapped_column(Numeric(20, 4), nullable=False, default=Decimal("0.0000"))
    rolling_vwap: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    realized_volatility_pct: Mapped[Decimal] = mapped_column(Numeric(8, 4), nullable=False, default=Decimal("0.0000"))
    last_simulation_bucket: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    # ------------------------------------------------------------------
    # Participant-driven impact overlay (see modules/market_data/impact.py)
    #
    # ``fundamental_ref_price`` above is the historical reference replayed from
    # the immutable dataset. The columns below are the live simulation on top of
    # it: they are written once per tick from actual executions only, and they
    # never feed back into the reference.
    # ------------------------------------------------------------------
    live_simulated_price: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    impact_net_quantity: Mapped[Decimal] = mapped_column(Numeric(20, 6), nullable=False, default=Decimal("0"))
    impact_buy_quantity: Mapped[Decimal] = mapped_column(Numeric(20, 6), nullable=False, default=Decimal("0"))
    impact_sell_quantity: Mapped[Decimal] = mapped_column(Numeric(20, 6), nullable=False, default=Decimal("0"))
    impact_alpha: Mapped[Decimal | None] = mapped_column(Numeric(8, 6), nullable=True)

    # Replay publication and quote provenance are written under the instrument lock.
    replay_sequence_no: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    replay_price: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    replay_captured_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    replay_dataset_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    replay_source_sequence_no: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    replay_market_elapsed_sec: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    replay_formation_elapsed_sec: Mapped[int | None] = mapped_column(Integer, nullable=True)
    replay_snapshot_version: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0, server_default="0")
    quote_replay_snapshot_version: Mapped[int | None] = mapped_column(BigInteger, nullable=True)

    # Execution quote provenance is independent of unrelated reference-row writes.
    quote_published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    quote_version: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0, server_default="0")
    quote_replay_sequence_no: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    quote_replay_price: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    quote_fingerprint: Mapped[str | None] = mapped_column(String(64), nullable=True)

    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)


class MarketPriceHistory(Base):
    __tablename__ = "market_price_history"
    __table_args__ = (
        UniqueConstraint("game_id", "stock_id", "interval_sec", "bucket_start", name="uq_market_candle_bucket"),
        Index("ix_market_candles_query", "game_id", "stock_id", "interval_sec", "bucket_start"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    game_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("games.id", ondelete="CASCADE"), nullable=False)
    stock_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("stocks.id", ondelete="CASCADE"), nullable=False)
    interval_sec: Mapped[int] = mapped_column(Integer, nullable=False)
    bucket_start: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)

    open_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    high_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    low_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    close_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    ref_price_close: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    mtm_price_close: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    volume: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    trade_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    is_pre_session: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    event_markers: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, nullable=False, default=list)


class MarketDataSet(Base):
    """Imported source file identity and validation summary; source rows remain immutable."""
    __tablename__ = "market_data_sets"
    __table_args__ = (UniqueConstraint("sha256", name="uq_market_data_sets_sha256"),)

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    source_filename: Mapped[str] = mapped_column(String(255), nullable=False)
    source_path: Mapped[str] = mapped_column(String(1024), nullable=False)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    source_format: Mapped[str] = mapped_column(String(16), nullable=False)
    record_count: Mapped[int] = mapped_column(Integer, nullable=False)
    sequence_column: Mapped[str] = mapped_column(String(64), nullable=False)
    imported_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)

    # Import audit: rows that were rejected are counted and explained, never repaired.
    valid_record_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    rejected_record_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    validation_summary: Mapped[dict[str, Any]] = mapped_column(
        JSONB, nullable=False, default=dict, server_default="{}"
    )
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class MarketDataRecord(Base):
    """Exact OHLC source row with original sequence label and raw values for auditing."""
    __tablename__ = "market_data_records"
    __table_args__ = (
        UniqueConstraint("dataset_id", "sequence_no", name="uq_market_data_record_sequence"),
        Index("ix_market_data_records_dataset_sequence", "dataset_id", "sequence_no"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    dataset_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("market_data_sets.id", ondelete="CASCADE"), nullable=False)
    sequence_no: Mapped[int] = mapped_column(Integer, nullable=False)
    source_date_value: Mapped[str] = mapped_column(String(128), nullable=False)
    open_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    high_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    low_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    close_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    source_values: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, default=dict)


class GameStockMarketData(Base):
    """Admin-controlled dataset-to-instrument assignment for a particular game."""
    __tablename__ = "game_stock_market_data"
    __table_args__ = (UniqueConstraint("game_id", "stock_id", name="uq_game_stock_market_data"),)

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    game_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("games.id", ondelete="CASCADE"), nullable=False)
    stock_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("stocks.id", ondelete="CASCADE"), nullable=False)
    dataset_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("market_data_sets.id"), nullable=False)
    historical_record_count: Mapped[int] = mapped_column(Integer, nullable=False, default=80)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    assigned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class MarketCandle(Base):
    """Durable 10-second candles; completed records are immutable after commit."""
    __tablename__ = "market_candles"
    __table_args__ = (
        UniqueConstraint("game_id", "stock_id", "candle_index", name="uq_market_candle_game_stock_index"),
        Index("ix_market_candles_playback", "game_id", "stock_id", "candle_index"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    game_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("games.id", ondelete="CASCADE"), nullable=False)
    stock_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("stocks.id", ondelete="CASCADE"), nullable=False)
    candle_index: Mapped[int] = mapped_column(Integer, nullable=False)
    elapsed_start_sec: Mapped[int] = mapped_column(Integer, nullable=False)
    open_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    high_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    low_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    close_price: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    volume: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    is_final: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    is_synthetic: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    source_sequence_no: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Immutable source OHLC. Provisional formation never overwrites these, so a
    # candle can always be audited against its Excel row or seeded scenario bar.
    source_open: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    source_high: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    source_low: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    source_close: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    source_volume: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    finalized_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)


class ReplayAuditTick(Base):
    """One row per instrument per authoritative replay tick.

    This is the "why did the price move?" record. It stores the value the engine
    *used* (dataset, source sequence, previous close, current open/close), the
    value it *derived* (reference, live price, applied flow and impact) and the
    identity of the writer (tick number, simulation worker). A discontinuity can
    therefore be classified after the fact instead of argued about:

    * ``SOURCE_GAP``      the imported OHLC itself is discontinuous (legitimate,
                          recorded, never rejected);
    * ``SEQUENCE_GAP``    a source row was skipped;
    * ``SEQUENCE_REPEAT`` a source row was consumed twice;
    * ``PRICE_MISMATCH``  the served price is not the stored source close;
    * ``IMPACT_WITHOUT_FILL`` the live price moved with no executed flow.

    Rows are append-only and are pruned by the worker (see ``REPLAY_AUDIT_RETENTION``),
    so this is a bounded, queryable diagnostic ledger rather than a log line.
    """

    __tablename__ = "replay_audit_ticks"
    __table_args__ = (
        UniqueConstraint(
            "game_id", "stock_id", "replay_tick", name="uq_replay_audit_game_stock_tick"
        ),
        Index("ix_replay_audit_game_stock", "game_id", "stock_id", "replay_tick"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    game_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("games.id", ondelete="CASCADE"), nullable=False
    )
    stock_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("stocks.id", ondelete="CASCADE"), nullable=False
    )
    symbol: Mapped[str] = mapped_column(String(32), nullable=False)
    dataset_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("market_data_sets.id", ondelete="SET NULL"), nullable=True
    )

    #: Market-clock tick (``floor(market_elapsed_sec / CANDLE_INTERVAL_SEC)``); the
    #: replay position is a pure function of it, so this is also the tick identity.
    replay_tick: Mapped[int] = mapped_column(BigInteger, nullable=False)
    simulation_worker_id: Mapped[str] = mapped_column(String(64), nullable=False)
    simulated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)

    source_sequence: Mapped[int | None] = mapped_column(Integer, nullable=True)
    previous_sequence: Mapped[int | None] = mapped_column(Integer, nullable=True)
    previous_close: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    current_open: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    current_high: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    current_low: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    current_close: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)

    reference_price: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    live_price: Mapped[Decimal | None] = mapped_column(Numeric(18, 4), nullable=True)
    net_executed_flow: Mapped[Decimal | None] = mapped_column(Numeric(20, 6), nullable=True)
    impact_fraction: Mapped[Decimal | None] = mapped_column(Numeric(12, 8), nullable=True)
    impact_alpha: Mapped[Decimal | None] = mapped_column(Numeric(8, 6), nullable=True)

    #: Open-to-open discontinuity against the previous source row, in percent.
    gap_pct: Mapped[Decimal | None] = mapped_column(Numeric(12, 6), nullable=True)
    #: ``NONE`` | ``SOURCE_GAP`` | ``SEQUENCE_GAP`` ... (see the module docstring).
    anomaly: Mapped[str] = mapped_column(String(32), nullable=False, default="NONE")
    anomaly_detail: Mapped[str | None] = mapped_column(Text, nullable=True)

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utcnow
    )
