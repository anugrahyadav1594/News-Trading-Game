/**
 * A small, honest box model for jsdom — enough to answer "can this content actually scroll?".
 *
 * WHY THIS EXISTS
 * ---------------
 * jsdom has no layout engine: every `clientHeight`, `scrollHeight` and `getBoundingClientRect`
 * returns 0. Asserting `className.includes("overflow-y-auto")` therefore proves only that a
 * class string is present — exactly the assertion this task calls insufficient ("a test that
 * merely asserts the presence of `overflow-y-auto` is insufficient; demonstrate that the
 * actual content can scroll").
 *
 * There is no browser and no headless Chromium available in this environment (the Playwright
 * CDN is unreachable), so instead of pretending, this module computes the numbers the browser
 * would compute for the specific mechanisms that are in play here:
 *
 *   * an explicit height (`h-[72dvh]`, inline `height`, `style.height`);
 *   * flex column distribution (`flex: 1 1 auto` / `min-h-0` / `flex-none`);
 *   * `overflow-y` deciding the scroll owner and whether content is scrollable;
 *   * content height as the sum of block children and their measured text;
 *   * `max-height` clamping (`max-h-[280px]`, the sheet's `92dvh`).
 *
 * WHAT IT DOES NOT MODEL
 * ----------------------
 * Line wrapping, paddings/borders beyond what a test declares, margins, floats, grid, or
 * `min()`/`max()` beyond the forms used here. It is a model, not a browser, and every helper
 * documents what it assumes so a wrong assumption is visible rather than buried. The one
 * claim it supports — "this box's content is taller than its visible height, and it is the
 * element with `overflow-y: auto`, so it scrolls" — is precisely the claim the bug needed.
 */

/** Width/height of the viewport the model lays out in. */
export interface Viewport {
  width: number;
  height: number;
}

/** Chrome's default root font size; the app is unstyled at the root. */
const ROOT_FONT_PX = 16;
/** Tailwind's text sizes, as (fontSize, lineHeight) pairs — only the ones used here. */
const TEXT_SCALE: Record<string, { fontSize: number; lineHeight: number }> = {
  "text-[9px]": { fontSize: 9, lineHeight: 12 },
  "text-[10px]": { fontSize: 10, lineHeight: 14 },
  "text-[11px]": { fontSize: 11, lineHeight: 15 },
  "text-[12px]": { fontSize: 12, lineHeight: 16 },
  "text-xs": { fontSize: 12, lineHeight: 16 },
  "text-sm": { fontSize: 14, lineHeight: 20 },
  "text-base": { fontSize: 16, lineHeight: 24 },
};

/** Parse one `h-[...]` / `max-h-[...]` / `min-h-[...]` token into px, or null. */
export function parseLengthPx(token: string | undefined, viewportHeight: number): number | null {
  if (!token) return null;
  const arbitrary = /(-?\d+(?:\.\d+)?)(px|dvh|vh|rem)?/i.exec(token);
  if (!arbitrary) return null;
  const value = Number(arbitrary[1]);
  const unit = (arbitrary[2] ?? "px").toLowerCase();
  switch (unit) {
    case "px":
      return value;
    case "dvh":
    case "vh":
      return (value / 100) * viewportHeight;
    case "rem":
      return value * ROOT_FONT_PX;
    default:
      return null;
  }
}

/**
 * Tailwind's spacing scale, in px. `h-10` is 40 px, `py-2` is 8 px per edge.
 * Only the multipliers this UI uses are mapped; anything else falls through to `null`.
 */
const SPACING: Record<string, number> = {
  "0": 0, "0.5": 2, "1": 4, "1.5": 6, "2": 8, "2.5": 10, "3": 12, "3.5": 14,
  "4": 16, "5": 20, "6": 24, "7": 28, "8": 32, "9": 36, "10": 40, "11": 44, "12": 48,
};

/** `h-10` → 40, `h-[40px]` → 40, anything else → null. */
function spacingHeight(token: string | undefined, viewportHeight: number): number | null {
  if (!token) return null;
  if (token.startsWith("h-[")) return parseLengthPx(token, viewportHeight);
  const match = /^h-(\d+(?:\.\d+)?)$/.exec(token);
  return match ? SPACING[match[1]] ?? null : null;
}

