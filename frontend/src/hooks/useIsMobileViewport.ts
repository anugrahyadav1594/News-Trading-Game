"use client";

/**
 * `useIsMobileViewport` — "is the phone layout the one actually on screen?"
 *
 * ONE definition of the breakpoint, shared by everything that needs the answer. The value is
 * the Tailwind `lg` threshold (1024 px), which is the breakpoint the phone layout and the
 * desktop grid already use (`lg:hidden` on every mobile view, `hidden lg:grid` on the desktop
 * grid). It is READ here and never redefined anywhere else: the 768–1023 px dead zone that
 * once rendered the navigation over nothing was caused by exactly two components disagreeing
 * about a breakpoint, and a second literal would reintroduce it.
 *
 * WHY NOT `window.innerWidth` ONCE AT MOUNT
 * -----------------------------------------
 * Because the interesting case is a window that CHANGES SIZE. A participant can open a sheet
 * on a phone-width window and then widen it, or dock a tablet and undock it. A one-shot read
 * would leave the sheet convinced it is still a phone: the body stays scroll-locked, the
 * Escape handler stays attached and stealing keys from the desktop layout. So this subscribes
 * to the media query and returns a value that follows it.
 *
 * SSR: the first render reports `false` (not a phone), matching the server, and the real
 * value lands in the effect. That is the safe direction for every caller — see
 * `MobileSheet`, where "not a phone" means "do not lock the page".
 */

import { useEffect, useState } from "react";

/** The Tailwind `lg` breakpoint. The phone layouts hide themselves at this width. */
const MOBILE_QUERY = "(max-width: 1023px)";

export function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;

    const query = window.matchMedia(MOBILE_QUERY);
    const sync = () => setIsMobile(query.matches);
    // Answer immediately: the effect runs after paint, and a sheet that opened on a phone
    // must lock the page on this frame, not on the next resize event.
    sync();

    // `addEventListener` on a MediaQueryList is the modern API; older Safari only has
    // `addListener`. Both are tried so neither a phone nor a desktop is left with a stale
    // answer — a lost subscription is a scroll lock that never releases.
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", sync);
      return () => query.removeEventListener("change", sync);
    }
    query.addListener(sync);
    return () => query.removeListener(sync);
  }, []);

  return isMobile;
}
