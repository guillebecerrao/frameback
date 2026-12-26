#!/usr/bin/env node
/**
 * Browser check for the multicam lanes (BL-118), in WebKit with a desktop and an iPhone 13 viewport, at real scale:
 * a synthetic 104-minute, two-speaker conversation made with ffmpeg test sources (one speaker in three takes, one of them
 * a short take no cut uses; the other in two takes with a ~175 s gap; a screen share lane; 104 cuts; peaks at 20/s).
 * Not part of `npm test`: it needs Playwright and ffmpeg. Install Playwright in a throwaway folder:
 *
 *   npm run build
 *   (mkdir -p /tmp/fb-pw && cd /tmp/fb-pw && npm init -y >/dev/null && npm i playwright && npx playwright install webkit)
 *   PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-multicam.mjs
 *
 * Checks: lanes appear only with multicam data (the plain review keeps its single Audio lane); thumbnails load and gaps
 * show; waveforms are drawn; lanes fold and stay folded after a reload; long labels truncate on the phone; the bundle
 * stays small (no peaks arrays); frame rate while scrolling (desktop) and playing (phone); the reconnect gap is hatched;
 * a vertical reel whose cuts are type "cut" places its takes. Screenshots go to $TMPDIR/frameback-multicam-*.png.
 * Exits 0 on PASS, 1 on FAIL.
 */
import { spawn, execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile, copyFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist/cli/index.js");
const pwDir = process.env.PLAYWRIGHT_DIR;
if (!pwDir) {
  console.error("Set PLAYWRIGHT_DIR to a folder where `playwright` is installed (see the header of this script).");
  process.exit(1);
}
const { webkit, devices } = createRequire(path.join(path.resolve(pwDir), "package.json"))("playwright");
const ffmpeg = process.env.FFMPEG || "ffmpeg";

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${detail ? ` -- ${detail}` : ""}`);
  if (!ok) failed++;
}

/** A tiny test-pattern video with a tone (2 fps, a keyframe every 10 s): cheap to make even at 100 minutes. */
const makeVideo = (file, seconds, freq, size = "320x180") => run(ffmpeg, [
  "-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=2:duration=${seconds}`,
  "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=8000:duration=${seconds}`,
  "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-g", "20", "-c:a", "aac", "-b:a", "32k", "-shortest", file,
], { maxBuffer: 1 << 20 });

