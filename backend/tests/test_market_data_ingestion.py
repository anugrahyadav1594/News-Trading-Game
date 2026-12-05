from decimal import Decimal
from pathlib import Path

import pytest

from app.modules.market_data.ingestion import read_ohlc_file
from app.modules.market_data.playback import _provisional


def test_csv_preserves_sequential_date_labels_and_source_values(tmp_path: Path):
    source = tmp_path / "sequence.csv"
    source.write_text(
        "Date,Open Price,High Price,Low Price,Close Price\n"
        "1,100,110,95,105\n"
        ",,,,\n"
        "2,105,112,101,108\n",
        encoding="utf-8",
    )
    _, rows = read_ohlc_file(source)
    assert [row.sequence_no for row in rows] == [1, 2]
    assert [row.source_date_value for row in rows] == ["1", "2"]
    assert rows[0].source_values["Open Price"] == "100"


def test_invalid_ohlc_is_rejected_without_repair(tmp_path: Path):
    source = tmp_path / "invalid.csv"
    source.write_text(
        "Date,Open Price,High Price,Low Price,Close Price\n"
        "17,100,99,95,98\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="fails OHLC bounds"):
        read_ohlc_file(source)


def test_provisional_candle_is_stable_bounded_and_final_matches_source():
    source = tuple(Decimal(value) for value in ("100", "112", "94", "106"))
    def provisional(second: int):
        return _provisional(*source, second, "seed:symbol:0")

    first_pass = [provisional(second) for second in (0, 2, 4, 6, 8)]
    replay = [provisional(second) for second in (0, 2, 4, 6, 8)]
    assert first_pass == replay
    for candle in first_pass:
        assert candle["low"] >= source[2]
        assert candle["high"] <= source[1]
        assert source[2] <= candle["close"] <= source[1]
    assert provisional(10) == {"open": source[0], "high": source[1], "low": source[2], "close": source[3]}
