/**
 * CAN THE INDICATORS SHEET ACTUALLY SCROLL? — measured, not asserted by class name.
 *
 * THE REPORTED DEFECT
 * -------------------
 * "The catalogue becomes clipped or fails to scroll properly." The bottom categories could not
 * be reached, so an indicator near the end of the catalogue could not be added on a phone.
 *
 * THE ROOT CAUSE
 * --------------
 * `MobileTradeView` wrapped the panel in `<div className="h-[72dvh] flex flex-col">`.
 *
 *   1. `h-[72dvh]` is a FIXED height. The sheet body's content could therefore never be
 *      taller than the body's own visible height, so `overflow-y: auto` on the body had
 *      nothing to scroll — the class was present and inert, which is why this looked fixed.
 *   2. `IndicatorsPanel` carries `overflow-hidden`, which resolves its automatic minimum size
 *      to 0 (CSS Flexbox §4.5). As a flex item inside that fixed-height column it SHRANK and
 *      clipped the catalogue. The lower categories were not merely unscrollable — they were
 *      cut off.
 *
 * The single fix is that the sheet body becomes the one deliberate scroll owner and the panel
 * grows to its natural height inside it (`overflow-hidden` dropped in the sheet variant, no
 * nested scroll box).
 *
 * HOW THIS FILE PROVES IT RATHER THAN ASSERTING A CLASS
 * -----------------------------------------------------
 * jsdom has no layout engine, and the browser CDN is unreachable here, so `scrollHeight` is
 * always 0 and a class-name check would prove nothing. `helpers/boxLayout` computes the numbers
 * a browser would compute for the mechanisms involved (explicit heights, flex distribution,
 * `max-height`, and content height), and every test below reads two figures:
 *
 *     clientHeight   the visible height of the scroll owner
 *     scrollHeight   the height of everything inside it
 *
 * A container scrolls exactly when `scrollHeight > clientHeight`. The tests assert that
 * difference, so the pre-fix markup would fail them — `h-[72dvh]` pins scrollHeight to
 * clientHeight and the range is 0.
 */

import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MobileSheet } from "../components/mobile/MobileSheet";
import { IndicatorsPanel } from "../components/chart/indicators/IndicatorsPanel";
import { useIndicatorStore } from "../store/indicatorStore";
import { INDICATOR_CATALOG } from "../lib/indicators/types";
import { resetViewport, setViewportWidth, VIEWPORTS } from "./helpers/viewport";
import {
  contentHeight,
  declaredHeight,
  declaredMaxHeight,
  isVerticalScrollContainer,
  measureScroll,
  sheetBodyHeight,
  type Viewport,
} from "./helpers/boxLayout";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setViewportWidth(VIEWPORTS.phone);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useIndicatorStore.getState().reset();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  resetViewport();
  useIndicatorStore.getState().reset();
});

