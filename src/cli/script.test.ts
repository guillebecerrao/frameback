import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as S from "../core/store.js";
import { exportReview } from "../core/export.js";
import { formatCommentRow, formatEventText } from "./format.js";
import { checkScriptFile, printFrozenScript } from "./script.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const entry = path.join(root, "src", "cli", "index.ts");
const fixtures = path.join(root, "src", "core", "__fixtures__", "script");
const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", entry, ...args], { cwd: root, encoding: "utf8", timeout: 30_000 });

let tmp: string;
let dir: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-script-"));
  const video = path.join(tmp, "final_v1.mp4");
  await fs.writeFile(video, "x");
  dir = (await S.openReview(video)).dir;
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

const target = { kind: "text" as const, id: "s-hook", field: "text" as const, quote: "costs you a day", scriptVersion: 2 };

describe("script targets in the agent surface", () => {
  it("shows the target in watch --text, list and show, with and without time", async () => {
    const untimed = await S.createComment(dir, { anchor: { target: { kind: "decision", id: "d-001", scriptVersion: 2 } }, category: "other", body: "Revisit" });
    const timed = await S.createComment(dir, { anchor: { time: { start: 3 }, target }, category: "cut", body: "Tighten" });
    const events = await S.readEvents(dir, 0);
    const created = events.filter((e) => e.type === "comment.created");
    expect(formatEventText(created[0], dir)).toContain("decision d-001");
    expect(formatEventText(created[0], dir)).not.toContain("--:--");
    expect(formatEventText(created[1], dir)).toContain('00:03.00 §s-hook "costs you a day"');
    expect(formatCommentRow(untimed, dir)).toContain("decision d-001");
    expect(formatCommentRow(timed, dir)).toContain('00:03.00');
    expect(formatCommentRow(timed, dir)).toContain('§s-hook "costs you a day"');

    const md = await exportReview(dir, "md");
    expect(md).toContain("- Script: decision d-001");
    expect(md).toContain("- Script: text s-hook · v2");
    const json = JSON.parse(await exportReview(dir, "json"));
    expect(json.comments.map((c: any) => c.anchor.target.id).sort()).toEqual(["d-001", "s-hook"]);
  });
});

describe("frameback script", () => {
  it("--check accepts valid fixtures and rejects invalid ones with readable errors", async () => {
    for (const f of ["prewritten", "inferred", "multi-range", "omitted", "overlap", "stale", "xss"]) {
      const r = await checkScriptFile(path.join(fixtures, `${f}.script.json`));
      expect(r.ok, `${f}: ${r.text}`).toBe(true);
    }
    const bad = await checkScriptFile(path.join(fixtures, "invalid.script.json"));
    expect(bad.ok).toBe(false);
    expect(bad.text).toContain("INVALID");
    expect((await checkScriptFile(path.join(tmp, "missing.json"))).ok).toBe(false);
  });

  it("exits non-zero for an invalid sidecar and 0 for a valid one", () => {
    const ok = run("script", "--check", path.join(fixtures, "prewritten.script.json"));
    expect(ok.status).toBe(0);
    const bad = run("script", "--check", path.join(fixtures, "invalid.script.json"));
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toMatch(/error: /);
  });

  it("prints the frozen script of a review (text and JSON) and fails clearly without one", async () => {
    await expect(printFrozenScript(dir, false)).rejects.toThrow(/no script is frozen/);
    await fs.copyFile(path.join(fixtures, "prewritten.script.json"), path.join(dir, "script.json"));
    const text = await printFrozenScript(dir, false);
    expect(text).toContain("§s-hook");
    expect(text).toContain("## Decisions");
    const json = JSON.parse(await printFrozenScript(dir, true));
    expect(json.script.scriptId).toBe("demo-video");
    const cli = run("script", dir, "--json");
    expect(cli.status).toBe(0);
    expect(JSON.parse(cli.stdout).script.version).toBe(2);
  });
});
