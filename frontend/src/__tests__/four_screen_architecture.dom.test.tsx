/**
 * The screen map, pinned as structure — and the fence between the two layouts.
 *
 * TWO NAVIGATIONS, TWO LISTS. These are easy to conflate by accident: one nav array
 * entry, one `PlayerTab` union member, or one conditional render changes what a screen
 * looks like. The architecture as it now stands is deliberately ASYMMETRIC:
 *
 *   * desktop — five destinations, including **Stock Profile**;
 *   * phone   — four tabs, and Stock Profile is not one of them.
 *
 * That asymmetry is the whole point of this file's second half. `MobileTabBar` used to
 * map the desktop's `NAV_ITEMS`, which meant any desktop navigation change silently
 * edited the phone rail. It now owns `MOBILE_NAV_ITEMS`, and these tests fail if that
 * coupling is ever reintroduced.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";

// `TopCommandBar` is a client component that reads the router for logout only. The tests
// never navigate, but the import has to resolve, so a minimal stand-in is registered.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined, refresh: () => undefined }),
  usePathname: () => "/terminal",
  useSearchParams: () => new URLSearchParams(),
}));
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { NAV_ITEMS, TopCommandBar } from "../components/TopCommandBar";
import { MobileTabBar } from "../components/MobileTabBar";
import { TerminalStatusBar } from "../components/TerminalStatusBar";
import { useTerminalStore } from "../store/terminalStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "..");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useTerminalStore.setState({
    games: [],
    activeGame: null,
    clock: null,
    activeTab: "TERMINAL",
    wsStatus: "LIVE",
    portfolio: null,
  } as never);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

const render = (node: React.ReactNode) => act(() => root.render(node));
const buttons = () => Array.from(container.querySelectorAll("button"));

describe("five desktop destinations, four mobile tabs", () => {
  it("declares five desktop nav items, with Stock Profile third", () => {
    expect(NAV_ITEMS).toHaveLength(5);
    expect(NAV_ITEMS.map((item) => item.id)).toEqual([
      "LOBBY",
      "TERMINAL",
      "STOCK_DETAIL",
      "PORTFOLIO",
      "HISTORY",
    ]);
    expect(NAV_ITEMS.map((item) => item.label)).toEqual([
      "Lobby",
      "Trading Floor",
      "Stock Profile",
      "Account Summary",
      "Order History",
    ]);
  });

  it("renders five desktop nav buttons, in order", () => {
    render(<TopCommandBar />);
    const nav = container.querySelector('nav[aria-label="Primary"]')!;
    expect(nav.querySelectorAll("button")).toHaveLength(5);
    expect(nav.textContent).toContain("Lobby");
    expect(nav.textContent).toContain("Trading Floor");
    expect(nav.textContent).toContain("Stock Profile");
    expect(nav.textContent).toContain("Account Summary");
    expect(nav.textContent).toContain("Order History");
  });

  it("keeps the mobile rail at exactly four tabs, without Stock Profile", () => {
    render(<MobileTabBar />);
    const nav = container.querySelector('[data-testid="mobile-tab-bar"]')!;
    expect(nav.querySelectorAll("button")).toHaveLength(4);
    expect(container.querySelector('[data-testid="mobile-tab-stock_detail"]')).toBeNull();
    expect(nav.textContent).not.toMatch(/Stock Profile|Profile/i);
  });

  it("does not derive the mobile rail from the desktop nav array", async () => {
    // The coupling that used to exist: an import of the desktop nav array into
    // MobileTabBar, then `NAV_ITEMS.map`. If it comes back, a fifth desktop destination
    // becomes a fifth phone tab without anyone deciding to change the phone.
    //
    // Asserted on the IMPORT and the MAPPING, not on the bare word: the file legitimately
    // mentions `NAV_ITEMS` in the comment that explains why it is not used.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(resolve(SRC, "components/MobileTabBar.tsx"), "utf8");
    const importsDesktopNav = /import\s*\{[^}]*NAV_ITEMS[^}]*\}\s*from/.test(source);
    expect(importsDesktopNav).toBe(false);
    expect(source).not.toContain("components/TopCommandBar");
    // It maps its own list, not the desktop's.
    expect(source).toContain("{MOBILE_NAV_ITEMS.map(");
    expect(source).toContain("MOBILE_NAV_ITEMS: Array<{");
  });

  it("renders four mobile tabs, with the short labels", () => {
    render(<MobileTabBar />);
    const nav = container.querySelector('[data-testid="mobile-tab-bar"]')!;
    expect(nav.querySelectorAll("button")).toHaveLength(4);
    for (const id of ["lobby", "terminal", "portfolio", "history"]) {
      expect(container.querySelector(`[data-testid="mobile-tab-${id}"]`)).not.toBeNull();
    }
    expect(nav.textContent).toContain("Trade");
    expect(nav.textContent).toContain("Account");
    expect(nav.textContent).toContain("Orders");
  });

  it("marks the active destination for assistive technology, in both navigations", () => {
    useTerminalStore.setState({ activeTab: "PORTFOLIO" } as never);
    render(
      <>
        <TopCommandBar />
        <MobileTabBar />
      </>,
    );
    const current = Array.from(container.querySelectorAll('[aria-current="page"]'));
    expect(current).toHaveLength(2); // one per navigation, each pointing at Account
    for (const el of current) expect(el.textContent).toContain("Account");
  });

  it("shares ONE active-tab state: tapping the mobile bar moves the desktop nav", () => {
    render(
      <>
        <TopCommandBar />
        <MobileTabBar />
      </>,
    );
    act(() => {
      container
        .querySelector('[data-testid="mobile-tab-history"]')!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(useTerminalStore.getState().activeTab).toBe("HISTORY");
    const desktopCurrent = container.querySelector('nav[aria-label="Primary"] [aria-current="page"]');
    expect(desktopCurrent?.textContent).toContain("Order History");
  });
});

describe("Stock Profile is restored as a desktop screen", () => {
  it("ships the Stock Detail view module again", () => {
    expect(existsSync(resolve(SRC, "components/views/StockDetailView.tsx"))).toBe(true);
  });

  it("renders it from a desktop-gated branch in the terminal page", async () => {
    const { readFileSync } = await import("node:fs");
    const page = readFileSync(resolve(SRC, "app/terminal/page.tsx"), "utf8");
    expect(page).toContain("STOCK_DETAIL");
    expect(page).toContain("StockDetailView");
    // Gated for the narrow layout, so a stale persisted tab cannot draw it on a phone.
    expect(page).toMatch(/STOCK_DETAIL[\s\S]{0,120}hidden lg:block/);
  });

  it("labels it Stock Profile in the desktop nav", () => {
    render(<TopCommandBar />);
    const nav = container.querySelector('nav[aria-label="Primary"]')!;
    expect(nav.textContent).toMatch(/Stock Profile/i);
  });

  it("is reachable from the desktop nav and moves the shared selection", () => {
    render(<TopCommandBar />);
    const profile = buttons().find((b) => (b.textContent ?? "").includes("Stock Profile"))!;
    act(() => {
      profile.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(useTerminalStore.getState().activeTab).toBe("STOCK_DETAIL");
  });
});

describe("the global header carries identity, not money", () => {
  it("shows branding, tournament selector and logout", () => {
    render(<TopCommandBar />);
    expect(container.textContent).toContain("NEWS TRADING");
    expect(container.querySelector('select[aria-label="Select Tournament Game"]')).not.toBeNull();
    expect(buttons().some((b) => /sign out/i.test(b.getAttribute("aria-label") ?? ""))).toBe(true);
  });

  it("shows no net worth, P&L, cash or margin readout", () => {
    render(<TopCommandBar />);
    const text = container.textContent ?? "";
    for (const label of ["Net Worth", "Total P&L", "Avail Cash", "Short Margin", "Open P&L"]) {
      expect(text).not.toContain(label);
    }
  });
});

describe("one status treatment, not three", () => {
  it("announces Phase A with a countdown", () => {
    useTerminalStore.setState({
      clock: {
        status: "MAIN_TRADING",
        remaining_phase_sec: 754,
        phase_ends_at: null,
        server_time: null,
      },
    } as never);
    render(<TerminalStatusBar />);
    expect(container.textContent).toContain("PHASE A");
    expect(container.textContent).toMatch(/12:34/);
  });

  it("announces Phase B with the operational consequence, not just the phase name", () => {
    useTerminalStore.setState({
      clock: { status: "SHORT_SETTLEMENT", remaining_phase_sec: 120, phase_ends_at: null, server_time: null },
    } as never);
    render(<TerminalStatusBar />);
    expect(container.textContent).toContain("PHASE B");
    expect(container.textContent).toContain("SQUARE OFF");
  });

  it("keeps the completed game explicitly read-only", () => {
    useTerminalStore.setState({
      clock: { status: "COMPLETED", remaining_phase_sec: 0, phase_ends_at: null, server_time: null },
    } as never);
    render(<TerminalStatusBar />);
    expect(container.textContent).toContain("READ-ONLY");
    expect(container.textContent).toContain("standings locked");
  });

  it("says nothing about the stream while it is healthy", () => {
    useTerminalStore.setState({ wsStatus: "LIVE" } as never);
    render(<TerminalStatusBar />);
    expect(container.querySelector('[data-testid="status-ws"]')).toBeNull();
  });

  it("is loud when the stream is down", () => {
    useTerminalStore.setState({ wsStatus: "DISCONNECTED" } as never);
    render(<TerminalStatusBar />);
    expect(container.querySelector('[data-testid="status-ws"]')?.textContent).toContain("OFFLINE");
  });
});
