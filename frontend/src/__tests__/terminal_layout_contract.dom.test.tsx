/**
 * The terminal's layout contract: what was removed, what moved, and what must not break.
 *
 * These are structural assertions on the real components rather than on the page, because
 * the page is a server component that needs a live game. The properties being pinned are
 * the ones the brief calls out:
 *
 *   • the Keyboard Entry card is gone, and the shortcut HOST still exists;
 *   • the standalone Chart Drawings card is gone from the drawing surface's slots;
 *   • exactly ONE drawing panel exists on screen, wherever it is mounted, and arming a
 *     tool from it and from the chart's toolbar addresses the same store;
 *   • switching instrument keeps the panel, arms no tool and does not duplicate anything.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DrawingsSidebar } from "../components/chart/drawings/DrawingsSidebar";
import { useDrawingUiStore } from "../store/drawingUiStore";
import { useDrawingStore } from "../store/drawingStore";
import { useTerminalStore } from "../store/terminalStore";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "..");
const moduleExists = (relPath: string) =>
  ["", ".ts", ".tsx"].some((ext) => existsSync(resolve(SRC, relPath + ext)));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // `useDrawings` binds to the market store; give it a seat and an instrument.
  useTerminalStore.setState({
    activeGameId: "g1",
    selectedSymbol: "RELIANCE",
    portfolio: { game_participant_id: "p1" } as never,
  } as never);
  useDrawingUiStore.getState().reset();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function render(node: React.ReactNode) {
  act(() => root.render(node));
}

const query = (id: string) => container.querySelector(`[data-testid="${id}"]`);

describe("the redundant UI is gone", () => {
  it("has no Keyboard Entry launcher module at all", () => {
    // The file was deleted, not emptied: a module that still exists is how a removed
    // panel quietly comes back through a stale import.
    expect(moduleExists("components/Trading/KeyboardOrderEntry")).toBe(false);
  });

  it("has no standalone Chart Drawings card module", () => {
    expect(moduleExists("components/chart/drawings/DrawingsCard")).toBe(false);
  });

  it("keeps the shortcut host importable, so the keys still have a mount point", async () => {
    const host = await import("../components/Trading/KeyboardShortcutHost");
    expect(typeof host.KeyboardShortcutHost).toBe("function");
  });
});

describe("one drawing panel, in the left column", () => {
  it("renders a collapsed row, then the panel, from the same store the chart writes", () => {
    render(<DrawingsSidebar />);
    expect(query("drawings-sidebar-collapsed")).not.toBeNull();

    act(() => useDrawingUiStore.getState().openPanel(true));
    // Exactly one panel on screen. A second copy would be a duplicate panel with its
    // own scroll position and its own idea of the armed tool.
    expect(container.querySelectorAll('[data-testid="drawings-sidebar"]')).toHaveLength(1);
    expect(query("drawings-sidebar-collapsed")).toBeNull();
    // The panel body is the existing inline panel, not a re-implementation.
    expect(query("drawing-panel-inline")).not.toBeNull();
  });

  it("arms a tool in the shared store when a tile is clicked", () => {
    render(<DrawingsSidebar />);
    act(() => useDrawingUiStore.getState().openPanel(true));
    const tile = query("drawing-tool-trendline")!;
    act(() => {
      tile.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    // The chart's toolbar reads the same store, so arming here arms it there.
    expect(useDrawingUiStore.getState().activeTool).toBe("trendline");
  });

  it("closes from its own header without touching the armed tool", () => {
    render(<DrawingsSidebar />);
    act(() => {
      useDrawingUiStore.getState().openPanel(true);
      useDrawingUiStore.getState().arm("horizontalLine");
    });
    const close = container.querySelector('[aria-label="Close drawing tools"]')!;
    act(() => {
      close.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(useDrawingUiStore.getState().panelOpen).toBe(false);
    // Closing a panel is not a cancel: the armed tool stays armed, so the participant
    // can close the panel to see more chart and still place the line.
    expect(useDrawingUiStore.getState().activeTool).toBe("horizontalLine");
    expect(query("drawings-sidebar-collapsed")).not.toBeNull();
  });

  it("survives a stock switch: the panel stays open and the tool stays armed", () => {
    render(<DrawingsSidebar />);
    act(() => {
      useDrawingUiStore.getState().openPanel(true);
      useDrawingUiStore.getState().arm("verticalLine");
    });
    act(() => {
      useTerminalStore.setState({ selectedSymbol: "TCS" } as never);
    });
    expect(query("drawings-sidebar")).not.toBeNull();
    expect(useDrawingUiStore.getState().activeTool).toBe("verticalLine");
    // And the drawings shown are the new instrument's — the store re-binds its scope.
    expect(useDrawingStore.getState().scope?.symbol).toBe("TCS");
  });
});

describe("no horizontal overflow", () => {
  it("keeps the panel inside its column instead of a fixed 320 px sheet", () => {
    render(<DrawingsSidebar />);
    act(() => useDrawingUiStore.getState().openPanel(true));
    const panel = query("drawings-sidebar")!;
    // The docked panel must not carry the floating sheet's fixed width, or a 320 px
    // column on a phone would push the page sideways.
    expect(panel.className).not.toContain("w-[320px]");
    expect(panel.className).toContain("overflow-hidden");
    // The tool grid itself stays three-across and its category strip scrolls.
    expect(container.querySelector('[role="tablist"]')!.className).toContain("overflow-x-auto");
  });
});
