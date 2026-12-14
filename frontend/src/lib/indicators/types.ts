/**
 * The indicator vocabulary: identifiers, defaults, and the shapes every layer shares.
 *
 * DESIGN NOTE — instances, not singletons
 * ---------------------------------------
 * An indicator here is not "the RSI". It is an *instance* of a definition, with its own
 * parameters, its own colour and its own id. That is what makes "EMA 20" and "EMA 50"
 * two coexisting objects rather than one object being edited, and it is why the panel's
 * active list has stable keys.
 *
 * Duplicate prevention is therefore parameter-aware, not name-aware: adding EMA 20 twice
 * is refused (identical parameters produce identical pixels), while EMA 20 and EMA 50 are
 * two different indicator instances and are both allowed. Moving an existing EMA's period
 * onto a period already in use is refused for the same reason.
 *
 * All values are derived from the ONE dataset the candlestick chart is drawing. Nothing
 * here fetches, fabricates or interpolates market data.
 */

/** The eleven requested indicators. */
export const INDICATOR_KINDS = [
  "EMA",
  "SMA",
  "BOLLINGER",
  "VWAP",
  "VOLUME",
  "VOLUME_PROFILE",
  "RSI",
  "ADX",
  "DMI",
  "ATR",
] as const;

export type IndicatorKind = (typeof INDICATOR_KINDS)[number];

export type IndicatorCategory = "trend" | "volume" | "momentum" | "volatility";

/** Where an indicator is drawn. Decides the renderer, and is not configurable. */
export type IndicatorPane = "overlay" | "lower" | "profile";

export type PriceSource = "close" | "open" | "high" | "low" | "hl2" | "hlc3" | "ohlc4";

export interface IndicatorConfig {
  /** Lookback. Meaningless for VWAP / Volume / Volume Profile, which are session- or
   *  range-based; those definitions set `sensitive: ["period"]` to false. */
  period: number;
  source: PriceSource;
  /** Bollinger's standard-deviation multiplier. */
  stdDev: number;
  /** Line colour for single-series indicators. */
  color: string;
  /** Per-line colours for multi-series indicators: RSI levels, BB bands, DMI lines. */
  colors: Record<string, string>;
  /** RSI / ADX reference levels. */
  upperLevel: number;
  lowerLevel: number;
  /** Volume Profile only. */
  bins: number;
  valueAreaPct: number;
  showPoc: boolean;
  showValueArea: boolean;
  mode: "visible" | "session";
  /** ADX's second reference level (the 20/25 pair). */
  referenceLevel: number;
}

export interface IndicatorDefinition {
  kind: IndicatorKind;
  label: string;
  /** One sentence, shown under the name. What it *measures*, not a formula. */
  description: string;
  category: IndicatorCategory;
  pane: IndicatorPane;
  /** Which config keys this definition exposes. Keeps the settings form honest. */
  sensitive: ReadonlyArray<keyof IndicatorConfig>;
  defaults: IndicatorConfig;
  keywords: string[];
}

export const CATEGORY_LABELS: Record<IndicatorCategory, string> = {
  trend: "TREND",
  volume: "VOLUME",
  momentum: "MOMENTUM",
  volatility: "VOLATILITY",
};

export const CATEGORY_ORDER: IndicatorCategory[] = ["trend", "volume", "momentum", "volatility"];

/**
 * Distinct but quiet colours for overlays.
 *
 * The candles are green/red and the grid is near-black, so the palette deliberately avoids
 * both. Each MA period gets a colour that is stable across instances (EMA 20 is always the
 * same amber-ish), which is how a trader reads a multi-MA chart.
 */
export const MA_COLORS: Record<number, string> = {
  20: "#FBBF24",
  50: "#38BDF8",
  100: "#A78BFA",
  200: "#F472B6",
};

/** A fallback for a custom period that is not one of the four defaults. */
export function maColor(period: number): string {
  if (MA_COLORS[period]) return MA_COLORS[period];
  const palette = ["#FBBF24", "#38BDF8", "#A78BFA", "#F472B6", "#34D399", "#FB923C", "#22D3EE", "#E879F9"];
  return palette[Math.abs(period) % palette.length];
}

const BASE: IndicatorConfig = {
  period: 14,
  source: "close",
  stdDev: 2,
  color: "#38BDF8",
  colors: {},
  upperLevel: 70,
  lowerLevel: 30,
  bins: 24,
  valueAreaPct: 70,
  showPoc: true,
  showValueArea: true,
  mode: "visible",
  referenceLevel: 25,
};

/*
 * Seed method for the moving averages — stated once, used everywhere.
 *
 *   SMA: defined only from index `period - 1` onward. Earlier points are OMITTED (a
 *        `WhitespaceData` gap), never zero-filled: a zero would be drawn as a spike to
 *        the bottom of the chart and would poison every later EMA that consumed it.
 *   EMA: seeded with the SMA of the first `period` closes at index `period - 1`, then
 *        the standard recurrence. This is the convention TradingView uses, and it is
 *        testable against a hand-worked series. It needs `period` candles of warm-up
 *        before it emits anything, which is why the panels request the full session.
 */
