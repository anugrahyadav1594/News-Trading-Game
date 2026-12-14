"use client";

/**
 * Which Indicators PRESENTATION the current viewport wants: the desktop sidebar section, or
 * the phone's bottom sheet.
 *
 * The single source of truth is the `lg` media query — the same breakpoint the phone layout
 * and the desktop grid already use (`lg:hidden` on every mobile view, `hidden lg:grid` on the
 * desktop grid). It is READ here, never redefined, so the two sides cannot drift apart: the
 * bug that produced a 768–1023 px dead zone before was exactly two components disagreeing
 * about the breakpoint, and adding a second literal would reintroduce it.
 *
 * WHY A HOOK IS NEEDED AT ALL
 * ---------------------------
 * `MarketLineChart` is shared by both layouts and hosts the toolbar's Indicators button. On a
 * desktop that button must expand the sidebar section; on a phone it must raise the sheet.
 * The component cannot tell which without asking the viewport, and the answer decides where a
 * click goes — not how anything is styled.
 *
 * UNKNOWN MEANS DESKTOP, AND THAT IS THE IMPORTANT PART
 * ----------------------------------------------------
 * The first render assumes desktop and the real answer is applied in an effect. Desktop is
 * the correct assumption rather than a convenient one:
 *
 *   * the desktop sidebar is the canonical presentation, and it is what the server already
 *     rendered — so hydration is unaffected;
 *   * a phone does NOT depend on this hook to reach its indicators: `MobileTradeView` has its
 *     own button and its own sheet, both mounted unconditionally. Only the *shared chart
 *     toolbar's* button consults this, and if the viewport cannot be determined the honest
 *     answer is the one that has always worked rather than a sheet nobody asked for.
 *
 * That matters beyond tidiness: a `matchMedia`-less environment (an old browser, and every
 * jsdom test that does not stub it) would otherwise silently take the phone branch and the
 * desktop toolbar button would stop opening the sidebar section.
 */

import { useEffect, useState } from "react";

/** The `lg` breakpoint, read from Tailwind's own scale. Not a new breakpoint. */
const LG_QUERY = "(min-width: 1024px)";

export function useIsDesktopViewport(): boolean {
  // `true`: unknown viewport ⇒ the canonical desktop presentation, corrected one frame later.
  const [isDesktop, setIsDesktop] = useState(true);

  useEffect(() => {
    // No `matchMedia`: keep the desktop assumption rather than falling through to a sheet.
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const query = window.matchMedia(LG_QUERY);
    const sync = () => setIsDesktop(query.matches);
    sync();
    // `addEventListener` on a MediaQueryList is the modern API; older Safari only has
    // `addListener`. Both are tried so a phone that supports neither still gets the first
    // synchronous answer above.
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", sync);
      return () => query.removeEventListener("change", sync);
    }
    query.addListener(sync);
    return () => query.removeListener(sync);
  }, []);

  return isDesktop;
}
