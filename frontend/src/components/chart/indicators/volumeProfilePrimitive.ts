/**
 * Volume Profile's horizontal bars, as a NATIVE series primitive.
 *
 * WHY A PRIMITIVE
 * ---------------
 * Lightweight Charts 4.2.3 has no multi-pane API and no notion of a horizontal histogram, so
 * a profile has to be drawn. The two available shapes are:
 *
 *   • a custom SERIES — which would occupy the price scale and be treated as price data,
 *     corrupting the autoscale of the candles behind it; or
 *   • a series PRIMITIVE — an overlay attached to the candle series that draws into the
 *     pane's canvas *without* participating in the scale.
 *
 * The primitive is the honest one: a volume profile is an annotation on the price axis, not
 * a price. The bars are drawn from the right edge of the plot leftward, so the candles
 * between the profile and the axis are never covered.
 *
 * WHAT IT DRAWS, AND WHY IT IS AN APPROXIMATION
 * --------------------------------------------
 * This project has no trade-level volume at price: the historical dataset carries OHLC only,
 * and live volume is a synthetic constant. `volumeProfile()` therefore distributes each
 * candle's volume across the price bins its high–low range covers, in proportion to the
 * overlap, and conserves the total exactly. These bars are that distribution. They are NOT
 * "volume traded at this price" and the panel says so in as many words.
 *
 * The geometry is separated into `profileBarRects`, a pure function, so the rectangles can be
 * verified with arithmetic instead of a canvas.
 */

import type { ISeriesPrimitive, ISeriesPrimitivePaneRenderer, ISeriesPrimitivePaneView, SeriesAttachedParameter, Time, IChartApi, ISeriesApi } from "lightweight-charts";
import type { VolumeProfileResult } from "@/lib/indicators/volumeProfile";

/** One horizontal bar, in CSS pixels, relative to the pane. */
export interface ProfileBarRect {
  /** Right edge (always the plot's right edge). */
  right: number;
  /** Left edge — shorter for a quieter price level. */
  left: number;
  /** Top edge. */
  top: number;
  /** Height, taken from the bin's own price range so the bar covers its price band. */
  height: number;
  /** The bin's volume, carried through so the renderer can shade the bar. */
  volume: number;
  inValueArea: boolean;
  isPoc: boolean;
}

export interface ProfileRectOptions {
  /** Plot width in CSS pixels. */
  width: number;
  /** Price → y, in CSS pixels. The series' own `priceToCoordinate`. */
  priceToCoordinate: (price: number) => number | null;
  /** Widest bar, as a fraction of the plot width. Profile is an annotation, not a chart. */
  maxWidthFraction?: number;
  /** Keeps the bars clear of the price scale's own labels. */
  rightInset?: number;
}

/**
 * The rectangles for one profile.
 *
 * Pure: no canvas, no chart, no React. A bin whose prices the chart cannot currently place
 * (scrolled far off-screen, or a degenerate bin) is skipped rather than drawn at NaN.
 */
export function profileBarRects(
  profile: VolumeProfileResult,
  { width, priceToCoordinate, maxWidthFraction = 0.32, rightInset = 0 }: ProfileRectOptions,
): ProfileBarRect[] {
  if (!Number.isFinite(width) || width <= 0) return [];
  const peak = profile.bins.reduce((max, bin) => (bin.volume > max ? bin.volume : max), 0);
  if (peak <= 0) return [];
  const right = Math.max(0, width - Math.max(0, rightInset));
  const maxWidth = right * Math.max(0, Math.min(1, maxWidthFraction));

  const out: ProfileBarRect[] = [];
  for (const bin of profile.bins) {
    if (!(bin.volume > 0)) continue;
    const yHigh = priceToCoordinate(bin.high);
    const yLow = priceToCoordinate(bin.low);
    if (yHigh == null || yLow == null) continue;
    if (!Number.isFinite(yHigh) || !Number.isFinite(yLow)) continue;
    const top = Math.min(yHigh, yLow);
    const height = Math.max(1, Math.abs(yLow - yHigh));
    const length = Math.max(1, (bin.volume / peak) * maxWidth);
    out.push({
      right,
      left: right - length,
      top,
      height,
      volume: bin.volume,
      inValueArea: bin.inValueArea,
      isPoc: bin.isPoc,
    });
  }
  return out;
}

export interface ProfileColors {
  poc: string;
  valueArea: string;
  out: string;
}

/** The renderer: flat, translucent bars so candles stay readable underneath. */
class ProfilePaneRenderer implements ISeriesPrimitivePaneRenderer {
  constructor(
    private readonly rects: ProfileBarRect[],
    private readonly colors: ProfileColors,
  ) {}

  draw(target: {
    useMediaCoordinateSpace: (scope: (param: { context: CanvasRenderingContext2D }) => void) => void;
  }): void {
    if (this.rects.length === 0) return;
    target.useMediaCoordinateSpace(({ context }) => {
      const previousAlpha = context.globalAlpha;
      for (const rect of this.rects) {
        context.globalAlpha = rect.isPoc ? 0.34 : rect.inValueArea ? 0.22 : 0.12;
        context.fillStyle = rect.isPoc
          ? this.colors.poc
          : rect.inValueArea
            ? this.colors.valueArea
            : this.colors.out;
        context.fillRect(rect.left, rect.top, Math.max(1, rect.right - rect.left), rect.height);
      }
      context.globalAlpha = previousAlpha;
    });
  }
}

class ProfilePaneView implements ISeriesPrimitivePaneView {
  constructor(private readonly owner: VolumeProfilePrimitive) {}

  /** Behind the candles' own drawing, so a bar never hides a wick. */
  zOrder(): "bottom" {
    return "bottom";
  }

  renderer(): ISeriesPrimitivePaneRenderer | null {
    const rects = this.owner.rects();
    return rects.length > 0 ? new ProfilePaneRenderer(rects, this.owner.colors()) : null;
  }
}

/**
 * The primitive itself.
 *
 * `attach` receives the chart and the series, which is how the bars get the price axis they
 * belong to. `update` is called when the profile or its configuration changes and requests a
 * repaint — never on a one-second tick that left the profile unchanged.
 */
export class VolumeProfilePrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApi | null = null;
  private series: ISeriesApi<"Candlestick"> | null = null;
  private profile: VolumeProfileResult | null = null;
  private palette: ProfileColors = { poc: "#FBBF24", valueArea: "#38BDF8", out: "#475569" };
  private requestUpdateFn: (() => void) | null = null;
  private readonly view = new ProfilePaneView(this);

  update(profile: VolumeProfileResult | null, colors: Partial<ProfileColors> = {}): void {
    this.profile = profile;
    this.palette = { ...this.palette, ...colors };
    this.requestUpdateFn?.();
  }

  rects(): ProfileBarRect[] {
    if (!this.profile || !this.chart || !this.series) return [];
    const width = this.chart.timeScale().width();
    return profileBarRects(this.profile, {
      width,
      priceToCoordinate: (price) => this.series!.priceToCoordinate(price),
      // The price scale lives to the right of the plot; the time scale's width already
      // excludes it, so no extra inset is needed.
      rightInset: 0,
    });
  }

  colors(): ProfileColors {
    return this.palette;
  }

  attached(param: SeriesAttachedParameter<Time>): void {
    this.chart = param.chart;
    this.series = param.series as ISeriesApi<"Candlestick">;
    this.requestUpdateFn = param.requestUpdate;
  }

  detached(): void {
    this.chart = null;
    this.series = null;
    this.requestUpdateFn = null;
  }

  paneViews(): readonly ISeriesPrimitivePaneView[] {
    return [this.view];
  }
}
