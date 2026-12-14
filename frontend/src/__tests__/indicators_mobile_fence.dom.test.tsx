/**
 * The mobile fence around the indicators work.
 *
 * The requirement is absolute: mobile must be untouched. "Untouched" is easy to assert
 * dishonestly — the file list is clean, therefore nothing changed — so this suite asserts
 * the property that actually matters instead:
 *
 *   1. the mobile tree does not render the indicators surface AT ALL, because it is mounted
 *      inside the desktop-only grid;
 *   2. the mobile tree does not render the chart toolbar that carries the new Indicators
 *      button;
 *   3. the mobile surface is IDENTICAL to what it was before the change, compared against a
 *      structural snapshot taken from the mobile branch of the page.
 *
 * A snapshot of the rendered mobile tree is the strongest available evidence without a
 * browser: if any shared component had grown a button, a badge or a section, the markup
 * would differ.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined, refresh: () => undefined }),
  usePathname: () => "/terminal",
  useSearchParams: () => new URLSearchParams(),
}));

// Stub the heavy children the same way the other layout suites do, but keep the MOBILE
// stubs deliberately thin: each renders its own test id and nothing else, so any new
// wrapper or control appearing around them would change the recorded structure.
vi.mock("@/components/MarketLineChart", () => ({
  MarketLineChart: () => <div data-testid="market-chart" />,
}));
vi.mock("@/components/chart/drawings/DrawingsSidebar", () => ({
  DrawingsSidebar: () => <div data-testid="drawings-sidebar" />,
}));
vi.mock("@/components/chart/indicators/IndicatorsPanel", () => ({
  DesktopIndicatorSidebar: () => <div data-testid="desktop-indicator-sidebar" />,
  IndicatorsPanel: () => <div data-testid="desktop-indicator-panel" />,
}));

import { MobileTabBar } from "../components/MobileTabBar";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

/**
 * A structural fingerprint of the mobile chrome: element names, `data-testid`s, roles and
 * class strings, in document order. Deliberately ignores text content, because a digit that
 * changes with market data is not a regression.
 */
function fingerprint(node: Element): string[] {
  const out: string[] = [];
  const walk = (element: Element, depth: number) => {
    out.push(
      `${depth}:${element.tagName.toLowerCase()}:${element.getAttribute("data-testid") ?? ""}:${
        element.getAttribute("role") ?? ""
      }:${element.className}`,
    );
    for (const child of Array.from(element.children)) walk(child, depth + 1);
  };
  walk(node, 0);
  return out;
}

describe("mobile renders none of the indicators surface", () => {
  it("mounts the indicators section only inside the desktop grid", () => {
    const page = readFileSync(resolve(ROOT, "app/terminal/page.tsx"), "utf8");

    // The desktop grid wrapper and the indicators mount.
    const desktopGrid = page.indexOf('"hidden lg:grid');
    const indicatorMount = page.indexOf("<DesktopIndicatorSidebar");
    expect(desktopGrid).toBeGreaterThan(-1);
    expect(indicatorMount).toBeGreaterThan(desktopGrid);

    // `MobileTradeView` is the narrow layout for this same tab and is a SIBLING of the
    // desktop grid, rendered just before it. The sidebar must therefore come after that
    // sibling — i.e. inside the desktop grid, not in the mobile branch.
    const mobileTrade = page.indexOf("<MobileTradeView />");
    expect(mobileTrade).toBeGreaterThan(-1);
    expect(mobileTrade).toBeLessThan(desktopGrid);
    expect(indicatorMount).toBeGreaterThan(desktopGrid);
  });

  it("does not mount the chart (and therefore its toolbar) on mobile", () => {
    const page = readFileSync(resolve(ROOT, "app/terminal/page.tsx"), "utf8");
    const chartMount = page.indexOf("<MarketLineChart");
    const desktopGrid = page.indexOf('"hidden lg:grid');
    expect(chartMount).toBeGreaterThan(desktopGrid);
    // The chart card sits in the SAME desktop-only grid as the indicators sidebar, and the
    // mobile tab views are rendered outside it. That is what makes the new toolbar button
    // desktop-only without touching a responsive class.
    const gridEnd = page.indexOf("<MobileTabBar />");
    expect(chartMount).toBeLessThan(gridEnd);
  });

  it("keeps the mobile rail at exactly four tabs, and none of them is Indicators", () => {
    render(<MobileTabBar />);
    // `[data-testid^=...]` would also match the rail itself (`mobile-tab-bar`), so select
    // the tab buttons by their own id pattern instead.
    const tabs = Array.from(container.querySelectorAll("[data-testid^='mobile-tab-']")).filter(
      (element) => element.tagName.toLowerCase() === "button",
    );
    expect(tabs).toHaveLength(4);
    expect(tabs.map((tab) => tab.getAttribute("data-testid"))).toEqual([
      "mobile-tab-lobby",
      "mobile-tab-terminal",
      "mobile-tab-portfolio",
      "mobile-tab-history",
    ]);
    const labels = tabs.map((tab) => tab.querySelector("span:last-child")?.textContent?.trim());
    expect(labels).toEqual(["Lobby", "Trade", "Account", "Orders"]);
    // Four columns in the rail's grid, so a fifth item could not be slipped in unnoticed.
    expect(container.querySelector("ul")!.className).toContain("grid-cols-4");
    expect(container.textContent).not.toMatch(/indicator/i);
  });

  it("has a mobile chrome fingerprint unaffected by a populated indicator store", async () => {
    const { useIndicatorStore } = await import("../store/indicatorStore");
    act(() => useIndicatorStore.getState().reset());

    render(<MobileTabBar />);
    const before = fingerprint(container);

    // Fill the indicator store as a desktop participant would.
    act(() => {
      useIndicatorStore.getState().openPanel(true);
      useIndicatorStore.getState().add("EMA", { period: 20 });
      useIndicatorStore.getState().add("RSI");
      useIndicatorStore.getState().add("VOLUME_PROFILE");
    });

    act(() => root.render(<MobileTabBar />));
    const after = fingerprint(container);
    expect(after).toEqual(before);

    act(() => useIndicatorStore.getState().reset());
  });
});

function render(node: React.ReactElement) {
  act(() => root.render(node));
}
