/** BL-108: `watch` must survive deliver.py archiving the version it listens to (no ghost folders, cursor kept). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as S from "../core/store.js";
import { watchReview } from "./watch.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nc = (body: string, start = 1) => ({ anchor: { time: { start } }, category: "cut" as const, body });
const exists = (f: string) => fs.stat(f).then(() => true, () => false);

let tmp: string;
let video: string;
let dir: string;
beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-watch-")));
  await fs.mkdir(path.join(tmp, "entregas"), { recursive: true });
  video = path.join(tmp, "entregas", "reel_v01.mp4");
  await fs.writeFile(video, "x");
  dir = (await S.openReview(video)).dir;
  await S.createComment(dir, nc("a"));
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

/** what deliver.py does: the video and its review/<stem> go to entregas/anteriores/ */
async function archive() {
  const prev = path.join(tmp, "entregas", "anteriores");
  await fs.mkdir(path.join(prev, "review"), { recursive: true });
  await fs.rename(dir, path.join(prev, "review", "reel_v01"));
  await fs.rename(video, path.join(prev, "reel_v01.mp4"));
  return path.join(prev, "review", "reel_v01");
}

function run(extra: Partial<Parameters<typeof watchReview>[0]> = {}) {
  const lines: string[] = [];
  const logs: string[] = [];
  const ac = new AbortController();
  const done = watchReview({
    target: video, format: "json", heartbeatMs: 50, signal: ac.signal,
    write: async (l) => void lines.push(l), log: (m) => void logs.push(m), ...extra,
  });
  return { lines, logs, ac, done };
}
async function until(f: () => boolean) {
  for (let i = 0; i < 100 && !f(); i++) await sleep(50);
  expect(f()).toBe(true);
}

describe("watch when the review is archived (BL-108)", () => {
  it("never re-creates entregas/review/<stem> and follows the archived review with its cursor", async () => {
    const w = run();
    await until(() => w.lines.length >= 2);
    const newDir = await archive();
    await until(() => w.logs.some((l) => /moved \(archived\)/.test(l)));
    await sleep(400); // several heartbeats after the move
    expect(await exists(dir)).toBe(false);
    expect(await exists(path.join(tmp, "entregas", "review", "reel_v01"))).toBe(false);
    // new events written at the archived location still arrive
    const before = w.lines.length;
    await S.createComment(newDir, nc("b", 2));
    await until(() => w.lines.length > before);
    expect(JSON.parse(w.lines[w.lines.length - 1]).reviewDir).toBe(newDir);
    // the cursor travelled with the folder and is kept up to date there
    w.ac.abort();
    await w.done;
    const cur = JSON.parse(await fs.readFile(path.join(newDir, ".cursors", "watch.json"), "utf8"));
    expect(cur.seq).toBeGreaterThan(2);
    expect(cur.stoppedAt).toBeTruthy();
    expect(await exists(dir)).toBe(false);
  });

  it("ends with a clear error, creating nothing, when the review vanished and is not archived anywhere", async () => {
    const w = run({ missingGraceMs: 300 });
    await until(() => w.lines.length >= 1);
    await fs.rm(dir, { recursive: true });
    await expect(w.done).rejects.toThrow(/no longer exists and was not found archived/);
    expect(await exists(dir)).toBe(false);
  });
});
