import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
const here = path.dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  resolve: { alias: { "@core": path.resolve(here, "src/core") } },
  test: { include: ["src/**/*.test.ts", "web/src/**/*.test.ts"], environment: "node", testTimeout: 30_000, hookTimeout: 30_000, setupFiles: ["./vitest.setup.ts"] },
});
