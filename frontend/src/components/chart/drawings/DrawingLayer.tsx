"use client";

/**
 * The drawing overlay.
 *
 * HOW IT STAYS GLUED TO THE MARKET
 * --------------------------------
 * This is an absolutely-positioned `<svg>` rendered *inside* the existing chart
 * container, above the canvas, with `pointer-events: none` except while a tool is
 * armed or a handle is hovered. It does not wrap, replace or re-key the chart.
 *
 * Every paint reads the projection from Lightweight Charts:
 *
 *   x  ← timeScale().logicalToCoordinate(index)      (extrapolates past the data)
 *   y  ← series.priceToCoordinate(price)             (linear in price)
 *
 * so an anchor stored as `{time, price}` lands on the same candle at any zoom, any
 * scroll, any container width. Nothing is cached across paints: the geometry is
 * recomputed from the market anchors each time, which is why a resize or an
 * orientation change cannot leave a stale pixel behind.
 *
 * WHY A POLL AND NOT AN EVENT
 * ---------------------------
 * Lightweight Charts 4.2.3 exposes no subscription for price-scale changes (there is
 * `subscribeVisibleTimeRangeChange` for the time axis and `subscribeCrosshairMove`,
 * which only fires while the pointer moves). Dragging the price axis therefore
 * produces *no* event at all. So the overlay keeps a rolling animation-frame check of
 * a cheap **geometry signature** — the y of a reference price plus two x values — and
 * repaints on a change. The signature comparison means the settled case costs three
 * library calls per frame and zero React work; while a drag is in progress it
 * repaints at frame rate, which is what the participant expects to see.
 *
 * The component re-renders only when its props change (drawings, selection, mode).
 * Candle ticks never reach it: it takes no market data at all.
 */

