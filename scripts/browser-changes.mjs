#!/usr/bin/env node
/**
 * Browser check for "what changed since the previous version" (BL-168), in WebKit with a desktop and an iPhone 13
 * viewport: a made-up project whose v02 trims a stretch and adds a graphic over v01, and two live rounds of the trial
 * (`--live-trial`). Not part of `npm test`: it needs Playwright and ffmpeg.
 *
 *   npm run build
 *   (mkdir -p /tmp/fb-pw && cd /tmp/fb-pw && npm init -y >/dev/null && npm i playwright && npx playwright install webkit)
 *   PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-changes.mjs
 *
 * Checks: the Changes lane marks the trimmed join and the new graphic, nothing else; "Next change" jumps to each one and
 * wraps around; the phone shows the marks on the mini-map and the same button; v01 (no previous) shows nothing; the
 * trial's player shows its band and jumps. Screenshots: $TMPDIR/frameback-changes-*.png. Exits 0 on PASS, 1 on FAIL.
 */
import { spawn, execFile } from "node:child_process";
import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  console.error("Set PLAYWRIGHT_DIR to a folder where `playwright` is installed (see the header of this script).");
  process.exit(1);
}
const { webkit, devices } = createRequire(path.join(path.resolve(pwDir), "package.json"))("playwright");
const ffmpeg = process.env.FFMPEG || "ffmpeg";

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${detail ? ` -- ${detail}` : ""}`);
  if (!ok) failed++;
}
const shot = (n) => path.join(os.tmpdir(), `frameback-changes-${n}.png`);

const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-changes-"));
const PROJECT = "2026-12-01_demo_talk";
const proj = path.join(tmp, PROJECT);

/** A version of the long video: cuts are [source start, source end], back to back, plus overlay items. */
async function version(rel, cuts, overlays) {
  const file = path.join(proj, rel);
  await mkdir(path.dirname(file), { recursive: true });
  let at = 0;
  const items = cuts.map(([s, e], i) => ({ id: `range:${i}`, type: "range", start: at, end: (at += e - s), source: { name: "cam", start: s, end: e } }));
  await run(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=320x180:rate=10:duration=${at}`, "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-g", "10", file]);
  await writeFile(file.replace(/\.mp4$/, ".timeline.json"), JSON.stringify({
    schemaVersion: 1, duration: at,
    tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items }, { id: "overlays", label: "Graphics", kind: "segments", items: overlays }],
  }));
  return rel;
}
// v02 drops 25–30 of the second cut (a join at 15 s) and adds a logo at 4–6 s; the title is carried along unchanged
const V1 = await version("entregas/yt/anteriores/demo_talk_yt_v01.mp4", [[0, 10], [20, 30], [40, 60]], [{ id: "title", type: "overlay", start: 1, end: 3, label: "Title" }]);
const V2 = await version("entregas/yt/demo_talk_yt_v02.mp4", [[0, 10], [20, 25], [40, 60]], [
  { id: "title", type: "overlay", start: 1, end: 3, label: "Title" },
  { id: "logo", type: "overlay", start: 4, end: 6, label: "Logo" },
]);
await writeFile(path.join(proj, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo talk", pieces: [{ id: "yt", label: "Full talk" }] }));

// two live rounds of the trial: v2 starts its second camera stretch 2 s later; media hardlinked from v1
const trial = path.join(tmp, "trial");
await mkdir(path.join(trial, "v1"), { recursive: true });
await mkdir(path.join(trial, "v2"), { recursive: true });
await run(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=10:d=40", "-c:v", "libx264", "-g", "10", "-pix_fmt", "yuv420p", path.join(trial, "v1", "cam.mp4")]);
await link(path.join(trial, "v1", "cam.mp4"), path.join(trial, "v2", "cam.mp4"));
const roundOf = (second) => ({
  version: 1, duration: 20, fps: 10, size: [320, 180], sources: { a: { path: "cam.mp4" } },
  layers: [
    { kind: "video", source: "a", start: 0, end: 10, srcStart: 0, box: [0, 0, 320, 180] },
    { kind: "video", source: "a", start: 10, end: 20, srcStart: second, box: [0, 0, 320, 180] },
  ],
});
await writeFile(path.join(trial, "v1", "manifest.json"), JSON.stringify(roundOf(15)));
await writeFile(path.join(trial, "v2", "manifest.json"), JSON.stringify(roundOf(17)));

const port = await new Promise((resolve, reject) => {
  const s = net.createServer().once("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
});
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [path.join(root, "dist/cli/index.js"), "serve", "--root", tmp, "--port", String(port), "--no-open", "--live-trial"], {
  stdio: process.env.FRAMEBACK_DEBUG ? "inherit" : "ignore", env: { ...process.env, FRAMEBACK_HOME: path.join(tmp, "home") },
});
const browser = await webkit.launch();

const ridOf = async (file) => {
  const res = await fetch(`${base}/api/project/open-review`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: PROJECT, file }) });
  if (!res.ok) throw new Error(`open ${file}: ${res.status}`);
  return (await res.json()).rid;
};
const playhead = (page) => page.evaluate(() => document.querySelector("video").currentTime);
const waitPlayhead = (page, t) => page.waitForFunction((want) => Math.abs((document.querySelector("video")?.currentTime ?? -99) - want) <= 0.3, t, { timeout: 15000 }).then(() => true, () => false);

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not yet */ }
    if (i > 100) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
  await ridOf(V1);
  const rid = await ridOf(V2);
  const url = `${base}/p/${PROJECT}/review/yt?r=${rid}`;
  const changes = await (await fetch(`${base}/api/reviews/${rid}/changes`)).json();
  const starts = changes.spans.map((s) => s.start);
  check("two changes: the new logo at 4 s and the trimmed join at 15 s", JSON.stringify(starts) === "[4,14.5]", JSON.stringify(changes.spans));

  {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    page.on("pageerror", (e) => check("desktop: no page errors", false, e.message));
    await page.goto(url);
    await page.locator(".lane-changes .chg").first().waitFor({ timeout: 20000 });
    check("desktop: one block per change in the Changes lane", (await page.locator(".lane-changes .chg").count()) === 2);
    const next = page.locator("[data-next-change]");
    check("desktop: Next change says how many", /Next change\s*2/.test(await next.innerText()), await next.innerText());
    await next.click();
    check("desktop: Next change jumps to the first one", await waitPlayhead(page, 4), String(await playhead(page)));
    await next.click();
    check("desktop: again, to the second", await waitPlayhead(page, 14.5), String(await playhead(page)));
    await next.click();
    check("desktop: past the last, back to the first", await waitPlayhead(page, 4), String(await playhead(page)));
    await page.locator(".lane-changes .chg").nth(1).click();
    check("desktop: a block seeks to its change", await waitPlayhead(page, 14.5), String(await playhead(page)));
    await page.screenshot({ path: shot("desktop") });
    await page.goto(`${base}/p/${PROJECT}/review/yt?r=${await ridOf(V1)}`);
    await page.locator(".timeline").waitFor({ timeout: 15000 });
    await page.waitForLoadState("networkidle").catch(() => {});
    check("desktop: v01 (no previous version) shows nothing", (await page.locator("[data-changes], [data-next-change]").count()) === 0);
    await page.context().close();
  }

  {
    const page = await (await browser.newContext({ ...devices["iPhone 13"] })).newPage();
    page.on("pageerror", (e) => check("phone: no page errors", false, e.message));
    await page.goto(url);
    await page.locator("[data-change-mark]").first().waitFor({ state: "attached", timeout: 20000 });
    check("phone: a mark per change on the mini-map (strip folded)", (await page.locator("[data-change-mark]").count()) === 2);
    const next = page.locator("[data-next-change]");
    await next.tap();
    check("phone: Next change jumps to the first one", await waitPlayhead(page, 4), String(await playhead(page)));
    await next.tap();
    check("phone: again, to the second", await waitPlayhead(page, 14.5), String(await playhead(page)));
    const box = await next.boundingBox();
    check("phone: the button is a comfortable target", box && box.height >= 30, JSON.stringify(box));
    await page.screenshot({ path: shot("phone") });
    await page.context().close();
  }

  for (const [name, ctx] of [["desktop", { viewport: { width: 1280, height: 800 } }], ["phone", devices["iPhone 13"]]]) {
    const page = await (await browser.newContext(ctx)).newPage();
    page.on("pageerror", (e) => check(`live ${name}: no page errors`, false, e.message));
    await page.goto(`${base}/live?dir=trial/v2`);
    await page.locator("#band i").first().waitFor({ state: "attached", timeout: 20000 });
    check(`live ${name}: the band marks the moved camera stretch`, (await page.locator("#band i").count()) >= 1);
    await page.locator("#n").click();
    const at = await page.evaluate(() => document.querySelector("video").currentTime);
    check(`live ${name}: Next change jumps to it`, Math.abs(at - 9.5) <= 0.3, String(at));
    await page.screenshot({ path: shot(`live-${name}`) });
    await page.goto(`${base}/live?dir=trial/v1`);
    await page.waitForFunction(() => window.__live?.fp, null, { timeout: 15000 });
    await page.waitForTimeout(500);
    check(`live ${name}: the first round shows no band`, !(await page.locator("#c").isVisible()));
    await page.context().close();
  }
} catch (e) {
  check("run", false, e.stack || String(e));
} finally {
  await browser.close();
  server.kill();
  await rm(tmp, { recursive: true, force: true });
}
console.log(failed ? `FAIL (${failed})` : "PASS");
process.exit(failed ? 1 : 0);
