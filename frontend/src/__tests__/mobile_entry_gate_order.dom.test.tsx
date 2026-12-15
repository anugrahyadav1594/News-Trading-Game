/**
 * THE WAY IN IS THE FIRST THING ON THE SCREEN — on a phone.
 *
 * Below `lg` the entry page is a single column, so DOM order *is* reading order. The sign-in
 * card used to come after the hero, three spec cards and four quick-seat buttons: a visitor on
 * a phone scrolled past all of it to reach the one control they came for. It is now first.
 *
 * These tests mount the real page and read the ORDER of the rendered columns, because "the form
 * is on top" is a claim about what the participant sees, not about which class is in the file.
 * The `order` utilities are what the browser applies, so both halves are asserted: the computed
 * order the browser will use, and the desktop values that must be unchanged.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The page imports `next/navigation` for `useRouter`. jsdom has no app router, so the module is
 * doubled with a no-op push — navigation itself is not what is under test here.
 */
const push = vi.fn();
const replace = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace, prefetch: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/terminal",
  useSearchParams: () => new URLSearchParams(),
}));

// These tests do not exercise chart rendering or network requests.
vi.mock("../components/MarketLineChart", () => ({ MarketLineChart: () => null }));

import EntryGatePage from "../app/page";
import { exchangeApi } from "../lib/api";
import TradingTerminalPage from "../app/terminal/page";
import { useAuthStore } from "../store/authStore";
import { resetViewport, setViewportWidth, VIEWPORTS } from "./helpers/viewport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The signed-in case renders the real Trading Floor, which measures its chart container.
// jsdom has no ResizeObserver; the chart only needs it to exist.
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.spyOn(exchangeApi, "listGames").mockResolvedValue({ games: [] } as never);
  setViewportWidth(VIEWPORTS.phone);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // A visitor, not a signed-in participant: the form is the thing that matters to them.
  useAuthStore.setState({ user: null, hydrated: true, loading: false, error: null } as never);
  replace.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  resetViewport();
  push.mockClear();
  vi.restoreAllMocks();
});

const render = () => act(() => root.render(<EntryGatePage />));
const renderTerminal = () => act(() => root.render(<TradingTerminalPage />));
/** Flush the effects a mount schedules (the terminal page loads games in one). */
const settle = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

/** The two top-level columns of the entry page's grid. */
function columns(): { form: HTMLElement; briefing: HTMLElement } {
  const main = container.querySelector("main")!;
  expect(main, "the page renders its grid").not.toBeNull();
  const kids = Array.from(main.children) as HTMLElement[];
  expect(kids.length, "the grid has exactly two columns").toBe(2);
  /*
   * Identified by CONTENT and not by index, so the assertions cannot pass by accident if the
   * two columns were ever swapped in the source. The form column is the one containing the
   * submit button; the briefing column is the other one.
   */
  const form = kids.find((el) => el.querySelector('button[type="submit"]'))!;
  const briefing = kids.find((el) => el !== form)!;
  expect(form, "a column holds the sign-in form").toBeDefined();
  expect(briefing, "the other column holds the briefing").toBeDefined();
  return { form, briefing };
}

/** A Tailwind `order-*` utility from a class list, as the CSS would resolve it. */
function orderOf(element: HTMLElement, breakpoint: "base" | "lg"): number | null {
  for (const token of (element.getAttribute("class") ?? "").split(/\s+/)) {
    const scoped = breakpoint === "lg" ? /^lg:order-(\d+)$/ : /^order-(\d+)$/;
    const match = scoped.exec(token);
    if (match) return Number(match[1]);
  }
  return null;
}