import React, { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import type { IChartApi, ISeriesApi, Logical } from "lightweight-charts";
import {
  moveAnchor,
  renderDrawing,
  translateAnchors,
  type Projection,
  type RenderPrimitive,
  type Pt,
} from "@/lib/drawings/geometry";
import { reduceInteraction, shouldCapturePointer, type InteractionEvent, type InteractionState } from "@/lib/drawings/interaction";
import {
  anchorAt,
  distanceToDrawing,
  hitTest,
  hitToleranceFor,
  HANDLE_HIT_RADIUS,
  type HitResult,
} from "@/lib/drawings/hitTest";
import { CANDLE_RECORD_EPOCH as CANDLE_EPOCH, SECONDS_PER_CANDLE as CANDLE_SECONDS } from "@/lib/format";
import type { Drawing, DrawingTool } from "@/lib/drawings/types";
import { MOBILE_CHART_TOUCH_ACTION } from "@/lib/chartTouch";

/** What the parent needs from the overlay besides rendering. */
export interface DrawingLayerHandle {
  /** Current interaction state (for the toolbar's mode indicator). */
  getInteraction: () => InteractionState;
  /** Feed an event from a keyboard shortcut or a toolbar button. */
  dispatch: (event: InteractionEvent) => void;
}

export interface DrawingLayerProps {
  chart: IChartApi | null;
  series: ISeriesApi<"Candlestick"> | null;
  drawings: Drawing[];
  /** Tool armed from the panel; null = cursor/navigation mode. */
  activeTool: DrawingTool | null;
  selectedId: string | null;
  intervalSec?: number;
  onSelectDrawing: (id: string | null) => void;
  onCreated: (tool: DrawingTool, anchors: Array<{ time: number; price: number }>) => void;
  /** A drag started: the parent snapshots for undo. */
  onEditStart: () => void;
  /** A drag produced new anchors: applied live, not yet an undo step. */
  onAnchorsPreview: (id: string, anchors: Array<{ time: number; price: number }>) => void;
  /** A drag ended: the parent records exactly one undo step. */
  onEditEnd: () => void;
  /** The tool was consumed (completed or cancelled): the parent may disarm it. */
  onToolConsumed: () => void;
  onInteractionChange?: (state: InteractionState) => void;
  /**
   * Opt-in touch contract for the phone layout (see the note above the returned element).
   *
   * When true the overlay declares the phone chart's touch contract in cursor mode
   * (`MOBILE_CHART_TOUCH_ACTION` — vertical axis to the page, horizontal and pinch to the
   * chart), so a vertical finger swipe scrolls the PAGE instead of being consumed by the
   * overlay. In DRAWING mode it declares `touch-action: none`, because while a tool is armed
   * every gesture is an anchor.
   *
   * Omitted on the desktop, where there is no touch contract to declare and the value stays
   * `auto` (the platform default) exactly as before.
   */
  mobileTouchScroll?: boolean;
}

/**
 * `logicalToCoordinate` takes a branded `Logical`, not a plain number. The brand is
 * a type-level marker only; the runtime value is the candle index. Casting here (once)
 * keeps the cast out of every call site.
 */
const asLogical = (index: number): Logical => index as unknown as Logical;

/**
 * The chart's horizontal coordinate origin.
 *
 * Candlestick times are `CANDLE_RECORD_EPOCH + index * 10` (see `lib/format.ts`), so the
 * series' logical index for a given time is `(time - EPOCH) / 10`. Deriving the index
 * without the epoch would silently shift every drawing by ~square-root-of-years worth of
 * bars — the kind of error that looks fine on a test fixture and is wrong on screen. This
 * is asserted in `drawing_geometry.test.ts`.
 *
 * The two values are shared with the rest of the app (`lib/format`) and aliased locally
 * with short names because the projection reads them on every repaint.
 */
const CANDLE_RECORD_EPOCH = CANDLE_EPOCH;
const SECONDS_PER_CANDLE = CANDLE_SECONDS;

const barIndexOf = (time: number) => Math.round((time - CANDLE_RECORD_EPOCH) / SECONDS_PER_CANDLE);

const HANDLE_RADIUS = 4.5;

/**
 * Is the pointer on this drawing's BODY?
 *
 * Anchors are excluded on purpose: while something is selected its handles have priority
 * over its body, so `handlePointerDown` checks the anchors first and only then asks this.
 * The tolerance comes from the drawing's own stroke width, so a heavy line is as easy to
 * grab as it looks.
 */
function isOverBody(drawing: Drawing, projection: Projection, point: Pt): boolean {
  const distance = distanceToDrawing(drawing, projection, point);
  return Number.isFinite(distance) && distance <= hitToleranceFor(drawing.style);
}

/** Price used to detect a price-scale change. Any finite price works. */
function referencePrice(drawings: readonly Drawing[]): number {
  for (const drawing of drawings) {
    for (const anchor of drawing.anchors) {
      if (Number.isFinite(anchor.price)) return anchor.price;
    }
  }
  return 100;
}

export const DrawingLayer = React.forwardRef<DrawingLayerHandle, DrawingLayerProps>(function DrawingLayer(
  {
    chart,
    series,
    drawings,
    activeTool,
    selectedId,
    intervalSec = 10,
    onSelectDrawing,
    onCreated,
    onEditStart,
    onAnchorsPreview,
    onEditEnd,
    onToolConsumed,
    onInteractionChange,
    mobileTouchScroll = false,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [primitives, setPrimitives] = useState<RenderPrimitive[]>([]);
  const [hovering, setHovering] = useState(false);
  const [interaction, setInteraction] = useState<InteractionState>({
    mode: "IDLE",
    activeTool: null,
    selectedId: null,
    draftAnchors: [],
    editingAnchor: null,
  });
  const [pointer, setPointer] = useState<Pt | null>(null);
  /** Mirror of `interaction` readable without a re-render, for event handlers. */
  const interactionRef = useRef<InteractionState>(interaction);
  const [drag, setDrag] = useState<{ kind: "move" | "anchor"; index: number } | null>(null);
  /** Anchors captured at drag start, so a drag is a delta from a fixed base. */
  const dragBaseRef = useRef<Array<{ time: number; price: number }> | null>(null);
  const dragOriginRef = useRef<Pt | null>(null);

  // ------------------------------------------------------------------ projection
  /**
   * Build a projection from the live chart.
   *
   * Returns null while the chart has no data, which is the honest answer: with an
   * empty series there are no coordinates to speak of, and every caller treats null
   * as "paint nothing".
   */
  const buildProjection = useCallback((): Projection | null => {
    if (!chart || !series) return null;
    const timeScale = chart.timeScale();
    /*
     * THE PLOTTING BOX, DERIVED FROM THE LIBRARY'S OWN NUMBERS.
     *
     * `timeScale().width()` is the width of the **pane** (the grid the candles are
     * painted on, excluding the price axis) and `timeScale().height()` is the height
     * of the **time axis strip** — the little ruler under the pane. It is NOT the
     * chart's height.
     *
     * That distinction was the vertical-line bug: the overlay used `height()` as if it
     * were the plotting height, so a vertical line was clipped to the ~28 px of the
     * ruler and appeared as a short stub at the very top of the chart instead of a line
     * spanning the plot. The pane is the host element's height minus that strip,
     * because the overlay is positioned `inset-0` over exactly the chart element.
     *
     * If the numbers are ever inconclusive (a chart that has not been laid out yet), fall
     * back to the measured host so a line is still drawn at a sensible size rather than
     * vanishing.
     */
    const paneWidth = timeScale.width();
    const axisStripHeight = timeScale.height();
    const hostHeight = hostRef.current?.clientHeight ?? 0;
    const overlayHeight = size.height || hostHeight;
    if (!paneWidth || !overlayHeight) return null;

    // A visible time axis is 20-40 px; anything that is not a plausible strip means the
    // chart has not finished its first layout, so do not subtract it yet.
    const strip = axisStripHeight > 0 && axisStripHeight < overlayHeight / 2 ? axisStripHeight : 0;
    const plotHeight = Math.max(1, overlayHeight - strip);

    // The overlay's origin is the chart element's top-left corner, which is also the
    // pane's top-left corner (the price scale lives to the right of the pane, not to
    // its left), so the pane spans x ∈ [0, paneWidth] and y ∈ [0, plotHeight].
    const visible = timeScale.getVisibleLogicalRange();
    let leftPx = 0;
    if (visible) {
      const fromX = timeScale.logicalToCoordinate(asLogical(visible.from));
      if (fromX !== null) leftPx = Math.max(0, Math.min(paneWidth, fromX));
    }

    const first = drawings.find((d) => d.anchors.length)?.anchors[0];
    const probe = first ? first.time : CANDLE_RECORD_EPOCH;
    if (timeScale.logicalToCoordinate(asLogical(barIndexOf(probe))) === null) return null;

    const priceProbe = first ? first.price : 100;
    const priceY = series.priceToCoordinate(priceProbe);
    if (priceY === null) return null;

    // The price scale is linear in price, so two points define it exactly. The
    // second point is found by asking for a price one unit away; if the scale is
    // degenerate (zero range) we fall back to a flat projection.
    const unitY = series.priceToCoordinate(priceProbe + 1);
    if (unitY === null) return null;
    const pxPerPrice = priceY - unitY; // positive: higher price = smaller y
    const safePxPerPrice = Math.abs(pxPerPrice) < 1e-12 ? 1 : pxPerPrice;

    // The time axis is a candle index axis: one candle is a constant pixel distance,
    // so a single logical→pixel probe plus the bar spacing defines it. The probe is
    // an integer, which is what `logicalToCoordinate` requires.
    const indexOf = barIndexOf;
    const probeIndex = indexOf(probe);
    const probeX = timeScale.logicalToCoordinate(asLogical(probeIndex));
    const nextX = timeScale.logicalToCoordinate(asLogical(probeIndex + 1));
    if (probeX === null || nextX === null) return null;
    const pxPerBar = nextX - probeX;
    const safePxPerBar = Math.abs(pxPerBar) < 1e-12 ? 10 : pxPerBar;

    return {
      toX: (time: number) => probeX + (indexOf(time) - probeIndex) * safePxPerBar,
      toY: (price: number) => priceY - (price - priceProbe) * safePxPerPrice,
      toPrice: (y: number) => priceProbe + (priceY - y) / safePxPerPrice,
      toTime: (x: number) => {
        const index = probeIndex + (x - probeX) / safePxPerBar;
        return CANDLE_RECORD_EPOCH + index * SECONDS_PER_CANDLE;
      },
      // `left` is where the first visible bar sits, so a full-width line starts inside
      // the plot even when the participant has scrolled into history. `right` is the
      // pane's right edge — where the price label belongs.
      bounds: { width: paneWidth, height: plotHeight, left: leftPx, right: paneWidth, top: 0 },
    };
  }, [chart, series, drawings, size.height]);

  // --------------------------------------------------------------------- painting
  const paint = useCallback(() => {
    const projection = buildProjection();
    if (!projection) {
      setPrimitives([]);
      return;
    }
    const out: RenderPrimitive[] = [];
    for (const drawing of drawings) {
      out.push(
        ...renderDrawing(drawing, projection, {
          selected: drawing.id === selectedId,
          showHandles: drawing.id === selectedId,
          intervalSec,
        }),
      );
    }
    // Ghost preview of the drawing in progress: what the participant is about to
    // commit, drawn from already-placed anchors plus the pointer.
    if (interaction.draftAnchors.length && activeTool && pointer) {
      const ghostAnchors = [
        ...interaction.draftAnchors,
        {
          time: projection.toTime(pointer.x),
          price: projection.toPrice(pointer.y),
        },
      ];
      const ghost: Drawing = {
        id: "__ghost__",
        participantId: "",
        gameId: "",
        symbol: "",
        tool: activeTool,
        anchors: ghostAnchors,
        style: { color: "#64748B", width: 1, lineStyle: "dashed" },
        visible: true,
        locked: false,
        createdAt: 0,
        updatedAt: 0,
      };
      out.push(...renderDrawing(ghost, projection, { selected: false, showHandles: false, intervalSec }));
      // Show the placed anchors of the draft so a three-click tool is legible.
      interaction.draftAnchors.forEach((anchor, index) => {
        out.push({
          kind: "handle",
          center: { x: projection.toX(anchor.time), y: projection.toY(anchor.price) },
          anchorIndex: index,
          selected: false,
        });
      });
    }
    setPrimitives(out);
  }, [buildProjection, drawings, selectedId, interaction, activeTool, pointer, intervalSec]);

  /** Cheap fingerprint of the viewport: two x probes and one y probe. */
  const signature = useCallback((): string => {
    if (!chart || !series) return "";
    const timeScale = chart.timeScale();
    if (timeScale.width() === 0) return "";
    const first = drawings.find((d) => d.anchors.length)?.anchors[0];
    const index = first ? barIndexOf(first.time) : barIndexOf(0);
    const x0 = timeScale.logicalToCoordinate(asLogical(index));
    const x1 = timeScale.logicalToCoordinate(asLogical(index + 1));
    const y0 = series.priceToCoordinate(first ? first.price : 100);
    // The axis strip is part of the signature: a pane that grew while its strip stayed
    // the same height is still a new plotting box.
    return `${timeScale.width()}x${timeScale.height()}|${x0},${x1}|${y0}|${hostRef.current?.clientHeight ?? 0}`;
  }, [chart, series, drawings]);

  // Repaint when the inputs change (drawings, selection, mode, pointer).
  useEffect(() => {
    paint();
  }, [paint]);

  // Repaint when the viewport changes, by polling the signature.
  useEffect(() => {
    if (!chart || !series) return;
    let frame = 0;
    let last = "";
    let stopped = false;
    const tick = () => {
      if (stopped) return;
      const next = signature();
      if (next !== last) {
        last = next;
        paint();
      }
      frame = requestAnimationFrame(tick);
    };
    const hasRaf = typeof requestAnimationFrame === "function";
    if (hasRaf) frame = requestAnimationFrame(tick);
    else frame = setTimeout(tick, 100) as unknown as number;
    return () => {
      stopped = true;
      if (!frame) return;
      if (hasRaf) cancelAnimationFrame(frame);
      else clearTimeout(frame);
    };
  }, [chart, series, signature, paint]);

  // Track the host's size. A separate observer from the chart's own, because the
  // overlay must also react to the chart element resizing for reasons of its own.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => setSize({ width: host.clientWidth, height: host.clientHeight });
    measure();
    // `ResizeObserver` is not universal (older embedded webviews, non-browser test
    // environments). Without it the overlay still paints at the measured size, which is
    // correct until the next paint after a resize — a graceful degradation rather than a
    // crash that would take the whole chart down.
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  // Keep the interaction machine in sync with the armed tool from the panel.
  useEffect(() => {
    setInteraction((previous) => {
      if (activeTool) {
        if (previous.activeTool === activeTool && previous.mode === "DRAWING") return previous;
        return reduceInteraction(previous, { type: "TOOL_SELECTED", tool: activeTool });
      }
      if (previous.mode === "DRAWING") return reduceInteraction(previous, { type: "CANCEL" });
      return previous;
    });
  }, [activeTool]);

  // Selection can also be changed from the panel's list.
  useEffect(() => {
    setInteraction((previous) => {
      if (selectedId && previous.selectedId !== selectedId) {
        return reduceInteraction(previous, { type: "DRAWING_SELECTED", id: selectedId });
      }
      if (!selectedId && previous.selectedId) {
        return reduceInteraction(previous, { type: "CLEARED" });
      }
      return previous;
    });
  }, [selectedId]);

  useEffect(() => {
    interactionRef.current = interaction;
    onInteractionChange?.(interaction);
  }, [interaction, onInteractionChange]);

  // ---------------------------------------------------------------- event dispatch
  /**
   * Reduce an event and run the side effects it implies.
   *
   * The side effects are deliberately *outside* the `setInteraction` updater: React may
   * call an updater more than once (StrictMode, concurrent rendering), and a tool that
   * emits `onCreated` twice would create two drawings from one click.
   */
  const dispatch = useCallback(
    (event: InteractionEvent) => {
      const previous = interactionRef.current;
      const next = reduceInteraction(previous, event);
      interactionRef.current = next;
      setInteraction(next);
      if (next === previous) return;

      if (event.type === "ANCHOR_PLACED" && previous.mode === "DRAWING" && previous.activeTool) {
        const anchors = [...previous.draftAnchors, event.anchor];
        const completed = next.mode !== "DRAWING";
        if (completed) {
          onCreated(previous.activeTool, anchors);
          onToolConsumed();
        }
      }
      if (event.type === "CANCEL" && previous.mode === "DRAWING" && next.mode === "IDLE") {
        onToolConsumed();
      }
      if (event.type === "DELETE_SELECTED" && previous.selectedId) {
        onSelectDrawing(null);
      }
    },
    [onCreated, onToolConsumed, onSelectDrawing],
  );

  useImperativeHandle(
    ref,
    () => ({ getInteraction: () => interaction, dispatch }),
    [interaction, dispatch],
  );

  // ----------------------------------------------------------------------- pointer
  const localPoint = useCallback((event: React.PointerEvent | React.MouseEvent): Pt => {
    const host = hostRef.current;
    if (!host) return { x: 0, y: 0 };
    const rect = host.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }, []);

  const projectionNow = useCallback(() => buildProjection(), [buildProjection]);

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      if (event.button !== 0) return;
      const point = localPoint(event);
      const projection = projectionNow();
      if (!projection) return;

      // Drawing mode: every click is an anchor.
      if (interaction.mode === "DRAWING" && activeTool) {
        event.preventDefault();
        event.stopPropagation();
        // An anchor is stored in market coordinates. The horizontal line keeps the exact
        // price under the pointer (it is a level, so rounding it would move the line off
        // the level the participant chose); the vertical line keeps the exact pixel, so
        // it stays exactly where the pointer was rather than jumping to a candle boundary.
        // A half-pixel error here would compound into the "slightly off" line the
        // participant reported, so nothing is snapped on the way in.
        dispatch({
          type: "ANCHOR_PLACED",
          anchor: { time: projection.toTime(point.x), price: projection.toPrice(point.y) },
        });
        return;
      }

      // Selected drawing: grab a handle, or the body to move it.
      if (selectedId) {
        const selected = drawings.find((d) => d.id === selectedId);
        if (selected && !selected.locked) {
          const anchorIndex = anchorAt(selected, projection, point, HANDLE_HIT_RADIUS + 3);
          if (anchorIndex !== null) {
            event.preventDefault();
            event.stopPropagation();
            dragBaseRef.current = selected.anchors.map((a) => ({ ...a }));
            dragOriginRef.current = point;
            onEditStart();
            setDrag({ kind: "anchor", index: anchorIndex });
            dispatch({ type: "ANCHOR_GRAB", index: anchorIndex });
            (event.target as Element).setPointerCapture?.(event.pointerId);
            return;
          }
          if (isOverBody(selected, projection, point)) {
            event.preventDefault();
            event.stopPropagation();
            dragBaseRef.current = selected.anchors.map((a) => ({ ...a }));
            dragOriginRef.current = point;
            onEditStart();
            setDrag({ kind: "move", index: -1 });
            dispatch({ type: "MOVE_START" });
            (event.target as Element).setPointerCapture?.(event.pointerId);
            return;
          }
        }
      }

      // Otherwise select whatever is under the pointer, or clear the selection. ONE call:
      // the priority order (handles, then anchors, then the nearest body) lives in
      // `hitTest`, so the overlay cannot disagree with the panel or with a test about
      // which drawing is under the pointer.
      const hit: HitResult | null = hitTest(drawings, projection, point, { selectedId });
      if (hit) {
        event.preventDefault();
        event.stopPropagation();
        onSelectDrawing(hit.id);
        return;
      }
      if (selectedId) onSelectDrawing(null);
    },
    [interaction, activeTool, selectedId, drawings, localPoint, projectionNow, dispatch, onSelectDrawing, onEditStart],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      const point = localPoint(event);
      setPointer(point);
      const projection = projectionNow();
      if (!projection) return;

      if (drag && dragBaseRef.current && dragOriginRef.current) {
        event.preventDefault();
        const base = dragBaseRef.current;
        const origin = dragOriginRef.current;
        if (drag.kind === "anchor" && selectedId) {
          const selected = drawings.find((d) => d.id === selectedId);
          if (selected) {
            // Absolute: the dragged anchor follows the pointer exactly.
            const moved = moveAnchor(selected, drag.index, projection, point);
            const next = base.map((a, i) => (i === drag.index ? moved[drag.index] : a));
            onAnchorsPreview(selected.id, next);
          }
        } else if (selectedId) {
          const delta = { x: point.x - origin.x, y: point.y - origin.y };
          onAnchorsPreview(selectedId, translateAnchors(base, projection, delta));
        }
        return;
      }

      // Hover: only matters for hit-testing feedback and pointer-events.
      // Hover is only used for the grab cursor now, so the cheap nearest-body test is
      // enough and a per-frame `renderDrawing` of every object is avoided.
      const over = drawings.some(
        (d) => d.visible && isOverBody(d, projection, point),
      );
      setHovering(over);
    },
    [drag, selectedId, drawings, localPoint, projectionNow, onAnchorsPreview],
  );

  /**
   * End the active drag, at most once.
   *
   * The guard is the `dragOriginRef`, not the `drag` state. `pointerleave` fires BEFORE a
   * browser's final `pointerup` (and a pointer captured outside the element can deliver
   * both), so ending the drag from `pointerleave` used to leave `drag` still set in the
   * closure and let the following `pointerup` run the whole commit again: `onEditEnd()` was
   * called twice, which appended a SECOND, empty undo step for the same gesture. Undo then
   * appeared to need two presses for one drag.
   *
   * `dragOriginRef` is cleared synchronously here, so whichever of the two events arrives
   * second finds nothing to end. Refs, not state, because this must be true within the same
   * tick — a `setDrag(null)` does not take effect until the next render.
   */
  const endDrag = useCallback(() => {
    if (!dragOriginRef.current) return;
    dragOriginRef.current = null;
    dragBaseRef.current = null;
    setDrag(null);
    dispatch({ type: "POINTER_UP" });
    onEditEnd();
  }, [dispatch, onEditEnd]);

  /*
   * THE POINTER-EVENTS CONTRACT — and the bug this replaced.
   *
   * This used to be `capturing = shouldCapturePointer(interaction, hovering, hovering)`,
   * i.e. `pointer-events: none` on the SVG unless the overlay ALREADY believed the pointer
   * was over a drawing. The overlay learns that from its own `pointermove`, which it can
   * only receive when `pointer-events` is `auto`. So in cursor mode the SVG never saw a
   * move, `hovering` stayed false forever, and every click went straight through to the
   * canvas underneath: a drawing could not be clicked at all.
   *
   * The fix separates the two questions that were conflated:
   *
   *   CAN the pointer reach this SVG?        — always, in every mode. The SVG is
   *                                            `pointer-events: auto`, and the shapes
   *                                            inside it are not painted targets (see the
   *                                            `pointerEvents` on the `<g>` below), so the
   *                                            hit area is the empty SVG surface: it does
   *                                            not swallow clicks aimed at a candle, it
   *                                            only gives the overlay a chance to see them.
   *   SHOULD the overlay act on the event?   — decided in `handlePointerDown`, which either
   *                                            consumes the event (and calls
   *                                            `stopPropagation`) or returns immediately so
   *                                            the chart pans exactly as before.
   *
   * Consequence worth stating: the drawing layer now sits between the pointer and the
   * candle canvas. Panning and zooming still work because the overlay's pointerdown does
   * nothing when it hits nothing — but it must therefore never `preventDefault` on a miss,
   * which is why that branch of the handler is a plain early return.
   */
  const cursor = interaction.mode === "DRAWING" ? "crosshair" : drag ? "grabbing" : hovering ? "grab" : "default";

  const bounds = useMemo(
    () => ({ width: Math.max(0, size.width), height: Math.max(0, size.height) }),
    [size.width, size.height],
  );

  /*
   * TOUCH OWNERSHIP.
   *
   * `pointer-events: auto` on the SVG (so a drawing can be CLICKED, which is what this overlay
   * is for) has a consequence on a phone: the browser asks the nearest element with an
   * explicit `touch-action` before it decides whether a finger drag scrolls the page. Without
   * one, a touch that starts on this overlay goes to the default `auto` — the overlay's
   * pointer handlers get it and the PAGE DOES NOT SCROLL. Since the overlay covers the whole
   * chart, that silently made the Trading Floor unscrollable over the candles.
   *
   * The value keeps the vertical single-finger axis with the browser and leaves the rest
   * here: horizontal drags pan history, and two-finger gestures stay deliverable so the
   * library's own pinch handler (a non-passive `touchmove` that calls `preventDefault`)
   * still zooms. So in cursor mode a vertical swipe scrolls the page while horizontal and
   * pinch still reach the chart underneath.
   *
   * In DRAWING mode it switches to `none`, which is the honest declaration: while a tool is
   * armed every gesture is an anchor, and letting the page scroll out from under a stroke in
   * progress would break the placement. That is scoped to an armed tool on the phone — it is
   * not a global opt-out, and cursor mode (the default) always scrolls.
   *
   * NO `preventDefault` was added for this, and none was removed: the handlers already call it
   * only when they act (an anchor is placed, a hit selects, a drag is in flight) and return
   * immediately on a miss, which is the rule the pointer contract above depends on.
   */
  const touchAction = mobileTouchScroll
    ? interaction.mode === "DRAWING"
      ? "none"
      : MOBILE_CHART_TOUCH_ACTION
    : undefined;

  return (
    <div
      ref={hostRef}
      className="absolute inset-0 z-10"
      style={{ pointerEvents: "none", touchAction }}
      data-testid="drawing-layer"
      data-mode={interaction.mode}
      data-touch-action={touchAction ?? "auto"}
    >
      <svg
        width={size.width}
        height={size.height}
        viewBox={`0 0 ${Math.max(1, size.width)} ${Math.max(1, size.height)}`}
        style={{ pointerEvents: "auto", cursor, display: "block", touchAction }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={() => {
          setPointer(null);
          // Ends the drag if there is one (and only then); a plain hover-out is a no-op.
          endDrag();
        }}
        role="application"
        aria-label="Chart drawings"
      >
        <clipPath id="drawing-clip">
          <rect x={0} y={0} width={bounds.width} height={size.height} />
        </clipPath>
        <g clipPath="url(#drawing-clip)" style={{ pointerEvents: "none" }}>
          {primitives.map((primitive, index) => (
            <Primitive key={index} primitive={primitive} />
          ))}
        </g>
      </svg>
    </div>
  );
});

