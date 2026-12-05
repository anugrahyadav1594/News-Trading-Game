# Market data directory

Place administrator-approved historical OHLC workbooks or CSV exports in `historical/`. The API/runtime scans `.xlsx`, `.xlsm`, `.xls`, and `.csv` files; it validates positive OHLC values and rejects invalid rows rather than repairing them. Source sequence labels and original cell values are preserved in PostgreSQL with a SHA-256 file identity, so repeated imports are idempotent. `processed/` is reserved for future derived exports and is not authoritative.

The MTT beta workbook named in the implementation request was not attached in the workspace when this change was prepared. Add it at `historical/MTT beta data.xlsx`, then use **Scan / Import Files** in the administrator control room (or restart the backend). The currently available source set is intentionally empty; no synthetic workbook or invented historical OHLC values are substituted.

Excel `Date` values are treated only as their original source sequence labels. They are never parsed or represented as real calendar dates. The admin mapping selects the target equity and historical/live split per game. Defaults are 80 historical records and subsequent source rows for 10-second live replay.