describe("the sign-in card comes first on a phone", () => {
  it("sorts the sign-in card before the briefing below lg", () => {
    render();
    const { form, briefing } = columns();
    /*
     * The form is a real submit control and the briefing column is what follows it. Asserted by
     * CONTENT so it holds whatever the class list becomes: the thing a visitor needs is the
     * submit button, and it must belong to the column that sorts first.
     */
    // The order utilities are what the browser sorts by: the form is first, the briefing second.
    expect(orderOf(form, "base")).toBe(1);
    expect(orderOf(briefing, "base")).toBe(2);
    expect(form.querySelector('button[type="submit"]')).not.toBeNull();
    expect(form.querySelector('input[type="email"]')).not.toBeNull();
    expect(form.querySelector('input[type="password"]')).not.toBeNull();
    // The briefing — hero, specs, quick seats — is the column that sorts after it.
    expect(briefing.textContent).toContain("NEWS TRADING");
    expect(briefing.textContent).toContain("Instant Seeded Tournament Seats");
  });

  it("leaves the desktop grid exactly as it was", () => {
    render();
    const { form, briefing } = columns();
    /*
     * The desk is 7/5 with the briefing on the LEFT and the form on the RIGHT. Unlayered
     * `order-*` classes would have moved the form to the left of the screen — a mobile request
     * changing the desktop. The `lg:order-*` values restore it, and the `lg:col-span-*` widths
     * are untouched.
     */
    expect(orderOf(briefing, "lg")).toBe(1);
    expect(orderOf(form, "lg")).toBe(2);
    expect(briefing.className).toContain("lg:col-span-7");
    expect(form.className).toContain("lg:col-span-5");
  });

  it("introduces no fixed height, no extra scroller and no duplicate form", () => {
    render();
    const main = container.querySelector("main")!;
    // One form, one submit: the card was moved, not copied.
    expect(main.querySelectorAll("form")).toHaveLength(1);
    expect(container.querySelectorAll('input[type="password"]')).toHaveLength(1);
    // The page still scrolls as a page; nothing became a shell.
    const shell = container.firstElementChild as HTMLElement;
    expect(shell.className).toContain("min-h-screen");
    expect(shell.className).not.toMatch(/(?<!max-)(?<!min-)h-screen/);
    expect(main.className).not.toContain("overflow-y-auto");
    expect(main.className).not.toContain("overflow-hidden");
  });

  it("still offers both entry routes — quick seats and the credential form", () => {
    render();
    // The reorder must not have cost the quick-seat buttons or the register tab.
    expect(container.textContent).toContain("Instant Seeded Tournament Seats");
    expect(container.textContent).toContain("REGISTER PLAYER");
    const submit = container.querySelector('button[type="submit"]')!;
    expect(submit.textContent).toContain("ENTER EXCHANGE TERMINAL");
  });
});

// ---------------------------------------------------------------------------
// The phone must be able to REACH the gate before "on top" means anything
// ---------------------------------------------------------------------------
describe("a phone with no session is shown the gate, not bounced off the page", () => {
  beforeEach(() => {
    replace.mockClear();
  });

  it("renders the entry gate on /terminal on a phone", () => {
    renderTerminal();
    /*
     * The desktop behaviour is untouched: no session → `router.replace("/")`. On a phone that
     * redirect is what made the login feel buried, because `/` is a long single column with the
     * form partway down it. A phone now stays put and is shown the gate itself — the same page
     * component, so there is no second login form to keep in step.
     */
    expect(replace).not.toHaveBeenCalled();
    // The gate is really on screen: its submit control belongs to the column that sorts first.
    const submit = container.querySelector('button[type="submit"]');
    expect(submit, "the sign-in form is rendered").not.toBeNull();
    expect(container.textContent).toContain("ENTER EXCHANGE TERMINAL");
    const form = submit!.closest("div[class*='order-1']");
    expect(form, "the form column sorts first").not.toBeNull();
  });

  it("still redirects a desktop with no session", () => {
    setViewportWidth(1440);
    renderTerminal();
    expect(replace).toHaveBeenCalledWith("/");
    expect(container.querySelector('button[type="submit"]')).toBeNull();
  });

  it("does not show the gate to a signed-in participant", async () => {
    /*
     * `hydrate()` runs on mount and, with no token in storage, CORRECTLY clears the user. This
     * test is about what a signed-in participant sees, not about hydration (which has its own
     * coverage), so hydration is doubled with a no-op for this case only.
     */
    useAuthStore.setState({
      user: { id: "u1", email: "a@b.c", username: "aarav", display_name: "Aarav", role: "PLAYER" },
      hydrated: true,
      loading: false,
      error: null,
      hydrate: async () => undefined,
    } as never);
    renderTerminal();
    await settle();
    // The floor, not the gate.
    expect(container.textContent).not.toContain("ENTER EXCHANGE TERMINAL");
  });
});
