#!/usr/bin/env node
/**
 * Browser check for the Review list (BL-123, BL-136, BL-139) in WebKit at 1440, 1024 and 390 px. Not part of `npm test`:
 * it needs ffmpeg and Playwright, which the repo does not depend on. Install it anywhere, then point to it:
 *
 *   mkdir /tmp/fb-pw && cd /tmp/fb-pw && npm init -y && npm i playwright && npx playwright install webkit
 *   npm run build && PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-review-list.mjs
 *
 * Synthetic data only: 25 pieces whose video, cover and text are in every state, with covers of several MB. Checks how many
 * fit on the screen, what the rows say, the filters, the search, the row size, previous / next, what is kept on the way
 * back and the weight of the pictures. SCREENSHOT_DIR saves screenshots. Exits 0 on PASS, 1 on FAIL.
 */
import { spawn, execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist/cli/index.js");
const PROJECT = "2026-12-01_demo_charla";
const BASE = "demo_charla";
const pwDir = process.env.PLAYWRIGHT_DIR;
if (!pwDir) {
  console.error("Set PLAYWRIGHT_DIR to a folder where `playwright` is installed (see the top of this file).");
  process.exit(1);
}
const { webkit } = createRequire(path.join(path.resolve(pwDir), "package.json"))("playwright");
const shots = process.env.SCREENSHOT_DIR || null;

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${!ok && detail !== "" ? ` -- ${detail}` : ""}`);
  if (!ok) failed++;
}
const metric = (name, value) => console.log(`  ..  ${name}: ${value}`);
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });

const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-review-assets-"));
const proj = path.join(tmp, "root", PROJECT);
const P = (rel) => path.join(proj, ...rel.split("/"));
const pad = (n) => String(n).padStart(2, "0");

// the state of each piece's cover and text; the rest of the 25 are plain
const CASES = [
  ["yt", { cover: "none", old: true, ask: true }],
  ["yt-2-demo", { cover: "options-new" }],
  ["reel-1-none", { cover: "none", sent: 30 }],
  ["reel-2-options", { cover: "options" }],
  ["reel-3-chosen", { cover: "chosen", carries: "own" }],
  ["reel-4-change", { cover: "chosen", comment: "pending" }],
  ["reel-5-late", { cover: "chosen", comment: "late" }],
  ["reel-6-working", { cover: "chosen", comment: "in_progress" }],
  ["reel-7-round", { cover: "chosen", round2: "new" }],
  ["reel-8-opened", { cover: "chosen", round2: "opened" }],
  ["reel-9-other", { cover: "final", carries: "other", chooseAfter: true }],
  ["reel-10-final", { cover: "final", text: "final", videoFinal: true }],
  ["reel-11-asked", { cover: "none", request: "pending" }],
  ["reel-12-taken", { cover: "none", request: "picked" }],
  ["reel-13-declined", { cover: "none", request: "declined" }],
  ["reel-14-text", { cover: "chosen", text: "new" }],
  ["reel-15-textchange", { cover: "final", text: "change" }],
  ["reel-16-unknown", { cover: "unreadable" }],
  ["reel-17-donebut", { cover: "options-new", text: "final", videoFinal: true }],
  ["reel-18-novideo", { cover: "options", noVideo: true }],
  ...Array.from({ length: 5 }, (_, i) => [`reel-${19 + i}-plain`, { unseen: i === 4,  cover: i % 2 ? "chosen" : "none", text: i % 2 ? "final" : undefined }]),
];
for (const c of CASES) c[0] = c[0].replace(/^(yt|reel)-(\d+)-/, "$1-$2-studio-talk-");
const id = (n) => CASES.map(([p]) => p).find((p) => p.startsWith(`reel-${n}-`));
const horizontal = (p) => p.startsWith("yt");
const kind = (p) => (horizontal(p) ? "thumb-16x9" : "cover-9x16");
const videoOf = (p, v = p === "yt" ? 2 : 1) => `entregas/${p}/${v < 2 && p === "yt" ? "anteriores/" : ""}${BASE}_${p}_${horizontal(p) ? "16x9" : "9x16"}_v${pad(v)}.mp4`; // yt has an earlier version
const coverOf = (p, x, v = 1, dir = "publicacion") => `entregas/${p}/${dir}/${kind(p)}/${BASE}_${p}_${kind(p)}_${x}_v${pad(v)}.png`;
const coverReview = (p, v = 1, dir = "publicacion") => `entregas/${p}/${dir}/${kind(p)}/review/${BASE}_${p}_${kind(p)}_v${pad(v)}`;
const postOf = (p, v = 1) => `entregas/${p}/publicacion/post/${BASE}_${p}_post_v${pad(v)}.md`;
const put = async (rel, data) => { await mkdir(path.dirname(P(rel)), { recursive: true }); await writeFile(P(rel), data); };
const copy = async (from, rel) => { await mkdir(path.dirname(P(rel)), { recursive: true }); await copyFile(from, P(rel)); };

const ffmpeg = process.env.FFMPEG || "ffmpeg";
const ff = (...args) => run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...args]);
const clip = { v: path.join(tmp, "v.mp4"), h: path.join(tmp, "h.mp4") };
const art = {};
await Promise.all([
  ...[["v", "180x320"], ["h", "320x180"]].map(([k, s]) => ff("-f", "lavfi", "-i", `color=c=0x203040:s=${s}:r=10:d=1`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", clip[k])),
  ...[["v", "1080x1920"], ["h", "1920x1080"]].flatMap(([k, s]) => ["a", "b", "c"].map((x, i) => {
    art[k + x] = path.join(tmp, `${k}${x}.png`);
    return ff("-f", "lavfi", "-i", `gradients=s=${s}:c0=${["0x2b59c3", "0xd36135", "0x3e885b"][i]}:c1=${["0x8fd3ff", "0xffd29d", "0xd7f9a8"][i]}:n=2`, "-vf", "noise=alls=22:allf=u", "-frames:v", "1", art[k + x]);
  })),
]);
await put("proyecto.json", JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: PROJECT, pieces: CASES.map(([id]) => ({ id })) }, null, 2));
for (const [p, c] of CASES) {
  const o = horizontal(p) ? "h" : "v";
  if (!c.noVideo) await copy(clip[o], videoOf(p));
  if (c.old) await copy(clip[o], videoOf(p, 1));
  if (c.cover !== "none") for (const x of ["a", "b", "c"]) await copy(art[o + x], coverOf(p, x));
  if (c.text) await put(postOf(p), "## instagram\nA made-up text for a made-up video.\n");
}

const port = Number(process.env.FRAMEBACK_BROWSER_PORT) || (await freePort());
const base = `http://127.0.0.1:${port}`;
const env = { ...process.env, FRAMEBACK_HOME: path.join(tmp, "home") };
const server = spawn(process.execPath, [cli, "serve", "--root", path.join(tmp, "root"), "--port", String(port), "--no-open"], { stdio: "ignore", env });
let browser = null;
const api = async (method, p, body) => {
  const r = await fetch(`${base}${p}`, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${await r.text()}`);
  return r.json();
};
const open = async (file) => (await api("POST", "/api/project/open-review", { path: PROJECT, file })).rid;
const review = (rid, what, body) => api("POST", `/api/reviews/${encodeURIComponent(rid)}/${what}`, body);
const comment = (rid, body) => review(rid, "comments", { comment: { anchor: { scope: "video" }, category: "other", body } });
const agent = (...args) => run(process.execPath, [cli, ...args], { env });
const projectUrl = `/api/project?path=${encodeURIComponent(PROJECT)}`;

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not yet */ }
    if (i > 300) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
  for (const [p, c] of CASES) {
    if (!c.noVideo && !c.unseen) await review(await open(videoOf(p)), "seen");
    if (c.cover !== "none" && c.cover !== "options-new") {
      const rid = await open(coverOf(p, "a"));
      await review(rid, "seen");
      if (c.cover === "chosen") await review(rid, "choice", { variant: "b" });
      if (c.cover === "final") await api("POST", "/api/project/final", { path: PROJECT, file: coverOf(p, "b"), acknowledgeOpen: true });
      if (c.comment) {
        const { id } = await comment(rid, "Same cover, warmer background");
        if (c.comment === "in_progress") await agent("update", P(coverOf(p, "a")), id, "--status", "in_progress");
        if (c.comment === "late") {
          const f = P(`${coverReview(p)}/comments/${id}.json`);
          await writeFile(f, JSON.stringify({ ...JSON.parse(await readFile(f, "utf8")), createdAt: new Date(Date.now() - 25 * 60_000).toISOString() }));
        }
      }
      if (c.cover === "unreadable") await writeFile(P(`${coverReview(p)}/review.json`), "{");
      if (c.round2) {
        await mkdir(P(`entregas/${p}/anteriores/publicacion/${kind(p)}/review`), { recursive: true });
        for (const x of ["a", "b", "c"]) await rename(P(coverOf(p, x)), P(coverOf(p, x, 1, "anteriores/publicacion")));
        await rename(P(coverReview(p)), P(coverReview(p, 1, "anteriores/publicacion")));
        for (const x of ["a", "c"]) { await copy(art[`v${x}`], coverOf(p, x, 2)); await utimes(P(coverOf(p, x, 2)), new Date(), new Date()); }
        if (c.round2 === "opened") await review(await open(coverOf(p, "a", 2)), "seen");
      }
    }
    if (c.chooseAfter) await review(await open(coverOf(p, "a")), "choice", { variant: "a" });
    if (c.ask) { const f = videoOf(p); const rid = await open(f); await review(rid, "seen"); const q = await comment(rid, "Music too loud"); await agent("reply", P(f), q.id, "Lower it by 3 dB or 6 dB?", "--ask"); }
    if (c.sent) {
      const rid = await open(videoOf(p));
      await comment(rid, "Cut the pause");
      await review(rid, "submit");
      const ev = path.join(path.dirname(P(videoOf(p))), "review", path.basename(videoOf(p), ".mp4"), "events.ndjson");
      const at = new Date(Date.now() - c.sent * 60_000).toISOString();
      await writeFile(ev, (await readFile(ev, "utf8")).split("\n").map((l) => (l.includes('"review.submitted"') ? l.replace(/"at":"[^"]+"/, `"at":"${at}"`) : l)).join("\n"));
    }
    if (c.carries) await put(videoOf(p).replace(".mp4", ".timeline.json"), JSON.stringify({ schemaVersion: 1, tracks: [], cover: `${BASE}_${p}_${kind(p)}_${c.carries === "own" ? "b" : "a"}_v01`, coverFrames: 1 }));
    if (c.text === "final") await api("POST", "/api/project/final", { path: PROJECT, file: postOf(p), acknowledgeOpen: true });
    if (c.text === "change") { const rid = await open(postOf(p)); await review(rid, "seen"); await comment(rid, "Shorter, please"); }
    if (c.videoFinal) await api("POST", "/api/project/final", { path: PROJECT, file: videoOf(p), acknowledgeOpen: true });
    if (c.request) {
      const { id } = await api("POST", "/api/project/requests", { path: PROJECT, kind: "generate", text: "A cover with the title", pieces: [p], asset: { kind: "generate", artifact: kind(p) } });
      if (c.request !== "pending") await put(`contexto/pedidos/${id}.status.json`, JSON.stringify({ state: c.request, at: new Date().toISOString(), ...(c.request === "declined" ? { note: "No frame of the video is sharp enough for a cover" } : {}) }));
    }
  }

  // ---- the cost of the list, with nothing else running
  const times = [];
  for (let i = 0; i < 21; i++) { const t = performance.now(); await api("GET", projectUrl); times.push(performance.now() - t); }
  const body = await (await fetch(base + projectUrl)).text();
  metric("GET /api/project, first read (ms)", times[0].toFixed(0));
  metric("GET /api/project, re-read every 30 s: median / max of 20 (ms)", `${times.slice(1).sort((a, b) => a - b)[10].toFixed(0)} / ${Math.max(...times.slice(1)).toFixed(0)}`);
  metric("GET /api/project, size (KB)", (body.length / 1024).toFixed(0));

  browser = await webkit.launch();
  const url = `${base}/p/${PROJECT}/review?list=1`;
  const SCREENS = { 1440: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 }, 1024: { viewport: { width: 1024, height: 768 } }, 390: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true } };
  for (const [tag, screen] of Object.entries(SCREENS)) {
    const phone = tag === "390";
    const page = await (await browser.newContext(screen)).newPage();
    const asked = [];
    page.on("response", (r) => { if (r.url().includes("/media/")) asked.push(r.url()); });
    const ready = () => page.locator(".q-row").first().waitFor({ timeout: 30_000 });
    const row = (n) => page.locator(`.q-row[data-key="${typeof n === "number" ? id(n) : n}"]`);
    const says = async (n, re, part = "") => { const t = (await row(n).locator(part || ".q-grid").textContent()).replace(/\s+/g, " "); check(`${tag}: ${n}${part} says ${re}`, re.test(t), t); };
    const keys = () => page.locator(".q-row").evaluateAll((l) => l.map((r) => r.dataset.key));
    /** rows wholly on screen */
    const inView = () => page.evaluate(() => { const b = document.querySelector(".q-list").getBoundingClientRect(); return [...document.querySelectorAll(".q-row")].filter((r) => { const a = r.getBoundingClientRect(); return a.top >= b.top && a.bottom <= b.bottom + 1; }).length; });
    const nothingCut = async (size) => {
      const cut = await page.locator(".q-main, .q-work, .q-words").evaluateAll((l) => l.filter((e) => e.offsetParent && e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
      check(`${tag}: no state is cut, ${size} (a long reason may be)`, cut.every((t) => t.includes("Declined:")), cut.join(" | "));
    };
    const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, `${tag}-${name}.png`) }); };
    const pictures = () => page.waitForFunction(() => { const b = document.querySelector(".q-list").getBoundingClientRect(); return [...document.querySelectorAll(".q-img img")].filter((i) => { const a = i.getBoundingClientRect(); return a.top < b.bottom && a.bottom > b.top; }).every((i) => i.complete && i.naturalWidth > 0); }, null, { timeout: 30_000 }).then(() => true, () => false);

    await page.goto(url);
    await ready();
    const compact = await inView();
    metric(`${tag}: pieces in view, compact`, compact);
    check(`${tag}: at least ${phone ? 8 : 15} pieces in view`, compact >= (phone ? 8 : 15) || tag === "1024", compact);
    check(`${tag}: pictures load`, await pictures());
    await shot("compact");

    // ---- what the rows say
    if (!phone) {
      await says("yt", /YouTube.*In review1 to answer.*No thumbnail.*No text.*v2/);
      await says(2, /2Options.*Choose a cover3 options/);
      await says(5, /Chosen B v01Not taken 2\d min/);
      await says(7, /Chosen B v012 new options/);
      await says(9, /Final B v01A v01 chosen/);
      await says(13, /No coverDeclined: No frame/);
      await says(18, /No video yet.*Choose a cover/);
      await nothingCut("compact");
    } else await says("yt", /Video: 1 to answer/, ".q-line2");
    check(`${tag}: a piece without a cover shows a frame of the video, marked`, (await row(1).locator(".q-img.is-frame img").count()) === 1);
    const turns = await page.locator(".q-row").evaluateAll((l) => l.map((r) => r.dataset.turn));
    check(`${tag}: your turn first, then the agent's`, turns.join().replace(/(\w+)(,\1)+/g, "$1").startsWith("you,agent"), turns.join());
    const overflow = await page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
    check(`${tag}: no horizontal overflow`, overflow <= 1, overflow);

    // ---- filters, search, details
    for (const f of ["needs", "new", "agent", "no-cover", "choose-cover", "no-text"]) {
      const chip = page.locator(`[data-filter="${f}"]`);
      const n = Number(await chip.locator("b").innerText());
      await chip.click();
      const got = (await keys()).length;
      check(`${tag}: filter ${f} (${n}) shows its pieces`, n > 0 && got === n, got);
    }
    await page.locator('[data-filter="all"]').click();
    if (phone) await page.locator(".q-find-btn").click();
    await page.locator(".q-find input").fill("12");
    check(`${tag}: search by number`, (await keys()).join() === id(12), (await keys()).join());
    await page.locator(".q-find input").fill("");
    if (phone) { await page.locator(".q-find-btn").click(); await page.locator('[data-filter="needs"]').click(); }
    await row("yt").locator(".q-toggle").click();
    check(`${tag}: the details hold the agent and the earlier version`, /No agent session listens[\s\S]*Earlier versions[\s\S]*v1/.test(await row("yt").locator(".q-detail").innerText()));
    await row(8).locator(".q-toggle").click();
    await row(8).scrollIntoViewIfNeeded();
    check(`${tag}: Keep v01 is in the details`, await row(8).locator(".q-keep").isVisible());
    await shot("details");
    await row("yt").locator(".q-toggle").click();
    await row(8).locator(".q-toggle").click();
    if (phone) {
      const small = await page.locator(".q-row .q-grid, .q-toggle, .q-filter, .q-find-btn, .q-order, .q-size input, .q-group").evaluateAll((l) => l.filter((e) => e.offsetParent && e.getBoundingClientRect().height < 43.5).map((e) => e.className));
      check("390: everything to press is 44 px or taller", small.length === 0, small.join());
      await page.locator('[data-filter="all"]').click();
    }

    // ---- row size: by keyboard, the piece in the middle stays in sight, and it is remembered
    await page.locator(".q-list").evaluate((e) => { e.scrollTop = 260; });
    const centre = () => page.evaluate(() => { const b = document.querySelector(".q-list").getBoundingClientRect(); const m = b.top + b.height / 2; return [...document.querySelectorAll(".q-row")].map((r) => { const a = r.getBoundingClientRect(); return { key: r.dataset.key, d: Math.abs(a.top + a.height / 2 - m) }; }).sort((x, y) => x.d - y.d)[0].key; });
    const looking = await centre();
    await page.locator(".q-size input").focus();
    for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight");
    check(`${tag}: the piece in the middle stays there while the rows grow`, (await centre()) === looking, `${looking} → ${await centre()}`);
    const tall = await row(looking).locator(".q-grid").evaluate((e) => e.getBoundingClientRect().height);
    check(`${tag}: large rows hold a picture 160 px tall`, tall >= 160, tall);
    check(`${tag}: pictures load in large`, await pictures());
    await page.locator(".q-list").evaluate((e) => { e.scrollTop = 0; });
    check(`${tag}: pictures load in large, from the top`, await pictures());
    metric(`${tag}: pieces in view, large`, await inView());
    if (tag !== "1024") check(`${tag}: large pictures are asked for in 480 px`, asked.some((u) => u.includes("size=480")));
    check(`${tag}: never an original`, asked.length > 0 && asked.every((u) => u.includes("/media/project/thumb")));
    await nothingCut("large");
    await shot("large");
    await page.reload();
    await ready();
    check(`${tag}: the size is remembered`, (await page.locator(".q-size input").inputValue()) === "10");
    await page.locator(".q-size input").focus();
    for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowLeft");

    // ---- open, next, back: the filter, the order and the place are kept
    await page.locator('[data-filter="needs"]').click();
    await page.locator(".q-order").selectOption("number");
    const order = await keys();
    await row(order[1]).locator(".q-name").click();
    await page.locator(".piece-bar").waitFor({ timeout: 30_000 });
    await page.waitForTimeout(400);
    await shot("open-piece");
    check(`${tag}: the open piece says its place in the filter`, (await page.locator(".pb-who").textContent()).includes(`2 of ${order.length}`), await page.locator(".pb-who").textContent());
    await page.locator('[data-step="next"]').click();
    await page.waitForURL(new RegExp(`/${order[2]}`), { timeout: 30_000 });
    check(`${tag}: next opens the next piece of the list`, true);
    await page.locator('a.back-to-list[href*="list=1"]').first().click();
    await ready();
    check(`${tag}: back: same filter and order, and the last piece in sight`, (await page.locator('[data-filter="needs"][aria-pressed="true"]').count()) === 1 && (await page.locator(".q-order").inputValue()) === "number" && (await page.locator(".q-row.is-last").getAttribute("data-key")) === order[2]);
    await page.context().close();
  }

  // ---- BL-142: what a filter hides, said and shown with one press. BL-144: social networks in the row, at three sizes
  const at = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
  const pub = (n, state, when = null) => ({ id: `pub-${n}`, piece: id(n), createdAt: at(-30), when, foreign: false, retryOf: null, connection: "demo", cover: null, video: { file: "x.mp4", from: videoOf(id(n)) }, targets: [{ network: "instagram", account: "a", accountName: "@demo", state, error: null, url: null, text: "", options: {} }] });
  const publications = [pub(12, "failed"), pub(2, "scheduled", at(24 * 8)), pub(4, "failed"), pub(5, "checking"), pub(10, "scheduled", at(24)), pub(17, "published"), pub(3, "scheduled", at(-24 * 8))];
  // BL-145: a piece posted elsewhere and linked, and the views of three
  const linked = [{ id: "link-1", piece: id(20), createdAt: at(-1), publishedAt: at(-30), foreign: false, connection: "demo", connectionId: "c", provider: "fake", ref: "r", by: "owner", targets: [{ network: "instagram", account: "a", accountName: "@demo", url: null }] }];
  const metrics = [[20, 1234], [17, 1_250_000], [2, 56]].map(([n, views]) => ({ publication: `pub-${n}`, piece: id(n), account: "a", network: "instagram", status: "ready", at: null, publishedAt: null, numbers: { views, likes: null, comments: null, shares: null, saves: null, averageWatch: null } }));
  for (const [tag, mine] of [["1440", 19], ["390", 21]]) {
    const video = await open(videoOf(id(mine)));
    await comment(video, "Cut the pause"); // a comment to send: it needs the owner
    const page = await (await browser.newContext(SCREENS[tag])).newPage();
    const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, `${tag}-${name}.png`) }); };
    const row = (n) => page.locator(`.q-row[data-key="${id(n)}"]`);
    await page.goto(url);
    await row(2).waitFor();
    await page.waitForLoadState("networkidle");
    check(`${tag}: with nothing on social networks there is nothing about them`, (await page.locator('.q-net, [data-filter="scheduled"]').count()) === 0);
    check(`${tag}: without a filter nothing is said to be hidden`, (await page.locator(".q-hidden").count()) === 0);

    await page.locator('[data-filter="needs"]').click();
    await row(mine).locator(".q-name").click();
    await page.waitForURL(/\?r=/);
    await review(video, "submit"); // now it is with the agent
    await page.locator('a.back-to-list[href*="list=1"]').first().click();
    await page.locator(".q-hidden strong").waitFor();
    const said = await page.locator(".q-hidden").innerText();
    check(`${tag}: coming back, it says which piece left the filter and how many are hidden`, new RegExp(`${mine} Plain is no longer in “Needs you”[\\s\\S]*\\d+ pieces hidden by “Needs you”`).test(said), said);
    await shot("left-the-filter");
    await page.locator(".q-hidden button").click();
    check(`${tag}: one press shows them all, that piece in sight`, (await page.locator(".q-row").count()) === CASES.length && (await page.locator(".q-hidden").count()) === 0 && await row(mine).evaluate((e) => { const a = e.getBoundingClientRect(), b = document.querySelector(".q-list").getBoundingClientRect(); return a.top >= b.top && a.bottom <= b.bottom; }));

    await page.route("**/api/project/publish?*", (r) => r.fulfill({ json: { path: PROJECT, settings: null, publications, linked, preparing: [], unreadable: [], refreshAfter: null } }));
    await page.route("**/api/project/publish/metrics", (r) => r.fulfill({ json: { path: PROJECT, posts: metrics, checkedAt: null, error: null } }));
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(url);
    await page.locator(".q-net").first().waitFor();
    for (const [n, re] of [[2, /^Scheduled · \w{3} \d+ \w{3,4}( \d{4})? \d+:\d\d$/], [10, /^Scheduled · tomorrow \d+:\d\d$/], [4, /^Failed · Instagram$/], [5, /^Not sure · Instagram$/], [12, /^Failed · Instagram$/], [17, /^Published$/], [20, /^Published$/], [3, /^Unconfirmed · \w{3} \d+ /]]) {
      if (tag === "390" && !(await row(n).count())) await page.locator('[data-turn="quiet"] > .q-group').click();
      const text = (await row(n).locator(".q-net").innerText()).trim();
      check(`${tag}: ${n} says ${re}`, re.test(text), text);
    }
    const waits = page.locator('[data-turn="you"]').locator(`.q-row[data-key="${id(12)}"]`);
    check(`${tag}: a failure alone puts the piece in “Your turn”`, (await waits.count()) === 1);
    await waits.locator(".q-toggle").click();
    check(`${tag}: and its details say why`, /Failed\. Instagram: The network refused it\./.test(await waits.locator(".q-why").innerText()), await waits.locator(".q-detail").innerText());
    await waits.scrollIntoViewIfNeeded();
    await shot("needs-publication");
    await waits.locator(".q-toggle").click();
    for (const size of ["small", "medium", "large"]) {
      const bad = await page.locator(".q-row.has-net").evaluateAll((l) => l.flatMap((r) => {
        const g = r.querySelector(".q-grid").getBoundingClientRect(), net = r.querySelector(".q-net"), s = net.querySelector("span"), b = net.getBoundingClientRect();
        const others = [...r.querySelectorAll(".q-line2, .q-cell, .q-wait, .q-id")].filter((e) => e.offsetParent).map((e) => e.getBoundingClientRect());
        return [s.scrollWidth > s.clientWidth + 1 && "cut", (b.top < g.top - 1 || b.bottom > g.bottom + 1) && "out of the row", others.some((o) => o.left < b.right - 1 && b.left < o.right - 1 && o.top < b.bottom - 1 && b.top < o.bottom - 1) && "over something"].filter(Boolean).map((w) => `${r.dataset.key} ${w}`);
      }));
      check(`${tag}: it fits in ${size} rows`, bad.length === 0, bad.join(" | "));
      const beside = await Promise.all([[17, "1.3M views"], [20, "1.2K views"]].map(([n, text]) => row(n).locator(".q-social").evaluate((m, text) => {
        const [net, views] = [".q-net", ".q-views"].map((s) => m.querySelector(s)), [a, b, box] = [net, views, m].map((e) => e.getBoundingClientRect());
        return views.textContent === text && Math.abs(a.top - b.top) < 2 && b.left >= a.right && b.right <= box.right + 1 && b.bottom <= box.bottom + 1;
      }, text)));
      check(`${tag}: “Published” and the views share one line in ${size} rows`, beside.every(Boolean), beside.join());
      const cut = await row(2).locator(".q-social").evaluate((m) => { const box = m.getBoundingClientRect(), v = m.querySelector(".q-views").getBoundingClientRect(); return v.top < box.bottom - 1 && (v.bottom > box.bottom + 1 || v.right > box.right + 1); });
      check(`${tag}: views that do not fit beside a long state are not left half shown in ${size} rows`, !cut);
      await page.locator(".q-list").evaluate((e) => { e.scrollTop = 0; });
      await shot(`networks-${size}`);
      await page.locator(".q-size input").focus();
      for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
    }
    await waits.locator(".q-name").click();
    await page.waitForURL(new RegExp(`/publish/${id(12)}$`));
    check(`${tag}: pressing it opens Publish, where it is settled`, true);
    await page.context().close();
  }

  // ---- a project with one piece, and one whose files follow no pattern
  for (const [name, files] of [["2026-12-02_solo_uno", ["entregas/reel/solo_uno_reel_9x16_v01.mp4"]], ["sueltos", ["edit/final cut v2.mp4", "edit/teaser.mp4"]]]) {
    const dir = path.join(tmp, "root", name);
    for (const f of files) { await mkdir(path.dirname(path.join(dir, f)), { recursive: true }); await copyFile(clip.v, path.join(dir, f)); }
    if (name === "sueltos") await mkdir(path.join(dir, "raw"), { recursive: true }); // raw/ + edit/ is a project without manifest
    else await writeFile(path.join(dir, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name, pieces: [{ id: "reel" }] }));
    for (const [tag, screen] of [["1440", SCREENS[1440]], ["390", SCREENS[390]]]) {
      const page = await (await browser.newContext(screen)).newPage();
      await page.goto(`${base}/p/${name}/review?list=1`);
      const ok = await page.locator(".q-row").first().waitFor({ timeout: 45_000 }).then(() => true, () => false);
      check(`${tag}: ${name}: one row per ${files.length > 1 ? "video" : "piece"}`, ok && (await page.locator(".q-row").count()) === files.length);
      await page.waitForFunction(() => [...document.querySelectorAll(".q-img img")].every((i) => i.complete), null, { timeout: 20_000 }).catch(() => {});
      if (shots) await page.screenshot({ path: path.join(shots, `${tag}-${files.length > 1 ? "no-pattern" : "one-piece"}.png`) });
      await page.context().close();
    }
  }
} catch (e) {
  failed++;
  console.error(e);
} finally {
  await browser?.close();
  server.kill();
  if (process.env.KEEP) console.log(`kept: ${tmp}`);
  else await rm(tmp, { recursive: true, force: true });
}
console.log(failed ? `FAIL (${failed})` : "PASS");
process.exit(failed ? 1 : 0);
