import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION, readPackageVersion } from "./version.js";

const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");

describe("VERSION (BL-115)", () => {
  it("matches package.json", () => {
    expect(VERSION).toBe((JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string }).version);
  });

  it("walks up past foreign package.json files to frameback's own (bundled layout dist/cli)", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "fb-ver-"));
    try {
      writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "frameback", version: "9.8.7" }));
      mkdirSync(path.join(tmp, "dist", "cli"), { recursive: true });
      writeFileSync(path.join(tmp, "dist", "package.json"), JSON.stringify({ type: "module" }));
      expect(readPackageVersion(path.join(tmp, "dist", "cli"))).toBe("9.8.7");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