/** Vertical padding from `p-N` / `py-N` / `pt-N` + `pb-N`, in px. */
export function verticalPadding(element: Element): number {
  let top = 0;
  let bottom = 0;
  for (const token of classes(element)) {
    const both = /^p-(\d+(?:\.\d+)?)$/.exec(token);
    if (both) {
      const value = SPACING[both[1]] ?? 0;
      top += value;
      bottom += value;
      continue;
    }
    const y = /^py-(\d+(?:\.\d+)?)$/.exec(token);
    if (y) {
      const value = SPACING[y[1]] ?? 0;
      top += value;
      bottom += value;
      continue;
    }
    const t = /^pt-(\d+(?:\.\d+)?)$/.exec(token);
    if (t) top += SPACING[t[1]] ?? 0;
    const b = /^pb-(\d+(?:\.\d+)?)$/.exec(token);
    if (b) bottom += SPACING[b[1]] ?? 0;
  }
  return top + bottom;
}

/** The class tokens of an element, split on whitespace. */
export function classes(element: Element): string[] {
  return (element.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
}

/** The first class matching `prefix` (e.g. `h-`), so `h-[72dvh]` is found without a regex. */
export function classWith(element: Element, prefixes: string[]): string | undefined {
  return classes(element).find((token) => prefixes.some((prefix) => token.startsWith(prefix)));
}

/** An explicit height declared on the element, from classes or an inline style. */
export function declaredHeight(element: Element, viewport: Viewport): number | null {
  const inline = (element as HTMLElement).style?.height;
  if (inline) {
    const px = parseLengthPx(inline, viewport.height);
    if (px !== null) return px;
  }
  const arbitrary = parseLengthPx(classWith(element, ["h-["]), viewport.height);
  if (arbitrary !== null) return arbitrary;
  return spacingHeight(classWith(element, ["h-"]), viewport.height);
}

/** `max-height`, from inline style or a `max-h-[...]` class. */
export function declaredMaxHeight(element: Element, viewport: Viewport): number | null {
  const inline = (element as HTMLElement).style?.maxHeight;
  if (inline) {
    const px = parseLengthPx(inline, viewport.height);
    if (px !== null) return px;
  }
  return parseLengthPx(classWith(element, ["max-h-["]), viewport.height);
}

/** Is this element a vertical scroll container (`overflow-y: auto|scroll`)? */
export function isVerticalScrollContainer(element: Element): boolean {
  const cls = classes(element);
  return cls.includes("overflow-y-auto") || cls.includes("overflow-y-scroll");
}

/** Does this element clip its overflow (`overflow: hidden`, either axis)? */
export function clipsOverflow(element: Element): boolean {
  const cls = classes(element);
  return cls.includes("overflow-hidden");
}

/** Does this element participate as a flex column with `flex: 1`? */
export function flexesToFill(element: Element): boolean {
  return classes(element).includes("flex-1");
}

/** Does this element allow shrinking below its content (`min-height: 0`)? */
export function canShrink(element: Element): boolean {
  return classes(element).includes("min-h-0");
}

/**
 * Average advance width per character, as a fraction of the font size.
 *
 * The UI is set in JetBrains Mono, whose advance is 0.6 em; Inter's average is a little less.
 * Using one documented figure for both is a deliberate approximation — it is used only to
 * decide how many lines a description wraps to, and a line either side does not change whether
 * a container scrolls by tens of pixels.
 */
const AVG_CHAR_EM = 0.6;

/** How many lines `text` occupies at `fontSize` in `availableWidth` px. At least 1. */
function lineCount(text: string, fontSize: number, availableWidth: number): number {
  if (!text) return 0;
  const perLine = Math.max(1, Math.floor(availableWidth / (fontSize * AVG_CHAR_EM)));
  return Math.max(1, Math.ceil(text.length / perLine));
}

/**
 * The intrinsic height of an element's content, by summing its block children.
 *
 * Leaves (no element children) are sized from their text: one line of the element's own
 * `text-[...]` size, or a declared height. A test may pin a child's height with
 * `data-test-height="120"` when it wants an exact figure — that is how the "long active list"
 * and "expanded settings" cases are modelled, rather than guessing at wrapped text.
 */
export function contentHeight(
  element: Element,
  viewport: Viewport,
  availableWidth: number = viewport.width,
): number {
  const pinned = element.getAttribute("data-test-height");
  if (pinned !== null) return Number(pinned);

  const pad = verticalPadding(element);
  const children = Array.from(element.children);

  if (children.length === 0) {
    const text = (element.textContent ?? "").trim();
    if (!text) return pad;
    const sizeKey = classWith(element, Object.keys(TEXT_SCALE));
    const size = sizeKey ? TEXT_SCALE[sizeKey] : { fontSize: 14, lineHeight: 20 };
    const lines = lineCount(text, size.fontSize, availableWidth);
    return pad + lines * size.lineHeight;
  }

  let total = pad;
  for (const child of children) {
    const declared = spacingHeight(classWith(child, ["h-"]), viewport.height);
    const minHeight = parseLengthPx(classWith(child, ["min-h["]), viewport.height);
    if (declared !== null) {
      total += Math.max(declared, minHeight ?? 0);
      continue;
    }
    const maxHeight = declaredMaxHeight(child, viewport);
    const natural = contentHeight(child, viewport, availableWidth);
    const withMin = minHeight !== null ? Math.max(natural, minHeight) : natural;
    total += maxHeight === null ? withMin : Math.min(withMin, maxHeight);
  }
  return total;
}

/** The result of laying out one scroll container. */
export interface ScrollMeasurement {
  /** The element that owns the scroll (`overflow-y: auto|scroll`), if any was found. */
  owner: HTMLElement | null;
  /** Its visible height, after any height/max-height/flex distribution. */
  clientHeight: number;
  /** The height of the content inside it, before clipping. */
  scrollHeight: number;
  /** Whether the content exceeds the visible height — i.e. there is something to scroll. */
  scrollable: boolean;
  /** Distance the content can travel. */
  scrollRange: number;
}

/**
 * Measure a candidate scroll container.
 *
 * `visibleHeight` is the height the container has been given by its parent — the caller passes
 * it because that is the value under test (the sheet's body gets the sheet's remaining height).
 * If the element declares its own height, that wins.
 */
export function measureScroll(
  element: HTMLElement,
  viewport: Viewport,
  visibleHeight: number,
): ScrollMeasurement {
  const declared = declaredHeight(element, viewport);
  const maxHeight = declaredMaxHeight(element, viewport);
  /*
   * A box with only a `max-height` grows to its content and is CAPPED there, so its visible
   * height is the cap once the content exceeds it — that is the desktop catalogue's 280 px.
   * A box with a fixed height is its height. A box with neither gets the height its parent
   * gave it, which is what the caller passes in.
   */
  let clientHeight = declared ?? (maxHeight !== null ? maxHeight : visibleHeight);
  if (declared !== null && maxHeight !== null) clientHeight = Math.min(declared, maxHeight);

  const scrollHeight = contentHeight(element, viewport);
  const scrollable = scrollHeight > clientHeight;
  return {
    owner: isVerticalScrollContainer(element) ? element : null,
    clientHeight,
    scrollHeight,
    scrollable,
    scrollRange: Math.max(0, scrollHeight - clientHeight),
  };
}

/**
 * The mobile sheet's available body height, from the same numbers `MobileSheet` uses:
 * the sheet is capped at `92dvh`, its header is a fixed strip, and the body gets the rest.
 *
 * The header height comes from its real rendered markup (the ✕ is `w-10 h-10`, plus padding),
 * rather than a guessed constant, so a header change shows up here.
 */
export function sheetBodyHeight(sheet: HTMLElement, viewport: Viewport): number {
  const cap = (92 / 100) * viewport.height;
  const header = sheet.querySelector("section > header");
  const headerHeight = header ? contentHeight(header, viewport) : 0;
  return Math.max(0, cap - headerHeight);
}