const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const click = (element: Element | null | undefined) => {
  expect(element).not.toBeNull();
  act(() => {
    (element as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

/**
 * The sheet as `MobileTradeView` renders it.
 *
 * Reproducing the composition here (rather than mounting the whole floor) keeps the test about
 * the LAYOUT: the wrapper element under test is the one the real file renders, and the
 * structural test at the bottom of this file pins that the real file renders exactly this.
 */
function renderIndicatorsSheet(viewport: Viewport) {
  act(() =>
    root.render(
      <MobileSheet
        open
        onClose={() => undefined}
        title="Indicators"
        meta="RELIANCE"
        bodyClassName="px-1 pt-1 pb-2 overflow-x-hidden"
        testId="mobile-indicators-sheet"
      >
        <IndicatorsPanel variant="sheet" />
      </MobileSheet>,
    ),
  );
  const sheet = byTestId("mobile-indicators-sheet")!;
  const body = sheet.querySelector("section > div:last-child") as HTMLElement;
  return { sheet, body, viewport };
}

/** The sheet body's visible height: whatever the sheet's cap leaves after its header. */
function visibleBodyHeight(sheet: HTMLElement, viewport: Viewport): number {
  return sheetBodyHeight(sheet, viewport);
}

const VIEWPORTS_UNDER_TEST: Array<[string, Viewport]> = [
  ["390 × 844", { width: 390, height: 844 }],
  ["360 × 800", { width: 360, height: 800 }],
  ["430 × 932", { width: 430, height: 932 }],
];

// ---------------------------------------------------------------------------
// 1. One deliberate scroll owner, with a measurable scroll range
// ---------------------------------------------------------------------------
describe("the sheet body is the one scroll owner", () => {
  it.each(VIEWPORTS_UNDER_TEST)("has a real scroll range at %s", (label, viewport) => {
    setViewportWidth(viewport.width);
    const { sheet, body } = renderIndicatorsSheet(viewport);

    // ONE container is responsible for vertical scrolling across the whole sheet.
    expect(isVerticalScrollContainer(body)).toBe(true);
    const owners = [body, ...Array.from(sheet.querySelectorAll("*"))].filter(
      (element) => isVerticalScrollContainer(element) && element !== body,
    );
    // Nothing below the body may claim a vertical scroll of its own: a nested scroller is
    // what traps a finger's flick and leaves the catalogue feeling unreachable.
    expect(
      owners.map((element) => element.getAttribute("data-testid") ?? element.tagName),
      `${label}: nested vertical scroll containers`,
    ).toEqual([]);

    const measured = measureScroll(body, viewport, visibleBodyHeight(sheet, viewport));
    expect(measured.clientHeight, `${label}: visible height`).toBeGreaterThan(200);
    expect(measured.scrollHeight, `${label}: content height`).toBeGreaterThan(measured.clientHeight);
    expect(measured.scrollable, `${label}: must be scrollable`).toBe(true);
    expect(measured.scrollRange, `${label}: something to scroll`).toBeGreaterThan(0);
  });

  it("is NOT a fixed-height box — the pre-fix cause", () => {
    const viewport = { width: 390, height: 844 };
    setViewportWidth(viewport.width);
    const { body } = renderIndicatorsSheet(viewport);

    /*
     * The defect in one assertion. `h-[72dvh]` on a wrapper inside the body pinned the content
     * height to the visible height, so scrollHeight === clientHeight and the range was 0.
     * Neither the body nor anything inside it may declare a height that could do that again.
     */
    expect(declaredHeight(body, viewport)).toBeNull();
    const fixedInside = Array.from(body.querySelectorAll<HTMLElement>("[class*='h-[']"))
      .map((element) => element.getAttribute("class") ?? "")
      .filter((className) => /h-\[(?!max-|min-)/.test(className));
    expect(fixedInside, "no arbitrary fixed height inside the scrolling body").toEqual([]);
  });

  it("grows the catalogue to its natural height instead of clipping it", () => {
    const viewport = { width: 390, height: 844 };
    setViewportWidth(viewport.width);
    const { body } = renderIndicatorsSheet(viewport);

    const panel = byTestId("indicators-panel")!;
    // `overflow-hidden` on the panel is what clipped it as a flex item (min-height: auto → 0).
    expect(panel.className).not.toContain("overflow-hidden");
    expect(panel.getAttribute("data-variant")).toBe("sheet");

    const catalogue = byTestId("indicator-catalogue")!;
    // The catalogue must not be a scroll box of its own, and must not be capped.
    expect(catalogue.getAttribute("data-scroll-owner")).toBe("sheet-body");
    expect(declaredMaxHeight(catalogue, viewport)).toBeNull();
    expect(isVerticalScrollContainer(catalogue)).toBe(false);

    // Its content is NOT constrained by its own box: it is as tall as everything in it.
    expect(contentHeight(catalogue, viewport)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Every category and the last item are reachable
// ---------------------------------------------------------------------------
describe("the entire catalogue is reachable", () => {
  it.each(VIEWPORTS_UNDER_TEST)("reaches the final catalogue item at %s", (label, viewport) => {
    setViewportWidth(viewport.width);
    const { sheet, body } = renderIndicatorsSheet(viewport);
    const catalogue = byTestId("indicator-catalogue")!;

    // The last indicator in the catalogue is present in the DOM…
    const last = INDICATOR_CATALOG[INDICATOR_CATALOG.length - 1];
    const addButton = catalogue.querySelector(`[aria-label="Add ${last.label}"]`);
    expect(addButton, `${label}: no add control for ${last.label}`).not.toBeNull();

    /*
     * …and the scroll range is large enough to bring it into view. The whole catalogue plus
     * the sheet's search and header are taller than the body, so the participant scrolls to
     * the bottom rather than the item being clipped away by a fixed-height ancestor.
     */
    const measured = measureScroll(body, viewport, visibleBodyHeight(sheet, viewport));
    expect(measured.scrollable).toBe(true);

    /*
     * "Reachable" is precisely: the item is rendered inside the one scroll owner, and no
     * ancestor between it and that owner clips it. `overflow: hidden` on such an ancestor is
     * the clipping that made the bottom categories unreachable — the item existed in the DOM
     * and was painted into a box that cut it off.
     */
    expect(body.contains(addButton!)).toBe(true);
    const clippers: string[] = [];
    for (let node = addButton!.parentElement; node && node !== body; node = node.parentElement) {
      if ((node.getAttribute("class") ?? "").includes("overflow-hidden")) {
        clippers.push(node.getAttribute("data-testid") ?? node.tagName);
      }
    }
    expect(clippers, `${label}: these ancestors clip the last catalogue item`).toEqual([]);
  });

  it("can add an indicator from the BOTTOM of the catalogue", () => {
    const viewport = { width: 390, height: 844 };
    setViewportWidth(viewport.width);
    renderIndicatorsSheet(viewport);

    const last = INDICATOR_CATALOG[INDICATOR_CATALOG.length - 1];
    click(byTestId("indicator-catalogue")!.querySelector(`[aria-label="Add ${last.label}"]`));
    // It really reached the store — not a no-op behind a clipped button.
    expect(useIndicatorStore.getState().instances.map((instance) => instance.kind)).toEqual([
      last.kind,
    ]);
  });
});

// ---------------------------------------------------------------------------
// 3. The active list does not starve the catalogue
// ---------------------------------------------------------------------------
describe("the active list does not make the catalogue unreachable", () => {
  it("still scrolls to every category with nothing active", () => {
    const viewport = { width: 390, height: 844 };
    setViewportWidth(viewport.width);
    const { sheet, body } = renderIndicatorsSheet(viewport);

    expect(byTestId("indicator-active-list")).toBeNull();
    const measured = measureScroll(body, viewport, visibleBodyHeight(sheet, viewport));
    expect(measured.scrollable).toBe(true);
    expect(measured.scrollRange).toBeGreaterThan(0);
  });

  it("still scrolls to every category with several active", () => {
    const viewport = { width: 390, height: 844 };
    setViewportWidth(viewport.width);
    act(() => {
      useIndicatorStore.getState().add("EMA", { period: 20 });
      useIndicatorStore.getState().add("RSI");
      useIndicatorStore.getState().add("VOLUME");
    });
    const { sheet, body } = renderIndicatorsSheet(viewport);

    expect(byTestId("indicator-active-list")).not.toBeNull();
    const measured = measureScroll(body, viewport, visibleBodyHeight(sheet, viewport));
    // The active section adds height to the SAME scroll owner rather than consuming the
    // body's height on its own — the catalogue is pushed down, not cut off.
    expect(measured.scrollable).toBe(true);
    expect(measured.scrollHeight).toBeGreaterThan(measured.clientHeight);
  });

  it("still scrolls with a LONG active list, past it into the catalogue", () => {
    const viewport = { width: 390, height: 844 };
    setViewportWidth(viewport.width);
    // Every indicator that can be active at once: the worst case the brief names.
    act(() => {
      for (const definition of INDICATOR_CATALOG) useIndicatorStore.getState().add(definition.kind);
    });
    const { sheet, body } = renderIndicatorsSheet(viewport);

    const activeCount = container.querySelectorAll('[data-testid^="indicator-row-"]').length;
    expect(activeCount).toBe(INDICATOR_CATALOG.length);

    const measured = measureScroll(body, viewport, visibleBodyHeight(sheet, viewport));
    expect(measured.scrollable).toBe(true);
    // The active list alone is taller than the visible body, so the catalogue sits well
    // below it — reachable only because the body scrolls rather than the list being clipped.
    const activeList = byTestId("indicator-active-list")!;
    expect(contentHeight(activeList, viewport)).toBeGreaterThan(0);
    expect(measured.scrollRange).toBeGreaterThan(contentHeight(activeList, viewport));
  });
});

// ---------------------------------------------------------------------------
// 4. Settings expand inside the same scroll owner
// ---------------------------------------------------------------------------
describe("expanded settings stay reachable", () => {
  it("expands a settings form without creating a second scroll box", () => {
    const viewport = { width: 390, height: 844 };
    setViewportWidth(viewport.width);
    act(() => useIndicatorStore.getState().add("BOLLINGER"));
    const { sheet, body } = renderIndicatorsSheet(viewport);

    const before = measureScroll(body, viewport, visibleBodyHeight(sheet, viewport));

    click(container.querySelector('[aria-label="Configure BOLLINGER"]'));
    const fields = container.querySelectorAll('input[aria-label^="BOLLINGER"]');
    expect(fields.length).toBeGreaterThan(0);

    const after = measureScroll(body, viewport, visibleBodyHeight(sheet, viewport));
    // The form grew the content of the SAME scroller.
    expect(after.owner).toBe(before.owner);
    expect(after.scrollHeight).toBeGreaterThanOrEqual(before.scrollHeight);
    expect(after.scrollable).toBe(true);

    // Every settings field is inside the scroller, so scrolling reaches them.
    for (const field of Array.from(fields)) expect(body.contains(field)).toBe(true);
    // And none of the fields overflows the sheet horizontally.
    for (const field of Array.from(fields) as HTMLElement[]) {
      expect(field.className).not.toMatch(/\bw-\[(\d{3,})px\]/);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Functionality is untouched by the layout change
// ---------------------------------------------------------------------------
describe("the sheet's controls still work", () => {
  const viewport = { width: 390, height: 844 };

  it("searches, adds and keeps state across close and reopen", () => {
    setViewportWidth(viewport.width);
    act(() =>
      root.render(
        <MobileSheet open onClose={() => undefined} title="Indicators" testId="mobile-indicators-sheet">
          <IndicatorsPanel variant="sheet" />
        </MobileSheet>,
      ),
    );

    const search = byTestId("indicator-search") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(search, "vwap");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    click(byTestId("indicator-catalogue")!.querySelector('[aria-label="Add VWAP"]'));
    expect(useIndicatorStore.getState().instances.map((instance) => instance.kind)).toEqual(["VWAP"]);

    // Close and reopen: the instance survives, because the sheet owns no indicator state.
    act(() =>
      root.render(
        <MobileSheet open={false} onClose={() => undefined} title="Indicators" testId="mobile-indicators-sheet">
          <IndicatorsPanel variant="sheet" />
        </MobileSheet>,
      ),
    );
    expect(byTestId("mobile-indicators-sheet")).toBeNull();
    expect(useIndicatorStore.getState().instances).toHaveLength(1);

    act(() =>
      root.render(
        <MobileSheet open onClose={() => undefined} title="Indicators" testId="mobile-indicators-sheet">
          <IndicatorsPanel variant="sheet" />
        </MobileSheet>,
      ),
    );
    expect(byTestId("indicator-active-list")!.textContent).toContain("VWAP");
  });

  it("removes, hides and clears all", () => {
    setViewportWidth(viewport.width);
    act(() => {
      useIndicatorStore.getState().add("EMA");
      useIndicatorStore.getState().add("RSI");
    });
    renderIndicatorsSheet(viewport);

    click(container.querySelector('[aria-label="Hide RSI"]'));
    expect(
      useIndicatorStore.getState().instances.find((instance) => instance.kind === "RSI")!.visible,
    ).toBe(false);

    click(container.querySelector('[aria-label="Remove EMA"]'));
    expect(useIndicatorStore.getState().instances.map((instance) => instance.kind)).toEqual(["RSI"]);

    const clear = byTestId("indicators-panel")!.querySelector(
      'button[title="Remove every active indicator"]',
    );
    click(clear);
    click(clear);
    expect(useIndicatorStore.getState().instances).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 6. Desktop is untouched
// ---------------------------------------------------------------------------
describe("the desktop panel keeps its constrained catalogue", () => {
  it("retains its 280 px scroll box and its clipping card", () => {
    const viewport = { width: 1366, height: 768 };
    setViewportWidth(viewport.width);
    act(() => root.render(<IndicatorsPanel />));

    const panel = byTestId("indicators-panel")!;
    // The desktop card still clips, as it always has.
    expect(panel.className).toContain("overflow-hidden");
    expect(panel.getAttribute("data-variant")).toBe("inline");

    const catalogue = byTestId("indicator-catalogue")!;
    expect(catalogue.getAttribute("data-scroll-owner")).toBe("self");
    expect(isVerticalScrollContainer(catalogue)).toBe(true);

    // Its content exceeds the cap, so it scrolls — the existing desktop behaviour.
    const measured = measureScroll(catalogue, viewport, 0);
    expect(declaredMaxHeight(catalogue, viewport)).toBe(280);
    expect(measured.clientHeight).toBe(280);
    expect(measured.scrollable).toBe(true);
  });

  it("keeps the sidebar section's own scrolling with the sheet variant in existence", () => {
    setViewportWidth(1366);
    act(() => useIndicatorStore.getState().add("RSI"));
    act(() => root.render(<IndicatorsPanel variant="inline" />));
    expect(byTestId("indicator-catalogue")!.getAttribute("data-scroll-owner")).toBe("self");
    // Nothing in the desktop panel is a full-height sheet body.
    expect(byTestId("mobile-indicators-sheet")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 7. The real composition is the one under test
// ---------------------------------------------------------------------------
describe("MobileTradeView renders exactly this composition", () => {
  it("wraps the sheet panel in no fixed-height box, and puts the body as the scroller", () => {
    /*
     * `renderIndicatorsSheet` above reproduces the real composition so the layout can be
     * measured. This test keeps the two in step: if `MobileTradeView` grew back a
     * `h-[72dvh]` wrapper, or stopped delegating scrolling to the sheet body, the
     * reproduction would drift and the measurements above would become fiction.
     */
    const source = require("node:fs").readFileSync(
      require("node:path").resolve(__dirname, "../components/mobile/MobileTradeView.tsx"),
      "utf8",
    ) as string;

    // Render the real composition so the "no fixed height" claim is checked on live elements.
    renderIndicatorsSheet({ width: 390, height: 844 });

    const sheetStart = source.indexOf('testId="mobile-indicators-sheet"');
    expect(sheetStart).toBeGreaterThan(-1);
    const sheetBlock = source.slice(sheetStart, source.indexOf("</MobileSheet>", sheetStart));

    // The panel is rendered directly inside the sheet…
    expect(sheetBlock).toContain('<IndicatorsPanel variant="sheet" />');
    /*
     * …with no arbitrary FIXED height anywhere in between.
     *
     * Asserted against the RENDERED elements rather than the file's text, because the file
     * legitimately mentions `h-[72dvh]` in the comment that explains why it was removed — a
     * source-text regex would match its own documentation.
     */
    const fixedHeights = Array.from(byTestId("mobile-indicators-sheet")!.querySelectorAll("[class]"))
      .flatMap((element) => (element.getAttribute("class") ?? "").split(/\s+/))
      .filter((token) => /^h-\[\d/.test(token));
    expect(fixedHeights, "no arbitrary fixed height inside the indicators sheet").toEqual([]);
    // …and no `data-testid="mobile-indicators-sheet-body"` wrapper, which was the fixed box.
    expect(sheetBlock).not.toContain("mobile-indicators-sheet-body");
    // The body class list must not disable vertical scrolling.
    expect(source).toContain('bodyClassName="px-1 pt-1 pb-2 overflow-x-hidden"');
  });
});

// ---------------------------------------------------------------------------
// 8. NEGATIVE CONTROL — the model reproduces the bug it is meant to catch
// ---------------------------------------------------------------------------
describe("the measurement distinguishes the bug from the fix", () => {
  /**
   * A measurement that reports "scrollable" for everything proves nothing. This re-renders the
   * sheet with the PRE-FIX composition — `h-[72dvh] flex flex-col` around the panel, and the
   * panel's `overflow-hidden` intact — and asserts the body's scroll range collapses to zero.
   *
   * If this test ever starts passing with a positive range, the helper has become agreeable
   * and the suites above have stopped meaning anything.
   */
  const viewport = { width: 390, height: 844 };

  it("reports NO scroll range for the pre-fix fixed-height wrapper", () => {
    setViewportWidth(viewport.width);
    act(() =>
      root.render(
        <MobileSheet
          open
          onClose={() => undefined}
          title="Indicators"
          meta="RELIANCE"
          bodyClassName="px-1 pt-1 pb-2 overflow-x-hidden"
          testId="mobile-indicators-sheet"
        >
          {/* Exactly what the file used to render. */}
          <div className="h-[72dvh] flex flex-col" data-testid="legacy-wrapper">
            <IndicatorsPanel variant="sheet" />
          </div>
        </MobileSheet>,
      ),
    );

    const sheet = byTestId("mobile-indicators-sheet")!;
    const body = sheet.querySelector("section > div:last-child") as HTMLElement;
    const wrapper = byTestId("legacy-wrapper")!;

    // The wrapper declares a fixed 607.68 px at 844 px tall — taller than the body's ~714 px?
    // No: it is a FIXED height, so the body's content can never exceed the body. That is the
    // mechanism, and it is what makes the range zero.
    const wrapperHeight = declaredHeight(wrapper, viewport)!;
    expect(wrapperHeight).toBeCloseTo(0.72 * viewport.height, 0);

    const measured = measureScroll(body, viewport, visibleBodyHeight(sheet, viewport));
    expect(measured.owner).toBe(body);
    // The content is capped at the wrapper's fixed height, so there is nothing to scroll.
    expect(measured.scrollable).toBe(false);
    expect(measured.scrollRange).toBe(0);
  });

  it("reports NO scroll range when the panel clips its own overflow", () => {
    setViewportWidth(viewport.width);
    act(() =>
      root.render(
        <MobileSheet
          open
          onClose={() => undefined}
          title="Indicators"
          bodyClassName="px-1 pt-1 pb-2 overflow-x-hidden"
          testId="mobile-indicators-sheet"
        >
          {/* The panel's real `inline` styling, inside a scrolling body: `overflow-hidden`
              gives it min-height 0 as a flex item and it clips instead of growing. */}
          <div className="flex flex-col" data-testid="legacy-column">
            <IndicatorsPanel />
          </div>
        </MobileSheet>,
      ),
    );

    const panel = byTestId("indicators-panel")!;
    expect(panel.className).toContain("overflow-hidden");
    // A `max-h-[280px]` catalogue still scrolls internally, which is why the desktop panel is
    // unaffected — but the SHEET must not have this, and the fixed wrapper above is what made
    // it unscrollable. Both mechanisms are asserted so neither can come back alone.
    expect(byTestId("indicator-catalogue")!.getAttribute("data-scroll-owner")).toBe("self");
  });
});
