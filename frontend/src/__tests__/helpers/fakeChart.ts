/**
 * A linear model of the chart axes, for tests that need coordinates but not a canvas.
 *
 * `MarketLineChart`'s real dependencies are `createChart`, a time scale and a price
 * scale. This fake implements exactly the calls the drawing overlay makes and nothing
 * else, with arithmetic that can be verified by hand:
 *
 *   x  : bar 0 at 0 px, 100 px per bar
 *   y  : price 1000 at 320 px, 0.32 px per price unit (higher price = smaller y)
 *
 * It lives in `__tests__/helpers` rather than beside the product code because it is a
 * test double, not a fallback.
 */

import type { IChartApi, ISeriesApi, Logical } from "lightweight-charts";

/** CANDLE_RECORD_EPOCH, the origin of the chart's synthetic time axis. */
export const EPOCH_MS = 946684800;

const BAR_PX = 100;
const PRICE_TOP = 1000;
const PX_PER_PRICE = 0.32;
const HEIGHT = 320;
const WIDTH = 800;

const asLogical = (value: number) => value as unknown as Logical;

export function fakeTimeScale() {
  return {
    width: () => WIDTH,
    height: () => HEIGHT,
    logicalToCoordinate: (logical: Logical) => Number(logical) * BAR_PX,
    coordinateToLogical: (x: number) => x / BAR_PX,
    timeToCoordinate: (time: number) => ((time - EPOCH_MS) / 10) * BAR_PX,
    coordinateToTime: (x: number) => EPOCH_MS + (x / BAR_PX) * 10,
    getVisibleLogicalRange: () => ({ from: asLogical(0), to: asLogical(8) }),
    subscribeVisibleTimeRangeChange: () => undefined,
    unsubscribeVisibleTimeRangeChange: () => undefined,
    subscribeVisibleLogicalRangeChange: () => undefined,
    unsubscribeVisibleLogicalRangeChange: () => undefined,
    applyOptions: () => undefined,
    options: () => ({ rightOffset: 4 }),
    scrollPosition: () => 0,
    setVisibleLogicalRange: () => undefined,
    setVisibleRange: () => undefined,
    fitContent: () => undefined,
    scrollToRealTime: () => undefined,
  };
}

/**
 * The overlay only ever calls `priceToCoordinate`, `coordinateToPrice` and
 * `priceFormatter` on the series, so the double is deliberately narrow. It is typed as
 * `ISeriesApi<"Candlestick">` at the call site (see `asSeries`).
 */
export function fakeSeries() {
  return {
    priceToCoordinate: (price: number) => HEIGHT - (price - PRICE_TOP) * PX_PER_PRICE,
    coordinateToPrice: (y: number) => PRICE_TOP + (HEIGHT - y) / PX_PER_PRICE,
    priceFormatter: () => (price: number) => price.toFixed(2),
    setData: () => undefined,
    update: () => undefined,
    applyOptions: () => undefined,
    createPriceLine: () => ({ applyOptions: () => undefined }),
    removePriceLine: () => undefined,
  };
}

/** Cast a partial double to the series interface the components expect. */
export function asSeries(series: ReturnType<typeof fakeSeries>): ISeriesApi<"Candlestick"> {
  return series as unknown as ISeriesApi<"Candlestick">;
}

export function fakeChart() {
  const timeScale = fakeTimeScale();
  return {
    timeScale: () => timeScale,
    addCandlestickSeries: () => asSeries(fakeSeries()),
    addLineSeries: () => asSeries(fakeSeries()),
    applyOptions: () => undefined,
    remove: () => undefined,
    subscribeCrosshairMove: () => undefined,
    unsubscribeCrosshairMove: () => undefined,
  } as unknown as IChartApi;
}

export type { ISeriesApi };