export const INDICATOR_CATALOG: IndicatorDefinition[] = [
  {
    kind: "EMA",
    label: "EMA",
    description: "Exponential moving average — a trend line that weights recent closes most.",
    category: "trend",
    pane: "overlay",
    sensitive: ["period", "source", "color"],
    defaults: { ...BASE, period: 20, color: maColor(20) },
    keywords: ["ema", "moving average", "exponential", "trend", "ma"],
  },
  {
    kind: "SMA",
    label: "SMA",
    description: "Simple moving average — the mean close over the lookback, equally weighted.",
    category: "trend",
    pane: "overlay",
    sensitive: ["period", "source", "color"],
    defaults: { ...BASE, period: 20, color: maColor(20) },
    keywords: ["sma", "moving average", "simple", "trend", "ma"],
  },
  {
    kind: "BOLLINGER",
    label: "Bollinger Bands",
    description: "A moving average with volatility bands — shows how stretched price is versus its own range.",
    category: "trend",
    pane: "overlay",
    sensitive: ["period", "stdDev", "source", "colors"],
    defaults: {
      ...BASE,
      period: 20,
      stdDev: 2,
      color: "#38BDF8",
      colors: { upper: "#60A5FA", middle: "#94A3B8", lower: "#60A5FA", fill: "#38BDF8" },
    },
    keywords: ["bollinger", "bands", "bb", "volatility", "stddev", "envelope"],
  },
  {
    kind: "VWAP",
    label: "VWAP",
    description: "Volume-weighted average price since the session opened — the average price actually transacted.",
    category: "trend",
    pane: "overlay",
    sensitive: ["source", "color"],
    defaults: { ...BASE, color: "#FBBF24" },
    keywords: ["vwap", "volume weighted", "average price", "session"],
  },
  {
    kind: "VOLUME",
    label: "Volume",
    description: "Shares traded per candle — confirms whether a price move had participation.",
    category: "volume",
    pane: "lower",
    sensitive: ["colors"],
    defaults: { ...BASE, colors: { up: "#22C55E", down: "#EF4444" } },
    keywords: ["volume", "histogram", "participation", "qty"],
  },
  {
    kind: "VOLUME_PROFILE",
    label: "Volume Profile",
    description: "Volume by price level, from an approximation of each candle's volume — not tick data.",
    category: "volume",
    pane: "profile",
    sensitive: ["bins", "valueAreaPct", "showPoc", "showValueArea", "mode", "colors"],
    defaults: {
      ...BASE,
      bins: 24,
      valueAreaPct: 70,
      color: "#38BDF8",
      colors: { poc: "#FBBF24", valueArea: "#38BDF8", out: "#475569" },
    },
    keywords: ["volume profile", "vprofile", "poc", "value area", "vah", "val", "price level"],
  },
  {
    kind: "RSI",
    label: "RSI",
    description: "Relative strength index — momentum on a 0–100 scale, overbought above the upper level.",
    category: "momentum",
    pane: "lower",
    sensitive: ["period", "upperLevel", "lowerLevel", "source", "color"],
    defaults: { ...BASE, period: 14, upperLevel: 70, lowerLevel: 30, color: "#A78BFA" },
    keywords: ["rsi", "relative strength", "momentum", "overbought", "oversold"],
  },
  {
    kind: "ADX",
    label: "ADX",
    description: "Average directional index — trend STRENGTH on a 0–100 scale, regardless of direction.",
    category: "momentum",
    pane: "lower",
    sensitive: ["period", "upperLevel", "referenceLevel", "color"],
    defaults: { ...BASE, period: 14, upperLevel: 25, referenceLevel: 20, color: "#FBBF24" },
    keywords: ["adx", "trend strength", "directional", "wilders"],
  },
  {
    kind: "DMI",
    label: "DMI",
    description: "+DI and -DI — which side is in control, and how strongly, from the same movement engine as ADX.",
    category: "momentum",
    pane: "lower",
    sensitive: ["period", "colors"],
    defaults: { ...BASE, period: 14, colors: { plus: "#22C55E", minus: "#EF4444" } },
    keywords: ["dmi", "directional movement", "+di", "-di", "plus di", "minus di"],
  },
  {
    kind: "ATR",
    label: "ATR",
    description: "Average true range — how much the instrument actually moves per candle, in price.",
    category: "volatility",
    pane: "lower",
    sensitive: ["period", "color"],
    defaults: { ...BASE, period: 14, color: "#FB923C" },
    keywords: ["atr", "average true range", "volatility", "range"],
  },
];

export function definitionFor(kind: IndicatorKind): IndicatorDefinition {
  const found = INDICATOR_CATALOG.find((d) => d.kind === kind);
  if (!found) throw new Error(`Unknown indicator kind: ${kind}`);
  return found;
}

