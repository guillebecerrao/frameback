#!/usr/bin/env node
/**
 * Measurements of the live round trial (BL-167) in headless WebKit, desktop and iPhone 13 profiles. Not part of
 * `npm test`: it needs Playwright and ffmpeg.
 *
 *   npm run build
 *   (mkdir -p /tmp/fb-pw && cd /tmp/fb-pw && npm init -y >/dev/null && npm i playwright && npx playwright install webkit)
 *   PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-live.mjs
 *
 * Default: a synthetic 180 s chapter in a temp folder (3 sources 960×540 in a 1440×810 frame, a clip with alpha, a PNG,
 * a mixed audio track). To measure a real round folder instead (read only; nothing is written into it):
 *   LIVE_ROOT=<projects root> LIVE_DIR=<folder> [LIVE_DIR2=<folder of the next round>] [LIVE_AT=<s, where the round changed>]
 * LOAD=1 adds a heavy software encode during the run (another render). Each profile starts its own server with an empty
 * cache (a temp FRAMEBACK_HOME), so its seeks are cold.
 *
 * Prints, per profile: first frame from open, dropped/total frames over 20 s of play, stalls, first frame after each
 * seek to a part never composed, and the round: time until the new round shows at the changed moment.
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist/cli/index.js");
const pwDir = process.env.PLAYWRIGHT_DIR;
if (!pwDir) {
  console.error("Set PLAYWRIGHT_DIR to a folder where `playwright` is installed (see the header of this script).");
  process.exit(1);
}
const { webkit, devices } = createRequire(path.join(path.resolve(pwDir), "package.json"))("playwright");
const ffmpeg = process.env.FFMPEG || "ffmpeg";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const tmp = await mkdtemp(path.join(os.tmpdir(), "fb-live-measure-"));
const ff = (...a) => execFileSync(ffmpeg, ["-v", "error", "-y", ...a]);

async function synthetic() {
  const dir = path.join(tmp, "root", "chapter");
  await mkdir(dir, { recursive: true });
  const src = (name, lavfi) => ff("-f", "lavfi", "-i", lavfi, "-c:v", "libx264", "-preset", "veryfast", "-b:v", "1500k", "-g", "30", "-pix_fmt", "yuv420p", path.join(dir, name));
  src("a.mp4", "testsrc2=s=960x540:r=30:d=240");
  src("b.mp4", "smptebars=s=960x540:r=30:d=240");
  src("c.mp4", "testsrc=s=960x540:r=30:d=240");
  ff("-f", "lavfi", "-i", "color=c=red@0.5:s=400x120:r=30:d=6,format=yuva444p10le", "-c:v", "prores_ks", "-profile:v", "4444", path.join(dir, "lower.mov"));
  ff("-f", "lavfi", "-i", "color=c=black@0:s=1440x810,format=rgba,drawbox=x=0:y=0:w=1440:h=810:color=white:t=20", "-frames:v", "1", path.join(dir, "frame.png"));
  ff("-f", "lavfi", "-i", "sine=f=330:d=180", "-c:a", "aac", path.join(dir, "mix.m4a"));
  const manifest = (cut, lower) => {
    const layers = [];
    // a layout change every 10 s: one camera full, then three boxes
    for (let t = 0; t < 180; t += 20) {
      const c = t === 40 ? cut : t + 10;
      layers.push({ kind: "video", source: "a", start: t, end: c, srcStart: t * 1.2, box: [20, 20, 1400, 770], z: 1 });
      layers.push({ kind: "video", source: "a", start: c, end: t + 20, srcStart: c * 1.2, box: [20, 20, 700, 394], crop: [120, 0, 720, 540], z: 1 });
      layers.push({ kind: "video", source: "b", start: c, end: t + 20, srcStart: c * 1.2, box: [720, 20, 700, 394], z: 1 });
      layers.push({ kind: "video", source: "c", start: c, end: t + 20, srcStart: c * 1.2, box: [370, 414, 700, 376], z: 1 });
    }
    layers.push({ kind: "image", id: "frame", path: "frame.png", start: 0, end: 180, z: 5 });
    layers.push({ kind: "clip", id: "lower", path: "lower.mov", start: lower, end: lower + 6, box: [60, 650, 400, 120], z: 9 });
    return { version: 1, duration: 180, fps: 30, size: [1440, 810], speed: 1.2, audio: { path: "mix.m4a" }, sources: { a: { path: "a.mp4" }, b: { path: "b.mp4" }, c: { path: "c.mp4" } }, layers };
  };
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest(50, 44)));
  // the round: the cut at 50 s moves to 47 s and the lower third 2 s later
  return { root: path.join(tmp, "root"), dir: "chapter", at: 46, change: () => writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest(47, 46))) };
}

async function server(rootDir) {
  const home = await mkdtemp(path.join(tmp, "home-"));
  const port = await freePort();
  const p = spawn(process.execPath, [cli, "serve", "--root", rootDir, "--port", String(port), "--no-open", "--live-trial"], { env: { ...process.env, FRAMEBACK_HOME: home }, stdio: ["ignore", "pipe", "inherit"] });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)) return { url: `http://127.0.0.1:${port}`, stop: () => p.kill() };
    await sleep(100);
  }
  throw new Error("server did not start");
}

/** ms until the video presents a frame at `t` (after the seek, when `seek`), starting now; -1 after 20 s. */
const frameAt = (page, t, seek) => page.evaluate(async ([t, seek]) => {
  const v = document.getElementById("v");
  const t0 = performance.now();
  const seeked = seek ? new Promise((r) => v.addEventListener("seeked", r, { once: true })) : Promise.resolve();
  if (seek) v.currentTime = t;
  v.play().catch(() => {});
  await seeked;
  return Promise.race([
    new Promise((resolve) => v.requestVideoFrameCallback(() => resolve(Math.round(performance.now() - t0)))),
    new Promise((resolve) => setTimeout(() => resolve(-1), 20_000)),
  ]);
}, [t, seek]);
const quality = (page) => page.evaluate(() => {
  const v = document.getElementById("v");
  const q = v.getVideoPlaybackQuality();
  return { dropped: q.droppedVideoFrames, total: q.totalVideoFrames, stalls: window.__stalls ?? 0, t: v.currentTime };
});

