# `data/market/historical/` — untouched source workbooks

Drop the administrator's original workbook(s) here **exactly as received**.

- Accepted: `.xlsx`, `.xlsm`, `.xlsb`, `.xls` (read directly, no conversion step).
- Required columns: `Date`, `Open Price`, `High Price`, `Low Price`, `Close Price`.
- `Date` is a **record sequence number** (1, 2, 3, …), *not* a calendar date. It is
  preserved verbatim as `sequence_label`; the system never invents dates.
- Nothing in this directory is modified by the application. Imported values are
  copied into `market_data_records`; the file stays the audit reference.
- A workbook is imported once per SHA-256 checksum. Re-running the import on the
  same bytes is a no-op (`created: false`), so a restart cannot duplicate rows.

See `../README.md` for the full contract, validation order and split rules.
