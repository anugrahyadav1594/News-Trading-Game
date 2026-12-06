import { useRef } from "react";
import { useTerminalStore } from "@/store/terminalStore";
import type { StockMarketItem } from "@/types/exchange";

/**
 * Subscribe to the watchlist without re-rendering on identical data.
 *
 * Every one-second tick replaces the `stocks` array even when only the selected
 * instrument's price moved. A component that merely needs the list (blotter,
 * ticket, portfolio views) would then re-render once per second for nothing, and
 * each of those renders competes with the chart for the browser's frame budget.
 * This selector keeps the previous array while the prices are unchanged and only
 * swaps when something the user can actually see has moved.
 */
const EQUALITY_FIELDS = [
  "market_price",
  "last_traded_price",
  "official_mtm_price",
  "fundamental_ref_price",
  "candle_open",
  "candle_formation_sec",
  "candle_sequence_no",
  "best_bid",
  "best_ask",
  "has_trades",
  "shortable",
  "change_pct_from_open",
] as const satisfies readonly (keyof StockMarketItem)[];

function sameQuote(a: StockMarketItem | undefined, b: StockMarketItem | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.symbol !== b.symbol) return false;
  for (const field of EQUALITY_FIELDS) {
    if (a[field] !== b[field]) return false;
  }
  return true;
}

function sameList(a: StockMarketItem[] | undefined, b: StockMarketItem[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameQuote(a[i], b[i])) return false;
  }
  return true;
}

export function useStableStocks(): StockMarketItem[] {
  const stocks = useTerminalStore((s) => s.stocks);
  const stable = useRef<StockMarketItem[]>(stocks);
  if (!sameList(stable.current, stocks)) {
    stable.current = stocks;
  }
  return stable.current;
}