const real = process.env.LIVE_ROOT;
const setup = real
  ? { root: path.resolve(real), dir: process.env.LIVE_DIR, dir2: process.env.LIVE_DIR2, at: Number(process.env.LIVE_AT ?? 24) }
  : await synthetic();
let load = null;
if (process.env.LOAD === "1") {
  load = spawn(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30:d=3600", "-c:v", "libx264", "-preset", "medium", "-f", "null", "-"], { stdio: "ignore" });
  await sleep(2000);
}
const results = [];
const original = !real ? await readFile(path.join(setup.root, setup.dir, "manifest.json"), "utf8") : null;
try {
  for (const [name, ctx] of [["desktop", { viewport: { width: 1280, height: 800 } }], ["iphone", devices["iPhone 13"]]]) {
    if (original) await writeFile(path.join(setup.root, setup.dir, "manifest.json"), original);
    const s = await server(setup.root);
    const browser = await webkit.launch();
    const page = await (await browser.newContext(ctx)).newPage();
    const r = { profile: name };
    try {
      const t0 = Date.now();
      await page.goto(`${s.url}/live?dir=${encodeURIComponent(setup.dir)}`);
      await page.evaluate(() => { const v = document.getElementById("v"); v.muted = true; });
      await page.waitForFunction(() => document.getElementById("v").src);
      const first = await frameAt(page, 0, false);
      r.openToFirstFrameMs = first < 0 ? -1 : Date.now() - t0;
      await page.evaluate(() => { window.__stalls = 0; document.getElementById("v").addEventListener("waiting", () => window.__stalls++); });
      const q0 = await quality(page);
      // presented frames and the largest jump of media time between two presented frames (a visible hitch)
      await page.evaluate(() => {
        const v = document.getElementById("v");
        window.__frames = { n: 0, maxGap: 0, last: null };
        const tick = (_now, meta) => {
          const f = window.__frames;
          if (f.last !== null) f.maxGap = Math.max(f.maxGap, meta.mediaTime - f.last);
          f.last = meta.mediaTime;
          f.n++;
          v.requestVideoFrameCallback(tick);
        };
        v.requestVideoFrameCallback(tick);
      });
      await sleep(20_000);
      const q1 = await quality(page);
      const fr = await page.evaluate(() => window.__frames);
      r.play20s = { dropped: q1.dropped - q0.dropped, decoded: q1.total - q0.total, presented: fr.n, maxGapMs: Math.round(fr.maxGap * 1000), stalls: q1.stalls, position: Number((q1.t - q0.t).toFixed(1)) };
      const dur = await page.evaluate(() => document.getElementById("v").duration);
      r.seeksMs = [];
      for (const f of [0.55, 0.8, 0.35, 0.95, 0.7]) {
        r.seeksMs.push(await frameAt(page, Math.floor(dur * f), true));
        await sleep(3000);
      }
      // the round
      if (!real) {
        await frameAt(page, setup.at - 4, true);
        const c0 = Date.now();
        await setup.change();
        await page.waitForFunction(() => window.__live.rounds > 1, null, { timeout: 30_000 });
        r.roundDetectedMs = Date.now() - c0;
        r.roundVisibleMs = Date.now() - c0 + (await frameAt(page, setup.at, true));
      } else if (setup.dir2) {
        const c0 = Date.now();
        await page.goto(`${s.url}/live?dir=${encodeURIComponent(setup.dir2)}`);
        await page.evaluate(() => { document.getElementById("v").muted = true; });
        await page.waitForFunction(() => document.getElementById("v").src);
        await page.waitForFunction(() => document.getElementById("v").readyState >= 1, null, { timeout: 20_000 });
        r.roundVisibleMs = Date.now() - c0 + (await frameAt(page, setup.at, true));
      }
    } finally {
      await browser.close();
      s.stop();
    }
    results.push(r);
    console.log(JSON.stringify(r));
  }
} finally {
  load?.kill();
  if (original) await writeFile(path.join(setup.root, setup.dir, "manifest.json"), original);
  await rm(tmp, { recursive: true, force: true });
}
const seeks = results.flatMap((r) => r.seeksMs);
const ok = seeks.every((ms) => ms >= 0 && ms <= 2000) && results.every((r) => r.roundVisibleMs === undefined || r.roundVisibleMs < 60_000);
console.log(ok ? "PASS" : "CHECK: a seek over 2 s or a round over 1 min");
process.exit(ok ? 0 : 1);
