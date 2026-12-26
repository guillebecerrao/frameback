#!/usr/bin/env node
/**
 * Browser check for a round version in the normal review page (BL-169 C1): a made-up `.round` folder (`--live-trial`)
 * opened as a version, played in Chromium (MSE with fragmented MP4) and WebKit (native HLS). Not part of `npm test`:
 * it needs Playwright (chromium + webkit) and ffmpeg.
 *
 *   npm run build
 *   PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-round.mjs
 *
 * Checks, per browser: the review opens with its Cuts lane, the video plays and its time advances, a seek far ahead
 * lands there and keeps playing, no page errors. Exits 0 on PASS, 1 on FAIL.
 */
import { spawn, execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pwDir = process.env.PLAYWRIGHT_DIR;
if (!pwDir) {
  console.error("Set PLAYWRIGHT_DIR to a folder where `playwright` is installed.");
  process.exit(1);
}
const { chromium, webkit } = createRequire(path.join(path.resolve(pwDir), "package.json"))("playwright");
const ffmpeg = process.env.FFMPEG || "ffmpeg";
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "  ok  " : " FAIL "} ${name}${detail ? ` -- ${detail}` : ""}`); if (!ok) failed++; };

const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-round-"));
const dir = path.join(tmp, "demo", "entregas", "yt", "demo_talk_yt_v01.round");
await mkdir(dir, { recursive: true });
await run(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=60", "-c:v", "libx264", "-g", "30", "-pix_fmt", "yuv420p", path.join(dir, "cam.mp4")]);
await run(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=40", "-c:a", "aac", path.join(dir, "mix.m4a")]);
await writeFile(path.join(dir, "manifest.json"), JSON.stringify({
  version: 1, duration: 30, fps: 30, size: [320, 180], audio: { path: "mix.m4a" }, sources: { a: { path: "cam.mp4" } },
  layers: [
    { kind: "video", source: "a", start: 0, end: 12, srcStart: 0, box: [0, 0, 320, 180] },
    { kind: "video", source: "a", start: 12, end: 30, srcStart: 20, box: [0, 0, 320, 180] },
  ],
}));

const port = await new Promise((resolve, reject) => {
  const s = net.createServer().once("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
});
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [path.join(root, "dist/cli/index.js"), "serve", "--root", tmp, "--port", String(port), "--no-open", "--live-trial"], {
  stdio: process.env.FRAMEBACK_DEBUG ? "inherit" : "ignore", env: { ...process.env, FRAMEBACK_HOME: path.join(tmp, "home") },
});
const now = (page) => page.evaluate(() => document.querySelector("video")?.currentTime ?? -1);

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not yet */ }
    if (i > 100) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
  const opened = await fetch(`${base}/api/live/review?dir=${encodeURIComponent("demo/entregas/yt/demo_talk_yt_v01.round")}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  check("the round folder opens as a version", opened.ok, String(opened.status));
  const { rid } = await opened.json();
  for (const [name, type] of [["chromium", chromium], ["webkit", webkit]]) {
    const browser = await type.launch();
    try {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
      page.on("pageerror", (e) => check(`${name}: no page errors`, false, e.message));
      await page.goto(`${base}/?r=${rid}`);
      await page.locator(".timeline").waitFor({ timeout: 20000 });
      check(`${name}: the review page opens with its timeline`, (await page.locator(".timeline").innerText()).length > 0);
      await page.evaluate(() => { const v = document.querySelector("video"); v.muted = true; return v.play().catch(() => undefined); });
      const played = await page.waitForFunction(() => (document.querySelector("video")?.currentTime ?? 0) > 1.5, null, { timeout: 30000 }).then(() => true, () => false);
      check(`${name}: plays from the start`, played, String(await now(page)));
      const t0 = Date.now();
      await page.evaluate(() => { document.querySelector("video").currentTime = 21; });
      const landed = await page.waitForFunction(() => { const v = document.querySelector("video"); return v && v.currentTime > 21.3 && !v.seeking; }, null, { timeout: 30000 }).then(() => true, () => false);
      check(`${name}: a seek to 21 s lands and keeps playing`, landed, `${String(await now(page))} after ${Date.now() - t0} ms`);
      await page.screenshot({ path: path.join(os.tmpdir(), `frameback-round-${name}.png`) });
    } finally {
      await browser.close();
    }
  }
} catch (e) {
  check("run", false, e.message);
} finally {
  server.kill();
  await rm(tmp, { recursive: true, force: true });
}
console.log(failed ? `FAIL (${failed})` : "PASS");
process.exit(failed ? 1 : 0);
