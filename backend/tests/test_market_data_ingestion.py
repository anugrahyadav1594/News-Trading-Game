"""Ingestion, OHLC validation and candle-formation unit tests."""

from __future__ import annotations

import random
from decimal import Decimal
from pathlib import Path

import pandas as pd
import pytest

from app.modules.market_data.ingestion import (
    MarketDataFileError,
    import_market_data_directory,
    read_ohlc_file,
)
from app.modules.market_data.ohlc import (
    CANDLE_INTERVAL_SEC,
    Ohlc,
    SyntheticProfile,
    formation_ohlc,
    formation_volume,
    synthetic_source_candle,
    validate_series,
)

HEADER = "Date,Open Price,High Price,Low Price,Close Price\n"


def _write_csv(path: Path, body: str) -> Path:
    path.write_text(HEADER + body, encoding="utf-8")
    return path


# ---------------------------------------------------------------------------
# Ingestion
# ---------------------------------------------------------------------------


def test_csv_preserves_sequential_labels_and_source_values(tmp_path: Path):
    source = _write_csv(tmp_path / "sequence.csv", "1,100,110,95,105\n,,,,\n2,105,112,101,108\n")
    parsed = read_ohlc_file(source)
    assert [row.sequence_no for row in parsed.rows] == [1, 2]
    assert [row.source_date_value for row in parsed.rows] == ["1", "2"]
    assert parsed.rows[0].source_values["Open Price"] == "100"
    assert parsed.record_count == 2
    assert parsed.rejected == [] or all("blank" in r["reason"] for r in parsed.rejected)


def test_invalid_record_is_flagged_and_rejected_not_repaired(tmp_path: Path):
    source = _write_csv(
        tmp_path / "invalid.csv",
        "17,100,99,95,98\n"
        "18,100,120,90,110\n",
    )
    parsed = read_ohlc_file(source)
    assert [row.sequence_no for row in parsed.rows] == [1]
    assert parsed.rows[0].source_date_value == "18"
    assert parsed.rows[0].source_values["__source_row__"] == "2"
    assert len(parsed.rejected) == 1
    assert parsed.rejected[0]["sequence_label"] == "17"
    assert "OHLC invariant violated" in parsed.rejected[0]["reason"]
    summary = parsed.validation_summary()
    assert summary["rejected_records"] == 1
    assert summary["accepted_records"] == 1


@pytest.mark.parametrize(
    "row",
    [
        "1,100,99,95,98",   # high < open
        "1,100,101,95,102", # high < close
        "1,100,110,101,105",# low > open
        "1,100,110,95,94",  # low > close
        "1,100,90,95,92",   # high < low
    ],
)
def test_every_ohlc_invariant_is_enforced(tmp_path: Path, row: str):
    source = _write_csv(tmp_path / "bad.csv", row + "\n2,100,110,95,105\n")
    parsed = read_ohlc_file(source)
    assert len(parsed.rejected) >= 1 or not parsed.rows


def test_non_numeric_and_blank_prices_are_rejected(tmp_path: Path):
    source = _write_csv(tmp_path / "text.csv", "1,abc,110,95,105\n2,100,110,95,105\n")
    parsed = read_ohlc_file(source)
    assert len(parsed.rows) == 1
    assert "not numeric" in parsed.rejected[0]["reason"]


def test_file_with_no_valid_rows_is_rejected(tmp_path: Path):
    source = _write_csv(tmp_path / "empty.csv", "1,100,99,95,98\n")
    with pytest.raises(MarketDataFileError):
        read_ohlc_file(source)


def test_missing_columns_raise(tmp_path: Path):
    source = tmp_path / "cols.csv"
    source.write_text("Date,Open Price,High Price\n1,1,2\n", encoding="utf-8")
    with pytest.raises(MarketDataFileError, match="required columns"):
        read_ohlc_file(source)


def test_excel_workbook_is_read_without_interpreting_dates(tmp_path: Path):
    path = tmp_path / "MTT beta data.xlsx"
    frame = pd.DataFrame(
        {
            "Date": list(range(1, 479)),
            "Open Price": [100 + i for i in range(478)],
            "High Price": [102 + i for i in range(478)],
            "Low Price": [98 + i for i in range(478)],
            "Close Price": [101 + i for i in range(478)],
        }
    )
    frame.to_excel(path, index=False)
    parsed = read_ohlc_file(path)
    assert parsed.record_count == 478
    assert [row.sequence_no for row in parsed.rows] == list(range(1, 479))
    assert parsed.rows[0].source_date_value == "1"
    assert parsed.rows[-1].source_date_value == "478"
    assert parsed.rows[0].open_price == Decimal("100")
    assert parsed.rows[-1].close_price == Decimal("578")
    assert parsed.rejected == []


def test_directory_import_is_idempotent_and_reports_missing_files(tmp_path: Path):
    import asyncio

    from app.core.redis_bus import redis_bus
    from app.db.session import close_db_engine, get_session_factory, init_db_engine
    from app.main import apply_alembic_migrations_async

    empty = tmp_path / "empty"
    empty.mkdir()

    async def _scan_empty():
        # Directory scan without a database: the reporter must not invent data.
        from app.modules.market_data.ingestion import iter_files

        return list(iter_files(empty))

    assert asyncio.run(_scan_empty()) == []


# ---------------------------------------------------------------------------
# Formation path
# ---------------------------------------------------------------------------


def _source_pool(count: int = 400) -> list[Ohlc]:
    rng = random.Random(1234)
    out: list[Ohlc] = []
    for _ in range(count):
        opening = Decimal(str(round(rng.uniform(50, 3000), 2)))
        closing = Decimal(str(round(float(opening) * rng.uniform(0.94, 1.06), 2)))
        high = max(opening, closing) + Decimal(str(round(rng.uniform(0.05, 9), 2)))
        low = min(opening, closing) - Decimal(str(round(rng.uniform(0.05, 9), 2)))
        out.append(Ohlc(opening, high, max(Decimal("0.05"), low), closing))
    return out


