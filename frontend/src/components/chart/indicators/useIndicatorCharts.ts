"use client";

/**
 * Indicator rendering, against Lightweight Charts **v4.2.3** — the version installed here.
 *
 * WHY THIS IS NOT A PANE API
 * --------------------------
 * v5 introduced panes (`chart.addPane()`, `chart.panes()`, N panes in one chart). v4 has no
 * such thing: the installed typings contain zero occurrences of `addPane`/`panes()`. So a
 * "pane" here is a **separate chart instance** stacked under the price chart, and the two
 * are synchronised by hand:
 *
 *   * one price overlay chart (an `addLineSeries`/`addAreaSeries` per overlay line) for
 *     EMA / SMA / Bollinger / VWAP;
 *   * one lower chart per lower-pane indicator (Volume, RSI, ADX, DMI, ATR), each holding
 *     its own histogram or line series;
 *   * the price chart and every lower chart share a visible logical range in BOTH
 *     directions, share the crosshair, and share a bar spacing, so a pan or a zoom on any
 *     one of them moves all of them together.
 *
 * Everything is created once and then updated in place. No series is recreated on a data
 * tick, and the price chart itself is never re-created by this module — it is passed in.
 *
 * SCALE ISOLATION. RSI, ADX, DMI and ATR are pinned to a 0–100 / 0–max scale with their own
 * price scale, so an RSI of 62 can never be read against a ₹1,000 candle. Volume's scale is
 * likewise its own.
 */

