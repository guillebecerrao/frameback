#!/usr/bin/env node
/**
 * Browser check for the history of results (BL-152), in WebKit at 1440 px and on an iPhone 13 (390 px), with the fake provider: it
 * publishes nothing and opens no connection. Not part of `npm test`: it needs Playwright and ffmpeg, like
 * scripts/browser-metrics.mjs:
 *
 *   npm run build && PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-history.mjs
 *
 * Synthetic data only: a post made elsewhere is linked and the server takes its readings by itself, with no page open → a longer
 * history with a missed mark, a late and a recovered reading and days without any → the export → the post unlinked and linked to the right piece → a damaged file → without the
 * connection the history stays. SCREENSHOT_DIR saves the screenshots.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!process.env.PLAYWRIGHT_DIR) {
  console.error("Set PLAYWRIGHT_DIR to a folder where `playwright` is installed.");
  process.exit(1);
}
const { webkit, devices } = createRequire(path.join(path.resolve(process.env.PLAYWRIGHT_DIR), "package.json"))("playwright");
const shots = process.env.SCREENSHOT_DIR || null;
if (shots) await mkdir(shots, { recursive: true });
let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${!ok && detail !== "" ? ` -- ${detail}` : ""}`);
  if (!ok) failed++;
};
const port = await new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const DAY = 86_400_000;
const PROJECT = "2026-12-01_demo_talk";
/** the post made elsewhere is linked to the second one, and its file is the approved video of the third */
const PIECES = ["reel", "reel-3-tip", "reel-2-hook"];
const videoOf = (piece) => `entregas/${piece}/demo_talk_${piece}_v01.mp4`;
const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-history-"));
const home = path.join(tmp, "home");
const rootDir = path.join(tmp, "root");
await mkdir(rootDir, { recursive: true });
await run(process.env.FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=360x640:r=10:d=3", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(tmp, "v.mp4")]);
for (const piece of PIECES) {
  await mkdir(path.join(rootDir, PROJECT, "entregas", piece), { recursive: true });
  await copyFile(path.join(tmp, "v.mp4"), path.join(rootDir, PROJECT, videoOf(piece)));
}
await truncate(path.join(rootDir, PROJECT, videoOf(PIECES[2])), 2_000_000); // the size that the fake provider tells of that post
await writeFile(path.join(rootDir, PROJECT, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: PROJECT, pieces: PIECES.map((id) => ({ id })) }));

