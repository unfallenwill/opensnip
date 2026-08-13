import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    cli: "src/cli.ts",
    validate: "src/validate.ts",
  },
  format: "esm",
  platform: "node",
  target: "node24",
  dts: { entry: ["src/index.ts", "src/validate.ts"] },
  clean: true,
  sourcemap: true,
  // tsdown preserves the #!/usr/bin/env node shebang from src/cli.ts.
});
