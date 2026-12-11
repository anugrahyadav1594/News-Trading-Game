/**
 * The product is a replayed-CSV trading terminal. Two whole features were removed
 * from it, and both removals are easy to undo by accident: a component import, a
 * store field, or an API client method is enough to bring the UI back.
 *
 * These assertions read the source tree, so they fail the moment a news wire,
 * a headline toast, or an admin news/scenario console is reintroduced anywhere in
 * the terminal or the control room.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "__tests__") continue;
      sourceFiles(full, out);
    } else if (/\.tsx?$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

const read = (relative: string) => readFileSync(join(SRC, relative), "utf8");

describe("removed news surface", () => {
  it("has no news wire component and no reference to one", () => {
    expect(sourceFiles(SRC).filter((f) => f.includes("NewsWirePanel"))).toEqual([]);
    for (const file of sourceFiles(SRC)) {
      expect(readFileSync(file, "utf8")).not.toContain("NewsWirePanel");
    }
  });

  it("still calls no news endpoint, player or admin", () => {
    const api = read("lib/api.ts");
    expect(api).not.toMatch(/\/news/);
    expect(api).not.toContain("normalizeNewsItem");
    expect(api).not.toContain("getNewsFeed");
  });

  it("keeps no news state in the terminal store", () => {
    const store = read("store/terminalStore.ts");
    expect(store).not.toContain("newsFeed");
    expect(store).not.toContain("NEWS_RELEASED");
  });

  it("does not render a news wire in the terminal shell", () => {
    // The Stock Profile view is gone (see `terminal_layout_contract.dom.test.tsx`),
    // so the terminal shell is the only place a news surface could reappear.
    expect(read("app/terminal/page.tsx")).not.toMatch(/News/i);
    for (const view of readdirSync(join(SRC, "components/views"))) {
      expect(read(`components/views/${view}`)).not.toMatch(/NewsWire/);
    }
  });

  it("offers no news desk tab in the admin control room", () => {
    const admin = read("app/admin/page.tsx");
    expect(admin).not.toContain("NEWS_DESK");
    expect(admin).not.toMatch(/NewsEvent|adminListNews/);
  });
});

describe("removed scenario surface", () => {
  it("offers no scenario selection or preview", () => {
    const admin = read("app/admin/page.tsx");
    expect(admin).not.toContain("adminSelectScenario");
    expect(admin).not.toContain("adminPreviewScenario");
    expect(admin).not.toContain("adminListScenarios");
  });

  it("exposes no synthetic volatility or sentiment controls", () => {
    const admin = read("app/admin/page.tsx");
    expect(admin).not.toContain("simulation_volatility_scale");
    expect(admin).not.toContain("simulation_sentiment_scale");
  });
});
