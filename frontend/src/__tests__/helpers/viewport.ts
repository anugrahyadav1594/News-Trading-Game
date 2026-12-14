/**
 * A real viewport for jsdom.
 *
 * jsdom has no layout engine and no `matchMedia`, which used to be harmless: the only
 * responsive behaviour was `lg:hidden`, pure CSS, and nothing in the component tree asked.
 * That changed with the desktop scroll-lock fix — `MobileSheet` now asks the `lg` media
 * query whether it is genuinely on screen before it locks the page, takes focus or claims
 * Escape. A test that renders a mobile sheet therefore has to say what width it is testing,
 * exactly as a browser would.
 *
 * `setViewportWidth` answers the queries a real browser would answer, rather than returning
 * one blanket `matches` value. That distinction matters: a stub that says `matches: false`
 * for EVERYTHING reads as "mobile" to `(min-width: 1024px)` but as "desktop" to
 * `(max-width: 1023px)`, and those two are the same question asked from opposite sides. A
 * blanket answer is a lie that happens to make one side pass.
 *
 * SIZE vs LAYOUT: this sets what `matchMedia` REPORTS. It does not give jsdom a layout engine,
 * so `clientWidth` and `getBoundingClientRect` remain whatever a test stubs separately. That
 * is the honest limit, and it is why the mobile suites still assert on declared classes for
 * pixel questions, while the scroll-lock and lifecycle assertions here are behavioural.
 */

type Listener = (event: { matches: boolean }) => void;

interface QueryRecord {
  query: string;
  listeners: Set<Listener>;
}

const records = new Set<QueryRecord>();
let currentWidth = 390;

/** Does `query` match at `width`? Handles the `min-width` / `max-width` forms in use. */
function evaluate(query: string, width: number): boolean {
  const min = /min-width:\s*(\d+)px/.exec(query);
  if (min) return width >= Number(min[1]);
  const max = /max-width:\s*(\d+)px/.exec(query);
  if (max) return width <= Number(max[1]);
  // A query this stub does not understand must not silently claim to match.
  return false;
}

function makeList(query: string) {
  const record: QueryRecord = { query, listeners: new Set() };
  records.add(record);
  return {
    get matches() {
      return evaluate(query, currentWidth);
    },
    media: query,
    onchange: null as Listener | null,
    addEventListener: (_type: string, listener: Listener) => {
      record.listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: Listener) => {
      record.listeners.delete(listener);
    },
    // Safari < 14's API, kept so a component that falls back to it works here too.
    addListener: (listener: Listener) => {
      record.listeners.add(listener);
    },
    removeListener: (listener: Listener) => {
      record.listeners.delete(listener);
    },
    dispatchEvent: () => true,
  };
}

/**
 * Install `window.matchMedia` and set the initial width.
 *
 * Call from `beforeEach` (or at module scope, for a suite that is entirely one width) and
 * again from `afterEach` via `resetViewport()` so a width set by one file cannot leak into
 * another — vitest shares a global between the files of a worker.
 */
export function setViewportWidth(width: number): void {
  currentWidth = width;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => makeList(query),
  });
  // Notify anything already subscribed, the way a real browser does on a resize.
  for (const record of records) {
    const matches = evaluate(record.query, width);
    for (const listener of [...record.listeners]) listener({ matches });
  }
}

/** Undo the installation and the recorded subscriptions. */
export function resetViewport(): void {
  records.clear();
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: undefined,
  });
}

/** Typical phone and desktop widths, named so the tests read as the brief's table. */
export const VIEWPORTS = {
  phone: 390,
  /** Tailwind `lg` — the first DESKTOP width; the phone layout hides itself here. */
  lg: 1024,
  laptop: 1280,
  smallLaptop: 1366,
  largeMonitor: 1920,
} as const;

/** The widths the brief requires a scroll-lock check at. */
export const DESKTOP_WIDTHS = [1024, 1280, 1366, 1920] as const;
