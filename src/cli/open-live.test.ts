/** BL-169: the session that edits opens its own live version on the running server, and follows it. */
import { execFile, execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findBinary } from "../core/probe.js";
import { resolveReviewDir } from "../core/store.js";
import { startServer, type RunningServer } from "../server/index.js";
import { openCommand } from "./open.js";
import { watchReview } from "./watch.js";

const ffmpeg = await findBinary("ffmpeg");
const STEM = "topic_talk_yt_16x9_v01";

describe.skipIf(!ffmpeg || process.platform === "win32")("frameback open on a live version", () => {
  let tmp: string;
  let root: string;
  let folder: string;
  const servers: RunningServer[] = [];
  const start = async (opts: Record<string, unknown>) => {
    const s = await startServer({ port: 0, serveWeb: false, ...opts });
    servers.push(s);
    return s;
  };
  async function open(port: number, extra: Record<string, unknown> = {}, target = folder) {
    const said: string[] = [];
    const log = console.log;
    console.log = (...a) => void said.push(a.join(" "));
    try {
      await openCommand(target, { port, open: false, carry: true, ...extra });
    } finally {
      console.log = log;
    }
    return said.join("\n");
  }

  beforeAll(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-open-live-")));
    root = path.join(tmp, "root");
    folder = path.join(root, "proj", `${STEM}.round`);
    await fs.mkdir(folder, { recursive: true });
    await fs.mkdir(path.join(tmp, "elsewhere"), { recursive: true });
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(folder, "cam.mp4")]);
    await fs.writeFile(path.join(folder, "manifest.json"), JSON.stringify({ version: 1, duration: 4, fps: 10, size: [160, 90], sources: { a: { path: "cam.mp4" } }, layers: [{ kind: "video", source: "a", start: 0, end: 4, srcStart: 0, box: [0, 0, 160, 90] }] }));
  }, 60_000);
  afterAll(async () => {
    for (const s of servers) await s.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("attaches to the server that covers it, and the review is found by the folder's path", async () => {
    const s = await start({ root, liveTrial: true });
    const said = await open(s.port);
    expect(said).toMatch(new RegExp(`http://127\\.0\\.0\\.1:${s.port}/\\?r=${STEM}`));
    const review = path.join(root, "proj", "review", STEM);
    expect(said).toContain(review);
    expect(await resolveReviewDir(folder)).toBe(review);
    expect(await resolveReviewDir(`${folder}/`)).toBe(review);
    // a second time: the same review
    expect(await open(s.port)).toContain(`?r=${STEM}`);
    // watch on the folder sees what the owner does
    const made = await fetch(`${s.url}/api/reviews/${STEM}/comments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ comment: { body: "here", anchor: { time: { start: 1 } }, category: "cut" } }) });
    expect(made.status).toBeLessThan(300);
    const lines: string[] = [];
    await watchReview({ target: folder, since: 0, format: "json", exitOn: "comment.created", signal: AbortSignal.timeout(10_000), write: async (l) => void lines.push(l), log: () => undefined });
    expect(lines.join("\n")).toContain("comment.created");
    // flags that would be ignored are refused
    await expect(open(s.port, { carry: false })).rejects.toThrow(/--no-carry cannot be used/);
  }, 60_000);

  it("says what is missing and starts nothing", async () => {
    const off = await start({ root });
    await expect(open(off.port)).rejects.toThrow(/does not play live versions.*--live-trial/);
    const other = await start({ root: path.join(tmp, "elsewhere"), liveTrial: true });
    await expect(open(other.port)).rejects.toThrow(/no running Frameback server .* covers this live version/);
    await other.close();
    await expect(open(other.port)).rejects.toThrow(/no running Frameback server/);
    await expect(fetch(`http://127.0.0.1:${other.port}/api/health`)).rejects.toThrow();
    await expect(open(off.port, {}, path.join(root, "proj", "nothing_v02.round"))).rejects.toThrow(/live version not found/);
  }, 60_000);

  it("keeps the guards of the live route", async () => {
    const s = await start({ root, liveTrial: true });
    const bad = path.join(root, "proj", "topic_talk_yt_16x9_v02.round");
    await fs.mkdir(bad, { recursive: true });
    await fs.writeFile(path.join(bad, "manifest.json"), "{}");
    await expect(open(s.port, {}, bad)).rejects.toThrow(/invalid manifest/);
    const linked = path.join(root, "proj", "topic_talk_yt_16x9_v03.round");
    await fs.cp(folder, path.join(tmp, "elsewhere", "out.round"), { recursive: true });
    await fs.symlink(path.join(tmp, "elsewhere", "out.round"), linked);
    await expect(open(s.port, {}, linked)).rejects.toThrow(/no running Frameback server/);
  }, 60_000);
});
