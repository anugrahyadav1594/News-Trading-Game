"use client";

/**
 * `useAccountValuation` — the account as every component should see it.
 *
 * One hook, one derivation, so the command bar's net worth, the account summary's
 * band, the positions table and the blotter cannot disagree. It recomputes when a
 * quote moves (the store's stable-stocks selector hands back a new array only then)
 * or when a snapshot lands — never on a timer, and never with an extra request.
 *
 * The snapshot supplies authoritative facts (quantities, cost, cash, realised P&L);
 * the live quotes supply prices. `valueAccount` combines them; nothing is cached
 * across a tick, because a cached mark is exactly the stale number this replaces.
 */

import { useMemo } from "react";
import { quoteMapOf, valueAccount, type AccountValuation } from "@/lib/accountValuation";
import { useStableStocks } from "@/lib/selectors";
import { useTerminalStore } from "@/store/terminalStore";

export function useAccountValuation(): AccountValuation {
  const portfolio = useTerminalStore((s) => s.portfolio);
  const activeGame = useTerminalStore((s) => s.activeGame);
  const stocks = useStableStocks();

  return useMemo(() => {
    const quotes = quoteMapOf(stocks);
    return valueAccount(portfolio, quotes, {
      feeBps: portfolio?.transaction_fee_bps ?? activeGame?.transaction_fee_bps ?? null,
    });
  }, [portfolio, stocks, activeGame?.transaction_fee_bps]);
}
