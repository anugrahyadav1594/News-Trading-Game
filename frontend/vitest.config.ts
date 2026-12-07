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
    environmentMatchGlobs: [["**/*.dom.test.ts", "jsdom"]],
    include: ["src/__tests__/**/*.test.ts"],
  },
});
