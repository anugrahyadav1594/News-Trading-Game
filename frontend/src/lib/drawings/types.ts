/**
 * Drawing model — the vocabulary shared by every layer.
 *
 * THE ONE RULE
 * ------------
 * A drawing anchor stores a **market coordinate**: a candle record time and a
 * price. It never stores a pixel. Pixels are derived on every paint from the
 * current chart viewport, which is the only way a line can stay on the candle it
 * was drawn on after the participant zooms, scrolls, resizes, rotates the device
 * or reconnects.
 *
 * `time` is the chart's horizontal coordinate, which in this terminal is a
 * synthetic record ordinal in seconds (`CANDLE_RECORD_EPOCH + index * 10`), not a
 * calendar timestamp — the source workbook's date column is a sequence label.
 * That is the same value the candlestick series is keyed by, so it survives
 * exactly as long as the candle does.
 *
 * WHAT IS NOT HERE
 * ----------------
 * No market data. No candle, no price, no clock. The drawing layer is a pure
 * consumer of the chart's coordinate space; it must never become a source of
 * prices (the brief is explicit, and the market engine is authoritative).
 */

/** Drawing tools. The order here is the order of the tool panel. */
export const DRAWING_TOOLS = [
  "trendline",
  "ray",
  "infoLine",
  "extendedLine",
  "horizontalLine",
  "verticalLine",
  "pitchfork",
  "schiffPitchfork",
  "modifiedSchiffPitchfork",
  "insidePitchfork",
  "fibRetracement",
] as const;

export type DrawingTool = (typeof DRAWING_TOOLS)[number];

/** How many anchors each tool needs before it is complete. */
export const TOOL_ANCHOR_COUNT: Record<DrawingTool, number> = {
  trendline: 2,
  ray: 2,
  infoLine: 2,
  extendedLine: 2,
  horizontalLine: 1,
  verticalLine: 1,
  pitchfork: 3,
  schiffPitchfork: 3,
  modifiedSchiffPitchfork: 3,
  insidePitchfork: 3,
  // Two anchors: the swing low and the swing high (in either order).
  fibRetracement: 2,
};

export const PITCHFORK_TOOLS: readonly DrawingTool[] = [
  "pitchfork",
  "schiffPitchfork",
  "modifiedSchiffPitchfork",
  "insidePitchfork",
];

export function isPitchforkTool(tool: DrawingTool): boolean {
  return PITCHFORK_TOOLS.includes(tool);
}

export function isSingleAnchorTool(tool: DrawingTool): boolean {
  return TOOL_ANCHOR_COUNT[tool] === 1;
}

export type LineStyleName = "solid" | "dashed" | "dotted";

export interface DrawingStyle {
  color: string;
  /** 1 = hairline … 4 = heavy. Matches the SVG stroke width in CSS pixels. */
  width: number;
  lineStyle: LineStyleName;
}

/**
 * One anchor, in market coordinates.
 *
 * `time` is a candle record coordinate (seconds since `CANDLE_RECORD_EPOCH`,
 * in 10 s steps); `price` is the instrument's price at that coordinate.
 */
export interface DrawingAnchor {
  time: number;
  price: number;
}

export interface Drawing {
  id: string;
  /** Participant this drawing belongs to. Never shared between participants. */
  participantId: string;
  gameId: string;
  symbol: string;
  tool: DrawingTool;
  anchors: DrawingAnchor[];
  style: DrawingStyle;
  visible: boolean;
  /** A locked drawing can be selected but not moved or reshaped. */
  locked: boolean;
  /** Epoch milliseconds. */
  createdAt: number;
  updatedAt: number;
}

/** Bumped whenever the persisted shape changes incompatibly. */
export const DRAWING_SCHEMA_VERSION = 1;

export const DEFAULT_DRAWING_STYLE: DrawingStyle = {
  color: "#38BDF8",
  width: 1,
  lineStyle: "solid",
};

/** Per-tool default colours so a chart with mixed drawings stays readable. */
export const TOOL_DEFAULT_COLOR: Partial<Record<DrawingTool, string>> = {
  horizontalLine: "#F59E0B",
  verticalLine: "#A78BFA",
  infoLine: "#22D3EE",
  pitchfork: "#38BDF8",
  schiffPitchfork: "#34D399",
  modifiedSchiffPitchfork: "#F472B6",
  insidePitchfork: "#FBBF24",
  fibRetracement: "#38BDF8",
};

export function defaultStyleFor(tool: DrawingTool): DrawingStyle {
  return { ...DEFAULT_DRAWING_STYLE, color: TOOL_DEFAULT_COLOR[tool] ?? DEFAULT_DRAWING_STYLE.color };
}

/** The maximum a participant may keep per instrument. Guards payload size. */
export const MAX_DRAWINGS_PER_INSTRUMENT = 300;

/** Hard validation used by the persistence layer before anything is stored. */
export function isValidStyle(style: DrawingStyle): boolean {
  return (
    typeof style.color === "string" &&
    /^#[0-9a-fA-F]{6}$/.test(style.color) &&
    Number.isFinite(style.width) &&
    style.width >= 1 &&
    style.width <= 4 &&
    (style.lineStyle === "solid" || style.lineStyle === "dashed" || style.lineStyle === "dotted")
  );
}

export function isValidAnchor(anchor: DrawingAnchor): boolean {
  return Number.isFinite(anchor.time) && Number.isFinite(anchor.price);
}

/** A complete drawing has exactly the anchors its tool needs, all finite. */
export function isComplete(drawing: Drawing): boolean {
  return (
    drawing.anchors.length === TOOL_ANCHOR_COUNT[drawing.tool] &&
    drawing.anchors.every(isValidAnchor)
  );
}
