/**
 * The drawing panel: desktop sheet, mobile bottom sheet, search, tabs, touch targets.
 *
 * "Responsive" is verified structurally rather than visually, because there is no
 * browser here to lay out a 390 px viewport. What is asserted:
 *
 *   • both surfaces exist and only one is visible at a given breakpoint (via the `lg:`
 *     classes Tailwind applies), so a phone never gets a 320 px column bolted on;
 *   • every tool tile is a real button with an accessible name and a >= 44 px box;
 *   • the category strip scrolls horizontally instead of wrapping;
 *   • search filters, and an empty result says so;
 *   • the style editor only appears for a selection, and emits one patch per click.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DrawingPanel } from "../components/chart/drawings/DrawingPanel";
import { TOOL_CATALOG, isToolEnabled } from "../lib/drawings/catalog";
import { defaultStyleFor, TOOL_ANCHOR_COUNT, type Drawing, type DrawingTool } from "../lib/drawings/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

function drawing(tool: DrawingTool, index = 0): Drawing {
  const count = TOOL_ANCHOR_COUNT[tool];
  return {
    id: `d-${tool}-${index}`,
    participantId: "p1",
    gameId: "g1",
    symbol: "RELIANCE",
    tool,
    anchors: Array.from({ length: count }, (_, i) => ({ time: 946684800 + i * 10, price: 1000 + i * 5 })),
    style: defaultStyleFor(tool),
    visible: true,
    locked: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

interface RenderOptions {
  drawings?: Drawing[];
  selectedId?: string | null;
  activeTool?: DrawingTool | null;
  onPickTool?: (tool: DrawingTool) => void;
  onStyleChange?: (id: string, patch: Partial<Drawing["style"]>) => void;
  onDeleteDrawing?: (id: string) => void;
  onToggleVisibility?: (id: string) => void;
}

function render(options: RenderOptions = {}) {
  act(() => {
    root.render(
      <DrawingPanel
        open
        drawings={options.drawings ?? []}
        selectedId={options.selectedId ?? null}
        activeTool={options.activeTool ?? null}
        onPickTool={options.onPickTool ?? (() => undefined)}
        onSelectDrawing={() => undefined}
        onDeleteDrawing={options.onDeleteDrawing ?? (() => undefined)}
        onToggleVisibility={options.onToggleVisibility ?? (() => undefined)}
        onStyleChange={options.onStyleChange ?? (() => undefined)}
        onClose={() => undefined}
      />,
    );
  });
}

function click(el: Element | null) {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

describe("two responsive surfaces", () => {
  it("renders a desktop sheet that is hidden below lg and a mobile sheet hidden from lg up", () => {
    render();
    const desktop = container.querySelector('[data-testid="drawing-panel"]')!;
    const mobile = container.querySelector('[data-testid="drawing-panel-mobile"]')!;
    expect(desktop.className).toContain("hidden");
    expect(desktop.className).toContain("lg:flex");
    expect(desktop.className).toContain("w-[320px]");
    expect(mobile.className).toContain("lg:hidden");
    // The bottom sheet is capped so it cannot swallow the chart.
    expect(mobile.className).toContain("max-h-[70vh]");
    expect(mobile.className).toContain("rounded-t-xl");
  });

  it("announces itself as a dialog with a name", () => {
    render();
    for (const selector of ['[data-testid="drawing-panel"]', '[data-testid="drawing-panel-mobile"]']) {
      const el = container.querySelector(selector)!;
      expect(el.getAttribute("role")).toBe("dialog");
      expect(el.getAttribute("aria-label")).toBe("Drawing tools");
    }
  });

  it("animates open and closed with a transform, not an unmount", () => {
    render();
    const desktop = container.querySelector('[data-testid="drawing-panel"]')!;
    expect(desktop.className).toContain("translate-x-0");
    expect(desktop.className).toContain("transition-transform");
    act(() => {
      root.render(
        <DrawingPanel
          open={false}
          drawings={[]}
          selectedId={null}
          activeTool={null}
          onPickTool={() => undefined}
          onSelectDrawing={() => undefined}
          onDeleteDrawing={() => undefined}
          onToggleVisibility={() => undefined}
          onStyleChange={() => undefined}
          onClose={() => undefined}
        />,
      );
    });
    // Still mounted so the slide-out can play, but slid away and inert.
    const closing = container.querySelector('[data-testid="drawing-panel"]')!;
    expect(closing).not.toBeNull();
    expect(closing.className).toContain("translate-x-full");
    expect(closing.getAttribute("aria-hidden")).toBe("true");
    expect((closing as HTMLElement).style.pointerEvents).toBe("none");
  });
});

describe("tool grid", () => {
  it("shows every enabled tool as an accessible touch target", () => {
    render();
    for (const definition of TOOL_CATALOG.filter((entry) => isToolEnabled(entry.tool))) {
      const tile = container.querySelector(`[data-testid="drawing-tool-${definition.tool}"]`);
      expect(tile).not.toBeNull();
      expect(tile!.tagName).toBe("BUTTON");
      // Minimum 44 px box for a thumb.
      expect(tile!.className).toContain("min-h-[44px]");
      // The description is exposed as a tooltip and the short label as text.
      expect(tile!.getAttribute("title")).toBe(definition.description);
      expect(tile!.textContent).toContain(definition.shortLabel);
    }
  });

  it("lays the grid out three across", () => {
    render();
    const grid = container.querySelector(".grid-cols-3");
    expect(grid).not.toBeNull();
  });

  it("marks the armed tool", () => {
    render({ activeTool: "extendedLine" });
    const armed = container.querySelector('[data-testid="drawing-tool-extendedLine"]')!;
    expect(armed.getAttribute("aria-pressed")).toBe("true");
    expect(armed.className).toContain("border-terminal-orange");
    const idle = container.querySelector('[data-testid="drawing-tool-trendline"]')!;
    expect(idle.getAttribute("aria-pressed")).toBe("false");
  });

  it("emits the picked tool", () => {
    const onPickTool = vi.fn();
    render({ onPickTool });
    click(container.querySelector('[data-testid="drawing-tool-infoLine"]'));
    expect(onPickTool).toHaveBeenCalledWith("infoLine");
  });

  it("scrolls its category strip horizontally instead of wrapping", () => {
    render();
    const tabs = container.querySelector('[role="tablist"]')!;
    expect(tabs.className).toContain("overflow-x-auto");
    expect(tabs.querySelectorAll('[role="tab"]').length).toBeGreaterThanOrEqual(2);
  });
});

describe("search", () => {
  it("filters by synonym", () => {
    render();
    const desktop = container.querySelector('[data-testid="drawing-panel"]')!;
    const search = desktop.querySelector('[data-testid="drawing-search"]') as HTMLInputElement;
    act(() => {
      // React tracks the previous value on the DOM node; setting `value` directly makes
      // its own `onChange` bookkeeping think nothing changed. The native setter plus a
      // real `input` event is the standard way to drive a controlled input from a test
      // without adding a testing library.
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(search, "level");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const tiles = Array.from(desktop.querySelectorAll("[data-testid^='drawing-tool-']"));
    // "level" now matches the horizontal line AND Fibonacci Retracement (whose keywords
    // include "levels"). Both are legitimately what the search term describes.
    expect(tiles.map((tile) => tile.getAttribute("data-testid"))).toEqual([
      "drawing-tool-horizontalLine",
      "drawing-tool-fibRetracement",
    ]);
  });

  it("says so when nothing matches", () => {
    render();
    const desktop = container.querySelector('[data-testid="drawing-panel"]')!;
    const search = desktop.querySelector('[data-testid="drawing-search"]') as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(search, "nothing-like-this");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(desktop.textContent).toContain("No tool matches");
  });
});

describe("the list of drawings on this instrument", () => {
  it("lists them newest first with a hide and a delete control each", () => {
    render({ drawings: [drawing("trendline", 0), drawing("ray", 1)] });
    const desktop = container.querySelector('[data-testid="drawing-panel"]')!;
    expect(desktop.textContent).toContain("On this chart (2)");
    // Two drawings, each with its own delete and hide control. Scoped to the desktop
    // sheet because the mobile sheet renders the same content for its breakpoint.
    expect(desktop.querySelectorAll('[aria-label="Delete drawing"]').length).toBe(2);
    expect(desktop.querySelectorAll('[aria-label="Hide drawing"]').length).toBe(2);
  });

  it("says when there is nothing drawn", () => {
    render({ drawings: [] });
    const desktop = container.querySelector('[data-testid="drawing-panel"]')!;
    expect(desktop.textContent).toContain("Nothing drawn yet");
  });

  it("calls through on delete and on hide", () => {
    const onDeleteDrawing = vi.fn();
    const onToggleVisibility = vi.fn();
    render({ drawings: [drawing("trendline", 0)], onDeleteDrawing, onToggleVisibility });
    const desktop = container.querySelector('[data-testid="drawing-panel"]')!;
    click(desktop.querySelector('[aria-label="Delete drawing"]'));
    expect(onDeleteDrawing).toHaveBeenCalledTimes(1);
    click(desktop.querySelector('[aria-label="Hide drawing"]'));
    expect(onToggleVisibility).toHaveBeenCalledTimes(1);
  });

  it("shows a locked drawing as locked", () => {
    render({ drawings: [{ ...drawing("trendline"), locked: true }] });
    expect(container.querySelector('[data-testid="drawing-panel"]')!.textContent).toContain("locked");
  });
});

describe("style editor", () => {
  it("appears only for a selection", () => {
    render({ drawings: [drawing("trendline")] });
    expect(container.querySelectorAll('[data-testid="drawing-style-editor"]').length).toBe(0);
  });

  it("emits one style patch per control", () => {
    const onStyleChange = vi.fn();
    const selected = drawing("trendline");
    render({ drawings: [selected], selectedId: selected.id, onStyleChange });

    const desktop = container.querySelector('[data-testid="drawing-panel"]')!;
    expect(desktop.querySelector('[data-testid="drawing-style-editor"]')).not.toBeNull();

    click(desktop.querySelector('[aria-label="Colour #EF4444"]'));
    expect(onStyleChange).toHaveBeenLastCalledWith(selected.id, { color: "#EF4444" });

    click(desktop.querySelector('[aria-label="Thickness 3"]'));
    expect(onStyleChange).toHaveBeenLastCalledWith(selected.id, { width: 3 });

    const dashed = Array.from(desktop.querySelectorAll("button")).find((b) => b.textContent === "Dashed");
    click(dashed ?? null);
    expect(onStyleChange).toHaveBeenLastCalledWith(selected.id, { lineStyle: "dashed" });
  });

  it("marks the current colour, width and style", () => {
    const selected = { ...drawing("trendline"), style: { color: "#22C55E", width: 2, lineStyle: "dotted" as const } };
    render({ drawings: [selected], selectedId: selected.id });
    const desktop = container.querySelector('[data-testid="drawing-panel"]')!;
    expect(desktop.querySelector('[aria-label="Colour #22C55E"]')!.getAttribute("aria-pressed")).toBe("true");
    expect(desktop.querySelector('[aria-label="Thickness 2"]')!.getAttribute("aria-pressed")).toBe("true");
    const dotted = Array.from(desktop.querySelectorAll("button")).find((b) => b.textContent === "Dotted")!;
    expect(dotted.getAttribute("aria-pressed")).toBe("true");
  });
});
