import { defineConfig } from "vitest/config";
import path from "node:path";

/**
 * Two projects:
 *  * pure logic (order-entry state machine, shortcut table) runs in `node`;
 *  * anything that needs a DOM (the keyboard listener, focus rules) runs in
 *    `jsdom`, isolated so a missing DOM can never silently weaken the others.
 */
export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(__dirname, "src") },
  },
  test: {
    environment: "node",
    // Anything with `.dom.` in its name runs in jsdom (listeners, focus, portals,
    // rendered components); everything else stays in plain node.
    environmentMatchGlobs: [
      ["**/*.dom.test.ts", "jsdom"],
      ["**/*.dom.test.tsx", "jsdom"],
    ],
    include: ["src/__tests__/**/*.test.ts", "src/__tests__/**/*.test.tsx"],
  },
});
