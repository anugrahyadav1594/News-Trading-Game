/**
 * The Indicators SIDEBAR, rendered with real `react-dom`.
 *
 * What is pinned here is the brief's structural requirement — a section in the left column
 * DIRECTLY BELOW Chart Drawings, not a modal, not an overlay — plus the panel's own
 * behaviour: search, categories, presets, add, hide, settings, remove, clear-all and the
 * duplicate refusal. The numbers behind the lines are covered by the maths suites; this file
 * is about the surface the participant touches.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { IndicatorsPanel, DesktopIndicatorSidebar } from "../components/chart/indicators/IndicatorsPanel";
import { useIndicatorStore } from "../store/indicatorStore";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useIndicatorStore.getState().reset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useIndicatorStore.getState().reset();
});

const render = (node: React.ReactElement) => act(() => root.render(node));

/**
 * Every button whose ACCESSIBLE name contains `text`. The accessible name is the text
 * content or, where the control is an icon or a bare number, its `aria-label` — which is
 * exactly how a screen reader resolves it.
 */
const buttons = (text: string) =>
  Array.from(container.querySelectorAll("button")).filter((button) => {
    const name = `${button.textContent ?? ""} ${button.getAttribute("aria-label") ?? ""}`;
    return name.toLowerCase().includes(text.toLowerCase());
  });

const click = (element: Element) =>
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

