"use client";

/**
 * `mobileIndicatorsStore` — presentation state for the phone's Indicators SHEET.
 *
 * WHY THIS IS SEPARATE FROM `indicatorStore.panelOpen`
 * ---------------------------------------------------
 * `panelOpen` is not a modal flag: on the desktop it expands the Indicators section of the
 * LEFT SIDEBAR, a column the chart does not occupy. On a phone that column does not exist,
 * and the same content has to be presented as a bottom sheet over the chart. Sharing one
 * boolean between the two presentations means opening the phone's sheet also "expands" a
 * sidebar that is not on screen, and — worse — leaving the desktop section expanded can pop a
 * sheet over the chart the moment the window narrows. Two presentations, two flags.
 *
 * WHAT IS **NOT** HERE
 * --------------------
 * Not one indicator. Instances, the catalogue, the settings forms and the calculations all
 * live in `indicatorStore` and `lib/indicators`, and the phone reads and writes exactly the
 * same ones the desktop does. This store answers one question — "is the sheet up?" — so that
 * closing it cannot possibly discard an indicator, and opening it cannot reset a
 * configuration.
 *
 * WHY NOT `useState` IN `MobileTradeView`
 * ---------------------------------------
 * Because two things need to ask. The phone's header button opens it, and the chart's own
 * toolbar Indicators button has to open this sheet rather than the invisible sidebar when the
 * participant is on a phone. `MarketLineChart` is shared by both layouts and cannot hold the
 * phone's local state, so the flag has to live somewhere both can reach.
 */

import { create } from "zustand";

export interface MobileIndicatorsState {
  /** Whether the phone's Indicators bottom sheet is up. */
  sheetOpen: boolean;
  open: () => void;
  close: () => void;
  /** Test seam and logout reset. */
  reset: () => void;
}

export const useMobileIndicatorsStore = create<MobileIndicatorsState>((set) => ({
  sheetOpen: false,
  open: () => set({ sheetOpen: true }),
  close: () => set({ sheetOpen: false }),
  reset: () => set({ sheetOpen: false }),
}));