/**
 * One placed indicator. `id` is what the panel, the chart and the store key on; it is not
 * derived from the parameters, so editing a period never remounts a series.
 */
export interface IndicatorInstance {
  id: string;
  kind: IndicatorKind;
  config: IndicatorConfig;
  visible: boolean;
}

/** A plotted point. `time` is the candle record coordinate, matching the candle series. */
export interface IndicatorPoint {
  time: number;
  value: number;
}

/** A multi-line result: each key is one series (e.g. `upper` / `middle` / `lower`). */
export type IndicatorSeries = Record<string, IndicatorPoint[]>;

/**
 * What the calculator returns. `series` is always keyed, even for a single line, so the
 * renderer has one code path; `meta` carries things the chart must label (a profile's POC)
 * and things it must explain (a data-precision note).
 */
export interface IndicatorResult {
  series: IndicatorSeries;
  meta?: {
    poc?: number;
    vah?: number;
    val?: number;
    /** Total volume the profile accounts for; used to state conservation. */
    totalVolume?: number;
    /** Human-readable caveat rendered in the panel — currently only Volume Profile. */
    precisionNote?: string;
  };
}

/** A candle as the indicator layer consumes it. A strict subset of `CandleBar`. */
export interface OhlcvBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** True for the still-forming live candle. Indicators may treat it as provisional. */
  isFinal?: boolean;
  /**
   * True when the candle belongs to the replayed historical dataset
   * (`CandleBar.is_pre_session`). Session-anchored indicators — VWAP — reset here.
   */
  isPreSession?: boolean;
}

/** A parameter change may fail; the caller shows the reason rather than guessing. */
export type ConfigValidation = { ok: true; config: IndicatorConfig } | { ok: false; reason: string };

/**
 * Validates a config for one kind. Blocks values that would make a calculation
 * meaningless (period 0, negative deviation) rather than letting them produce NaN lines.
 */
export function validateConfig(kind: IndicatorKind, patch: Partial<IndicatorConfig>): ConfigValidation {
  const definition = definitionFor(kind);
  const config: IndicatorConfig = { ...definition.defaults, ...patch };
  const integerFields: Array<keyof IndicatorConfig> = ["period", "bins"];
  for (const key of integerFields) {
    if (definition.sensitive.includes(key)) {
      const value = config[key] as number;
      if (!Number.isFinite(value) || value < 1) return { ok: false, reason: `${String(key)} must be at least 1` };
      if (!Number.isInteger(value)) return { ok: false, reason: `${String(key)} must be a whole number` };
    }
  }
  if (config.period > 400) return { ok: false, reason: "period must be 400 or less" };
  if (definition.sensitive.includes("bins") && (config.bins < 4 || config.bins > 100)) {
    return { ok: false, reason: "bins must be between 4 and 100" };
  }
  if (definition.sensitive.includes("stdDev") && (!Number.isFinite(config.stdDev) || config.stdDev <= 0)) {
    return { ok: false, reason: "standard deviation must be greater than 0" };
  }
  if (definition.sensitive.includes("valueAreaPct") && (config.valueAreaPct <= 0 || config.valueAreaPct > 100)) {
    return { ok: false, reason: "value area must be between 1 and 100" };
  }
  return { ok: true, config };
}

/** A stable, human-readable identity used for duplicate detection and labels. */
export function describeParameters(kind: IndicatorKind, config: IndicatorConfig): string {
  const definition = definitionFor(kind);
  const parts: string[] = [];
  if (definition.sensitive.includes("period")) {
    const label = kind === "VOLUME_PROFILE" ? "" : `${config.period}`;
    if (label) parts.push(label);
  }
  if (definition.sensitive.includes("stdDev")) parts.push(`${config.stdDev}σ`);
  if (kind === "RSI") parts.push(`${config.upperLevel}/${config.lowerLevel}`);
  if (kind === "VOLUME_PROFILE") parts.push(`${config.bins} bins`, `${config.valueAreaPct}% VA`, config.mode);
  if (parts.length === 0) return "";
  if (kind === "EMA" || kind === "SMA") return `${kind} ${parts.join(" ")}`;
  return parts.join(" · ");
}

/**
 * Two instances collide only when the kind AND every parameter that changes their pixels
 * are identical. Deliberately excludes colour, which changes how a line looks without
 * changing what it means — recolouring an EMA must not be mistaken for a new indicator.
 */
export function sameIndicator(a: { kind: IndicatorKind; config: IndicatorConfig }, b: { kind: IndicatorKind; config: IndicatorConfig }): boolean {
  if (a.kind !== b.kind) return false;
  const definition = definitionFor(a.kind);
  return definition.sensitive.every((key) => {
    if (key === "colors" || key === "color") return true;
    return a.config[key] === b.config[key];
  });
}