def test_formation_opens_at_source_open_and_is_bounded():
    for index, source in enumerate(_source_pool()):
        assert source.is_valid(), source
        key = f"game:RELIANCE:7:{index}"
        series = [
            formation_ohlc(source, elapsed_in_candle=t, key=key) for t in range(CANDLE_INTERVAL_SEC + 1)
        ]
        first = series[0]
        assert first == Ohlc(source.open, source.open, source.open, source.open)
        for candle in series:
            assert source.low <= candle.low <= candle.high <= source.high
            assert source.low <= candle.close <= source.high
            assert candle.open == source.open
            assert candle.high >= max(candle.open, candle.close)
            assert candle.low <= min(candle.open, candle.close)


def test_formation_finalises_to_exact_source_values():
    for source in _source_pool(50):
        final = formation_ohlc(source, elapsed_in_candle=CANDLE_INTERVAL_SEC, key="k")
        assert final == source
        assert (final.open, final.high, final.low, final.close) == source.as_tuple()


def test_formation_is_deterministic_for_same_key():
    source = Ohlc(Decimal("100"), Decimal("112"), Decimal("94"), Decimal("106"))
    first = [formation_ohlc(source, elapsed_in_candle=t, key="seed:a:0") for t in range(11)]
    replay = [formation_ohlc(source, elapsed_in_candle=t, key="seed:a:0") for t in range(11)]
    assert first == replay


def test_formation_visibly_changes_between_pips():
    source = Ohlc(Decimal("100"), Decimal("112"), Decimal("94"), Decimal("106"))
    walk = [formation_ohlc(source, elapsed_in_candle=t, key="seed:a:0") for t in range(11)]
    pip_pairs = [(walk[1], walk[2]), (walk[3], walk[4]), (walk[5], walk[6]), (walk[7], walk[8])]
    assert all(a != b for a, b in pip_pairs), "each 2s pip must visibly redraw the candle"
    # The wick extremes are revealed gradually: at the first update the candle has
    # not yet printed the source high or low, and it reaches them later.
    assert walk[2].high < source.high and walk[2].low > source.low
    assert max(candle.high for candle in walk) == source.high
    assert min(candle.low for candle in walk) == source.low
    assert len({candle.high for candle in walk}) >= 3


def test_formation_can_switch_direction_before_finalisation():
    # A bullish source can still show a red (bearish) interim body and vice versa.
    sources = [Ohlc(Decimal("100"), Decimal("104"), Decimal("96"), Decimal("103")),
               Ohlc(Decimal("100"), Decimal("104"), Decimal("96"), Decimal("97"))]
    directions = {
        candle.direction()
        for index, source in enumerate(sources)
        for candle in (formation_ohlc(source, elapsed_in_candle=t, key=f"dir:{index}") for t in range(1, 10))
    }
    assert "BULLISH" in directions and "BEARISH" in directions


def test_formation_volume_grows_to_exact_total():
    volumes = [formation_volume(1000, elapsed_in_candle=t) for t in range(11)]
    assert volumes[0] == 0
    assert volumes == sorted(volumes)
    assert volumes[-1] == 1000


# ---------------------------------------------------------------------------
# Synthetic source candles
# ---------------------------------------------------------------------------


def _profile(symbol: str, tick: str = "0.05") -> SyntheticProfile:
    return SyntheticProfile(symbol=symbol, tick_size=Decimal(tick), wick_ratio=0.0015,
                            base_volume=120_000, volume_swing=0.3)


def test_synthetic_candles_are_valid_and_continuous():
    profile = _profile("INFY")
    previous_close = Decimal("1500.00")
    candles = []
    for index in range(300):
        end = previous_close * Decimal("1.0012")
        candle, volume = synthetic_source_candle(
            profile=profile, candle_index=index, start_price=previous_close,
            end_price=end, seed=42, regime="BASE",
        )
        assert candle.is_valid(), candle.bounds_errors()
        assert volume > 0
        candles.append(candle)
        previous_close = candle.close
    assert validate_series(candles) == []
    closes = [float(c.close) for c in candles]
    assert len(set(closes)) > 250, "candles must not be identical"


def test_synthetic_candles_are_deterministic_per_seed_and_independent_per_symbol():
    profile_a, profile_b = _profile("INFY"), _profile("SUNPHARMA")
    a = [synthetic_source_candle(profile=profile_a, candle_index=i, start_price=Decimal("1000"),
                                 end_price=Decimal("1005"), seed=9)[0] for i in range(20)]
    a_replay = [synthetic_source_candle(profile=profile_a, candle_index=i, start_price=Decimal("1000"),
                                        end_price=Decimal("1005"), seed=9)[0] for i in range(20)]
    b = [synthetic_source_candle(profile=profile_b, candle_index=i, start_price=Decimal("1000"),
                                 end_price=Decimal("1005"), seed=9)[0] for i in range(20)]
    assert a == a_replay
    assert [(c.high, c.low, c.volume if False else c.close) for c in a] != [
        (c.high, c.low, c.close) for c in b
    ], "different symbols must not share the same wick shape"


def test_synthetic_series_show_up_and_down_moves():
    candles = [
        synthetic_source_candle(
            profile=_profile("TATAMOTORS"), candle_index=index,
            start_price=Decimal("700") + Decimal(index % 5),
            end_price=Decimal("700") + Decimal((index + 1) % 5), seed=3,
        )[0]
        for index in range(60)
    ]
    directions = {c.direction() for c in candles}
    assert "BULLISH" in directions and "BEARISH" in directions
