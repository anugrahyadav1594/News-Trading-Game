/**
 * The modal surface itself, rendered with react-dom/server and react-dom/client.
 *
 * These assertions cover the parts that only exist once the overlay is in a DOM:
 * where it is portalled, what it announces to assistive technology, whether Tab
 * stays inside it, whether Escape is gated while an order is in flight, and
 * whether focus comes back to the control the participant came from.
 *
 * `@testing-library` is not a dependency of this repository, and adding one just
 * for these five assertions is not worth it: react-dom/test-utils' `act` plus
 * real DOM events is enough and keeps the dependency surface unchanged.
 */

import React, { useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TradingOverlay } from "../components/ui/TradingOverlay";

// React 19 warns about the legacy act import from react-dom/test-utils; the
// behaviour is identical and this keeps the dev-dependency list untouched.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  document.body.innerHTML = '<div id="terminal-root"><button id="chart">chart</button></div>';
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

function render(node: React.ReactNode) {
  act(() => root.render(node));
}

/** Let the overlay's requestAnimationFrame focus work run. */
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 120));
  });
}

function press(key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  act(() => {
    document.activeElement?.dispatchEvent(event);
  });
  return event;
}

describe("TradingOverlay", () => {
  it("portal-mounts a labelled modal on <body>, not inside the app tree", () => {
    render(
      <TradingOverlay open side="BUY" title="BUY ORDER" subtitle="INFY · LIMIT" onClose={() => {}}>
        <p>body</p>
      </TradingOverlay>,
    );
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById("trading-overlay-title")!.textContent).toBe("BUY ORDER");
    // Portalled to <body>, so no ancestor can clip or re-centre it.
    expect(dialog!.closest("#terminal-root")).toBeNull();
    expect(container.contains(dialog)).toBe(false);
    // The application behind it stays visible (translucent) but is hidden from AT.
    expect(document.getElementById("terminal-root")!.getAttribute("aria-hidden")).toBe("true");
  });

  it("restores aria-hidden when it closes", () => {
    render(
      <TradingOverlay open side="SELL" title="SELL ORDER" onClose={() => {}}>
        <p>body</p>
      </TradingOverlay>,
    );
    render(
      <TradingOverlay open={false} side="SELL" title="SELL ORDER" onClose={() => {}}>
        <p>body</p>
      </TradingOverlay>,
    );
    expect(document.getElementById("terminal-root")!.hasAttribute("aria-hidden")).toBe(false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("closes on Escape, but not while closing is disabled", () => {
    let closes = 0;
    const onClose = () => {
      closes += 1;
    };
    render(
      <TradingOverlay open side="BUY" title="BUY ORDER" onClose={onClose}>
        <button type="button">submit</button>
      </TradingOverlay>,
    );
    press("Escape");
    expect(closes).toBe(1);

    render(
      <TradingOverlay open side="BUY" title="BUY ORDER" onClose={onClose} closeDisabled>
        <button type="button">submit</button>
      </TradingOverlay>,
    );
    press("Escape");
    expect(closes).toBe(1);
  });

  it("leaves Escape to whoever handled it first", () => {
    let closes = 0;
    const onClose = () => {
      closes += 1;
    };
    // The terminal's global shortcut listener is mounted before the overlay opens,
    // so it runs first; it preventDefaults Escape and cancels the workflow itself.
    const claim = (event: Event) => event.preventDefault();
    window.addEventListener("keydown", claim, { capture: true });
    render(
      <TradingOverlay open side="BUY" title="BUY ORDER" onClose={onClose}>
        <button type="button">submit</button>
      </TradingOverlay>,
    );
    press("Escape");
    window.removeEventListener("keydown", claim, { capture: true });
    // One cancellation, not two.
    expect(closes).toBe(0);
  });

  it("closes on a backdrop click but not on a click inside the panel", () => {
    let closes = 0;
    const onClose = () => {
      closes += 1;
    };
    render(
      <TradingOverlay open side="BUY" title="BUY ORDER" onClose={onClose}>
        <button type="button" data-testid="inside">
          submit
        </button>
      </TradingOverlay>,
    );
    const inside = document.querySelector("[data-testid='inside']")!;
    act(() => {
      inside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(closes).toBe(0);

    const backdrop = document.querySelector("[role='presentation']")!;
    act(() => {
      backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(closes).toBe(1);
  });

  it("moves focus in on open and returns it on close", async () => {
    const chart = document.getElementById("chart") as HTMLButtonElement;
    chart.focus();
    expect(document.activeElement).toBe(chart);

    function Harness() {
      const [open, setOpen] = useState(true);
      const first = useRef<HTMLButtonElement | null>(null);
      return (
        <>
          <TradingOverlay
            open={open}
            side="BUY"
            title="BUY ORDER"
            onClose={() => setOpen(false)}
            initialFocusRef={first}
          >
            <button ref={first} type="button">
              limit
            </button>
            <button type="button">market</button>
          </TradingOverlay>
          <button type="button" data-open onClick={() => setOpen(true)}>
            reopen
          </button>
        </>
      );
    }
    render(<Harness />);
    await flush();
    // The header's close button comes first in the DOM; the step's own button is
    // the one the ref points at and therefore the one that must hold focus.
    const first = document.querySelector<HTMLButtonElement>(
      '[role="dialog"] button:not([aria-label])',
    )!;
    expect(first.textContent).toBe("limit");
    // initialFocusRef wins over the dialog container, so typing starts immediately.
    expect(document.activeElement).toBe(first);

    // Tab from the last control wraps back to the first: focus cannot escape.
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'));
    buttons[buttons.length - 1].focus();
    press("Tab");
    expect(document.activeElement).toBe(buttons[0]);

    // Shift+Tab from the first control wraps to the last.
    buttons[0].focus();
    press("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(buttons[buttons.length - 1]);

    // Escape closes it, focus returns to the chart button underneath, and the
    // application becomes visible to assistive tech again.
    press("Escape");
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(chart);
    expect(document.getElementById("terminal-root")!.hasAttribute("aria-hidden")).toBe(false);
  });
});
