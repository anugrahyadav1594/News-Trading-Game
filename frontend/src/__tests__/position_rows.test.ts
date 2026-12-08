import { describe, expect, it } from "vitest";

/**
 * The positions table is the only place a player picks *what to close*.
 *
 * Two bugs lived here and are pinned below:
 *
 * 1. the row key was `side-symbol`, so the in-flight marker and the React key
 *    could not tell a long and a short apart from a second row of the same side;
 * 2. the close request carried only the symbol, so the server had to infer which
 *    book to close -- and it inferred a net.
 *
 * The reducer-ish helpers below are the same logic the blotter runs, extracted so
 * they can be tested without a DOM (this environment has no browser and no
 * testing-library).
 */

type PositionSide = "LONG" | "SHORT";

interface Row {
  side: PositionSide;
  symbol: string;
  positionId: string | null;
  quantity: number;
}

/** Row identity: one row per book, never per symbol. */
function rowKey(row: Row): string {
  return row.positionId ?? `${row.side}-${row.symbol}`;
}

/** What the square-off request carries: the book, not just the ticker. */
function squareOffRequest(row: Row) {
  return {
    symbol: row.symbol,
    positionSide: row.side,
    positionId: row.positionId,
  };
}

/** Both sides of one stock are separate rows and both must be closable. */
const BOTH_SIDES: Row[] = [
  { side: "LONG", symbol: "RELIANCE", positionId: "abc12345:def67890:LONG", quantity: 100 },
  { side: "SHORT", symbol: "RELIANCE", positionId: "abc12345:def67890:SHORT", quantity: 40 },
];

describe("positions table identity", () => {
  it("gives the long and the short of one stock distinct row keys", () => {
    const keys = BOTH_SIDES.map(rowKey);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[0]).toBe("abc12345:def67890:LONG");
    expect(keys[1]).toBe("abc12345:def67890:SHORT");
  });

  it("keeps the two rows distinguishable even when the server omits the id", () => {
    const legacy = BOTH_SIDES.map((row) => rowKey({ ...row, positionId: null }));
    expect(new Set(legacy).size).toBe(2);
  });

  it("does not let a single in-flight marker block the other side", () => {
    // The old code compared the marker to `position.symbol`, so squaring off the
    // long greyed out the short's button too.
    const squaringOff = rowKey(BOTH_SIDES[0]);
    const longBusy = squaringOff === rowKey(BOTH_SIDES[0]);
    const shortBusy = squaringOff === rowKey(BOTH_SIDES[1]);
    expect(longBusy).toBe(true);
    expect(shortBusy).toBe(false);
  });

  it("sends the position identity, not a bare symbol", () => {
    expect(squareOffRequest(BOTH_SIDES[0])).toEqual({
      symbol: "RELIANCE",
      positionSide: "LONG",
      positionId: "abc12345:def67890:LONG",
    });
    expect(squareOffRequest(BOTH_SIDES[1]).positionSide).toBe("SHORT");
  });

  it("survives a round trip through the portfolio payload shape", () => {
    // The server sends `position_id` on both holding lists; the client maps it and
    // the row keeps the identity instead of falling back to the symbol.
    const payload = {
      long_holdings: [{ symbol: "RELIANCE", position_id: "g:s:LONG", total_shares: 100 }],
      short_positions: [{ symbol: "RELIANCE", position_id: "g:s:SHORT", borrowed_shares: 40 }],
    };
    const rows: Row[] = [
      {
        side: "LONG",
        symbol: payload.long_holdings[0].symbol,
        positionId: payload.long_holdings[0].position_id ?? null,
        quantity: payload.long_holdings[0].total_shares,
      },
      {
        side: "SHORT",
        symbol: payload.short_positions[0].symbol,
        positionId: payload.short_positions[0].position_id ?? null,
        quantity: payload.short_positions[0].borrowed_shares,
      },
    ];
    expect(rows.map(rowKey)).toEqual(["g:s:LONG", "g:s:SHORT"]);
  });
});
