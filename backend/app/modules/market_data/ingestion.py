"""Market-data ingestion for administrator-supplied OHLC workbooks.

Design rules
------------
* The workbook is the source of truth and is read from ``data/market/historical``
  on every scan. Nothing is transcribed into Python, SQL seeds or the frontend.
* The ``Date`` column is a *source record label*. It is stored verbatim as a
  string and never parsed into a calendar date.
* A record that breaks an OHLC invariant is **flagged and rejected**. It is never
  repaired, clamped or silently dropped: the rejection reason is persisted in the
  dataset's validation summary so an administrator can audit the file.
* A file identity (SHA-256) plus per-record unique constraints make repeated
  imports idempotent, so refreshes and restarts never rewrite history.
"""

from __future__ import annotations

import hashlib
import logging
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Iterable

import pandas as pd
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.decimal_utils import to_dec
from app.models.market import MarketDataRecord, MarketDataSet
from app.modules.market_data.ohlc import Ohlc, validate_series

logger = logging.getLogger(__name__)

SUPPORTED_SUFFIXES = (".xlsx", ".xlsm", ".xls", ".csv")
#: Canonical column per required field. The first alias is the label reported in
#: diagnostics; the rest are accepted spellings found in real workbooks (the
#: intraday export ships ``Candle/Open/High/Low/Close``, the beta workbook ships
#: ``Date/Open Price/...``). Matching is case- and whitespace-insensitive.
COLUMN_ALIASES = {
    "date": (
        "Date", "Candle", "Candle No", "Candle Number", "Sequence", "Seq",
        "Record", "Record No", "Time", "Timestamp", "Index",
    ),
    "open price": ("Open Price", "Open", "Open Price (₹)", "Open Value"),
    "high price": ("High Price", "High", "High Price (₹)", "High Value"),
    "low price": ("Low Price", "Low", "Low Price (₹)", "Low Value"),
    "close price": ("Close Price", "Close", "Close Price (₹)", "Close Value"),
}

REQUIRED_COLUMNS = {key: aliases[0] for key, aliases in COLUMN_ALIASES.items()}
MARKET_ROOT = Path(__file__).resolve().parents[4] / "data" / "market"
DEFAULT_HISTORICAL_DIR = MARKET_ROOT / "historical"


def source_workbooks(root: Path | None = None) -> list[Path]:
    """Every supported workbook in the market data directory.

    Administrators drop files either in ``data/market`` itself or in
    ``data/market/historical``; both are scanned so a workbook placed in the
    obvious top-level folder is not silently ignored.
    """
    base = Path(root) if root is not None else (
        Path(DEFAULT_HISTORICAL_DIR).parent if Path(DEFAULT_HISTORICAL_DIR).name == "historical"
        else DEFAULT_HISTORICAL_DIR
    )
    found: list[Path] = []
    seen: set[Path] = set()
    for folder in (base, base / "historical"):
        if not folder.is_dir():
            continue
        for path in sorted(folder.iterdir()):
            if path.is_file() and path.suffix.lower() in SUPPORTED_SUFFIXES:
                resolved = path.resolve()
                if resolved not in seen:
                    seen.add(resolved)
                    found.append(path)
    return found


@dataclass(frozen=True)
class ParsedRecord:
    sequence_no: int
    source_date_value: str
    open_price: Decimal
    high_price: Decimal
    low_price: Decimal
    close_price: Decimal
    source_values: dict[str, str]

    def as_ohlc(self) -> Ohlc:
        return Ohlc(self.open_price, self.high_price, self.low_price, self.close_price)


@dataclass
class ParsedFile:
    """Result of reading one source file, including rejected rows."""

    path: Path
    sha256: str
    rows: list[ParsedRecord] = field(default_factory=list)
    rejected: list[dict[str, Any]] = field(default_factory=list)
    source_row_count: int = 0

    @property
    def record_count(self) -> int:
        return len(self.rows)

    def validation_summary(self) -> dict[str, Any]:
        candles = [row.as_ohlc() for row in self.rows]
        return {
            "source_rows": self.source_row_count,
            "accepted_records": len(self.rows),
            "rejected_records": len(self.rejected),
            "rejected": self.rejected[:200],
            "bullish_candles": sum(1 for c in candles if c.close > c.open),
            "bearish_candles": sum(1 for c in candles if c.close < c.open),
            "neutral_candles": sum(1 for c in candles if c.close == c.open),
            "ohlc_failures": validate_series(candles),
            "sequence_labels": [row.source_date_value for row in self.rows[:5]],
            "date_column_semantics": "SOURCE_SEQUENCE_LABEL",
        }


class MarketDataFileError(ValueError):
    """Raised when a file cannot be used at all (missing columns, empty, unreadable)."""


def _read_frame(path: Path) -> pd.DataFrame:
    suffix = path.suffix.lower()
    if suffix in {".xlsx", ".xlsm", ".xls"}:
        return pd.read_excel(path, dtype=object, engine="openpyxl")
    if suffix == ".csv":
        return pd.read_csv(path, dtype=object, keep_default_na=False)
    raise MarketDataFileError(f"Unsupported market data format: {path.suffix}")


