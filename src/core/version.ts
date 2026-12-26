/**
 * The package version, read from frameback's own package.json at runtime (BL-115).
 *
 * Why runtime and not a build-time constant: the same module runs bundled (dist/cli/index.js, installed from npm)
 * and unbundled (src/core/version.ts under tsx/vitest). Walking up from this module's location until the first
 * package.json named "frameback" works in both layouts, with a single code path and no build step to forget.
 * npm always ships package.json, so the bundled CLI finds it next to dist/.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function readPackageVersion(from: string = path.dirname(fileURLToPath(import.meta.url))): string {
  for (let dir = from; ; dir = path.dirname(dir)) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
      if (pkg.name === "frameback" && typeof pkg.version === "string") return pkg.version;
    } catch {
      // no (readable) package.json here: keep walking up
    }
    if (path.dirname(dir) === dir) return "0.0.0-unknown";
  }
}

export const VERSION = readPackageVersion();
