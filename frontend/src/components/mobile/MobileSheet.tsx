"use client";

/**
 * `MobileSheet` — the one bottom-sheet primitive the mobile layout uses.
 *
 * Three mobile surfaces need the same behaviour and none of them should re-implement it:
 * the order ticket, the L2 order book, and the drawing tools. Having one sheet means one
 * answer to each of the questions a sheet has to get right:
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
 *   * **Focus.** Focus moves into the sheet on open and returns to the element that
 *     opened it on close, so the mobile keyboard opens where the participant expects.
 *   * **Safe area.** Bottom padding includes `env(safe-area-inset-bottom)`.
 *
 * It is deliberately dumb about content: it is a shell. Every one of the three surfaces
 * keeps its existing component and its existing props.
 */

import React, { useEffect, useId, useRef } from "react";
import { X } from "lucide-react";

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

  useEffect(() => {
    if (!open) return undefined;

    restoreFocusRef.current = document.activeElement as HTMLElement | null;

    // Focus the first field so a mobile keyboard opens on the quantity/prices, not on
    // the page behind the sheet.
    const timer = window.setTimeout(() => {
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
      onClose();
    };
    window.addEventListener("keydown", onKey, { capture: true });

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKey, { capture: true });
      document.body.style.overflow = previousOverflow;
      restoreFocusRef.current?.focus?.({ preventScroll: true });
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="lg:hidden fixed inset-0 z-50 flex flex-col justify-end" data-testid={testId}>
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className="absolute inset-0 bg-black/60 backdrop-blur-[1px]"
        tabIndex={-1}
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative flex flex-col rounded-t-2xl border-t border-terminal-border bg-terminal-panel shadow-2xl"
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
              onClick={onClose}
              aria-label={`Close ${title}`}
              className="w-9 h-9 -mr-1 rounded flex items-center justify-center text-terminal-muted hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </header>
        <div
          ref={bodyRef}
          className={`flex-1 min-h-0 overflow-y-auto overscroll-contain ${bodyClassName}`}
          style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
        >
          {children}
        </div>
      </section>
    </div>
  );
}