def _decimal(value: Any, *, filename: str, sequence_no: int, column: str) -> Decimal:
    try:
        if value is None or (isinstance(value, float) and pd.isna(value)) or pd.isna(value):
            raise ValueError("blank value")
    except (TypeError, ValueError):
        pass
    text = "" if value is None else str(value).strip()
    try:
        result = Decimal(text)
    except (InvalidOperation, ValueError) as exc:
        raise ValueError(f"{filename}: record {sequence_no}: {column} is not numeric ({value!r})") from exc
    if not result.is_finite() or result <= 0:
        raise ValueError(f"{filename}: record {sequence_no}: {column} must be a positive number ({value!r})")
    return result


def read_ohlc_file(path: str | Path) -> ParsedFile:
    """Read one workbook/CSV, returning accepted rows and rejected-row reasons."""
    file_path = Path(path)
    if not file_path.exists():
        raise MarketDataFileError(f"Market data file not found: {file_path}")
    frame = _read_frame(file_path)
    if frame.empty:
        raise MarketDataFileError(f"{file_path.name}: no rows found")

    columns = {str(name).strip().casefold(): name for name in frame.columns}
    # Resolve each required field to whichever accepted spelling the file uses.
    resolved: dict[str, str] = {}
    missing: list[str] = []
    for field_key, aliases in COLUMN_ALIASES.items():
        for alias in aliases:
            if alias.strip().casefold() in columns:
                resolved[field_key] = alias.strip().casefold()
                break
        else:
            missing.append(REQUIRED_COLUMNS[field_key])
    if missing:
        raise MarketDataFileError(
            f"{file_path.name}: required columns missing: {', '.join(missing)}"
        )

    parsed = ParsedFile(
        path=file_path,
        sha256=hashlib.sha256(file_path.read_bytes()).hexdigest(),
        source_row_count=len(frame),
    )
    blank_rows = 0
    for position, (_, row) in enumerate(frame.iterrows(), start=1):
        values = {
            label: row[columns[resolved[field_key]]]
            for field_key, label in REQUIRED_COLUMNS.items()
        }
        if all(_is_blank(value) for value in values.values()):
            blank_rows += 1
            continue
        date_value = values["Date"]
        if _is_blank(date_value):
            parsed.rejected.append(
                {"source_row": position, "reason": "Date/sequence label is blank"}
            )
            continue
        # `sequence_no` is a dense playback ordinal over *accepted* rows so candle
        # maths stays contiguous; the original workbook row number and the Date
        # label are both preserved for auditing.
        sequence_no = len(parsed.rows) + 1
        try:
            parsed_row = ParsedRecord(
                sequence_no=sequence_no,
                source_date_value=str(date_value).strip(),
                open_price=_decimal(values["Open Price"], filename=file_path.name, sequence_no=sequence_no, column="Open Price"),
                high_price=_decimal(values["High Price"], filename=file_path.name, sequence_no=sequence_no, column="High Price"),
                low_price=_decimal(values["Low Price"], filename=file_path.name, sequence_no=sequence_no, column="Low Price"),
                close_price=_decimal(values["Close Price"], filename=file_path.name, sequence_no=sequence_no, column="Close Price"),
                source_values={
                    **{key: ("" if _is_blank(value) else str(value)) for key, value in values.items()},
                    "__source_row__": str(position),
                },
            )
        except ValueError as exc:
            parsed.rejected.append({"source_row": position, "reason": str(exc)})
            continue

        problems = parsed_row.as_ohlc().bounds_errors()
        if problems:
            parsed.rejected.append(
                {
                    "source_row": position,
                    "sequence_label": parsed_row.source_date_value,
                    "reason": "OHLC invariant violated: " + "; ".join(problems),
                    "values": {
                        "open": str(parsed_row.open_price),
                        "high": str(parsed_row.high_price),
                        "low": str(parsed_row.low_price),
                        "close": str(parsed_row.close_price),
                    },
                }
            )
            continue
        parsed.rows.append(parsed_row)

    if not parsed.rows:
        raise MarketDataFileError(
            f"{file_path.name}: every record failed validation "
            f"({len(parsed.rejected)} rejected, {blank_rows} blank)"
        )
    if blank_rows:
        parsed.rejected.extend(
            {"reason": "fully blank row skipped"} for _ in range(blank_rows)
        )
    return parsed


def _is_blank(value: Any) -> bool:
    if value is None:
        return True
    try:
        if pd.isna(value):
            return True
    except (TypeError, ValueError):
        pass
    return str(value).strip() == ""