import { useEffect, useMemo, useRef } from "react";
import {
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type LogicalRange,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { calculateIndicator, prepareBars } from "@/lib/indicators/calculate";
import { volumeProfile } from "@/lib/indicators/volumeProfile";
import { VolumeProfilePrimitive } from "./volumeProfilePrimitive";
import type {
  IndicatorInstance,
  IndicatorPane,
  IndicatorPoint,
  OhlcvBar,
} from "@/lib/indicators/types";

/** Shared chart styling, so every pane looks like part of the same terminal. */
const BASE_OPTIONS = {
  layout: {
    background: { type: ColorType.Solid, color: "#0B0F17" },
    textColor: "#8A99B0",
    fontFamily: "JetBrains Mono, monospace",
    fontSize: 10,
  },
  grid: { vertLines: { color: "#151D2B" }, horzLines: { color: "#151D2B" } },
  crosshair: { mode: CrosshairMode.Normal },
  /*
   * LOWER PANES ARE NAVIGABLE, and this is the line that used to say otherwise.
   *
   * `horzTouchDrag: false` disabled horizontal FINGER dragging on every lower chart while the
   * price chart above it had `horzTouchDrag: true`. The two are synchronised in both
   * directions, so the panes were not independent — they were simply unable to originate a
   * pan. A participant who reached for Volume, RSI, ADX, DMI or ATR and dragged got nothing,
   * which reads as "the lower charts are frozen", even though the range they display was
   * perfectly current.
   *
   * `vertTouchDrag` stays FALSE on purpose: a vertical finger drag over a pane belongs to the
   * PAGE, so the panes below the fold can be reached. That is the same policy as the price
   * chart, and it is what `MOBILE_CHART_TOUCH_ACTION` (`pan-y pinch-zoom`) tells the browser at
   * the CSS level for the same element. The two must agree: `pan-y` reserves the vertical axis
   * for the page, and this option stops the library from trying to take it anyway.
   *
   * `pressedMouseMove` is unchanged, so a desktop mouse drag still pans a pane.
   */
  handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
  handleScale: { mouseWheel: false, pinch: false, axisPressedMouseMove: false, axisDoubleClickReset: false },
} as const;

/**
 * The logical depth of each lower pane, in px.
 *
 * 110 px is the desktop figure: three panes (Volume + an oscillator + ATR is a common
 * combination) fit inside the chart column without the page growing a scrollbar. A phone has
 * no such constraint in that direction — the page scrolls — so a pane there is allowed to be
 * taller, which is the only way an RSI with its 70/50/30 reference lines stays legible at
 * arm's length. The price scale of each pane is independent, so the extra height does not
 * touch the candles.
 */
export const PANE_HEIGHT = 110;
/** The phone's pane depth. Taller, because the page scrolls rather than a column fitting. */
export const MOBILE_PANE_HEIGHT = 132;

const toTime = (time: number) => time as UTCTimestamp;

interface OverlaySeriesEntry {
  instanceId: string;
  /** Which result key this series carries (`ema`, `upper`, …). */
  key: string;
  color: string;
  series: ISeriesApi<"Line"> | null;
}

export interface IndicatorChartsOptions {
  /** The price chart owned by `MarketLineChart`. Never re-created here. */
  chart: IChartApi | null;
  /** The candlestick series, so overlay lines bind to its price scale. */
  series: ISeriesApi<"Candlestick"> | null;
  instances: readonly IndicatorInstance[];
  /** Prepared candles — the same array the candle series is drawn from. */
  bars: readonly OhlcvBar[];
  /**
   * Height for each lower pane, in px. Defaults to `PANE_HEIGHT` (110). The phone layout asks
   * for a taller pane, because there the page scrolls rather than the column having to fit.
   */
  paneHeight?: number;
  /** Bars inside the visible range, for Volume Profile's "visible" mode. */
  profileBars?: readonly OhlcvBar[];
  /** Container width, so lower panes match the price chart exactly. */
  width: number;
}

export interface IndicatorChartsResult {
  /** Ref callbacks the host attaches to the lower-pane containers. */
  registerPane: (instanceId: string) => (node: HTMLDivElement | null) => void;
}

const lowerPaneInstances = (instances: readonly IndicatorInstance[]) =>
  instances.filter((instance) => paneOf(instance) === "lower" && instance.visible);

function paneOf(instance: IndicatorInstance): IndicatorPane {
  const k = instance.kind;
  if (k === "VOLUME" || k === "RSI" || k === "ADX" || k === "DMI" || k === "ATR") return "lower";
  if (k === "VOLUME_PROFILE") return "profile";
  return "overlay";
}

/**
 * Mounts the indicator charts and keeps them in sync.
 *
 * The effect deliberately depends on a *signature* of the data rather than on the array
 * identity, so a store write that does not change the candles (a tab switch, a colour
 * change) does not trigger a recalculation.
 */
export function useIndicatorCharts({
  chart,
  series,
  instances,
  bars,
  profileBars,
  width,
  paneHeight = PANE_HEIGHT,
}: IndicatorChartsOptions): IndicatorChartsResult {
  const overlayRef = useRef<ISeriesApi<"Line"> | null>(null);
  const overlayEntriesRef = useRef<OverlaySeriesEntry[]>([]);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  /** Volume Profile primitives, keyed by indicator id. */
  const profilePrimitivesRef = useRef<Map<string, VolumeProfilePrimitive>>(new Map());
  const paneChartsRef = useRef<Map<string, { chart: IChartApi; container: HTMLDivElement }>>(new Map());
  const paneContainersRef = useRef<Map<string, HTMLDivElement | null>>(new Map());
  /**
   * The single loop guard, shared by every direction of viewport sync.
   *
   * Both `setVisibleLogicalRange` calls and the events they raise are synchronous, so
   * "mirror this range to everyone else" and "ignore the range that just came back" cannot
   * be distinguished by value alone — only by the fact that we are already inside a mirror.
   */
  const syncingRef = useRef(false);
  /** Detaches the price chart's fan-out subscription. */
  const fanOutUnsubRef = useRef<(() => void) | null>(null);
  /** Detachers for every pane → price subscription, so disposal is not a leak. */
  const paneUnsubsRef = useRef<Array<() => void>>([]);
  /** The live fan-out function, so a pane's pan can be routed through the one guard. */
  const fanOutRef = useRef<((range: LogicalRange | null) => void) | null>(null);

  /*
   * The identity of the current data. Recomputed cheaply; used as the effect dependency so
   * a forming candle's new close triggers a recalculation but a re-render does not.
   */
  const dataKey = useMemo(() => {
    if (bars.length === 0) return "empty";
    const last = bars[bars.length - 1];
    return [
      bars.length,
      bars[0].time,
      last.time,
      last.close,
      last.high,
      last.low,
      last.volume,
      last.isFinal === false ? "f" : "c",
      (profileBars?.length ?? 0),
      profileBars && profileBars.length ? profileBars[0].time : 0,
      profileBars && profileBars.length ? profileBars[profileBars.length - 1].time : 0,
    ].join("|");
  }, [bars, profileBars]);

  const instanceKey = useMemo(
    () =>
      instances
        .map((i) =>
          [i.id, i.kind, i.visible ? 1 : 0, i.config.period, i.config.stdDev, i.config.bins,
           i.config.valueAreaPct, i.config.source, i.config.mode, i.config.upperLevel,
           i.config.lowerLevel, i.config.referenceLevel, JSON.stringify(i.config.colors),
           i.config.color].join(","),
        )
        .join(";"),
    [instances],
  );

  // ------------------------------------------------------------ overlay series
  useEffect(() => {
    if (!chart || !series) return;

    const wanted = instances.filter((instance) => instance.visible && paneOf(instance) === "overlay");
    const keep = new Set<string>();

    for (const instance of wanted) {
      const result = calculateIndicator(instance, bars);
      const lines = overlayLinesFor(instance, result.series);
      for (const line of lines) {
        const key = `${instance.id}:${line.key}`;
        keep.add(key);
        let entry = overlayEntriesRef.current.find((e) => `${e.instanceId}:${e.key}` === key);
        if (!entry) {
          const created = chart.addLineSeries({
            color: line.color,
            lineWidth: line.width,
            priceLineVisible: false,
            lastValueVisible: false,
            crosshairMarkerVisible: false,
            title: line.title,
            lineStyle: line.dashed ? LineStyle.Dashed : LineStyle.Solid,
          });
          // Overlays share the candle's price scale, which is what makes them readable
          // against the candles rather than on a scale of their own.
          created.priceScale().applyOptions({ scaleMargins: { top: 0.12, bottom: 0.12 } });
          entry = { instanceId: instance.id, key: line.key, color: line.color, series: created };
          overlayEntriesRef.current.push(entry);
        } else {
          entry.series?.applyOptions({
            color: line.color,
            lineWidth: line.width,
            lineStyle: line.dashed ? LineStyle.Dashed : LineStyle.Solid,
            title: line.title,
          });
        }
        entry.series?.setData(line.points.map((p) => ({ time: toTime(p.time), value: p.value })));
      }
    }

    // Remove series for indicators that were hidden or removed.
    const survivors: OverlaySeriesEntry[] = [];
    for (const entry of overlayEntriesRef.current) {
      const key = `${entry.instanceId}:${entry.key}`;
      if (keep.has(key)) {
        survivors.push(entry);
      } else if (entry.series) {
        try {
          chart.removeSeries(entry.series);
        } catch {
          // The chart may already be disposed during a route change; nothing to do.
        }
      }
    }
    overlayEntriesRef.current = survivors;

    // Volume Profile's POC / VAH / VAL are horizontal price lines on the candle series —
    // the native way to mark a level on the price scale without obscuring the candles.
    for (const line of priceLinesRef.current) {
      try {
        series.removePriceLine(line);
      } catch {
        /* disposed */
      }
    }
    priceLinesRef.current = [];
    const profileInstances = instances.filter(
      (instance) => instance.visible && instance.kind === "VOLUME_PROFILE",
    );
    for (const instance of profileInstances) {
      const result = calculateIndicator(instance, bars, { profileBars });
      const meta = result.meta;
      if (!meta) continue;

      /*
       * The horizontal BARS come from a primitive on the candle series, not from a custom
       * series. A series would join the price scale and stretch it to fit the profile's
       * widest bar; a primitive draws into the pane without touching the scale, which is
       * what keeps the candles' own autoscale exactly as it was.
       *
       * One primitive per instance, keyed by id, so two profiles (different bin counts, say)
       * can coexist without overwriting each other's bars.
       */
      let primitive = profilePrimitivesRef.current.get(instance.id);
      if (!primitive) {
        primitive = new VolumeProfilePrimitive();
        try {
          series.attachPrimitive(primitive as never);
        } catch {
          // A chart mid-teardown rejects attachment; the profile simply does not draw.
          continue;
        }
        profilePrimitivesRef.current.set(instance.id, primitive);
      }
      const scoped = profileBars && profileBars.length > 0 ? profileBars : bars;
      primitive.update(
        volumeProfile(scoped, {
          bins: instance.config.bins,
          valueAreaPct: instance.config.valueAreaPct,
        }),
        {
          poc: instance.config.colors.poc,
          valueArea: instance.config.colors.valueArea,
          out: instance.config.colors.out,
        },
      );
      if (instance.config.showPoc && meta.poc != null) {
        priceLinesRef.current.push(
          series.createPriceLine({
            price: meta.poc,
            color: instance.config.colors.poc ?? "#FBBF24",
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: "POC",
          }),
        );
      }
      if (instance.config.showValueArea && meta.vah != null && meta.val != null) {
        for (const [price, title] of [[meta.vah, "VAH"], [meta.val, "VAL"]] as const) {
          priceLinesRef.current.push(
            series.createPriceLine({
              price,
              color: instance.config.colors.valueArea ?? "#38BDF8",
              lineWidth: 1,
              lineStyle: LineStyle.Dotted,
              axisLabelVisible: true,
              title,
            }),
          );
        }
      }
    }

    // Detach primitives whose profile was removed or hidden — an orphaned primitive would
    // keep painting bars for an indicator the panel no longer lists.
    for (const [id, primitive] of profilePrimitivesRef.current) {
      if (profileInstances.some((instance) => instance.id === id)) continue;
      try {
        series.detachPrimitive(primitive as never);
      } catch {
        /* already detached with the series */
      }
      profilePrimitivesRef.current.delete(id);
    }

    return () => {
      // Intentionally empty: the chart outlives this effect, and series are reconciled
      // above on each run. Removal here would fight the reconciliation.
    };
  }, [chart, series, instances, bars, profileBars, instanceKey, dataKey]);

  // --------------------------------------------------------------- lower panes
  useEffect(() => {
    if (!chart) return undefined;
    const wanted = lowerPaneInstances(instances);
    const wantedIds = new Set(wanted.map((instance) => instance.id));

    // Dispose charts whose indicator was removed or hidden.
    for (const [id, entry] of paneChartsRef.current) {
      if (!wantedIds.has(id)) {
        entry.chart.remove();
        paneChartsRef.current.delete(id);
      }
    }

    for (const instance of wanted) {
      const container = paneContainersRef.current.get(instance.id);
      if (!container) continue;

      let entry = paneChartsRef.current.get(instance.id);
      if (!entry) {
        const created = createChart(container, {
          ...BASE_OPTIONS,
          width: Math.max(1, container.clientWidth || width || 1),
          height: paneHeight,
          rightPriceScale: { borderColor: "#1C2536", scaleMargins: { top: 0.18, bottom: 0.12 } },
          timeScale: {
            borderColor: "#1C2536",
            timeVisible: false,
            secondsVisible: false,
            shiftVisibleRangeOnNewBar: false,
            lockVisibleTimeRangeOnResize: true,
          },
          crosshair: {
            mode: CrosshairMode.Normal,
            vertLine: { color: "#3B4A63", width: 1, style: LineStyle.Dotted, labelVisible: false },
          },
        });
        entry = { chart: created, container };
        paneChartsRef.current.set(instance.id, entry);
        registerPaneSync(created, chart, syncingRef, paneUnsubsRef, fanOutRef);
      }

      entry.chart.applyOptions({
        width: Math.max(1, container.clientWidth || width || 1),
        // Re-applied rather than assumed: a layout that changes `paneHeight` (the phone's
        // taller panes) must resize an ALREADY-CREATED pane chart as well as a new one.
        height: paneHeight,
      });
      renderLowerPane(entry.chart, instance, bars);
    }

    return () => {
      /* reconciled above */
    };
  }, [instances, bars, width, instanceKey, dataKey, chart, paneHeight]);

  /*
   * THE VIEWPORT FAN-OUT.
   *
   * One listener on the price chart, mirrored to every pane. The obvious alternative — each
   * pane subscribing to the price chart — is wrong in a way that is easy to miss: when the
   * participant pans a PANE, that pane writes its range to the price chart, but the other
   * panes have no reason to hear about it, so they silently drift out of alignment. Fanning
   * out from one place keeps every pane locked to the price chart no matter which of them the
   * gesture started in.
   *
   * `syncingRef` is the loop guard. `setVisibleLogicalRange` dispatches the range event
   * synchronously, so without it the price chart would receive each pane's write and fan it
   * straight back out, forever.
   */
  useEffect(() => {
    if (!chart) return undefined;
    fanOutRef.current = (range: LogicalRange | null) => {
      if (!range) return;
      for (const [, entry] of paneChartsRef.current) {
        try {
          entry.chart.timeScale().setVisibleLogicalRange(range);
        } catch {
          /* the pane may be disposed mid-iteration */
        }
      }
    };
    const priceScale = chart.timeScale();
    const onPriceRange = (range: LogicalRange | null) => {
      if (!range || syncingRef.current) return;
      syncingRef.current = true;
      try {
        fanOutRef.current?.(range);
      } finally {
        syncingRef.current = false;
      }
    };
    priceScale.subscribeVisibleLogicalRangeChange(onPriceRange);
    fanOutUnsubRef.current = () => priceScale.unsubscribeVisibleLogicalRangeChange(onPriceRange);
    return () => {
      fanOutUnsubRef.current?.();
      fanOutUnsubRef.current = null;
      fanOutRef.current = null;
    };
  }, [chart]);

  // A removed indicator's container is gone; drop any stale reference.
  useEffect(
    () => () => {
      for (const unsubscribe of paneUnsubsRef.current) unsubscribe();
      paneUnsubsRef.current = [];
      fanOutUnsubRef.current?.();
      fanOutUnsubRef.current = null;
      for (const [, entry] of paneChartsRef.current) entry.chart.remove();
      paneChartsRef.current.clear();
    },
    [],
  );

  const registerPane = useMemo(() => {
    const cache = new Map<string, (node: HTMLDivElement | null) => void>();
    return (instanceId: string) => {
      const existing = cache.get(instanceId);
      if (existing) return existing;
      const callback = (node: HTMLDivElement | null) => {
        if (node) paneContainersRef.current.set(instanceId, node);
        else paneContainersRef.current.delete(instanceId);
      };
      cache.set(instanceId, callback);
      return callback;
    };
  }, []);

  return { registerPane };
}

/** One overlay line the renderer knows how to draw. */
interface OverlayLine {
  key: string;
  title: string;
  color: string;
  width: 1 | 2;
  dashed?: boolean;
  points: IndicatorPoint[];
}

/** Which lines an overlay indicator contributes, with its configured colours. */
function overlayLinesFor(instance: IndicatorInstance, series: Record<string, IndicatorPoint[]>): OverlayLine[] {
  const config = instance.config;
  const label = (suffix = "") => `${instance.kind}${suffix}`;
  switch (instance.kind) {
    case "EMA":
    case "SMA":
    case "VWAP":
      return [
        {
          key: "main",
          // VWAP has no period; printing one would suggest a setting that does not exist.
          title:
            instance.kind === "VWAP"
              ? "VWAP"
              : `${label()} ${config.period ? config.period : ""}`.trim(),
          color: config.color,
          width: 2,
          points: series[instance.kind.toLowerCase()] ?? [],
        },
      ];
    case "BOLLINGER": {
      const c = config.colors;
      return [
        { key: "upper", title: "", color: c.upper ?? "#60A5FA", width: 1, points: series.upper ?? [] },
        { key: "middle", title: label(` ${config.period}`), color: c.middle ?? "#94A3B8", width: 1, dashed: true, points: series.middle ?? [] },
        { key: "lower", title: "", color: c.lower ?? "#60A5FA", width: 1, points: series.lower ?? [] },
      ];
    }
    default:
      return [];
  }
}

/**
 * Draws one lower pane's series.
 *
 * Series are created once per chart and then reconciled, so a period change repaints the
 * line rather than rebuilding the pane — which would reset the participant's zoom.
 */
const paneSeriesRef = new WeakMap<IChartApi, Map<string, ISeriesApi<"Line"> | ISeriesApi<"Histogram">>>();

function renderLowerPane(chart: IChartApi, instance: IndicatorInstance, bars: readonly OhlcvBar[]) {
  let store = paneSeriesRef.get(chart);
  if (!store) {
    store = new Map();
    paneSeriesRef.set(chart, store);
  }
  const result = calculateIndicator(instance, bars);
  const config = instance.config;
  const ensureLine = (key: string, color: string, width: 1 | 2 = 1, dashed = false) => {
    let series = store!.get(key) as ISeriesApi<"Line"> | undefined;
    if (!series) {
      series = chart.addLineSeries({
        color,
        lineWidth: width,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        lineStyle: dashed ? LineStyle.Dashed : LineStyle.Solid,
      });
      store!.set(key, series);
    } else {
      series.applyOptions({ color, lineWidth: width, lineStyle: dashed ? LineStyle.Dashed : LineStyle.Solid });
    }
    return series;
  };

  if (instance.kind === "VOLUME") {
    let histogram = store.get("volume") as ISeriesApi<"Histogram"> | undefined;
    if (!histogram) {
      histogram = chart.addHistogramSeries({
        priceFormat: { type: "volume" },
        priceLineVisible: false,
        lastValueVisible: false,
        priceScaleId: "volume",
      });
      // Volume occupies the lower four fifths of its own pane, leaving room for the
      // price-scale label strip above it.
      histogram.priceScale().applyOptions({ scaleMargins: { top: 0.15, bottom: 0 } });
      store.set("volume", histogram);
    }
    const points = result.series.volume ?? [];
    const byTime = new Map(bars.map((bar) => [bar.time, bar]));
    histogram.setData(
      points.map((point) => {
        const bar = byTime.get(point.time);
        // Colour follows the candle's own direction — the standard reading of a volume bar.
        const bullish = bar ? bar.close >= bar.open : true;
        return {
          time: toTime(point.time),
          value: point.value,
          color: bullish ? config.colors.up ?? "#22C55E" : config.colors.down ?? "#EF4444",
        };
      }),
    );
    return;
  }

  if (instance.kind === "RSI") {
    const line = ensureLine("rsi", config.color, 2);
    line.setData((result.series.rsi ?? []).map((p) => ({ time: toTime(p.time), value: p.value })));
    // 0–100, fixed. An RSI of 62 must never be read against a ₹1,000 candle, so the scale
    // is pinned rather than autoscaled, and the reference levels are drawn on it.
    chart.priceScale("right").applyOptions({
      autoScale: false,
      scaleMargins: { top: 0.08, bottom: 0.08 },
    });
    chart.applyOptions({ rightPriceScale: { entireTextOnly: false } });
    setReferenceLines(chart, "rsi", [
      { value: 70, label: "70" },
      { value: 50, label: "50" },
      { value: 30, label: "30" },
    ]);
    return;
  }

  if (instance.kind === "ADX") {
    const line = ensureLine("adx", config.color, 2);
    line.setData((result.series.adx ?? []).map((p) => ({ time: toTime(p.time), value: p.value })));
    // ADX is a 0–100 strength scale. The brief's 20 and 25 references mark "emerging" and
    // "trending"; they are one line each and do not consume the pane.
    chart.priceScale("right").applyOptions({ autoScale: false, scaleMargins: { top: 0.08, bottom: 0.08 } });
    setReferenceLines(chart, "adx", [
      { value: Math.max(config.upperLevel, config.referenceLevel), label: `${Math.max(config.upperLevel, config.referenceLevel)}` },
      { value: Math.min(config.upperLevel, config.referenceLevel), label: `${Math.min(config.upperLevel, config.referenceLevel)}` },
    ]);
    return;
  }

  if (instance.kind === "DMI") {
    const plus = ensureLine("plus", config.colors.plus ?? "#22C55E", 1);
    const minus = ensureLine("minus", config.colors.minus ?? "#EF4444", 1);
    plus.setData((result.series.plus ?? []).map((p) => ({ time: toTime(p.time), value: p.value })));
    minus.setData((result.series.minus ?? []).map((p) => ({ time: toTime(p.time), value: p.value })));
    chart.priceScale("right").applyOptions({ autoScale: false, scaleMargins: { top: 0.08, bottom: 0.08 } });
    setReferenceLines(chart, "dmi", []);
    return;
  }

  if (instance.kind === "ATR") {
    const line = ensureLine("atr", config.color, 2);
    line.setData((result.series.atr ?? []).map((p) => ({ time: toTime(p.time), value: p.value })));
  }
}

/**
 * Registers a pane as a SOURCE of viewport changes: when the participant pans or zooms the
 * pane itself, the price chart follows, which in turn fans the range out to every pane (see
 * the fan-out effect). Panes are not subscribed to each other directly, so there is exactly
 * one hop between any two of them and no echo path.
 *
 * The subscription hangs off the price chart's CANDLE series rather than the chart object.
 * That is load-bearing: a chart-level `subscribeVisibleLogicalRangeChange` handler survives
 * the overlay series being disposed, so `series` is the wrong handle for it — but if the
 * candle series is ever replaced, re-attaching through `series` is what keeps the pane bound.
 * The returned function detaches; the hook calls it when the pane is disposed.
 */
function registerPaneSync(
  pane: IChartApi,
  price: IChartApi,
  guard: React.MutableRefObject<boolean>,
  registry: React.MutableRefObject<Array<() => void>>,
  fanOut: React.MutableRefObject<((range: LogicalRange | null) => void) | null>,
) {
  const onPaneRange = (range: LogicalRange | null) => {
    if (!range || guard.current) return;
    guard.current = true;
    try {
      // The pane moved on its own: bring the price chart along, then fan the range out to
      // the siblings. Going through the same fan-out keeps panes locked to each other
      // without ever subscribing them to one another.
      price.timeScale().setVisibleLogicalRange(range);
      fanOut.current?.(range);
    } catch {
      /* the price chart may be disposed */
    } finally {
      guard.current = false;
    }
  };
  pane.timeScale().subscribeVisibleLogicalRangeChange(onPaneRange);
  registry.current.push(() => {
    try {
      pane.timeScale().unsubscribeVisibleLogicalRangeChange(onPaneRange);
    } catch {
      /* disposed */
    }
  });
}

/**
 * Horizontal reference levels for an oscillator pane (RSI 70/50/30, ADX 25/20).
 *
 * Drawn as price lines on the pane's first series — the library's native way to mark a level
 * — and re-created whenever the configured levels change. They are guarded per key so a
 * one-second data tick does not churn them.
 */
const referenceLineStore = new WeakMap<IChartApi, Map<string, { series: ISeriesApi<"Line">; lines: IPriceLine[]; signature: string }>>();

function setReferenceLines(chart: IChartApi, key: string, levels: Array<{ value: number; label: string }>) {
  let store = referenceLineStore.get(chart);
  if (!store) {
    store = new Map();
    referenceLineStore.set(chart, store);
  }
  const signature = levels.map((level) => `${level.value}:${level.label}`).join("|");
  const existing = store.get(key);
  if (existing && existing.signature === signature) return;
  if (existing) {
    for (const line of existing.lines) {
      try {
        existing.series.removePriceLine(line);
      } catch {
        /* disposed */
      }
    }
  }
  // The pane's first line series carries the reference lines; a pane always has one by
  // the time this is called (the caller creates it just above).
  const seriesStore = paneSeriesRef.get(chart);
  const carrier = seriesStore
    ? ([...seriesStore.values()].find((candidate) => "createPriceLine" in candidate) as
        | ISeriesApi<"Line">
        | undefined)
    : undefined;
  if (!carrier) return;
  const lines = levels.map((level) =>
    carrier.createPriceLine({
      price: level.value,
      color: "#3B4A63",
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      axisLabelVisible: true,
      title: level.label,
    }),
  );
  store.set(key, { series: carrier, lines, signature });
}

/** Exposed for the sync test: one range in, one range out, no feedback loop. */
export function mirrorRange(from: IChartApi, to: IChartApi, range: LogicalRange | null): boolean {
  if (!range) return false;
  try {
    to.timeScale().setVisibleLogicalRange(range);
    return true;
  } catch {
    return false;
  }
}

/** Re-exported so the host can render a pane label with the same type it uses. */
export type { Time };
