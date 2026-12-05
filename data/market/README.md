# Market data directory

```
data/
  market/
    historical/     # administrator-supplied source workbooks (authoritative input)
      MTT beta data.xlsx
    processed/      # reserved for derived exports; never authoritative
    README.md
```

## How the files are used

* The backend reads `historical/` **directly** with pandas + openpyxl (`.xlsx`,
  `.xlsm`, `.xls`) and pandas CSV (`.csv`). Additional files are supported: every
  supported file found in the directory is imported independently, and one invalid
  file does not stop the rest.
* On startup the backend scans the directory (`MARKET_DATA_DIR` overrides the path).
  An administrator can also press **Scan / Import Files** in the control room, or
  `POST /api/v1/admin/market-data/import`.
* Nothing is hardcoded: workbook values never appear in Python modules, SQL seeds
  or frontend components. The database stores the exact source rows.

## Workbook contract (`MTT beta data.xlsx`)

| Column | Meaning |
| --- | --- |
| `Date` | **Source record label**, preserved verbatim. Not a calendar date. |
| `Open Price` | Candle body bottom/top at the open |
| `High Price` | Upper wick boundary |
| `Low Price` | Lower wick boundary |
| `Close Price` | Candle body bottom/top at the close |

Validation (each row, in the order below). A failing row is **flagged and
rejected** — never repaired:

1. all five fields present and numeric;
2. `Open/High/Low/Close` are positive and finite;
3. `High >= Open`, `High >= Close`, `Low <= Open`, `Low <= Close`, `High >= Low`.

The rejection reasons and counts are stored in `market_data_sets.validation_summary`
and surfaced in the administrator console and in
`GET /api/v1/admin/market-data/datasets`.

## Idempotency and persistence

* The file SHA-256 is the dataset identity (`uq_market_data_sets_sha256`), and
  `(dataset_id, sequence_no)` is unique. Re-scanning an unchanged workbook updates
  the audit summary only; source rows are immutable.
* Rows are persisted in PostgreSQL, so a browser refresh, a backend restart or a
  re-import never regenerates or reshuffles history.

## Assignment to an equity

One workbook drives exactly one equity per game (`game_stock_market_data`). The
administrator chooses the equity and the historical/live split:

* `historical_record_count` source rows become **fully formed** candles visible
  before the game starts (default 80);
* the remaining rows replay as **live** candles, one row per 10-second candle.

The split is validated against the dataset's own row count — at least one row must
remain for live playback. The mapping is locked once playback starts and can be
cleared (`DELETE /api/v1/admin/games/{game_id}/market-data`) while the game is still
in drafting/lobby.

The other four equities keep using the seeded scenario engine, upgraded to produce
independent, validated OHLC candles on the same 10-second clock.

## Current source status

`historical/` is the drop point for the MTT beta workbook. If the directory is empty
the API reports `workbook_present: false` and `files_missing` instead of silently
inventing data: **the ingestion layer never fabricates historical OHLC values.**