function dashArray(style: Drawing["style"]): string | undefined {
  if (style.lineStyle === "dashed") return `${Math.max(4, style.width * 4)} ${Math.max(3, style.width * 3)}`;
  if (style.lineStyle === "dotted") return `${Math.max(1, style.width)} ${Math.max(2, style.width * 2)}`;
  return undefined;
}

function Primitive({ primitive }: { primitive: RenderPrimitive }) {
  switch (primitive.kind) {
    case "segment": {
      const d = primitive.points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(" ");
      return (
        <g>
          {primitive.halo && (
            <path d={d} stroke="#0B0F17" strokeWidth={primitive.style.width + 3} fill="none" opacity={0.85} strokeLinecap="round" />
          )}
          <path
            d={d}
            stroke={primitive.style.color}
            strokeWidth={primitive.style.width}
            strokeDasharray={dashArray(primitive.style)}
            fill="none"
            strokeLinecap="round"
          />
        </g>
      );
    }
    case "handle":
      return (
        <g>
          <circle
            cx={primitive.center.x}
            cy={primitive.center.y}
            r={primitive.selected ? HANDLE_RADIUS + 1 : HANDLE_RADIUS - 1}
            fill="#0B0F17"
            stroke={primitive.selected ? "#F8FAFC" : "#94A3B8"}
            strokeWidth={2}
          />
          <circle cx={primitive.center.x} cy={primitive.center.y} r={1.5} fill="#F8FAFC" />
        </g>
      );
    case "label": {
      const tone = primitive.tone === "up" ? "#34D399" : primitive.tone === "down" ? "#F87171" : "#CBD5E1";
      return (
        <g>
          <text x={primitive.at.x} y={primitive.at.y} fill={tone} fontSize={10} fontFamily="JetBrains Mono, monospace" textAnchor="start">
            {primitive.text}
          </text>
          {(primitive.detail ?? []).map((line, i) => (
            <text
              key={i}
              x={primitive.at.x}
              y={primitive.at.y + 12 * (i + 1)}
              fill="#8A99B0"
              fontSize={9}
              fontFamily="JetBrains Mono, monospace"
              textAnchor="start"
            >
              {line}
            </text>
          ))}
        </g>
      );
    }
    case "priceTag": {
      /*
       * The tag is right-aligned to `at.x` and grows leftwards, so a wider price (a
       * six-figure one, or a long decimal) stays readable instead of being clipped by
       * a fixed-width box. The right edge is pinned 2 px inside the plot so the label
       * never straddles the price scale.
       */
      const tagWidth = Math.max(50, primitive.text.length * 6 + 10);
      const right = primitive.at.x - 2;
      return (
        <g>
          <rect
            x={right - tagWidth}
            y={primitive.at.y - 8}
            width={tagWidth}
            height={16}
            rx={2}
            fill={primitive.style.color}
            opacity={0.9}
          />
          <text
            x={right - tagWidth / 2}
            y={primitive.at.y + 3}
            fill="#0B0F17"
            fontSize={9}
            fontFamily="JetBrains Mono, monospace"
            textAnchor="middle"
          >
            {primitive.text}
          </text>
        </g>
      );
    }
    default:
      return null;
  }
}

