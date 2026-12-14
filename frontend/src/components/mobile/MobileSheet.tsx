"use client";

/**
 * `MobileSheet` — the one bottom-sheet primitive the mobile layout uses.
 *
 * Three mobile surfaces need the same behaviour and none of them should re-implement
 * it: the order ticket, the L2 order book, and the drawing tools. Having one sheet
 * means one answer to each of the questions a sheet has to get right:
 *
 *   * **Keyboard.** `max-height: 92dvh` (dynamic viewport, not `vh`, which on iOS is
 *     measured *without* the on-screen keyboard) plus an internal scroll area. When the
 *     numeric keyboard opens on a phone the sheet still shows its action button instead
 *     of hiding it under the keyboard.
 *   * **Closing.** The backdrop, the ✕ button and Escape all close it. Escape is
 *     registered in the capture phase and stops propagation, so closing a sheet cannot
 *     also fire a drawing Escape or a trading shortcut.
 *   * **Scroll locking.** The page behind does not scroll while a sheet is open, so a
 *     flick on the sheet cannot pan the chart underneath it.
 *   * **Focus.** Focus moves into the sheet once, on open, and is returned to the
 *     element that opened it once, on close.
 *   * **Safe area.** Bottom padding includes `env(safe-area-inset-bottom)`.
 *
 * THE FOCUS LIFECYCLE IS KEYED ON `open` ALONE
 * --------------------------------------------
 * This is the fix for the keyboard dismissing itself. The effect below used to depend on
 * `[open, onClose]`, and every mobile screen passes an inline `onClose={() => setSheet(null)}`.
 * The identity of that function changes on each parent render, so every parent rerender
 * un-ran the effect — whose cleanup calls `restoreFocusRef.current?.focus()`, i.e. pulls
 * focus out of the input the participant is typing in and back to the button behind the
 * sheet — and re-ran it, which re-armed the 60 ms autofocus timer. On a phone, blurring a
 * field inside a modal is enough for the OS to dismiss the virtual keyboard, and the
 * keyboard then re-opens onto a *different* field. That is the reported "opens and
 * immediately closes", and it is observable in jsdom as `document.activeElement` flipping
 * back to the opener.
 *
 * The `display: contents` backdrop used to trigger it on nearly every tap. It still does
 * the same job — a full-cover, non-focusable dismiss target — but as an absolutely
 * positioned empty div, because a `<button>` there was also a phantom focus stop.
 *
 * The sheet is now resilient by construction: `onClose` lives in a ref that is updated on
 * every render, so the listener reads the latest callback while the effect itself only
 * re-runs when the sheet actually opens or closes. Parents may still memoise their
 * callbacks; the sheet does not depend on it.
 *
 * THE SECOND REGRESSION: A HIDDEN SHEET IS STILL A MODAL
 * ------------------------------------------------------
 * `lg:hidden` hides this component with CSS on a desktop — it does not unmount it, and it
 * never did. The component below `lg:hidden` is `<div className="lg:hidden ...">`: everything
 * inside it — the focus effect, the capture-phase Escape listener, the `body.overflow =
 * "hidden"` lock — ran whenever `open` was true, whatever the window width.
 *
 * `MobileTradeView` is mounted at every width (hidden, not unmounted, so the phone layout
 * costs the desktop nothing at runtime), and its drawings sheet is `open={sheet ===
 * "drawings" || drawingPanelOpen}` — deliberately, so the chart's own Draw button raises it
 * on a phone. `panelOpen` is SHARED with the desktop `DrawingsSidebar`, by design. So on a
 * desktop, opening Chart Drawings in the left column also "opened" an invisible modal and
 * locked the whole page: the reported "the site becomes unscrollable".
 *
 * The fix is to make the lifecycle ask whether the sheet is genuinely on screen, and to
 * answer again whenever that changes:
 *
 *   * `effectiveOpen = open && isMobile`. Focus, Escape, scroll locking and the dismissal
 *     target all key off it, so a sheet CSS has hidden is not a modal.
 *   * It follows `useIsMobileViewport`, which subscribes to the `lg` media query — widening
 *     the window while a sheet is up releases the lock on the spot instead of stranding it.
 *   * The modal wrapper renders only when `effectiveOpen`, so a hidden sheet also leaves no
 *     backdrop over the desktop chart.
 *
 * What the mobile experience does is unchanged: on a phone `isMobile` is true, `effectiveOpen`
 * is just `open`, and every behaviour is the one that was already tested.
 */

