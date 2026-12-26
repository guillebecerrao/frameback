#!/usr/bin/env node
/**
 * Browser check for audio options in a thread (BL-125), in WebKit with a desktop and an iPhone 13 viewport.
 * Not part of `npm test`: it needs Playwright (not a dependency of Frameback) and ffmpeg. Install Playwright in a
 * throwaway folder and point this script at it:
 *
 *   npm run build
 *   (mkdir -p /tmp/fb-pw && cd /tmp/fb-pw && npm init -y >/dev/null && npm i playwright && npx playwright install webkit)
 *   PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-audio-options.mjs
 *
 * Synthetic data only: a test-pattern video with a tone and three tones as options. On each viewport:
 *   1. the options are rows in the thread (label, wave, duration), not cards, and no viewer opens;
 *   2. play starts from a tap and pauses the review video; playing the video pauses the option;
 *   3. switching option goes on from the same position, and only one media element of the page plays;
 *   4. tapping the wave seeks; Space on the play button plays the option, not the video (desktop); no peaks = plain bar;
 *   5. "Choose" answers about that file and the row shows it; "About …" goes back to the row;
 *   6. a mixed set: thumbnails, players and file rows, "Compare" only counts the pictures;
 *   7. touch targets of at least 44 px (iPhone).
 * FRAMEBACK_BROWSER_PORT picks the port (default: a free one); SCREENSHOT_DIR saves a desktop and an iPhone screenshot.
 * Exits 0 on PASS, 1 on FAIL.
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
const cli = path.join(root, "dist/cli/index.js");
const STEM = "talk_v1";

const pwDir = process.env.PLAYWRIGHT_DIR;
if (!pwDir) {
  console.error("Set PLAYWRIGHT_DIR to a folder where `playwright` is installed (see the header of this script).");
  process.exit(1);
}
const { webkit, devices } = createRequire(path.join(path.resolve(pwDir), "package.json"))("playwright");

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${!ok && detail ? ` -- ${detail}` : ""}`);
  if (!ok) failed++;
}

const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-audio-"));
const video = path.join(tmp, `${STEM}.mp4`);
const env = { ...process.env, FRAMEBACK_HOME: path.join(tmp, "home") };
const ffmpeg = (...args) => run(process.env.FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
const fb = (...args) => run(process.execPath, [cli, ...args], { env, cwd: tmp });
let server, browser;

try {
  await mkdir(path.join(tmp, "options"));
  await ffmpeg("-f", "lavfi", "-i", "testsrc=s=320x180:r=12:d=40", "-f", "lavfi", "-i", "sine=f=220:d=40", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-movflags", "+faststart", video);
  for (const [name, f] of [["a", 330], ["b", 440], ["c", 550]]) {
    await ffmpeg("-f", "lavfi", "-i", `sine=f=${f}:d=30`, "-af", `volume='0.2+0.8*abs(sin(t*${f / 330}))':eval=frame`, "-c:a", "aac", path.join(tmp, "options", `${name}.m4a`));
  }
  for (const [name, color] of [["one", "0x884422"], ["two", "0x224488"]]) await ffmpeg("-f", "lavfi", "-i", `color=c=${color}:s=320x240`, "-frames:v", "1", path.join(tmp, "options", `${name}.png`));
  await writeFile(path.join(tmp, "options", "notes.md"), "# Notes\nTwo moods.\n");

  const port = Number(process.env.FRAMEBACK_BROWSER_PORT) || (await freePort());
  const base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [cli, "open", video, "--port", String(port), "--no-open"], { stdio: "ignore", env });
  const api = async (p, init) => (await fetch(`${base}${p}`, init)).json();
  for (let i = 0; ; i++) {
    const reviews = await api("/api/reviews").catch(() => []);
    if (reviews.some((r) => r.rid === STEM)) break;
    if (i > 150) throw new Error("the review was not created");
    await new Promise((r) => setTimeout(r, 100));
  }
  const newComment = (body) => api(`/api/reviews/${STEM}/comments`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ comment: { anchor: { scope: "video" }, category: "other", body } }) });
  const opt = (n, label) => ["--attach", path.join(tmp, "options", n), "--label", label];

  browser = await webkit.launch();
  for (const phone of [false, true]) {
    const at = phone ? "iPhone" : "desktop";
    const c = await newComment(`Which music fits here? (${at})`);
    await fb("reply", video, c.id, "Three options, already mixed under the voice.", "--ask", ...opt("a.m4a", "A · warm"), ...opt("b.m4a", "B · brighter"), ...opt("c.m4a", "C · sparse"));
    const mixed = await newComment(`Mood? (${at})`);
    await fb("reply", video, mixed.id, "Pictures, a track and notes.", ...opt("one.png", "Frame 1"), ...opt("a.m4a", "Track"), ...opt("two.png", "Frame 2"), ...opt("notes.md", "Notes"));

    const context = await browser.newContext(phone ? { ...devices["iPhone 13"] } : { viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const press = (l) => (phone ? l.tap() : l.click());
    await page.goto(`${base}/?r=${STEM}`);
    if (phone) await page.getByRole("tab", { name: "Comments" }).tap();
    const card = page.locator(`[data-comment="${c.id}"]`);
    await card.waitFor({ timeout: 15000 });
    const row = (i) => card.locator(`[data-audio-option="0/${i}"]`);
    const play = (i) => row(i).locator(".ao-play");
    const state = () => page.evaluate((id) => ({
      video: !document.querySelector("video.video").paused,
      options: [...document.querySelectorAll(`[data-comment="${id}"] audio`)].map((a) => ({ playing: !a.paused, t: a.currentTime })),
      sounding: [...document.querySelectorAll("video, audio")].filter((m) => !m.paused).length,
    }), c.id);
    const until = (fn, arg) => page.waitForFunction(fn, arg, { timeout: 8000 }).then(() => true, () => false);
    const playingAt = (i, t) => until(([id, i, t]) => { const a = document.querySelectorAll(`[data-comment="${id}"] audio`)[i]; return !a.paused && a.currentTime > t; }, [c.id, i, t]);

    // 1. rows in the thread
    check(`${at}: three rows, no cards`, (await card.locator("[data-audio-option]").count()) === 3 && (await card.locator(".att-thumb").count()) === 0);
    check(`${at}: labels`, (await card.locator(".ao-label").allTextContents()).join("|") === "A · warm|B · brighter|C · sparse");
    await row(0).scrollIntoViewIfNeeded();
    check(`${at}: waveform`, await row(0).locator(".ao-bars").first().waitFor({ timeout: 10000 }).then(() => true, () => false));
    check(`${at}: duration`, (await row(0).locator(".ao-time").textContent()).endsWith("0:30"), await row(0).locator(".ao-time").textContent());

    // 2. against the review video
    await page.evaluate(() => document.querySelector("video.video").play());
    await until(() => document.querySelector("video.video").currentTime > 0.2);
    await press(play(0));
    check(`${at}: a tap plays the option`, await playingAt(0, 1));
    let s = await state();
    check(`${at}: the review video stopped`, !s.video && s.sounding === 1, JSON.stringify(s));
    check(`${at}: no viewer opened`, (await page.locator(".att-layer").count()) === 0);
    check(`${at}: the button says Pause`, (await play(0).getAttribute("aria-label")) === "Pause A · warm");

    // 3. A/B at the same position
    const before = (await state()).options[0].t;
    await press(play(1));
    check(`${at}: B plays from where A was`, await playingAt(1, before), JSON.stringify(await state()));
    s = await state();
    check(`${at}: same position, only B sounds`, s.sounding === 1 && s.options[1].playing && Math.abs(s.options[1].t - s.options[0].t) < 2 && s.options[1].t >= s.options[0].t - 0.1, JSON.stringify(s));
    const waves = await card.locator(".ao-wave").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
    check(`${at}: the waves line up`, new Set(waves).size === 1, JSON.stringify(waves));
    await row(1).evaluate((e) => e.scrollIntoView({ block: "center" }));
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `audio-options-${at.toLowerCase()}.png`) });

    // 4. seek on the wave, then pause and switch
    const box = await row(1).locator(".ao-wave").boundingBox();
    const point = { x: box.width / 2, y: box.height / 2 };
    await (phone ? row(1).locator(".ao-wave").tap({ position: point }) : row(1).locator(".ao-wave").click({ position: point }));
    check(`${at}: the wave seeks to the middle`, await playingAt(1, 15), JSON.stringify(await state()));
    await press(play(1));
    check(`${at}: pause`, await until(() => ![...document.querySelectorAll("audio")].some((a) => !a.paused)));
    const paused = (await state()).options[1].t;
    if (phone) await press(play(2));
    else { await play(2).focus(); await page.keyboard.press("Space"); }
    check(`${at}: C starts at the paused position`, await playingAt(2, paused), JSON.stringify(await state()));
    s = await state();
    check(`${at}: still one thing playing`, !s.video && s.sounding === 1 && s.options[2].t - paused < 3, JSON.stringify(s));
    await page.evaluate(() => document.querySelector("video.video").play());
    check(`${at}: playing the video pauses the option`, await until(() => !document.querySelector("video.video").paused && ![...document.querySelectorAll("audio")].some((a) => !a.paused)));
    await page.evaluate(() => document.querySelector("video.video").pause());

    // 7. touch targets
    if (phone) {
      const small = await row(0).evaluate((r) => [...r.querySelectorAll(".ao-play, .ao-wave, .ao-choose")].map((e) => { const b = e.getBoundingClientRect(); return [e.className, b.width, b.height]; }).filter(([, w, h]) => w < 44 || h < 44));
      check(`${at}: targets of at least 44 px`, small.length === 0, JSON.stringify(small));
      check(`${at}: nothing overflows sideways`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    }

    // 5. choose
    await press(row(1).locator("[data-choose]"));
    check(`${at}: the answer names the option`, /About B · brighter/.test(await row(1).locator(".att-reply").textContent()));
    await press(row(1).locator("[data-send-about]"));
    await row(1).locator(".ao-answered").waitFor({ timeout: 8000 }).catch(() => {});
    check(`${at}: the row shows the choice, the others do not`, (await row(1).locator(".ao-answered").count()) === 1 && (await card.locator(".ao-answered").count()) === 1 && (await row(1).locator(".att-reply").count()) === 0);
    const sent = (await api(`/api/reviews/${STEM}/comments/${c.id}`)).thread.at(-1);
    check(`${at}: the agent gets the answer about that file`, sent.author === "human" && sent.about?.path === "options/b.m4a" && sent.about.label === "B · brighter", JSON.stringify(sent));
    await press(card.locator(".att-about"));
    check(`${at}: "About B" goes to its row, no viewer`, (await page.locator(".att-layer").count()) === 0 && (await play(1).evaluate((b) => b === document.activeElement)));
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `audio-options-${at.toLowerCase()}-chosen.png`) });

    // 6. mixed set
    const m = page.locator(`[data-comment="${mixed.id}"]`);
    await m.scrollIntoViewIfNeeded();
    check(`${at}: mixed set: 2 thumbnails, 1 player, 1 file row`, (await m.locator(".att-thumb").count()) === 2 && (await m.locator("[data-audio-option]").count()) === 1 && (await m.locator(".att-file").count()) === 1);
    check(`${at}: mixed set: the pictures load`, await until((id) => [...document.querySelectorAll(`[data-comment="${id}"] .att-media img`)].filter((i) => i.naturalWidth > 0).length === 2, mixed.id));
    await m.locator("[data-audio-option]").evaluate((e) => e.scrollIntoView({ block: "center" }));
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `audio-options-${at.toLowerCase()}-mixed.png`) });
    await press(m.locator("[data-compare]"));
    check(`${at}: Compare shows the pictures only`, /Compare · 2 files/.test(await page.locator(".att-compare").textContent()) && (await page.locator(".att-compare .att-thumb").count()) === 2);
    await press(page.locator(".att-compare .att-thumb").nth(1));
    check(`${at}: the second picture opens`, await page.locator(".att-layer .files-preview-name", { hasText: "two.png" }).waitFor({ timeout: 5000 }).then(() => true, () => false));
    await context.close();
  }

  // no peaks: the row still plays, with a plain bar
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.route("**/attachments/*/*/waveform*", (r) => r.fulfill({ status: 404, body: "{}" }));
  const page = await context.newPage();
  await page.goto(`${base}/?r=${STEM}`);
  const first = page.locator("[data-audio-option]").first();
  await first.waitFor({ timeout: 15000 });
  await first.locator(".ao-play").click();
  check("no peaks: plain progress bar that moves", (await first.locator(".ao-wave.plain .ao-bar").count()) === 1 && await page.waitForFunction(() => parseFloat(document.querySelector(".ao-bar > span")?.style.width) > 1, null, { timeout: 8000 }).then(() => true, () => false));
  await context.close();
} catch (e) {
  failed++;
  console.error(e);
} finally {
  await browser?.close();
  server?.kill();
  await rm(tmp, { recursive: true, force: true });
}
console.log(failed ? `FAIL (${failed})` : "PASS");
process.exit(failed ? 1 : 0);
