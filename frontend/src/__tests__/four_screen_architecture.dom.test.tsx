/**
 * The four-screen architecture, pinned as structure.
 *
 * The brief's navigation decisions are easy to undo by accident — a nav array entry, a
 * `PlayerTab` union member, or one conditional render is enough to bring a screen back.
 * These assertions are on the real modules and the real components, so they fail at the
 * moment a removed destination reappears.
 *
 * What is deliberately NOT asserted here: that the backend kept its company-profile
 * model. That is a Python concern and is covered by `backend/tests` and by the
 * `no_news_or_scenario_surface` guard's sibling checks; the frontend cannot import it.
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

describe("exactly four participant destinations", () => {
  it("declares four nav items and no Stock Profile", () => {
    expect(NAV_ITEMS).toHaveLength(4);
    expect(NAV_ITEMS.map((item) => item.id)).toEqual(["LOBBY", "TERMINAL", "PORTFOLIO", "HISTORY"]);
    expect(NAV_ITEMS.some((item) => /stock/i.test(item.label))).toBe(false);
  });

  it("renders four desktop nav buttons, in order", () => {
    render(<TopCommandBar />);
    const nav = container.querySelector('nav[aria-label="Primary"]')!;
    expect(nav.querySelectorAll("button")).toHaveLength(4);
    expect(nav.textContent).toContain("Lobby");
    expect(nav.textContent).toContain("Trading Floor");
    expect(nav.textContent).toContain("Account Summary");
    expect(nav.textContent).toContain("Order History");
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

describe("Stock Profile is gone as a screen", () => {
  it("keeps no Stock Detail view module", () => {
    expect(existsSync(resolve(SRC, "components/views/StockDetailView.tsx"))).toBe(false);
  });

  it("keeps no STOCK_DETAIL render branch in the terminal page", async () => {
    const { readFileSync } = await import("node:fs");
    const page = readFileSync(resolve(SRC, "app/terminal/page.tsx"), "utf8");
    expect(page).not.toContain("STOCK_DETAIL");
    expect(page).not.toContain("StockDetailView");
  });

  it("never renders a Stock Profile label anywhere in the shell", () => {
    render(<TopCommandBar />);
    expect(container.textContent).not.toMatch(/Stock Profile/i);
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
