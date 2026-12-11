/**
 * The tool catalogue: what the panel shows, in what order, with which icon.
 *
 * Kept out of the components so the panel, the compact picker and the tooltip copy
 * all read from one source. A tool that exists in `DRAWING_TOOLS` but is missing here
 * would be unreachable from the UI, so a test asserts the two lists agree.
 */

import { DRAWING_TOOLS, type DrawingTool } from "./types";

export type ToolCategory = "lines" | "channels" | "pitchfork";

export interface ToolDefinition {
  tool: DrawingTool;
  label: string;
  shortLabel: string;
  category: ToolCategory;
  anchors: 1 | 2 | 3;
  /** One line describing the geometry, shown under the name in the panel. */
  description: string;
  /** Search terms: synonyms a participant might type. */
  keywords: string[];
}

export const TOOL_CATALOG: ToolDefinition[] = [
  {
    tool: "trendline",
    label: "Trend Line",
    shortLabel: "Trend",
    category: "lines",
    anchors: 2,
    description: "Segment between two pivots; stops at both anchors.",
    keywords: ["trend", "line", "segment", "support", "resistance"],
  },
  {
    tool: "ray",
    label: "Ray",
    shortLabel: "Ray",
    category: "lines",
    anchors: 2,
    description: "Starts at the first pivot and runs forward indefinitely.",
    keywords: ["ray", "forward", "projection", "half line"],
  },
  {
    tool: "infoLine",
    label: "Info Line",
    shortLabel: "Info",
    category: "lines",
    anchors: 2,
    description: "Measures price change, percentage, candle distance and direction.",
    keywords: ["info", "measure", "percent", "delta", "statistics", "distance"],
  },
  {
    tool: "extendedLine",
    label: "Extended Line",
    shortLabel: "Extend",
    category: "lines",
    anchors: 2,
    description: "Runs in both directions through its two pivots.",
    keywords: ["extended", "infinite", "line", "both ways"],
  },
  {
    tool: "horizontalLine",
    label: "Horizontal Line",
    shortLabel: "Horiz",
    category: "lines",
    anchors: 1,
    description: "A single price level across the whole chart.",
    keywords: ["horizontal", "level", "price", "support", "resistance"],
  },
  {
    tool: "verticalLine",
    label: "Vertical Line",
    shortLabel: "Vert",
    category: "lines",
    anchors: 1,
    description: "Marks one candle record across the full height.",
    keywords: ["vertical", "time", "marker", "cue", "record"],
  },
  {
    tool: "pitchfork",
    label: "Pitchfork",
    shortLabel: "Pitchfork",
    category: "pitchfork",
    anchors: 3,
    description: "Andrews' original: median from P1 through the P2–P3 midpoint.",
    keywords: ["pitchfork", "andrews", "median", "fork", "original"],
  },
  {
    tool: "schiffPitchfork",
    label: "Schiff Pitchfork",
    shortLabel: "Schiff",
    category: "pitchfork",
    anchors: 3,
    description: "Handle moved halfway towards P2 in price; time unchanged.",
    keywords: ["schiff", "pitchfork", "fork", "half"],
  },
  {
    tool: "modifiedSchiffPitchfork",
    label: "Modified Schiff",
    shortLabel: "Mod Schiff",
    category: "pitchfork",
    anchors: 3,
    description: "Handle moved to the midpoint of P1–P2 in price and time.",
    keywords: ["modified", "schiff", "pitchfork", "fork", "midpoint"],
  },
  {
    tool: "insidePitchfork",
    label: "Inside Pitchfork",
    shortLabel: "Inside",
    category: "pitchfork",
    anchors: 3,
    description: "Median from the P1–P2 midpoint through P3; tines through P2 and P1.",
    keywords: ["inside", "pitchfork", "fork", "p3", "modified"],
  },
];

export const CATEGORY_LABELS: Record<ToolCategory, string> = {
  lines: "LINES",
  channels: "CHANNELS",
  pitchfork: "PITCHFORKS",
};

/** Categories in display order, with the tools that belong to them. */
export function toolsByCategory(): Array<{ category: ToolCategory; label: string; tools: ToolDefinition[] }> {
  const order: ToolCategory[] = ["lines", "pitchfork"];
  return order.map((category) => ({
    category,
    label: CATEGORY_LABELS[category],
    tools: TOOL_CATALOG.filter((t) => t.category === category),
  }));
}

export function definitionFor(tool: DrawingTool): ToolDefinition | undefined {
  return TOOL_CATALOG.find((t) => t.tool === tool);
}

/**
 * Search across name, description and keywords.
 *
 * Case-insensitive substring matching, which is what a participant typing "schiff"
 * or "level" expects; fuzzy matching would surface the wrong tool more often than it
 * helps for a list this short.
 */
export function searchTools(query: string): ToolDefinition[] {
  const q = query.trim().toLowerCase();
  if (!q) return TOOL_CATALOG;
  return TOOL_CATALOG.filter((definition) =>
    [definition.label, definition.shortLabel, definition.description, ...definition.keywords]
      .join(" ")
      .toLowerCase()
      .includes(q),
  );
}

/** Every tool must be described, and every description must be a real tool. */
export function catalogMatchesModel(): boolean {
  const fromCatalog = TOOL_CATALOG.map((t) => t.tool).sort();
  const fromModel = [...DRAWING_TOOLS].sort();
  return fromCatalog.length === fromModel.length && fromCatalog.every((t, i) => t === fromModel[i]);
}