const typeInto = (input: HTMLInputElement, value: string) =>
  act(() => {
    // React tracks the DOM value; the native setter is how a real keystroke updates it.
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("place in the floor", () => {
  it("is mounted in the desktop left column, after Chart Drawings", () => {
    const page = readFileSync(resolve(ROOT, "app/terminal/page.tsx"), "utf8");
    const drawings = page.indexOf("<DrawingsSidebar />");
    const indicators = page.indexOf("<DesktopIndicatorSidebar />");
    expect(drawings).toBeGreaterThan(-1);
    expect(indicators).toBeGreaterThan(drawings);
    // Both live inside the desktop-only grid, which is the whole reason this is desktop-only.
    const grid = page.indexOf("hidden lg:grid");
    expect(grid).toBeGreaterThan(-1);
    expect(page.slice(grid, indicators)).not.toMatch(/<\/div>\s*<div className="lg:col-span-6/);
  });

  it("is not a dialog or an overlay, and writes nothing to the DOM above the chart", () => {
    render(<DesktopIndicatorSidebar />);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector("[aria-modal]")).toBeNull();
    // Collapsed by default: one row, so Market Watch and Chart Drawings keep their place.
    expect(container.querySelector('[data-testid="indicators-sidebar-collapsed"]')).not.toBeNull();
    expect(container.textContent).toContain("Indicators");
    expect(container.textContent).toContain("none active");
  });

  it("collapsed row expands into the panel, in place", () => {
    render(<DesktopIndicatorSidebar />);
    click(buttons("Indicators")[0]);
    expect(useIndicatorStore.getState().panelOpen).toBe(true);
    expect(container.querySelector('[data-testid="indicators-panel"]')).not.toBeNull();
  });

  it("shows the active count in the collapsed row", () => {
    act(() => {
      useIndicatorStore.getState().add("EMA", { period: 20 });
      useIndicatorStore.getState().add("RSI");
    });
    render(<DesktopIndicatorSidebar />);
    expect(container.textContent).toContain("2 active");
  });
});

describe("catalogue", () => {
  beforeEach(() => render(<IndicatorsPanel />));

  it("lists all four categories with their indicators", () => {
    const text = container.textContent ?? "";
    for (const label of ["TREND", "VOLUME", "MOMENTUM", "VOLATILITY"]) {
      expect(text).toContain(label);
    }
    for (const name of ["EMA", "SMA", "Bollinger", "VWAP", "Volume Profile", "RSI", "ADX", "DMI", "ATR"]) {
      expect(text).toContain(name);
    }
  });

  it("filters by search, including a keyword rather than the name", () => {
    const input = container.querySelector("input") as HTMLInputElement;
    typeInto(input, "poc");
    expect(container.textContent).toContain("Volume Profile");
    expect(container.textContent).not.toContain("Bollinger");
  });

  it("says so when nothing matches instead of showing an empty box", () => {
    typeInto(container.querySelector("input") as HTMLInputElement, "zzzz");
    expect((container.textContent ?? "").toLowerCase()).toMatch(/no indicator/);
  });

  it("offers the four default periods for each moving average", () => {
    for (const period of ["20", "50", "100", "200"]) {
      expect(buttons(`EMA ${period}`).length).toBeGreaterThan(0);
      expect(buttons(`SMA ${period}`).length).toBeGreaterThan(0);
    }
  });
});

describe("active list", () => {
  beforeEach(() => render(<IndicatorsPanel />));

  it("adds an indicator and shows its parameters", () => {
    click(buttons("EMA 20")[0]);
    const instances = useIndicatorStore.getState().instances;
    expect(instances).toHaveLength(1);
    expect(instances[0].kind).toBe("EMA");
    expect(instances[0].config.period).toBe(20);
    const row = container.querySelector(`[data-testid="indicator-row-${instances[0].id}"]`);
    expect(row?.textContent).toContain("EMA");
    expect(row?.textContent).toContain("20");
  });

  it("refuses a duplicate and explains why", () => {
    click(buttons("EMA 20")[0]);
    click(buttons("EMA 20")[0]);
    expect(useIndicatorStore.getState().instances).toHaveLength(1);
    expect((container.textContent ?? "").toLowerCase()).toContain("already");
  });

  it("toggles visibility from the row", () => {
    click(buttons("RSI")[0]);
    const id = useIndicatorStore.getState().instances[0].id;
    const row = () => container.querySelector(`[data-testid="indicator-row-${id}"]`)!;
    const hide = Array.from(row().querySelectorAll("button")).find((b) =>
      (b.getAttribute("aria-label") ?? "").toLowerCase().includes("hide"),
    )!;
    click(hide);
    expect(useIndicatorStore.getState().instances[0].visible).toBe(false);
    const show = Array.from(row().querySelectorAll("button")).find((b) =>
      (b.getAttribute("aria-label") ?? "").toLowerCase().includes("show"),
    )!;
    click(show);
    expect(useIndicatorStore.getState().instances[0].visible).toBe(true);
  });

  it("opens an inline settings form and applies a parameter change", () => {
    click(buttons("EMA 20")[0]);
    const id = useIndicatorStore.getState().instances[0].id;
    const settings = Array.from(
      container.querySelector(`[data-testid="indicator-row-${id}"]`)!.querySelectorAll("button"),
    ).find((b) => (b.getAttribute("aria-label") ?? "").toLowerCase().includes("setting"))!;
    click(settings);
    expect(useIndicatorStore.getState().settingsFor).toBe(id);
    // The form is inline in the row list, never a modal.
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    const periodInput = container.querySelector('input[type="number"]') as HTMLInputElement;
    expect(periodInput).not.toBeNull();
    expect(periodInput.value).toBe("20");
  });

  it("removes one indicator and leaves the rest alone", () => {
    click(buttons("EMA 20")[0]);
    click(buttons("RSI")[0]);
    const [first] = useIndicatorStore.getState().instances;
    const removeButton = Array.from(
      container.querySelector(`[data-testid="indicator-row-${first.id}"]`)!.querySelectorAll("button"),
    ).find((b) => (b.getAttribute("aria-label") ?? "").toLowerCase().includes("remove"))!;
    click(removeButton);
    const remaining = useIndicatorStore.getState().instances;
    expect(remaining).toHaveLength(1);
    expect(remaining[0].kind).toBe("RSI");
  });

  it("clears everything only after a confirmation", () => {
    click(buttons("EMA 20")[0]);
    click(buttons("SMA 50")[0]);
    expect(useIndicatorStore.getState().instances).toHaveLength(2);
    click(buttons("Clear all")[0]);
    // First press asks; the indicators are still there.
    expect(buttons("Click again to clear")).toHaveLength(1);
    expect(useIndicatorStore.getState().instances).toHaveLength(2);
    click(buttons("Click again to clear")[0]);
    expect(useIndicatorStore.getState().instances).toEqual([]);
  });

  it("surfaces the Volume Profile precision caveat where it is added", () => {
    click(buttons("Volume Profile")[0]);
    const text = (container.textContent ?? "").toLowerCase();
    expect(text).toMatch(/approximation|not tick|no trade-level volume/);
  });
});

// ---------------------------------------------------------------------------
// The desktop variant is unchanged by the mobile presentation
// ---------------------------------------------------------------------------
describe("the inline (desktop) presentation is the default and is not degraded", () => {
  /**
   * `IndicatorsPanel` gained a `variant` prop so the phone can render it in a bottom sheet.
   * The risk of a change like that is silent desktop drift: a class that becomes conditional
   * and loses its value on the branch nobody re-checked. These assertions pin the desktop
   * branch's distinguishing features, so a regression there fails a test rather than being
   * discovered by eye.
   *
   * The default matters on its own: `DesktopIndicatorSidebar` renders `<IndicatorsPanel />`
   * with no props and must keep getting the sidebar presentation.
   */
  const FIRST_ADD = () => container.querySelector("[aria-label^='Add ']")!;

  it("defaults to the sidebar presentation", () => {
    render(<IndicatorsPanel />);
    // The catalogue keeps its own bounded scroll box on the desk, because the sidebar column
    // also holds Market Watch and Chart Drawings.
    const catalogue = container.querySelector('[data-testid="indicator-catalogue"]')!;
    expect(catalogue.className).toContain("max-h-[280px]");
    expect(catalogue.className).toContain("overflow-y-auto");

    // Desktop type and target sizes.
    const search = container.querySelector('[data-testid="indicator-search"]') as HTMLInputElement;
    expect(search.className).toContain("text-[11px]");
    expect(search.className).not.toContain("text-base");
    expect(search.className).not.toContain("min-h-[40px]");

    const add = FIRST_ADD();
    expect(add.className).not.toContain("min-h-[40px]");
    expect(add.className).toContain("p-1");
  });

  it("matches the explicit inline variant exactly", () => {
    render(<IndicatorsPanel />);
    const implicit = container.innerHTML;
    act(() => root.render(<IndicatorsPanel variant="inline" />));
    expect(container.innerHTML).toBe(implicit);
  });

  it("renders the sheet variant with the mobile affordances instead", () => {
    act(() => root.render(<IndicatorsPanel variant="sheet" />));
    const catalogue = container.querySelector('[data-testid="indicator-catalogue"]')!;
    // No nested scroller: the sheet body is the scroller.
    expect(catalogue.className).not.toContain("max-h-[280px]");
    const search = container.querySelector('[data-testid="indicator-search"]') as HTMLInputElement;
    expect(search.className).toContain("text-base");
    expect(FIRST_ADD().className).toContain("min-h-[40px]");
  });

  it("keeps the sidebar entry point working with the sheet variant in existence", () => {
    render(<DesktopIndicatorSidebar />);
    // Collapsed: one row, no panel.
    expect(container.querySelector('[data-testid="indicators-sidebar-collapsed"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="indicators-panel"]')).toBeNull();

    act(() => useIndicatorStore.getState().openPanel(true));
    expect(container.querySelector('[data-testid="indicators-panel"]')).not.toBeNull();
    // And that panel is the INLINE one.
    const catalogue = container.querySelector('[data-testid="indicator-catalogue"]')!;
    expect(catalogue.className).toContain("max-h-[280px]");
  });
});
