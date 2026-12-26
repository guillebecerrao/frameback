#!/usr/bin/env node
/**
 * Browser check for the commentable transcript (BL-119), in WebKit with a desktop and an iPhone 13 viewport.
 * Not part of `npm test`: it needs Playwright (not a dependency of Frameback) and ffmpeg. Install Playwright in a
 * throwaway folder and point this script at it:
 *
 *   npm run build
 *   (mkdir -p /tmp/fb-pw && cd /tmp/fb-pw && npm init -y >/dev/null && npm i playwright && npx playwright install webkit)
 *   PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-transcript.mjs
 *
 * Synthetic data only: a 100-minute silent video and a two-speaker transcript ("host" / "guest", with a label map).
 * The review is created BEFORE the sidecar exists (the case that showed nothing), then:
 *   desktop  1. the Script pane says there is no script and offers "New transcript available: Load it";
 *            2. Load it: the Transcript view lists the turns, "Host:" / "Guest:" in two colours, in time order;
 *            3. clicking a word seeks there and lights it, and its turn is highlighted; clicking a name seeks to the turn;
 *            4. selecting words + "Comment on selection" saves a §8.6 `transcript` comment (two of them);
 *   (the sidecar is rewritten: the words of one commented stretch change)
 *   iPhone   5. the notice offers the updated transcript; loading it keeps one comment (underlined) and reports the other
 *               as detached (the card says so);
 *            6. performance: time to show the transcript, words in the DOM (virtualized), frame times while scrolling
 *               through the 100 minutes, and a jump to the last minute.
 * FRAMEBACK_BROWSER_PORT picks the port (default: a free one); SCREENSHOT_DIR saves a desktop and an iPhone screenshot.
 * Exits 0 on PASS, 1 on FAIL.
 */
import { spawn, execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist/cli/index.js");
const SECONDS = 6000; // 100 minutes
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
const metrics = [];
const metric = (name, value) => { metrics.push([name, value]); console.log(`  ..  ${name}: ${value}`); };

/** Two speakers taking turns of 40–80 words, ~2.5 words/s; word i is "w<i>" so the test can find any word. */
function conversation({ changeFrom = -1, changeTo = -1 } = {}) {
  const items = [];
  let t = 0.4, i = 0, turn = 0;
  while (t < SECONDS - 2) {
    const speaker = turn % 2 === 0 ? "host" : "guest";
    const len = 40 + ((turn * 17) % 41);
    for (let k = 0; k < len && t < SECONDS - 2; k++, i++) {
      const word = i >= changeFrom && i <= changeTo ? `x${i}` : `w${i}`;
      items.push({ id: `word:${i}`, type: "word", start: Math.round(t * 1000) / 1000, end: Math.round((t + 0.3) * 1000) / 1000, label: k === len - 1 ? `${word}.` : word, meta: { speaker } });
      t += 0.4;
    }
    t += 0.8;
    turn++;
  }
  return {
    schemaVersion: 1, video: `${STEM}.mp4`, duration: SECONDS, origin: "synthetic",
    speakers: { host: { label: "Host" }, guest: { label: "Guest" } },
    tracks: [
      { id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "range:0", type: "range", start: 0, end: SECONDS, label: "conversation" }] },
      { id: "words", label: "Words", kind: "segments", items },
    ],
  };
}

const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-transcript-"));
const video = path.join(tmp, `${STEM}.mp4`);
const sidecar = path.join(tmp, `${STEM}.timeline.json`);
await run(process.env.FFMPEG || "ffmpeg", [
  "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=0x203040:s=320x180:r=2:d=${SECONDS}`,
  "-c:v", "libx264", "-preset", "ultrafast", "-tune", "stillimage", "-g", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", video,
], { maxBuffer: 1 << 24 });

const port = Number(process.env.FRAMEBACK_BROWSER_PORT) || (await freePort());
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [cli, "open", video, "--port", String(port), "--no-open"], { stdio: "ignore", env: { ...process.env, FRAMEBACK_HOME: path.join(tmp, "home") } });
const browser = await webkit.launch();
const api = async (p, init) => (await fetch(`${base}${p}`, init)).json();

