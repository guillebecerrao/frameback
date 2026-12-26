#!/usr/bin/env node
/**
 * Browser check for the Reels lane of a long video (BL-126), in WebKit with a desktop and an iPhone 13 viewport: a made-up
 * project with a 100-minute video and three reels (two share a moment, one is final). Not part of `npm test`: it needs
 * Playwright and ffmpeg. Install Playwright in a throwaway folder:
 *
 *   npm run build
 *   (mkdir -p /tmp/fb-pw && cd /tmp/fb-pw && npm init -y >/dev/null && npm i playwright && npx playwright install webkit)
 *   PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-reel-usage.mjs
 *
 * Checks: a block per stretch at the right time; overlapping reels are stacked; name, version and status on hover
 * (desktop) and tap (phone); opening a reel and coming back to the same moment (link and browser Back); no lane on a
 * reel nor on a video nobody reuses. Then the phone layout at its worst (iPhone 13, iPhone SE, both also sideways): a sent
 * review with its banner, the Reels lane and two speaker lanes, on a long video and on a vertical reel. The picture keeps
 * its minimum height, Play receives the tap and every lane can be scrolled to. Screenshots: $TMPDIR/frameback-reels-*.png. Exits 0 on PASS, 1 on FAIL.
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
const near = (a, b, eps = 1) => Math.abs(a - b) <= eps;
const shot = (n) => path.join(os.tmpdir(), `frameback-reels-${n}.png`);

const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-reels-"));
const PROJECT = "2026-12-01_demo_talk";
const proj = path.join(tmp, PROJECT);

/** A piece: cuts are [source start, source end], played back to back; `type` as each producer writes it. */
async function piece(id, version, size, cuts, type = "cut", extra = {}) {
  const stem = `demo_talk_${id}_v0${version}`;
  const dir = path.join(proj, "entregas", id);
  await mkdir(dir, { recursive: true });
  let at = 0;
  const items = cuts.map(([s, e], i) => ({ id: `${type}:${i}`, type, start: at, end: (at += e - s), label: `Cut ${i + 1}`, source: { name: "session", start: s, end: e } }));
  await run(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=2:duration=${at}`, "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-g", "20", path.join(dir, `${stem}.mp4`)]);
  await writeFile(path.join(dir, `${stem}.timeline.json`), JSON.stringify({ schemaVersion: 1, duration: at, tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items }], ...extra }));
  return `entregas/${id}/${stem}.mp4`;
}
/** Two people on their own cameras, recorded from second 12000 of the session. */
const speakers = ["host", "guest"].map((id, i) => ({
  id, label: i ? "Guest" : "Host", color: i ? "orange" : "blue", video: [{ file: `raw/${id}.mp4`, at: 12000, duration: 2400 }],
  audio: { at: 12000, peaks: { rate: 5, data: Array.from({ length: 12000 }, (_, n) => +Math.abs(Math.sin(n / (7 + i))).toFixed(2)) } },
}));
const multicam = { multicam: { clock: "session", speakers } };
await mkdir(path.join(proj, "raw"), { recursive: true });
const take = (id) => run(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=2:duration=2400", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-g", "20", path.join(proj, "raw", `${id}.mp4`)]);
// the long video drops 1000–1200 of the recording: what comes later plays 200 s earlier
const [yt, , , r3] = await Promise.all([
  piece("yt", 1, "320x180", [[0, 1000], [1200, 6200]], "range"),
  piece("reel-1-hook", 2, "180x320", [[300, 330], [700, 730]]),
  piece("reel-2-idea", 1, "180x320", [[320, 370]]), // shares 320–330 with reel 1
  piece("reel-12-close", 1, "180x320", [[4200, 4260], [1100, 1105]]), // its second cut is not in the long video
  piece("yt-2-other", 1, "320x180", [[9000, 9100]], "range"), // nobody reuses it
  piece("yt-3-cameras", 1, "320x180", [[12000, 14400]], "range", multicam),
  piece("reel-30-cameras", 1, "180x320", [[12010, 12040], [12100, 12130]], "cut", multicam),
  take("host"), take("guest"),
]);
await writeFile(path.join(proj, "proyecto.json"), JSON.stringify({
  schemaVersion: 1, kind: "frameback.project", name: "Demo talk",
  pieces: [{ id: "yt", label: "Full talk" }, { id: "reel-1-hook", label: "The hook" }, { id: "reel-2-idea" }, { id: "reel-12-close" }],
  finals: { "reel-12-close": { video: { file: "final/reel-12-close/demo_talk_reel-12-close_final.mp4", from: r3, at: "2026-12-02T10:00:00.000Z" } } },
}));

const port = await new Promise((resolve, reject) => {
  const s = net.createServer().once("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
});
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [path.join(root, "dist/cli/index.js"), "serve", "--root", tmp, "--port", String(port), "--no-open"], {
  stdio: process.env.FRAMEBACK_DEBUG ? "inherit" : "ignore", env: { ...process.env, FRAMEBACK_HOME: path.join(tmp, "home") },
});
const browser = await webkit.launch();

const ridOf = async (file) => {
  const res = await fetch(`${base}/api/project/open-review`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: PROJECT, file }) });
  if (!res.ok) throw new Error(`open ${file}: ${res.status}`);
  return (await res.json()).rid;
};
const playhead = (page) => page.evaluate(() => document.querySelector("video").currentTime);
const waitPlayhead = (page, t) => page.waitForFunction((want) => Math.abs((document.querySelector("video")?.currentTime ?? -99) - want) <= 1, t, { timeout: 15000 }).then(() => true, () => false);
/** Each block's reel, output times and row, from its geometry. */
const blocks = (page, duration) => page.evaluate((d) => {
  const track = document.querySelector(".lane-reels .lane-track");
  const pps = (document.querySelector(".tl-content").offsetWidth - track.offsetLeft) / d;
  return [...track.querySelectorAll(".reel-block")].map((b) => ({ reel: b.dataset.reel, start: b.offsetLeft / pps, end: (b.offsetLeft + b.offsetWidth) / pps, top: b.offsetTop, text: b.textContent, final: b.classList.contains("final") }));
}, duration);

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not yet */ }
    if (i > 100) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
  const rid = await ridOf(yt);
  const long = `${base}/p/${PROJECT}/review/yt?r=${rid}`;

  // ------------------------------------------------------------------ desktop --
  {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    page.on("pageerror", (e) => check("desktop: no page errors", false, e.message));
    await page.goto(long);
    await page.locator(".lane-reels .reel-block").first().waitFor({ timeout: 20000 });
    // the widest zoom still leaves a long video wider than the window, and only what is near the window is drawn
    await page.evaluate(() => { document.querySelector(".tl-scroll").scrollLeft = 1600; });
    await page.locator('.reel-block[data-reel="reel-12-close"]').waitFor({ timeout: 10000 });
    const cut = await page.locator(".reel-block").evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth).map((e) => e.textContent));
    check("desktop: at the widest zoom a two-digit reel number fits its block", cut.length === 0 && (await page.locator('.reel-block[data-reel="reel-12-close"]').innerText()) === "12", JSON.stringify(cut));
    await page.locator('input[aria-label="Timeline zoom"]').fill("0.25"); // a few px per second, around the start
    await page.evaluate(() => { document.querySelector(".tl-scroll").scrollLeft = 0; });
    await page.locator('.reel-block[data-reel="reel-2-idea"]').waitFor();
    const all = await blocks(page, 6000);
    const hook = all.filter((b) => b.reel === "reel-1-hook");
    const idea = all.filter((b) => b.reel === "reel-2-idea");
    check("desktop: a block at the first stretch of reel 1", near(hook[0].start, 300) && near(hook[0].end, 330), JSON.stringify(hook[0]));
    check("desktop: reel 2 on its stretch, on another row than reel 1", near(idea[0].start, 320) && idea[0].top !== hook[0].top, JSON.stringify(idea[0]));
    await page.screenshot({ path: shot("desktop") });

    await page.locator('.reel-block[data-reel="reel-1-hook"]').first().hover();
    const card = await page.locator(".reel-card").innerText();
    check("desktop: hover says reel, version and status", /The hook/.test(card) && /v02/.test(card) && /Not reviewed yet/.test(card), card.replace(/\n/g, " | "));
    await page.screenshot({ path: shot("desktop-hover") });

    await page.locator('.reel-block[data-reel="reel-1-hook"]').first().click();
    const back = page.locator(".return-long a");
    await back.waitFor({ timeout: 15000 });
    check("desktop: a click opens that reel's review", /review\/reel-1-hook\?r=demo_talk_reel-1-hook_v02/.test(page.url()), page.url().replace(base, ""));
    check("desktop: the reel says where to go back", /Back to Full talk at 5:00/.test(await back.innerText()), await back.innerText());
    await page.locator(".timeline").waitFor();
    check("desktop: the reel's own timeline has no Reels lane", (await page.locator("[data-reels]").count()) === 0);
    await page.screenshot({ path: shot("desktop-return") });
    await back.click();
    await page.waitForURL(/review\/yt\?/);
    check("desktop: back on the long video at the same moment", await waitPlayhead(page, 300), String(await playhead(page)));
    await page.goBack();
    await page.locator(".return-long a").waitFor({ timeout: 15000 });
    await page.goBack();
    await page.waitForURL(/review\/yt\?/);
    check("desktop: the browser's Back lands on the same moment too", await waitPlayhead(page, 300), String(await playhead(page)));

    const usage = await (await fetch(`${base}/api/reviews/${rid}/reel-usage`)).json();
    const close = usage.uses.find((u) => u.piece === "reel-12-close");
    check("the final reel is marked final; material the long video dropped gives nothing", close.isFinal && JSON.stringify(close.stretches) === JSON.stringify([{ start: 4000, end: 4060 }]), JSON.stringify(close.stretches));
    check("the reel opened from the lane now reads In review", usage.uses.find((u) => u.piece === "reel-1-hook").state === "reviewing");

    await page.goto(`${base}/p/${PROJECT}/review/yt-2-other?r=${await ridOf("entregas/yt-2-other/demo_talk_yt-2-other_v01.mp4")}`);
    await page.locator(".lane-cuts").waitFor({ timeout: 15000 });
    await page.waitForLoadState("networkidle").catch(() => {});
    check("desktop: a video nobody reuses keeps its timeline as it was", (await page.locator("[data-reels]").count()) === 0);
    await page.context().close();
  }

  // -------------------------------------------------------------------- phone --
  {
    const page = await (await browser.newContext({ ...devices["iPhone 13"] })).newPage();
    page.on("pageerror", (e) => check("phone: no page errors", false, e.message));
    await page.goto(long);
    await page.locator(".mm-reel").first().waitFor({ state: "attached", timeout: 20000 });
    check("phone: the mini-map marks every stretch", (await page.locator(".mm-reel").count()) === 4, String(await page.locator(".mm-reel").count()));
    if (!(await page.locator(".mt-toggle.open").count())) await page.locator(".mt-toggle").tap();
    const next = page.locator(".reels-near");
    await next.waitFor({ timeout: 10000 });
    check("phone: with no reel in view, it says where the next one is", /Next: The hook · 5:00/.test(await next.innerText()), await next.innerText());
    await next.tap();
    await page.locator('.reel-block[data-reel="reel-1-hook"]').waitFor({ timeout: 10000 });
    await page.locator('.reel-block[data-reel="reel-1-hook"]').tap();
    const geo = await page.evaluate(() => {
      const r = (q) => document.querySelector(q).getBoundingClientRect();
      return { block: r('.reel-block[data-reel="reel-1-hook"]').left, line: r(".reels-pbody .mc-phead-line").left, middle: innerWidth / 2, video: r("video").height };
    });
    // a seek lands on the centre of a frame: up to 0.25 s (8 px) past the block's start in this 2 fps video
    check("phone: after the tap the block still starts under the centered playhead", near(geo.block, geo.middle, 12) && near(geo.line, geo.middle, 2), JSON.stringify(geo));
    check("phone: the video keeps a usable height", geo.video >= 60, `${Math.round(geo.video)}px`);
    const pick = page.locator(".reels-pick");
    const text = await pick.innerText();
    check("phone: a tap says reel, version and status", /The hook/.test(text) && /v02/.test(text) && /In review/.test(text), text.replace(/\n/g, " | "));
    const h = (await pick.locator("button").boundingBox()).height;
    check("phone: Open is big enough for a finger", h >= 44, `${h}px`);
    check("phone: no horizontal overflow", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.screenshot({ path: shot("phone") });
    await pick.locator("button").tap();
    const back = page.locator(".return-long a");
    await back.waitFor({ timeout: 15000 });
    await page.screenshot({ path: shot("phone-return") });
    await back.tap();
    await page.waitForURL(/review\/yt\?/);
    check("phone: back on the long video at the same moment", await waitPlayhead(page, 300), String(await playhead(page)));
    await page.context().close();
  }
  // ------------------------------------------------ phone, everything stacked --
  /** What the phone layout promises whatever is stacked around the picture (--pic-min in styles.css). */
  const PIC_MIN = 120, PIC_MIN_PANEL = 100; // with the comments sheet half open, or the phone held sideways
  const layout = (page) => page.evaluate(() => {
    const box = (q) => { const e = document.querySelector(q); if (!e) return null; const r = e.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) }; };
    const play = document.querySelector(".controls .play"), r = play.getBoundingClientRect();
    // the middle and four points near the edge: none may belong to something drawn on top
    const covered = [[0.5, 0.5], [0.5, 0.12], [0.5, 0.88], [0.12, 0.5], [0.88, 0.5]].map(([x, y]) => document.elementFromPoint(r.left + r.width * x, r.top + r.height * y)).filter((e) => !e || !play.contains(e)).map((e) => e?.className || "off screen");
    const toggle = document.querySelector(".mt-toggle"), t = toggle.getBoundingClientRect();
    return { vh: innerHeight, stage: box(".stage"), top: box(".mt-top"), lanes: box(".mt-lanes"), sheet: box(".sheet"), bar: box(".action-bar"), covered, toggleOk: toggle.contains(document.elementFromPoint(t.left + t.width / 2, t.top + t.height / 2)) };
  });
  const room = async (page, name, min) => {
    const l = await layout(page);
    check(`${name}: the picture keeps at least ${min}px`, l.stage.h >= min, `${l.stage.h}px`);
    check(`${name}: nothing covers Play, and the timeline toggle is reachable`, l.covered.length === 0 && l.toggleOk, JSON.stringify(l.covered));
    const c = await page.locator(".controls .play").boundingBox();
    await page.touchscreen.tap(c.x + c.width / 2, c.y + c.height / 2);
    const plays = await page.waitForFunction(() => !document.querySelector("video").paused, null, { timeout: 4000 }).then(() => true, () => false);
    check(`${name}: a tap on Play plays`, plays);
    await page.evaluate(() => document.querySelector("video").pause());
    return l;
  };
  /** The last row can be scrolled into view inside the lanes area, and a vertical pan over the strip is left to the browser. */
  const reach = async (page, name) => {
    const r = await page.evaluate(() => {
      const last = document.querySelector(".mt-bar"), strip = document.querySelector(".ms-view");
      let sc = last.parentElement;
      while (sc && !(/auto|scroll/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
      if (!sc) return { scroller: null };
      sc.scrollTop = sc.scrollHeight;
      const a = last.getBoundingClientRect(), b = sc.getBoundingClientRect();
      const out = { scroller: sc.className, h: Math.round(b.height), all: sc.scrollHeight, end: a.bottom <= b.bottom + 1 && a.top >= b.top - 1, pan: getComputedStyle(strip).touchAction };
      sc.scrollTop = 0;
      return out;
    });
    check(`${name}: the lanes scroll inside themselves down to the last row`, !!r.scroller && r.end && r.pan === "pan-y" && r.h >= 60, JSON.stringify(r));
  };
  const sent = {};
  for (const id of ["yt-3-cameras", "reel-30-cameras"]) {
    const r = await ridOf(`entregas/${id}/demo_talk_${id}_v01.mp4`);
    const post = (what, body) => fetch(`${base}/api/reviews/${r}/${what}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
    for (const start of [4, 20, 41]) {
      const res = await post("comments", { comment: { anchor: { time: { start, end: start } }, category: "cut", action: "change", priority: "should", body: "Tighten this" } });
      if (!res.ok) throw new Error(`comment: ${res.status} ${await res.text()}`);
    }
    const res = await post("submit");
    if (!res.ok) throw new Error(`submit: ${res.status} ${await res.text()}`);
    sent[id] = { url: `${base}/p/${PROJECT}/review/${id}?r=${r}`, post };
  }
  const openLanes = async (page, url) => {
    await page.goto(url);
    await page.locator(".mt-toggle").waitFor({ timeout: 20000 });
    if (!(await page.locator(".mt-toggle.open").count())) await page.locator(".mt-toggle").evaluate((e) => e.click());
    await page.locator(".mc-plane").nth(1).waitFor({ timeout: 15000 });
    await page.locator(".banner").first().waitFor();
  };
  const phones = { "iphone-13": devices["iPhone 13"], "iphone-se": devices["iPhone SE"] };
  for (const [phone, device] of Object.entries(phones)) {
    const { width, height } = device.viewport;
    const context = await browser.newContext({ ...device });
    const page = await context.newPage();
    page.on("pageerror", (e) => check(`${phone}: no page errors`, false, e.message));
    const long = `${phone} ${width}x${height}, long video`;
    await openLanes(page, sent["yt-3-cameras"].url);
    await page.locator("[data-reels]").first().waitFor({ timeout: 15000 });
    await room(page, long, PIC_MIN);
    await reach(page, long);
    await page.screenshot({ path: shot(`${phone}-worst`) });

    // more banners than there is room for, whichever they are: the rule must not know them by name
    await page.evaluate(() => { const b = document.querySelector(".banner"); for (let i = 0; i < 3; i++) b.after(b.cloneNode(true)); });
    const many = await room(page, `${long}, four banners`, PIC_MIN);
    check(`${long}, four banners: the sheet and the buttons stay on screen`, many.sheet.h >= 60 && many.bar.bottom <= many.vh, JSON.stringify([many.sheet, many.bar]));
    await page.screenshot({ path: shot(`${phone}-banners`) });

    await openLanes(page, sent["yt-3-cameras"].url);
    await page.locator(".sheet-tabs button").first().tap();
    await page.waitForFunction(() => { const e = document.querySelector('.sheet[data-snap="half"]'); return e && !e.getAnimations().length; });
    const half = await room(page, `${long}, comments half open`, PIC_MIN_PANEL);
    check(`${long}, comments half open: the comments are readable`, half.sheet.h >= 130 && half.bar.bottom <= half.vh, JSON.stringify([half.sheet, half.bar]));
    await page.screenshot({ path: shot(`${phone}-half`) });
    await page.locator(".sheet-handle").tap();
    await page.waitForFunction(() => document.querySelector(".app.sheet-full"));
    await page.waitForFunction(() => !document.querySelector(".sheet").getAnimations().length);
    const full = await layout(page);
    check(`${long}, comments full: the sheet takes the screen`, full.sheet.h >= 0.5 * full.vh, JSON.stringify(full.sheet));

    const reel = `${phone} ${width}x${height}, vertical reel`;
    await openLanes(page, sent["reel-30-cameras"].url);
    await room(page, reel, PIC_MIN);
    await reach(page, reel);
    await page.screenshot({ path: shot(`${phone}-reel`) });

    // the composer, with the lanes open and then with a screen cut by the keyboard
    await sent["reel-30-cameras"].post("reopen");
    await page.reload();
    await page.locator(".mc-plane").nth(1).waitFor({ timeout: 15000 });
    await page.locator(".action-bar .btn.primary").tap();
    const field = page.locator(".composer textarea").first();
    await field.waitFor();
    await field.tap();
    await field.fill("Shorter here");
    for (const h of [height, 330]) {
      await page.setViewportSize({ width, height: h });
      await page.waitForTimeout(400); // the surface follows the visible area with a short poll
      const ok = await page.evaluate(() => ["textarea", ".composer-actions .btn.primary"].map((q) => document.querySelector(`.composer ${q}`)).every((e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); }));
      check(`${phone}: the composer shows its field and its button (${h}px high)`, ok);
    }
    await page.setViewportSize({ width, height });
    await page.locator(".composer-actions .btn.primary").tap();
    await page.locator(".composer").waitFor({ state: "detached" });
    await sent["reel-30-cameras"].post("submit");
    await context.close();

    const side = await (await browser.newContext({ ...(devices[`${phone === "iphone-se" ? "iPhone SE" : "iPhone 13"} landscape`]) })).newPage();
    await openLanes(side, sent["yt-3-cameras"].url);
    await room(side, `${phone} sideways, long video`, PIC_MIN_PANEL);
    await side.screenshot({ path: shot(`${phone}-sideways`) });
    await side.context().close();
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
