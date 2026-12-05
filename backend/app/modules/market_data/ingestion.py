from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

import pandas as pd
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.market import MarketDataRecord, MarketDataSet

REQUIRED = {"date": "Date", "open price": "Open Price", "high price": "High Price",
            "low price": "Low Price", "close price": "Close Price"}


@dataclass(frozen=True)
class ParsedRecord:
    sequence_no: int
    source_date_value: str
    open_price: Decimal
    high_price: Decimal
    low_price: Decimal
    close_price: Decimal
    source_values: dict[str, str]


def _decimal(value: Any, *, filename: str, sequence_no: int, column: str) -> Decimal:
    try:
        if pd.isna(value):
            raise ValueError("blank value")
        result = Decimal(str(value).strip())
        if not result.is_finite() or result <= 0:
            raise ValueError("price must be a positive finite number")
        return result
    except (InvalidOperation, ValueError, TypeError) as exc:
        raise ValueError(f"{filename}: source record {sequence_no}, {column}: invalid value {value!r}") from exc


def read_ohlc_file(path: str | Path) -> tuple[str, list[ParsedRecord]]:
    """Read Excel/CSV without interpreting the sequential Date field as a calendar date."""
    file_path = Path(path)
    if file_path.suffix.lower() in {".xlsx", ".xlsm", ".xls"}:
        frame = pd.read_excel(file_path, dtype=object, engine="openpyxl")
    elif file_path.suffix.lower() == ".csv":
        frame = pd.read_csv(file_path, dtype=object, keep_default_na=False)
    else:
        raise ValueError(f"Unsupported market data file format: {file_path.suffix}")

    columns = {str(name).strip().casefold(): name for name in frame.columns}
    missing = [label for key, label in REQUIRED.items() if key not in columns]
    if missing:
        raise ValueError(f"{file_path.name}: required columns missing: {', '.join(missing)}")

    records: list[ParsedRecord] = []
    for _, row in frame.iterrows():
        vals = {label: row[columns[key]] for key, label in REQUIRED.items()}
        if all(pd.isna(v) or str(v).strip() == "" for v in vals.values()):
            continue
        seq = len(records) + 1
        date_value = vals["Date"]
        if pd.isna(date_value) or str(date_value).strip() == "":
            raise ValueError(f"{file_path.name}: source record {seq}: Date/sequence value is blank")
        o = _decimal(vals["Open Price"], filename=file_path.name, sequence_no=seq, column="Open Price")
        h = _decimal(vals["High Price"], filename=file_path.name, sequence_no=seq, column="High Price")
        l = _decimal(vals["Low Price"], filename=file_path.name, sequence_no=seq, column="Low Price")
        c = _decimal(vals["Close Price"], filename=file_path.name, sequence_no=seq, column="Close Price")
        if h < o or h < c or l > o or l > c or h < l:
            raise ValueError(
                f"{file_path.name}: source record {seq} fails OHLC bounds: "
                f"high={h}, low={l}, open={o}, close={c}"
            )
        records.append(ParsedRecord(seq, str(date_value), o, h, l, c,
            {key: ("" if pd.isna(value) else str(value)) for key, value in vals.items()}))
    if not records:
        raise ValueError(f"{file_path.name}: no OHLC records found")
    return hashlib.sha256(file_path.read_bytes()).hexdigest(), records


async def import_ohlc_file(session: AsyncSession, path: str | Path) -> tuple[MarketDataSet, bool]:
    file_path = Path(path)
    digest, records = read_ohlc_file(file_path)
    existing = (await session.execute(select(MarketDataSet).where(MarketDataSet.sha256 == digest))).scalar_one_or_none()
    if existing:
        return existing, False
    dataset = MarketDataSet(source_filename=file_path.name, source_path=str(file_path), sha256=digest,
        source_format=file_path.suffix.lower().lstrip("."), record_count=len(records), sequence_column="Date")
    session.add(dataset)
    await session.flush()
    session.add_all([MarketDataRecord(dataset_id=dataset.id, sequence_no=r.sequence_no,
        source_date_value=r.source_date_value, open_price=r.open_price, high_price=r.high_price,
        low_price=r.low_price, close_price=r.close_price, source_values=r.source_values) for r in records])
    await session.flush()
    return dataset, True


async def import_market_data_directory(session: AsyncSession, directory: str | Path) -> dict[str, list[dict[str, Any]]]:
    root = Path(directory)
    root.mkdir(parents=True, exist_ok=True)
    imported = []
    errors = []
    for path in sorted(root.iterdir()):
        if path.is_file() and path.suffix.lower() in {".xlsx", ".xlsm", ".xls", ".csv"}:
            try:
                dataset, created = await import_ohlc_file(session, path)
                imported.append({"id": str(dataset.id), "filename": dataset.source_filename,
                    "record_count": dataset.record_count, "created": created})
            except Exception as exc:
                errors.append({"filename": path.name, "error": str(exc)})
    return {"datasets": imported, "errors": errors}
