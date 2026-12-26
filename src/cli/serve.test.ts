import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveRoot } from "./serve.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "fb-serve-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("resolveRoot", () => {
  it("takes --root, then FRAMEBACK_ROOT", async () => {
    const real = await resolveRoot(tmp, {});
    expect(real).toBe(await resolveRoot(undefined, { FRAMEBACK_ROOT: tmp }));
    expect(await resolveRoot("/nonexistent-ignored", { FRAMEBACK_ROOT: tmp }).catch((e) => e.message)).toMatch(/not a directory/);
  });

  it("fails clearly without a root, with a missing path or with a file", async () => {
    await expect(resolveRoot(undefined, {})).rejects.toThrow(/--root/);
    await expect(resolveRoot(path.join(tmp, "nope"), {})).rejects.toThrow(/not a directory/);
    writeFileSync(path.join(tmp, "f.txt"), "x");
    await expect(resolveRoot(path.join(tmp, "f.txt"), {})).rejects.toThrow(/not a directory/);
  });
});
