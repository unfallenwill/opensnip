import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // CLI tests spawn the built dist/cli.js; give them a longer timeout.
    testTimeout: 30_000,
  },
});