import React, { useCallback, useEffect, useId, useRef } from "react";
import { X } from "lucide-react";
import { useIsMobileViewport } from "@/hooks/useIsMobileViewport";

/**
 * THE PAGE LOCK, AS A COUNTED RESOURCE
 * ------------------------------------
 * `document.body` is global, and this page can have more than one sheet on screen at the same
 * time — the phone's Trading Floor alone mounts a drawings sheet and an indicators sheet side
 * by side. A lock that is owned by each component independently cannot be correct with two
 * owners: whichever sheet closes first restores the value it captured, which is `"hidden"` if
 * it opened second, and the page stays locked forever.
 *
 * That is not hypothetical. Measured with two sheets, before this was counted:
 *
 *     both open                 → "hidden"   (correct)
 *     close one, other still up → ""         (early unlock — the page scrolls behind a modal)
 *     close both                → "hidden"   (permanently locked)
 *
 * So the lock is reference-counted here, at module scope, exactly where the global it guards
 * lives. The first activation saves the original value and locks; the last release restores
 * what was saved; releases in between only decrement. `previousOverflow` is therefore always
 * the value from BEFORE any sheet touched it, never a value some other sheet had already
 * overwritten.
 */
let activeLocks = 0;
let overflowBeforeLock = "";

function acquireBodyScrollLock(): void {
  if (typeof document === "undefined") return;
  if (activeLocks === 0) overflowBeforeLock = document.body.style.overflow;
  activeLocks += 1;
  document.body.style.overflow = "hidden";
}

function releaseBodyScrollLock(): void {
  if (typeof document === "undefined") return;
  if (activeLocks === 0) return;
  activeLocks -= 1;
  // Only the LAST release restores. Restoring on every release would unlock the page while
  // another sheet is still up.
  if (activeLocks === 0) document.body.style.overflow = overflowBeforeLock;
}

/** The count, for tests that need to prove the lock is balanced. */
export function __activeBodyScrollLocks(): number {
  return activeLocks;
}

export interface MobileSheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  /** Small right-aligned status text in the header, e.g. the symbol. */
  meta?: string;
  children: React.ReactNode;
  /** Extra classes for the sheet body, e.g. `p-0` for an edge-to-edge component. */
  bodyClassName?: string;
  testId?: string;
}