/** Show the script pane: the Split view on desktop, the Script tab of the sheet on the phone. */
async function openScript(page, phone) {
  if (phone) {
    const tab = page.getByRole("tab", { name: "Script" });
    await tab.waitFor({ timeout: 15000 });
    await tab.click();
  } else {
    await page.locator('.viewbar button', { hasText: "Split" }).click();
  }
  await page.locator(".script-pane").last().waitFor({ state: "visible" });
}
const pane = (page) => page.locator(".script-pane:visible");
const videoTime = (page) => page.evaluate(() => document.querySelector("video")?.currentTime ?? -1);

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not yet */ }
    if (i > 150) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
  for (let i = 0; !(await api("/api/reviews")).some((r) => r.rid === STEM); i++) {
    if (i > 150) throw new Error("the review was not created");
    await new Promise((r) => setTimeout(r, 100));
  }
  check("the review was created without a timeline", (await api(`/api/reviews/${STEM}`)).timeline === null);
  // the producer writes the sidecar AFTER the review was created
  const first = conversation();
  await writeFile(sidecar, JSON.stringify(first));
  const words = first.tracks[1].items;

  // ------------------------------------------------------------------ desktop
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(`${base}/?r=${STEM}`);
    await openScript(page, false);
    const p = pane(page);
    check("desktop: no script yet, said plainly", (await p.locator('[data-empty="no-script"]').count()) === 1);
    const notice = p.locator("[data-sidecar-notice]");
    await notice.waitFor({ timeout: 20000 }).catch(() => {});
    check("desktop: the late transcript is offered", (await notice.count()) === 1 && /New transcript available/.test(await notice.textContent()));
    await p.locator("[data-load-sidecars]").click();
    const done = p.locator("[data-sidecar-result]");
    await done.waitFor({ timeout: 10000 });
    check("desktop: loaded", /Loaded the new transcript/.test(await done.textContent()));
    await p.locator(".sp-turn").first().waitFor({ timeout: 10000 });
    const names = await p.locator(".sp-turn.head .sp-spk").evaluateAll((els) => els.slice(0, 4).map((e) => [e.textContent, getComputedStyle(e).color]));
    check("desktop: turns read Host: / Guest: in order", names.map((n) => n[0]).join(" ") === "Host: Guest: Host: Guest:", JSON.stringify(names));
    check("desktop: one colour per speaker", names[0][1] === names[2][1] && names[1][1] === names[3][1] && names[0][1] !== names[1][1], JSON.stringify(names));
    check("desktop: Transcript view is the default without a script", (await p.locator('[data-script-mode="transcript"][aria-pressed="true"]').count()) === 1);

    // click a word: seek + lit + its turn highlighted
    const gi = 50;
    await p.locator(`[data-w="${gi}"]`).click();
    await page.waitForTimeout(400);
    const t = await videoTime(page);
    check(`desktop: clicking a word seeks there (${t.toFixed(2)} s)`, Math.abs(t - words[gi].start) < 0.6, `expected ~${words[gi].start}`);
    check("desktop: the word is lit", (await p.locator(`[data-w="${gi}"].is-now`).count()) === 1);
    check("desktop: its turn is highlighted", (await p.locator(".sp-turn.is-turn").count()) >= 1 && (await p.locator(`.sp-turn.is-turn [data-w="${gi}"]`).count()) === 1);
    // click the third name: seek to the start of that turn
    const third = p.locator(".sp-turn.head .sp-spk").nth(2);
    const seekTo = Number(await third.getAttribute("data-seek"));
    await third.click();
    await page.waitForTimeout(400);
    check("desktop: clicking a name seeks to its turn", Math.abs((await videoTime(page)) - seekTo) < 0.6);

    // comment on two selections of words (mouse selection + "Comment on selection")
    for (const [a, b, body] of [[41, 44, "Slow this down"], [300, 303, "Cut this aside"]]) {
      if (!(await p.locator(`[data-w="${a}"]`).count())) {
        // outside the rendered window: the pane follows the playhead there
        await page.evaluate((t) => { document.querySelector("video").currentTime = t; }, words[a].start);
        await p.locator(`[data-w="${a}"]`).waitFor({ timeout: 5000 });
      }
      await p.locator(`[data-w="${a}"]`).evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(200);
      await p.evaluate((_, [a, b]) => {
        const r = document.createRange();
        r.setStart(document.querySelector(`[data-w="${a}"]`).firstChild, 0);
        const end = document.querySelector(`[data-w="${b}"]`).firstChild;
        r.setEnd(end, end.length);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      }, [a, b]);
      const btn = page.locator(".sp-selbtn");
      await btn.waitFor({ timeout: 5000 });
      await btn.click();
      const form = page.locator('form[aria-label="New comment"]');
      await form.waitFor({ timeout: 5000 });
      await form.locator("textarea").fill(body);
      await form.locator('button[type="submit"]').click();
      await page.waitForTimeout(500);
    }
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, "transcript-desktop.png") });
    const comments = await api(`/api/reviews/${STEM}/comments`);
    const tc = comments.filter((c) => c.anchor.target?.kind === "transcript");
    check("desktop: two transcript comments saved (§8.6 target, quote = the words)", tc.length === 2 && tc[0].anchor.target.quote === "w41 w42 w43 w44" && tc[1].anchor.target.quote === "w300 w301 w302 w303", JSON.stringify(tc.map((c) => c.anchor.target)));
    check("desktop: the commented words are underlined", (await p.locator(`[data-w="300"].cm`).count()) === 1 && (await p.locator(`[data-w="303"].cm`).count()) === 1);
    await context.close();
  }

  // the producer rewrites the sidecar: the words of the second commented stretch change
  await writeFile(sidecar, JSON.stringify(conversation({ changeFrom: 298, changeTo: 305 })));

  // ------------------------------------------------------------------ iPhone
  {
    const context = await browser.newContext({ ...devices["iPhone 13"] });
    const page = await context.newPage();
    await page.goto(`${base}/?r=${STEM}`);
    await openScript(page, true);
    const p = pane(page);
    const notice = p.locator("[data-sidecar-notice]");
    await notice.waitFor({ timeout: 20000 }).catch(() => {});
    check("iPhone: the updated transcript is offered", (await notice.count()) === 1 && /Updated transcript available/.test(await notice.textContent()));
    await p.locator("[data-load-sidecars]").tap();
    const done = p.locator("[data-sidecar-result]");
    await done.waitFor({ timeout: 10000 });
    const text = await done.textContent();
    check("iPhone: one comment kept its place, one reported detached", /1 comment on the script kept its place/.test(text) && /1 comment no longer matches/.test(text) && /c-0002/.test(text), text);
    const after = await api(`/api/reviews/${STEM}/comments`);
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, "transcript-iphone.png") });
    check("iPhone: the files agree (kept: no flag; detached: missing)", !after[0].anchor.target.missing && after[1].anchor.target.missing === true, JSON.stringify(after.map((c) => c.anchor.target)));

    // performance on the phone: open the Script tab fresh and time the transcript
    await page.reload();
    const t0 = Date.now();
    await openScript(page, true);
    await pane(page).locator(".sp-turn").first().waitFor({ timeout: 15000 });
    metric("iPhone: transcript shown after the tab is tapped (ms)", Date.now() - t0);
    const q = pane(page);
    const inDom = await q.locator("[data-w]").count();
    metric("iPhone: words in the DOM (of " + words.length + ")", inDom);
    check("iPhone: virtualized (< 1 500 words in the DOM)", inDom > 0 && inDom < 1500, String(inDom));
    check("iPhone: names shown", (await q.locator(".sp-turn.head .sp-spk").first().textContent()) === "Host:");
    check("iPhone: the kept comment is underlined", (await q.locator('[data-w="41"].cm').count()) === 1);

    const scroll = await q.locator(".sp-scroller").evaluate(async (sc) => {
      const frames = [];
      let last = performance.now();
      const total = sc.scrollHeight;
      const steps = 120;
      for (let i = 1; i <= steps; i++) {
        sc.scrollTop = (total * i) / steps;
        sc.dispatchEvent(new Event("scroll"));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const now = performance.now();
        frames.push(now - last);
        last = now;
      }
      frames.sort((a, b) => a - b);
      return { steps, median: frames[Math.floor(frames.length / 2)], p95: frames[Math.floor(frames.length * 0.95)], max: frames[frames.length - 1], words: sc.querySelectorAll("[data-w]").length, height: total };
    });
    metric("iPhone: scroll through 100 min in 120 jumps, ms per jump (2 frames) median / p95 / max", `${scroll.median.toFixed(1)} / ${scroll.p95.toFixed(1)} / ${scroll.max.toFixed(1)}`);
    check("iPhone: scrolling stays smooth (p95 of a 2-frame jump < 100 ms)", scroll.p95 < 100, JSON.stringify(scroll));
    check("iPhone: still virtualized at the end", scroll.words < 1500, String(scroll.words));

    const t1 = Date.now();
    const lastWord = words.length - 10;
    await page.evaluate((t) => { const v = document.querySelector("video"); v.currentTime = t; }, words[lastWord].start + 0.05);
    await q.locator(`[data-w="${lastWord}"].is-now`).waitFor({ timeout: 5000 }).catch(() => {});
    const lit = await q.locator(`[data-w="${lastWord}"].is-now`).count();
    metric("iPhone: jump to the last minute, word lit after (ms)", Date.now() - t1);
    check("iPhone: following the playhead to the last minute lights the word", lit === 1);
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