const DUR = 6240; // 104 min on the recording clock
const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-multicam-"));
const proj = path.join(tmp, "project");
await mkdir(path.join(proj, "raw"), { recursive: true });
console.log("making the synthetic project (ffmpeg)…");
const t0 = Date.now();
await Promise.all([
  makeVideo(path.join(proj, "talk_v1.mp4"), 6000, 330),
  makeVideo(path.join(proj, "raw", "host_take-1.mp4"), 4400, 440),
  makeVideo(path.join(proj, "raw", "host_take-2.mp4"), 65, 440),
  makeVideo(path.join(proj, "raw", "host_take-3.mp4"), 1700, 440),
  makeVideo(path.join(proj, "raw", "guest_take-1.mp4"), 2940, 660),
  makeVideo(path.join(proj, "raw", "guest_take-2.mp4"), 3100, 660),
  makeVideo(path.join(proj, "raw", "screen.mp4"), 410, 220),
  makeVideo(path.join(proj, "reel_v1.mp4"), 45, 330, "180x320"),
]);
console.log(`  made in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

// 104 cuts of ~57.7 s each on the recording clock (a 2.3 s jump between cuts)
const cuts = Array.from({ length: 104 }, (_, i) => {
  const len = 6000 / 104;
  const at = i * (DUR / 104);
  const src = at >= 4380 ? at + 130 : at; // the cuts skip clock 4380–4510, where the short host take sits
  return { id: `range:${i}`, type: "range", start: +(i * len).toFixed(3), end: +((i + 1) * len).toFixed(3), source: { name: "session", start: +src.toFixed(3), end: +(src + len).toFixed(3) } };
});
const peaks = (seed) => Array.from({ length: DUR * 20 }, (_, i) => +(Math.abs(Math.sin(i / (7 + seed))) * (Math.floor(i / 200) % 3 ? 0.9 : 0.15)).toFixed(3));
const sidecar = {
  schemaVersion: 1, duration: 6000,
  tracks: [
    { id: "cuts", label: "Cuts", kind: "segments", items: cuts },
    { id: "speaker-host", label: "Host", kind: "segments", items: [{ id: "h:0", type: "speaker", start: 0, end: 30, meta: { speaker: "host" } }] },
    { id: "speaker-guest", label: "Guest", kind: "segments", items: [{ id: "g:0", type: "speaker", start: 30, end: 60, meta: { speaker: "guest" } }] },
  ],
  multicam: {
    clock: "session",
    speakers: [
      { id: "host", label: "A Rather Long Full Name For The Host Of This Conversation, Second Surname", color: "blue", track: "speaker-host",
        video: [{ file: "raw/host_take-1.mp4", at: 0, duration: 4400 }, { file: "raw/host_take-2.mp4", at: 4401, duration: 65 }, { file: "raw/host_take-3.mp4", at: 4540, duration: 1700 }],
        audio: { at: 0, peaks: { rate: 20, data: peaks(1) } } },
      { id: "guest", label: "Guest Speaker", color: "orange", track: "speaker-guest",
        video: [{ file: "raw/guest_take-1.mp4", at: 0, duration: 2940 }, { file: "raw/guest_take-2.mp4", at: 3115, duration: 3100 }],
        audio: { at: 0, peaks: { rate: 20, data: peaks(2) } } },
      { id: "screen", label: "Screen share", kind: "screen", owner: "guest", video: [{ file: "raw/screen.mp4", at: 5008, duration: 410 }] },
    ],
  },
  muted: [{ speaker: "guest", start: 4, end: 9 }, { speaker: "guest", start: 3000, end: 3010 }], // BL-163
};
// BL-165: the project's brands (made-up ids); one persona matches no speaker
await writeFile(path.join(proj, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project",
  marcas: [{ id: "show-alpha", papel: "principal" }, { id: "host-one", papel: "apoyo", persona: "host" }, { id: "nobody-x", papel: "apoyo", persona: "cohost" }] }));
const sidecarJson = JSON.stringify(sidecar);
await writeFile(path.join(proj, "talk_v1.timeline.json"), sidecarJson);
console.log(`  sidecar ${(sidecarJson.length / 1e6).toFixed(2)} MB`);
await copyFile(path.join(proj, "talk_v1.mp4"), path.join(proj, "plain_v1.mp4"));
// a vertical reel cut from the same session: its cuts are type "cut" (not "range") and carry `source` on the clock
const reelCuts = [[0, 15, 815.1], [15, 30, 3200], [30, 45, 4600]].map(([start, end, src], i) =>
  ({ id: `cut-${i}`, type: "cut", start, end, label: `Moment ${i + 1}`, source: { name: "session", start: src, end: src + (end - start) } }));
await writeFile(path.join(proj, "reel_v1.timeline.json"), JSON.stringify({
  schemaVersion: 1, duration: 45, tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items: reelCuts }],
  multicam: { clock: "session", speakers: sidecar.multicam.speakers.slice(0, 2).map((s) => ({ ...s, audio: undefined })) },
}));
await writeFile(path.join(proj, "plain_v1.timeline.json"), JSON.stringify({ ...sidecar, multicam: undefined }));

const port = Number(process.env.FRAMEBACK_BROWSER_PORT) || (await freePort());
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [cli, "serve", "--root", tmp, "--port", String(port), "--no-open"], {
  stdio: process.env.FRAMEBACK_DEBUG ? "inherit" : "ignore", env: { ...process.env, FRAMEBACK_HOME: path.join(tmp, "home") },
});
const browser = await webkit.launch();

/** Average frames per second over `ms` while `drive` runs (requestAnimationFrame count). */
const SCROLL = `
      const sc = document.querySelector(".tl-scroll");
      const t0 = performance.now();
      await new Promise((resolve) => {
        const step = () => { sc.scrollLeft += 40; if (performance.now() - t0 < ms) requestAnimationFrame(step); else resolve(); };
        requestAnimationFrame(step);
      });`;
const fps = (page, ms, drive) => page.evaluate(async ({ ms, drive }) => {
  let frames = 0;
  let worst = 0;
  let last = performance.now();
  let on = true;
  const tick = (t) => { frames++; worst = Math.max(worst, t - last); last = t; if (on) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  const start = performance.now();
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  await new AsyncFunction("ms", drive)(ms);
  on = false;
  return { fps: frames / ((performance.now() - start) / 1000), worst };
}, { ms, drive });

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not yet */ }
    if (i > 100) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
  for (const v of ["talk_v1.mp4", "plain_v1.mp4", "reel_v1.mp4"]) {
    const res = await fetch(`${base}/api/reviews`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ video: path.join(proj, v) }) });
    if (!res.ok) throw new Error(`register ${v}: ${res.status}`);
  }
  const bundleBytes = (await (await fetch(`${base}/api/reviews/talk_v1`)).text()).length;
  check(`bundle without peaks arrays (${(bundleBytes / 1024).toFixed(0)} KB)`, bundleBytes < 200_000);
  let t = performance.now();
  const view = await (await fetch(`${base}/api/reviews/talk_v1/multicam`)).json();
  console.log(`  /multicam ${Math.round(performance.now() - t)} ms (first), lanes ${view.speakers.length}`);
  check("the unused short take maps to nothing", view.speakers[0].sources[1].segments.length === 0);
  t = performance.now();
  const wave = await (await fetch(`${base}/api/reviews/talk_v1/multicam/host/waveform?buckets=2048`)).text();
  console.log(`  waveform 2048 buckets: ${Math.round(performance.now() - t)} ms, ${(wave.length / 1024).toFixed(0)} KB`);
  t = performance.now();
  const strip = await fetch(`${base}/media/talk_v1/thumbs/host.0/300/0`);
  const cold = performance.now() - t;
  t = performance.now();
  await fetch(`${base}/media/talk_v1/thumbs/host.0/300/0`);
  console.log(`  thumbnail strip: ${Math.round(cold)} ms cold, ${Math.round(performance.now() - t)} ms cached, ${(Number(strip.headers.get("content-length") ?? 0) / 1024).toFixed(0)} KB`);
  check("a thumbnail strip is served", strip.ok && strip.headers.get("content-type") === "image/jpeg");

  // ------------------------------------------------------------------ desktop --
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.on("pageerror", (e) => console.log("  page error:", e.message));
    let thumbs = 0, thumbFails = 0;
    page.on("response", (r) => { if (r.url().includes("/thumbs/")) { if (r.ok()) thumbs++; else thumbFails++; } });
    await page.goto(`${base}/?r=plain_v1`);
    await page.locator(".timeline").waitFor({ timeout: 15000 });
    await page.waitForTimeout(1500);
    check("desktop: no multicam data → no lanes", (await page.locator("[data-multicam]").count()) === 0);
    // the deliverable's waveform is decoded by the server (100 minutes take a few seconds)
    const audioLane = await page.locator(".lane-wave").waitFor({ timeout: 30000 }).then(() => true, () => false);
    check("desktop: no multicam data → the single Audio lane is still there", audioLane && (await page.locator(".lane-wave").count()) === 1);
    await page.locator('input[aria-label="Timeline zoom"]').fill("0.5");
    await page.waitForTimeout(1000);
    const baseline = await fps(page, 2500, SCROLL);
    console.log(`  desktop scroll without multicam (baseline): ${baseline.fps.toFixed(0)} fps, worst frame ${baseline.worst.toFixed(0)} ms`);

    await page.goto(`${base}/?r=talk_v1`);
    await page.locator(".mc-desktop").waitFor({ timeout: 15000 });
    await page.waitForTimeout(2500);
    const lanes = await page.locator(".mc-lane").evaluateAll((els) => els.map((e) => e.getAttribute("data-lane")));
    check("desktop: filmstrip + one lane per speaker + screen", JSON.stringify(lanes) === JSON.stringify(["__film", "host", "guest", "screen"]), JSON.stringify(lanes));
    check(`desktop: thumbnails loaded (${thumbs} strips)`, thumbs > 0 && thumbFails === 0, `${thumbFails} failed`);
    const hostCover = await page.locator('[data-lane="host"] .mc-cover').count();
    check(`desktop: host lane shows its covered stretches with gaps (${hostCover} blocks)`, hostCover >= 2);
    const inked = await page.locator('[data-lane="guest"] canvas.mc-wave').evaluate((c) => {
      const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
      return n;
    }).catch(() => 0);
    check(`desktop: guest waveform drawn (${inked} px)`, inked > 100);

    // BL-165: the brands with their role, the brand on the host's lane, and the persona that matches no speaker
    check("desktop: the review shows the project's brands", (await page.locator("[data-brands] [data-brand]").count()) === 3);
    check("desktop: the host lane carries its brand", (await page.locator('[data-lane="host"] [data-lane-brand="host-one"]').count()) === 1);
    check("desktop: a persona that is no speaker is warned about", (await page.locator("[data-brand-warning]").allTextContents()).some((t) => t.includes("cohost")));
    // BL-163: the guest's muted stretches are drawn in their lane; the owner asks not to mute one
    check("desktop: muted stretches drawn in the guest lane", (await page.locator('[data-lane="guest"] [data-muted="guest"]').count()) >= 1);
    check("desktop: no muted marks in the host lane", (await page.locator('[data-lane="host"] [data-muted]').count()) === 0);
    // a click on the lane over a muted stretch still seeks
    const stretch = await page.locator('[data-lane="guest"] [data-muted="guest"]').first().boundingBox();
    const tWas = await page.evaluate(() => document.querySelector("video").currentTime);
    await page.mouse.click(stretch.x + stretch.width / 2, stretch.y + 24);
    await page.waitForTimeout(400);
    const tNow = await page.evaluate(() => document.querySelector("video").currentTime);
    check(`desktop: a click over a muted stretch seeks (${tWas.toFixed(1)} → ${tNow.toFixed(1)} s)`, tNow > 4 && tNow < 9 && (await page.locator("[data-unmute-range]").count()) === 0);
    // Don't mute opens from the mute mark at the start of the stretch
    await page.locator('[data-lane="guest"] [data-unmute-open="guest"]').first().click();
    await page.locator("[data-unmute-range]").click();
    await page.waitForTimeout(800);
    const asked = (await (await fetch(`${base}/api/reviews/talk_v1/comments`)).json()).filter((c) => c.request?.kind === "unmute");
    check("desktop: Don't mute here sends a structured request", asked.length === 1 && asked[0].request.scope === "range" && asked[0].request.speaker === "guest" && asked[0].request.start === 4 && asked[0].request.end === 9, JSON.stringify(asked.map((c) => c.request)));
    await page.screenshot({ path: path.join(os.tmpdir(), "frameback-multicam-muted.png") });

    // fold a lane, reload: stays folded
    const before = await page.locator('[data-lane="guest"]').evaluate((e) => e.getBoundingClientRect().height);
    await page.locator('[data-lane="guest"] .mc-fold').click();
    const after = await page.locator('[data-lane="guest"]').evaluate((e) => e.getBoundingClientRect().height);
    check(`desktop: a lane folds (${before}px → ${after}px)`, after < before);
    await page.reload();
    await page.locator(".mc-desktop").waitFor({ timeout: 15000 });
    check("desktop: folded after reload", (await page.locator('[data-lane="guest"].folded').count()) === 1);
    await page.locator('[data-lane="guest"] .mc-fold').click();

    // zoom in and scroll: frame rate
    await page.locator('input[aria-label="Timeline zoom"]').fill("0.5");
    await page.waitForTimeout(1500);
    const scroll = await fps(page, 2500, SCROLL);
    console.log(`  desktop scroll: ${scroll.fps.toFixed(0)} fps, worst frame ${scroll.worst.toFixed(0)} ms`);
    check("desktop: scrolling with the lanes stays as smooth as without them (>= 80 % of the baseline or >= 30 fps)", scroll.fps >= 30 || scroll.fps >= 0.8 * baseline.fps, `${scroll.fps.toFixed(0)} vs ${baseline.fps.toFixed(0)} fps`);
    await page.screenshot({ path: path.join(os.tmpdir(), "frameback-multicam-desktop.png") });

    // the guest's reconnect gap (clock 2940–3115 ≈ deliverable 2827–2994 s): scroll to it, the gap is hatched
    const guestSegs = view.speakers[1].sources.flatMap((x) => x.segments).sort((a, b) => a.outStart - b.outStart);
    const hole = guestSegs.map((g, k) => k && { from: guestSegs[k - 1].outEnd, to: g.outStart }).find((h) => h && h.to - h.from > 60);
    await page.evaluate(({ mid, duration }) => {
      const sc = document.querySelector(".tl-scroll");
      const gutter = document.querySelector('[data-lane="guest"] .mc-track').offsetLeft;
      const pps = (sc.scrollWidth - gutter) / duration;
      sc.scrollLeft = Math.max(0, mid * pps - sc.clientWidth / 2 + gutter);
    }, { mid: hole ? (hole.from + hole.to) / 2 : 0, duration: 6000 });
    await page.waitForTimeout(1200);
    const hatched = hole && await page.evaluate(() => {
      const lane = document.querySelector('[data-lane="guest"]');
      const hatch = lane.querySelector(".mc-hatch");
      const covers = [...lane.querySelectorAll(".mc-cover")].map((c) => [c.offsetLeft, c.offsetLeft + c.offsetWidth]).sort((a, b) => a[0] - b[0]);
      const sc = document.querySelector(".tl-scroll");
      const gutter = lane.querySelector(".mc-track").offsetLeft;
      const mid = sc.scrollLeft - gutter + sc.clientWidth / 2; // the middle of the view, in track pixels
      const covered = covers.some(([l, r]) => l <= mid && r >= mid);
      return !covered && hatch.offsetLeft <= mid && hatch.offsetLeft + hatch.offsetWidth >= mid && getComputedStyle(hatch).backgroundImage.includes("gradient");
    });
    check(`desktop: the guest's reconnect gap (${hole ? `${hole.from.toFixed(0)}–${hole.to.toFixed(0)} s` : "none"}) is shown hatched`, !!hatched);
    await page.locator('[data-lane="guest"]').evaluate((e) => e.scrollIntoView({ block: "end" }));
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(os.tmpdir(), "frameback-multicam-desktop-gap.png") });
    await context.close();
  }

  // -------------------------------------------------------------------- phone --
  {
    const context = await browser.newContext({ ...devices["iPhone 13"] });
    const page = await context.newPage();
    let thumbs = 0;
    page.on("response", (r) => { if (r.url().includes("/thumbs/") && r.ok()) thumbs++; });
    await page.goto(`${base}/?r=talk_v1`);
    await page.locator(".mt").waitFor({ timeout: 15000 });
    if (!(await page.locator(".mt-toggle.open").count())) await page.locator(".mt-toggle").click();
    await page.locator(".mc-phone").waitFor({ timeout: 15000 });
    await page.waitForTimeout(2500);
    const lanes = await page.locator(".mc-plane").count();
    check("phone: one lane per speaker + screen", lanes === 3, String(lanes));
    check(`phone: thumbnails loaded (${thumbs} strips)`, thumbs > 0);
    const label = await page.locator('[data-lane="host"] .mc-name').evaluate((e) => ({ sw: e.scrollWidth, cw: e.clientWidth, right: e.getBoundingClientRect().right, vw: window.innerWidth, ell: getComputedStyle(e).textOverflow }));
    check("phone: a long label truncates with an ellipsis inside the screen", label.sw > label.cw && label.ell === "ellipsis" && label.right <= label.vw, JSON.stringify(label));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check("phone: no horizontal overflow", overflow <= 0, String(overflow));
    // tap a lane: seeks (the lanes follow the playhead), also over a muted stretch (BL-163)
    await page.locator('[data-lane="guest"] .mc-pbody').evaluate((e) => e.scrollIntoView({ block: "start" })); // the lanes scroll inside themselves, above the Range bar (BL-120)
    const box = await page.locator('[data-lane="guest"] .mc-pbody').boundingBox();
    const tBefore = await page.evaluate(() => document.querySelector("video").currentTime);
    await page.touchscreen.tap(box.x + box.width * 0.85, box.y + box.height / 2);
    await page.waitForTimeout(500);
    const tAfter = await page.evaluate(() => document.querySelector("video").currentTime);
    check(`phone: tapping a lane seeks (${tBefore.toFixed(1)} → ${tAfter.toFixed(1)} s)`, tAfter > tBefore);
    check("phone: the tap landed on a muted stretch and opened no menu", tAfter > 4 && tAfter < 9 && (await page.locator("[data-unmute-range]").count()) === 0, `${tAfter.toFixed(1)} s`);
    // BL-163: with the playhead in the guest's muted stretch, Don't mute opens from the lane header
    const opener = page.locator('[data-lane="guest"] [data-unmute-open="guest"]');
    const shown = await opener.waitFor({ timeout: 3000 }).then(() => true, () => false);
    if (shown) await opener.tap();
    await page.waitForTimeout(300);
    check("phone: Don't mute opens from the lane header for the stretch under the playhead", shown && (await page.locator("[data-unmute-range]").count()) === 1);
    await page.locator('.mc-muted-menu button:has-text("Cancel")').tap().catch(() => null);
    const play = await fps(page, 3000, `
      const v = document.querySelector("video");
      v.muted = true;
      await v.play().catch(() => {});
      await new Promise((r) => setTimeout(r, ms));
      v.pause();`);
    console.log(`  phone playing: ${play.fps.toFixed(0)} fps, worst frame ${play.worst.toFixed(0)} ms`);
    check("phone: lanes follow the playhead smoothly while playing (>= 30 fps)", play.fps >= 30, `${play.fps.toFixed(0)} fps`);
    await page.screenshot({ path: path.join(os.tmpdir(), "frameback-multicam-phone.png") });
    await context.close();
  }

  // -------------------------------------------------------- phone, vertical reel --
  {
    const reel = await (await fetch(`${base}/api/reviews/reel_v1/multicam`)).json();
    check("reel: cuts of type \"cut\" with source place the takes", reel.speakers.every((s) => s.unplaced === 0) && reel.speakers[0].sources[0].segments.length > 0, JSON.stringify(reel.speakers.map((s) => s.sources.map((x) => x.segments.length))));
    const context = await browser.newContext({ ...devices["iPhone 13"] });
    const page = await context.newPage();
    page.on("pageerror", (e) => console.log("  page error:", e.message));
    await page.goto(`${base}/?r=reel_v1`);
    await page.locator(".mt").waitFor({ timeout: 15000 });
    if (!(await page.locator(".mt-toggle.open").count())) await page.locator(".mt-toggle").click();
    await page.locator(".mc-phone").waitFor({ timeout: 15000 });
    await page.waitForTimeout(2500);
    const lanes = await page.locator(".mc-plane").count();
    const notices = await page.locator(".mc-notice").count();
    check("reel on the phone: speaker lanes open, none says it can't place its takes", lanes === 2 && notices === 0, `${lanes} lanes, ${notices} notices`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check("reel on the phone: no horizontal overflow", overflow <= 0, String(overflow));
    await page.screenshot({ path: path.join(os.tmpdir(), "frameback-multicam-phone-reel.png") });
    await context.close();
  }
} catch (e) {
  failed++;
  console.error(e);
} finally {
  await browser.close();
  server.kill();
  await rm(tmp, { recursive: true, force: true });
}
console.log(failed ? `FAIL (${failed})` : "PASS");
process.exit(failed ? 1 : 0);
