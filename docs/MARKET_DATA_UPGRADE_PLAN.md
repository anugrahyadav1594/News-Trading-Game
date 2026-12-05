# MTT Market Data & Trading Terminal Upgrade — Implementation Plan

Branch: `arena/acf763d9-news-trading-game` (based on the existing MTT FastAPI + Next.js codebase).

## Step 1 — Repository audit (completed)

| Concern | Existing implementation | Gap found |
| --- | --- | --- |
| Market data ingestion | `app/modules/market_data/ingestion.py` reads xlsx/csv with pandas, SHA-256 idempotency | a single bad row rejects the whole file; no per-record flagging; no summary of missing workbook |
| Candle persistence | `market_candles` table, 10s candles, `GAME_STOCK_MARKET_DATA` mapping | no continuity between historical rows and live candles (both start at sequence 1); provisional path only moved at 2s pips and could not change direction inside a body |
| Synthetic stocks | candles derived from the 5s scenario trajectory, crude wicks, no volume | no volume, no validated OHLC helper, no per-instrument candle profile |
| Realtime | hub + `GAME_TIME_UPDATE`, `MARKET_PRICE_UPDATE`, `CANDLE_UPDATE`, `CANDLE_COMPLETED`, `NEWS_RELEASED`, `ORDER_BOOK_UPDATED`, `TRADE_EXECUTED`, `GAME_PHASE_CHANGED` already broadcast | worker loop sleeps 1s but the scenario mark only advances per 5s bucket; the mapped stock's published mark came from the scenario trajectory, **not** from the Excel candle |
| Player timer | `TopCommandBar` derives countdown from `phase_ends_at` every 250 ms | store fallback re-fetched everything every 1s and the admin console polled every 3s |
| Positions/P&L mark | `compute_participant_valuation` marks with `official_mtm_price` | mark is not tied to the visible candle close on the mapped stock |
| Terminal terminology | Order history, Trade Book, Positions already renamed | order history live in `HistoryView` only; blotter shows only open orders; watchlist shows `funding ref` numbers and LTP fallback to marks; "% change" measured against an invisible reference |

## Step 2 — Modules to change

1. `backend/app/modules/market_data/ohlc.py` (new) — pure OHLC value object, validation, deterministic formation path, synthetic candle generator.
2. `backend/app/modules/market_data/playback.py` (rewrite) — one continuous timeline, persisted source candle rows, per-second provisional snapshots, mapped-dataset and synthetic paths.
3. `backend/app/modules/market_data/ingestion.py` (rewrite) — per-record reject/flag, persisted validation summary, missing file reporting, CSV/XLSX extensibility.
4. `backend/app/modules/market_data/configure.py` (new) — configurable historical/live split and shutdown of the legacy trajectory publisher for the mapped stock.
5. `backend/app/models/market.py` + migration `20261205_0007` — dataset validation columns, per-stock candle profile, mapping "assigned at".
6. `backend/app/workers/runtime.py` — 1s authoritative clock/mark/price publication, 2s provisional candle publication, 10s completion publication, mark writes into `MarketReferencePrice`.
7. `backend/app/modules/pricing/service.py` — publish candle-based marks for the mapped stock, keep the trajectory for the other four (already there) but expose the *candle* close as the mark.
8. `backend/app/api/v1/games.py` — watchlist fields (`market_price`, `candle_open`, `last_candle`, `candle_sequence`), `/state` snapshots, trade-book cleanup.
9. `backend/app/api/v1/admin.py` — dataset validation summary, reset mapping, configurable split, mapping inspection.
10. Frontend: `MarketLineChart` (record-label axis, formation HUD), `BottomBlotter` (Order Book / Trade Book / Positions), `HistoryView`, `PortfolioView`, `WatchlistPanel`, `StockDetailView`, `terminalStore` (WS-driven, 1s server-anchored local timer, incremental candle merge), `admin/page.tsx` (split control, mapping status), `lib/api.ts` + `types/exchange.ts`.
11. `data/market/README.md` and `docs/ARCHITECTURE.md`, `docs/PROGRESS.md`.

## Step 3 — Market data directory

```
data/market/historical/MTT beta data.xlsx   # administrator-supplied workbook
data/market/processed/                      # reserved, not authoritative
data/market/README.md
```

The workbook is read directly from disk; its values are never copied into Python, SQL seeds or frontend code.

## Step 4 — Candlestick engine

* One Excel row → exactly one candle, sequence preserved, `Date` used only as a record label.
* Formation: open at 0s, provisional updates at 2/4/6/8s, exact finalisation at 10s.
* Provisional values are deterministic, bounded by the source high/low, keep the exact source open and finish at the exact source OHLC.
* The final candle equals the source row to the last paisa.

## Step 5 — Synthetic stocks

* Four instruments keep the persisted scenario trajectory as their price driver, converted into validated OHLC candles through a common interface (`Ohlc`).
* Persistent scenario seed; per-instrument wick/volume profile; no shared or synchronised movement; independent of participant trading.

## Step 6 — Real-time synchronisation

* 1s: game clock, market status, current price, portfolio valuation (`GAME_TIME_UPDATE`, `MARKET_PRICE_UPDATE`).
* 2s: `CANDLE_UPDATE`; 10s: `CANDLE_COMPLETED`; news at scheduled release; order book on change; trade book on execution.
* The server is the clock authority; the browser interpolates the countdown locally from server timestamps (no 3s polling anywhere).

## Steps 7-9 — Terminology, testing, delivery

Tracked in `docs/PROGRESS.md`.