async def import_ohlc_file(session: AsyncSession, path: str | Path) -> tuple[MarketDataSet, bool]:
    """Import one file. Returns ``(dataset, created)``; safe to call repeatedly."""
    parsed = read_ohlc_file(path)
    existing = (
        await session.execute(select(MarketDataSet).where(MarketDataSet.sha256 == parsed.sha256))
    ).scalar_one_or_none()
    summary = parsed.validation_summary()
    if existing is not None:
        # Same bytes: refresh the audit summary only, never the source records.
        existing.source_path = str(parsed.path)
        existing.last_seen_at = _utcnow()
        existing.valid_record_count = parsed.record_count
        existing.rejected_record_count = len(parsed.rejected)
        existing.validation_summary = summary
        return existing, False

    dataset = MarketDataSet(
        source_filename=parsed.path.name,
        source_path=str(parsed.path),
        sha256=parsed.sha256,
        source_format=parsed.path.suffix.lower().lstrip("."),
        record_count=parsed.record_count,
        sequence_column="Date",
        valid_record_count=parsed.record_count,
        rejected_record_count=len(parsed.rejected),
        validation_summary=summary,
        last_seen_at=_utcnow(),
    )
    session.add(dataset)
    await session.flush()
    session.add_all(
        [
            MarketDataRecord(
                dataset_id=dataset.id,
                sequence_no=row.sequence_no,
                source_date_value=row.source_date_value,
                open_price=row.open_price,
                high_price=row.high_price,
                low_price=row.low_price,
                close_price=row.close_price,
                source_values=row.source_values,
            )
            for row in parsed.rows
        ]
    )
    await session.flush()
    return dataset, True


async def import_market_data_directory(
    session: AsyncSession, directory: str | Path
) -> dict[str, Any]:
    """Scan a directory for supported files. Fully future-proof for extra files."""
    root = Path(directory)
    root.mkdir(parents=True, exist_ok=True)
    imported: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []
    present = source_workbooks(root)
    for path in present:
        try:
            dataset, created = await import_ohlc_file(session, path)
            imported.append(
                {
                    "id": str(dataset.id),
                    "filename": dataset.source_filename,
                    "record_count": dataset.record_count,
                    "rejected_record_count": dataset.rejected_record_count,
                    "created": created,
                    "validation": dataset.validation_summary,
                }
            )
        except Exception as exc:  # one bad file must not abort the whole scan
            errors.append({"filename": path.name, "error": str(exc)})
    return {
        "directory": str(root),
        "files_found": [path.name for path in present],
        "files_missing": [] if present else [f"{root} contains no .xlsx/.xls/.csv files"],
        "datasets": imported,
        "errors": errors,
    }


def _utcnow():
    from datetime import datetime, timezone

    return datetime.now(timezone.utc)


async def fetch_source_records(
    session: AsyncSession, dataset_id, *, offset: int = 0, limit: int = 500
) -> list[MarketDataRecord]:
    return list(
        (
            await session.execute(
                select(MarketDataRecord)
                .where(
                    MarketDataRecord.dataset_id == dataset_id,
                    MarketDataRecord.sequence_no > offset,
                )
                .order_by(MarketDataRecord.sequence_no)
                .limit(limit)
            )
        )
        .scalars()
        .all()
    )


async def dataset_record_count(session: AsyncSession, dataset_id) -> int:
    return int(
        (
            await session.execute(
                select(func.count(MarketDataRecord.id)).where(
                    MarketDataRecord.dataset_id == dataset_id
                )
            )
        ).scalar_one()
    )


async def describe_dataset(session: AsyncSession, dataset: MarketDataSet) -> dict[str, Any]:
    """Player/admin facing dataset summary including first/last source OHLC."""
    first = (
        await session.execute(
            select(MarketDataRecord)
            .where(MarketDataRecord.dataset_id == dataset.id)
            .order_by(MarketDataRecord.sequence_no)
            .limit(1)
        )
    ).scalar_one_or_none()
    last = (
        await session.execute(
            select(MarketDataRecord)
            .where(MarketDataRecord.dataset_id == dataset.id)
            .order_by(MarketDataRecord.sequence_no.desc())
            .limit(1)
        )
    ).scalar_one_or_none()

    def candle(record: MarketDataRecord | None) -> dict[str, Any] | None:
        if record is None:
            return None
        return {
            "sequence_no": record.sequence_no,
            "sequence_label": record.source_date_value,
            "open": str(to_dec(record.open_price)),
            "high": str(to_dec(record.high_price)),
            "low": str(to_dec(record.low_price)),
            "close": str(to_dec(record.close_price)),
        }

    return {
        "id": str(dataset.id),
        "filename": dataset.source_filename,
        "format": dataset.source_format,
        "record_count": dataset.record_count,
        "valid_record_count": dataset.valid_record_count,
        "rejected_record_count": dataset.rejected_record_count,
        "sha256": dataset.sha256,
        "imported_at": dataset.imported_at.isoformat(),
        "last_seen_at": dataset.last_seen_at.isoformat() if dataset.last_seen_at else None,
        "validation": dataset.validation_summary or {},
        "first_record": candle(first),
        "last_record": candle(last),
    }


def iter_files(directory: str | Path) -> Iterable[Path]:
    root = Path(directory)
    if not root.exists():
        return []
    return sorted(
        path for path in root.iterdir() if path.is_file() and path.suffix.lower() in SUPPORTED_SUFFIXES
    )
