# `data/market/processed/` — derived artefacts only

Optional, rebuildable output: normalised copies, validation reports, exports.

- Safe to delete: the engine never reads this directory to price a game. Every
  candle is resolved from `market_data_records` in PostgreSQL, which is imported
  from `../historical/`.
- Never hand-edit a value here to "fix" a candle. Validation failures must be
  reported to the administrator and corrected in the source workbook, because the
  platform is required to preserve source values and to reject (never repair).
