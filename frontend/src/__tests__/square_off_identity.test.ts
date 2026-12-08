import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

/**
 * Square-off position identity (hotfix Phase 3).
 *
 * Production sent `{position_side: null, position_id: null}` for positions that
 * predate the position_id column, so the wire request named nothing but a symbol.
 * With a long AND a short in that symbol the exchange correctly refused, and the
 * UI reported it as a failure of the exchange.
 *
 * These tests pin the two things that were wrong: the request must not send nulls
 * that mean "unknown", and the derived side must come from the position record
 * rather than from a default.
 */

type CapturedRequest = { url: string; init?: RequestInit };

const captured: CapturedRequest[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  captured.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      captured.push({ url: String(url), init });
      return jsonResponse({ ok: true });
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function loadApi() {
  vi.resetModules();
  const mod = await import("@/lib/api");
  return mod.exchangeApi;
}

function lastBody(): Record<string, unknown> {
  const last = captured[captured.length - 1];
  const raw = last.init?.body;
  return raw ? JSON.parse(String(raw)) : {};
}

describe("square-off request identity", () => {
  it("names the position by id and side when both are known", async () => {
    const api = await loadApi();
    await api.squareOff("game-1", "ICICIBANK", {
      positionSide: "SHORT",
      positionId: "37cb8166:564abcde:SHORT",
      expectedSide: "SHORT",
    });

    const body = lastBody();
    expect(body.position_side).toBe("SHORT");
    expect(body.position_id).toBe("37cb8166:564abcde:SHORT");
    expect(body.expected_side).toBe("SHORT");
    expect(captured[0].url).toContain("/positions/ICICIBANK/square-off");
  });

  it("omits unknown fields instead of sending nulls", async () => {
    const api = await loadApi();
    await api.squareOff("game-1", "ICICIBANK", { positionSide: "LONG" });

    const body = lastBody();
    // A null side is not the same instruction as "unspecified". Sending one makes
    // the server reject an otherwise unambiguous close.
    expect(body).not.toHaveProperty("position_id");
    expect(body).not.toHaveProperty("expected_side");
    expect(body).not.toHaveProperty("note");
    expect(body.position_side).toBe("LONG");
  });

  it("never defaults a missing side to LONG or SHORT", async () => {
    const api = await loadApi();
    await api.squareOff("game-1", "ICICIBANK", { positionId: "g:s:SHORT" });

    const body = lastBody();
    expect(body).not.toHaveProperty("position_side");
    expect(body.position_id).toBe("g:s:SHORT");
  });

  it("carries the side on the preview so the server can confirm the book", async () => {
    const api = await loadApi();
    await api.previewSquareOff("game-1", "ICICIBANK", {
      positionSide: "SHORT",
      positionId: "g:s:SHORT",
    });
    expect(captured[0].url).toContain("position_side=SHORT");
    expect(captured[0].url).toContain("position_id=g%3As%3ASHORT");
  });

  it("previews a long and a short in the same symbol as different books", async () => {
    const api = await loadApi();
    await api.previewSquareOff("game-1", "ICICIBANK", { positionSide: "LONG" });
    await api.previewSquareOff("game-1", "ICICIBANK", { positionSide: "SHORT" });

    expect(captured[0].url).toContain("position_side=LONG");
    expect(captured[1].url).toContain("position_side=SHORT");
    // Same symbol, different identity: the URL alone must never decide.
    expect(captured[0].url).toContain("/positions/ICICIBANK/");
    expect(captured[1].url).toContain("/positions/ICICIBANK/");
    expect(captured[0].url).not.toBe(captured[1].url);
  });
});