export function MobileSheet({
  open,
  onClose,
  title,
  meta,
  children,
  bodyClassName = "",
  testId,
}: MobileSheetProps) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();

  /**
   * The breakpoint is `lg` (1024 px), read from the one shared hook — never a second literal.
   * `false` on the server and on the first client render, which is the safe direction: a sheet
   * that has not yet been proven to be on a phone does not lock anything.
   */
  const isMobileViewport = useIsMobileViewport();
  /**
   * THE gate for every modal behaviour. `open` says "the caller wants this sheet"; this says
   * "and it is actually on screen". Below `lg` the two are the same. At desktop widths a
   * request to open must not lock the page, steal focus or claim Escape, because `lg:hidden`
   * means the participant cannot see what is claiming them.
   */
  const effectiveOpen = open && isMobileViewport;

  // The latest close handler, for the Escape listener. Updating a ref does not re-run
  // the effect below, so a changed callback identity cannot disturb focus.
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  /** Close on demand, from a control that was tapped. Never touches focus. */
  const requestClose = useCallback(() => {
    closeRef.current();
  }, []);

  useEffect(() => {
    if (!effectiveOpen) return undefined;

    restoreFocusRef.current = document.activeElement as HTMLElement | null;

    /*
     * Focus the first field so a mobile keyboard opens on the quantity/prices, not on
     * the page behind the sheet. This runs ONCE per opening: the effect's dependency
     * list is `[open]`, so a rerender while the sheet is up cannot re-arm it.
     */
    const timer = window.setTimeout(() => {
      const active = document.activeElement as HTMLElement | null;
      // Somebody has already chosen a field (a fast tap, or a second sheet opening on
      // top of this one): leave them where they are rather than stealing the caret.
      if (active && bodyRef.current?.contains(active)) return;
      const focusable = bodyRef.current?.querySelector<HTMLElement>(
        "input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])",
      );
      focusable?.focus({ preventScroll: true });
    }, 60);

    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Capture phase + stopPropagation: the drawing overlay and the trading shortcut
      // table both listen for Escape on window. Closing a sheet must consume it.
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    };
    window.addEventListener("keydown", onKey, { capture: true });

    acquireBodyScrollLock();

    return () => {
      // This cleanup runs when the sheet CLOSES, or on unmount — never on a parent
      // rerender, because `open` is the only dependency.
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKey, { capture: true });
      // Balanced with the `acquireBodyScrollLock()` above: the last sheet out restores the
      // page, and a sheet closing while another is still up leaves the lock in place.
      releaseBodyScrollLock();
      restoreFocusRef.current?.focus?.({ preventScroll: true });
      restoreFocusRef.current = null;
    };
    /*
     * `effectiveOpen` rather than `open`: the list now also re-runs when the VIEWPORT
     * changes, which is the required behaviour. Widening the window while a sheet is up
     * flips `isMobile` to false, this cleanup runs, and `body.overflow` is restored —
     * immediately, rather than at the next open/close cycle. Narrowing again re-arms the
     * whole lifecycle with a fresh listener and a fresh saved-overflow value, so no listener
     * or focus target is left behind from the previous activation.
     *
     * The cleanup pairing is what makes this safe in both directions: every activation's
     * cleanup runs before the next activation's setup, so `previousOverflow` is never read
     * from a body that is already locked by an earlier run of this same effect.
     */
  }, [effectiveOpen]);

  if (!effectiveOpen) return null;

  return (
    <div
      className="lg:hidden fixed inset-0 z-50 flex flex-col justify-end"
      data-testid={testId}
      // Taps inside the sheet never reach the backdrop, and never close it.
      onClick={(event) => event.stopPropagation()}
    >
      {/*
        The dismiss target. It is empty and `aria-hidden`, not a <button>: a full-screen
        button is a focus stop, and "Close" as a phantom tab target is a trap for
        keyboard and screen-reader users. The ✕ in the header is the labelled control.
      */}
      <div
        aria-hidden="true"
        data-testid={testId ? `${testId}-backdrop` : undefined}
        onClick={requestClose}
        className="absolute inset-0 bg-black/60 backdrop-blur-[1px]"
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative flex flex-col rounded-t-2xl border-t border-terminal-border bg-terminal-panel shadow-2xl"
        // `dvh` shrinks with the on-screen keyboard on iOS and Android; `vh` does not.
        style={{ maxHeight: "92dvh" }}
      >
        <header className="flex items-center justify-between gap-2 px-3 py-2 border-b border-terminal-border shrink-0">
          <h2 id={titleId} className="text-xs font-bold uppercase tracking-wider text-white">
            {title}
          </h2>
          <div className="flex items-center gap-2">
            {meta && <span className="font-mono text-[11px] text-terminal-orange">{meta}</span>}
            <button
              type="button"
              onClick={requestClose}
              aria-label="Close"
              className="w-10 h-10 -mr-1 rounded flex items-center justify-center text-terminal-muted hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </header>
        <div
          ref={bodyRef}
          // `overscroll-contain` keeps a flick at the end of the list from scrolling the
          // page behind; the body itself is the scroll container so the submit button
          // stays reachable when the keyboard is up.
          className={`flex-1 min-h-0 overflow-y-auto overscroll-contain ${bodyClassName}`}
          style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
        >
          {children}
        </div>
      </section>
    </div>
  );
}