const env = { ...process.env, FRAMEBACK_HOME: home, FRAMEBACK_FAKE_PROVIDER: "1" };
for (const k of Object.keys(env)) if (k.startsWith("FRAMEBACK_PUBLISH_CONNECTION_")) delete env[k];
const withConnection = { ...env, FRAMEBACK_PUBLISH_CONNECTION_DEMO_BRAND: "fake:not-a-real-key" };
const url = `http://127.0.0.1:${port}`;
const until = async (fn, ms = 20_000) => {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 100))) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error(`timeout: ${fn}`);
  }
};
const serve = async (e) => {
  const child = spawn(process.execPath, [path.join(root, "dist/cli/index.js"), "serve", "--root", rootDir, "--port", String(port), "--no-open"], { stdio: "ignore", env: e });
  await until(() => fetch(url).then((r) => r.ok, () => false));
  return child;
};
const stop = (child) => new Promise((r) => { child.once("exit", r); child.kill(); });
const api = async (method, p, body) => {
  const r = await fetch(`${url}${p}`, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${await r.text()}`);
  return r.json();
};
const historyOf = (piece) => api("GET", `/api/project/publish/history?path=${PROJECT}&piece=${piece}`);
const fileOf = (id) => path.join(home, "publish-history", `${id}.json`);

/** Eleven days of a post: day 1 on time, day 3 missed, day 5 in between, day 7 recovered, day 10 in between. */
function seeded(rec) {
  const out = Date.now() - 10.2 * DAY;
  const iso = (days) => new Date(out + days * DAY).toISOString();
  const reading = (days, source, views, yt) => ({ at: iso(days), askedAt: iso(source === "live" ? days + 0.02 : 10.1), source, numbers: { views, likes: Math.round(views / 20), comments: Math.round(views / 150), shares: yt ? null : Math.round(views / 90), saves: yt || days < 2 ? null : Math.round(views / 60), averageWatch: yt ? null : 7.4 } });
  const all = { instagram: [[1.04, "live", 1240], [2.1, "live", 2310], [7.03, "recovered", 12480], [10.1, "live", 15920]], tiktok: [[1.9, "live", 0], [3.1, "live", 48], [4.2, "live", 95], [7.02, "live", 310], [8, "live", 333], [9.1, "live", 340], [10.1, "live", 1200345]], youtube: [] };
  return { ...rec, targets: rec.targets.map((t) => ({ ...t, publishedAt: iso(0), readings: all[t.network].map(([d, s, v]) => reading(d, s, v, t.network === "youtube")) })) };
}

async function look(browser, { tag, phone }, name, piece, act) {
  const context = await browser.newContext({ ...(phone ? devices["iPhone 13"] : { viewport: { width: 1440, height: 900 } }), timezoneId: "UTC" });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${url}/p/${PROJECT}/publish/${piece}`);
  await page.locator("[data-publish-panel]").waitFor();
  await act(page);
  if (shots) {
    await page.screenshot({ path: path.join(shots, `${tag}-${name}.png`) });
    for (const [i, block] of (await page.locator("[data-history]:has(table)").all()).entries()) {
      await block.evaluate((e) => e.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: path.join(shots, `${tag}-${name}-${"abc"[i]}.png`) });
    }
    await page.locator("[data-history-export]").evaluate((e) => e.scrollIntoView({ block: "center" }));
    await page.screenshot({ path: path.join(shots, `${tag}-${name}-end.png`) });
  }
  check(`${tag} ${name}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(".ps")].every((e) => e.scrollWidth <= e.clientWidth + 1)));
  if (phone) {
    const small = await page.evaluate(() => [...document.querySelectorAll(".ps button, .ps a.btn")].filter((e) => e.offsetParent && e.getBoundingClientRect().height < 43.5).map((e) => e.textContent));
    check(`${tag} ${name}: touches of 44px`, small.length === 0, small.join(" | "));
  }
  check(`${tag} ${name}: no errors in the page`, errors.length === 0, errors.join(" | "));
  await context.close();
}

const VIEWPORTS = [{ tag: "1440", phone: false }, { tag: "390", phone: true }];
let server, browser;
try {
  server = await serve(withConnection);
  for (const piece of PIECES) {
    await api("POST", "/api/project/final", { path: PROJECT, file: videoOf(piece) });
    await api("POST", "/api/project/open-review", { path: PROJECT, file: videoOf(piece) });
  }
  await api("PUT", "/api/project/publish/settings", { path: PROJECT, connection: "demo-brand", profile: "brand-a", accounts: [] });
  const sha256 = createHash("sha256").update(await readFile(path.join(rootDir, PROJECT, videoOf("reel")))).digest("hex");
  const { id } = await api("POST", "/api/project/publish", { path: PROJECT, piece: "reel", connection: "demo-brand", sha256, requestId: randomUUID(), confirm: true, targets: [{ account: "a-ig", text: "hello #demo" }, { account: "a-tt", text: "hello", options: { visibility: "public" } }, { account: "a-yt", text: "hello", title: "Hello" }] });
  await until(async () => (await api("POST", "/api/project/publish/refresh", { path: PROJECT })).publications[0].targets.every((t) => t.state === "published"));
  const link = await api("POST", "/api/project/publish/link", { path: PROJECT, piece: PIECES[1], ref: "fake-direct-1", acknowledgeOtherPiece: true });

  console.log("\nthe server by itself, with no page open (up to 40 s)");
  await until(async () => (await historyOf(PIECES[1])).posts[0]?.targets.every((t) => t.readings.length === 2), 40_000);
  const [post] = (await historyOf(PIECES[1])).posts;
  check("a post of two days ago has its first day, recovered on time, and the reading of now", post.publication === link.id && post.targets.every((t) => t.readings[0].recovered && t.readings[0].mark === 1 && !t.readings[0].late && !t.readings[1].recovered), JSON.stringify(post));

  await until(() => readFile(fileOf(id)).then(() => true, () => false));
  await writeFile(fileOf(id), JSON.stringify(seeded(JSON.parse(await readFile(fileOf(id), "utf8")))));
  browser = await webkit.launch();
  for (const v of VIEWPORTS) {
    console.log(`\n${v.tag} px`);
    await look(browser, v, "01-history", "reel", async (page) => {
      const of = (network) => page.locator(`[data-network="${network}"] [data-history]`);
      await of("instagram").getByRole("button", { name: "History (4 readings)" }).click();
      await of("tiktok").getByRole("button", { name: "History (7 readings)" }).click();
      await of("youtube").getByRole("button", { name: "History (0 readings)" }).click();
      const [ig, tt, yt] = [await of("instagram").innerText(), await of("tiktok").innerText(), await of("youtube").innerText()];
      check("the missed mark, the recovered reading and its explanation", /Day 3: missed/.test(ig) && /Recovered\n|Recovered\t|Recovered\s/.test(ig) && /Recovered: taken by the provider/.test(ig) && /No readings from day 8 to day 9/.test(ig), ig);
      check("a late one says how late, and a gap of days is told", /21 hours late for day 1/.test(tt) && /No readings from day 5 to day 6/.test(tt), tt);
      check("not available is a dash and a 0 is a 0", ig.includes("–") && /\t0\t|\n0\n|\s0\s/.test(tt), tt);
      check("without readings every mark that went by is missed", /Day 1: missed/.test(yt) && /Day 3: missed/.test(yt), yt);
    });
    await look(browser, v, "02-linked", PIECES[1], async (page) => {
      await page.locator("[data-linked] [data-history] button").first().click();
      await page.locator("[data-linked] [data-mark='1']").first().waitFor();
      const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Export history (CSV)" }).click()]);
      const csv = await readFile(await download.path(), "utf8");
      check("the export has both posts, and no text of theirs", csv.includes(id) && csv.includes(link.id) && csv.includes("#demo") && !csv.includes("hello"));
    });
    const before = JSON.stringify((await historyOf(PIECES[1])).posts);
    await look(browser, v, "05-relinked", PIECES[1], async (page) => {
      await page.getByRole("button", { name: "Unlink" }).click();
      await page.getByRole("button", { name: "Yes, unlink it" }).click();
      await page.locator("[data-linked]").waitFor({ state: "detached" });
      await page.locator("[data-link-post]").click();
      await page.locator('[data-ref="fake-direct-1"] > button').click();
      await page.locator("[data-link-other]").click();
      await page.locator("[data-linked-to] a").click();
      await page.locator("[data-linked] [data-history] button").first().click();
      await page.locator("[data-linked] [data-mark='1']").first().waitFor();
      check("linked to the right piece, its history is there", page.url().endsWith(`/publish/${PIECES[2]}`) && JSON.stringify((await historyOf(PIECES[2])).posts) === before, page.url());
      check("and not in the other, nor twice", (await historyOf(PIECES[1])).posts.length === 0 && (await readdir(path.join(home, "publish-history"))).filter((n) => /^lnk-/.test(n) && n.endsWith(".json")).length === 1);
      const { pieces } = await api("GET", "/api/board");
      check("the dashboard has it published in the right piece only", pieces.find((p) => p.id === PIECES[2]).publications.some((p) => p.linked && p.current) && !pieces.find((p) => p.id === PIECES[1]).publications.length);
    });
    await api("POST", "/api/project/publish/unlink", { path: PROJECT, id: link.id });
    await api("POST", "/api/project/publish/link", { path: PROJECT, piece: PIECES[1], ref: "fake-direct-1", acknowledgeOtherPiece: true });
  }

  const good = await readFile(fileOf(id), "utf8");
  await writeFile(fileOf(id), good.slice(0, 200));
  for (const v of VIEWPORTS) await look(browser, v, "03-damaged", "reel", async (page) => {
    await page.locator("[data-history-unreadable]").waitFor();
    check("a damaged file is told, and the numbers of now are still there", (await page.locator("[data-numbers]").count()) === 3);
  });
  check("and it was left as it was", (await readFile(fileOf(id), "utf8")) === good.slice(0, 200));
  await writeFile(fileOf(id), good);

  await stop(server);
  server = await serve(env);
  for (const v of VIEWPORTS) await look(browser, v, "04-no-connection", "reel", async (page) => {
    await page.getByRole("button", { name: "History (4 readings)" }).click();
    check("without the connection the history is still there", (await page.locator("[data-mark]").count()) === 2);
  });
} catch (e) {
  check("the whole flow", false, e.stack);
} finally {
  await browser?.close();
  if (server) await stop(server);
  await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
console.log(failed ? `\nFAIL (${failed})` : "\nPASS");
process.exit(failed ? 1 : 0);
