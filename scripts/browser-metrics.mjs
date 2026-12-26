#!/usr/bin/env node
/**
 * Browser check for the numbers of what is published (BL-145), in WebKit at 1440 px and on an iPhone 13 (390 px), with the fake
 * provider: it publishes nothing and opens no connection. Not part of `npm test`: it needs Playwright, installed as
 * scripts/browser-reopen-final.mjs explains, and ffmpeg:
 *
 *   npm run build && PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-metrics.mjs
 *
 * Synthetic data only: publish → numbers per network → link a post made elsewhere → the warning before publishing there again →
 * a failure keeps the last numbers → views in the Review list, in one question → Performance gets by itself the numbers of a piece
 * nobody opened → unlink → a restart keeps the numbers. SCREENSHOT_DIR saves the screenshots.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-metrics-"));
const rootDir = path.join(tmp, "root");
await run(process.env.FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=360x640:r=10:d=3", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(await mkdir(rootDir, { recursive: true }).then(() => tmp), "v.mp4")]);
const VIEWPORTS = [{ tag: "1440", phone: false, project: "2026-12-01_demo_talk" }, { tag: "390", phone: true, project: "2026-12-02_demo_class" }];
const PIECES = ["reel", "reel-2-a-longer-name-for-a-tip", "reel-3-hook"];
const videoOf = (project, piece) => `entregas/${piece}/${project.slice(11)}_${piece}_v01.mp4`;
for (const { project } of VIEWPORTS) {
  for (const piece of PIECES) {
    await mkdir(path.join(rootDir, project, "entregas", piece), { recursive: true });
    await copyFile(path.join(tmp, "v.mp4"), path.join(rootDir, project, videoOf(project, piece)));
  }
  await writeFile(path.join(rootDir, project, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: project, pieces: PIECES.map((id) => ({ id })) }));
}
const env = { ...process.env, FRAMEBACK_HOME: path.join(tmp, "home"), FRAMEBACK_FAKE_PROVIDER: "1" };
for (const k of Object.keys(env)) if (k.startsWith("FRAMEBACK_PUBLISH_CONNECTION_")) delete env[k];
env.FRAMEBACK_PUBLISH_CONNECTION_DEMO_BRAND = "fake:not-a-real-key";
const serve = () => spawn(process.execPath, [path.join(root, "dist/cli/index.js"), "serve", "--root", rootDir, "--port", String(port), "--no-open"], { stdio: "ignore", env });
let server = serve();
const url = `http://127.0.0.1:${port}`;
const api = async (method, p, body) => {
  const r = await fetch(`${url}${p}`, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${await r.text()}`);
  return r.json();
};
const until = async (fn, ms = 20_000) => {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 100))) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error(`timeout: ${fn}`);
  }
};

async function flow(browser, { tag, phone, project }) {
  console.log(`\n${tag} px`);
  for (const piece of PIECES.slice(0, 2)) {
    await api("POST", "/api/project/final", { path: project, file: videoOf(project, piece) });
    await api("POST", "/api/project/open-review", { path: project, file: videoOf(project, piece) });
  }
  const context = await browser.newContext({ ...(phone ? devices["iPhone 13"] : { viewport: { width: 1440, height: 900 } }), timezoneId: "UTC" });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  let asked = 0;
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => { if (r.url().endsWith("/publish/metrics")) asked++; });
  const look = async (name, box) => {
    if (box) await page.locator(box).last().scrollIntoViewIfNeeded();
    if (shots) await page.screenshot({ path: path.join(shots, `${tag}-${name}.png`) });
    check(`${name}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(".ps, .q-list")].every((e) => e.scrollWidth <= e.clientWidth + 1)));
    if (!phone) return;
    const small = await page.evaluate(() => [...document.querySelectorAll(".ps button, .ps a.btn")].filter((e) => e.offsetParent && e.getBoundingClientRect().height < 43.5).map((e) => e.textContent));
    check(`${name}: touches of 44px`, small.length === 0, small.join(" | "));
  };
  const open = async (piece) => { await page.goto(`${url}/p/${project}/publish/${piece}`); await page.locator("[data-publish-panel]").waitFor(); };

  await open("reel");
  await page.locator("[data-link-post]").click();
  await page.getByText("First choose the connection of this project").waitFor();
  check("without a connection chosen it says what to do first, and nothing is asked", asked === 0);
  await api("PUT", "/api/project/publish/settings", { path: project, connection: "demo-brand", profile: "brand-a", accounts: [] });
  const sha256 = createHash("sha256").update(await readFile(path.join(rootDir, project, videoOf(project, "reel")))).digest("hex");
  await api("POST", "/api/project/publish", { path: project, piece: "reel", connection: "demo-brand", sha256, requestId: randomUUID(), confirm: true, targets: [{ account: "a-ig", text: "hello" }, { account: "a-tt", text: "hello", options: { visibility: "public" } }, { account: "a-yt", text: "hello", title: "Hello" }] });
  await until(async () => (await api("POST", "/api/project/publish/refresh", { path: project })).publications[0].targets.every((t) => t.state === "published"));

  await open("reel");
  const numbers = (network) => page.locator(`[data-network="${network}"] [data-numbers]`).first();
  await numbers("instagram").waitFor();
  const [ig, yt] = [await numbers("instagram").innerText(), await numbers("youtube").innerText()];
  check("Instagram shows its six numbers and their date", ["Views", "Likes", "Comments", "Shares", "Saves", "Average watch", "Numbers from"].every((x) => ig.includes(x)), ig);
  check("YouTube only shows what it gives", yt.includes("Views") && !/Shares|Saves|Average/.test(yt), yt);
  check("one question for the page", asked === 1, String(asked));
  await look("01-numbers");
  await look("01-numbers-end", "[data-numbers-foot]");

  await page.route("**/publish/metrics", async (route) => { const r = await route.fetch(); await route.fulfill({ response: r, json: { ...(await r.json()), error: { code: "provider_error", message: "the provider did not give a clear answer; try again" } } }); });
  await page.getByRole("button", { name: "Update numbers" }).click();
  await page.getByText("These are the last ones.").waitFor();
  check("a failure says so and keeps the last numbers", (await numbers("instagram").innerText()) === ig);
  await look("02-error", "[data-numbers-foot]");
  await page.unroute("**/publish/metrics");

  // a post made straight at the provider
  await open(PIECES[1]);
  await page.locator("[data-link-post]").click();
  await page.locator('[data-ref="fake-direct-1"]').waitFor();
  check("another brand's posts are not listed", (await page.locator("[data-ref]").count()) === 2);
  await look("03-link", "[data-link-posts]");
  await page.locator('[data-ref="fake-direct-1"]').getByRole("button").click();
  const linked = page.locator("[data-linked]");
  await linked.locator("[data-numbers]").first().waitFor();
  check("the linked post shows its numbers and nothing to retry or cancel", !/Retry|Cancel/.test(await linked.innerText()));
  check("the piece says where it is", (await page.locator("[data-published-elsewhere]").innerText()).includes("outside Frameback"));
  await look("04-linked", "[data-linked]");

  asked = 0;
  await page.goto(`${url}/p/${project}/review`);
  if (phone) await page.locator('[data-turn="quiet"] .q-group').click(); // what is final starts folded there
  await page.locator(".q-views").nth(1).waitFor();
  check("the list shows the views of the two published pieces, in one question", (await page.locator(".q-views").count()) === 2 && asked === 1, String(asked));
  check("a published piece and one posted elsewhere say the same, with their views beside", (await page.locator(".q-social").allInnerTexts()).every((t) => /^Published\s+\S+ views$/.test(t.trim())), (await page.locator(".q-social").allInnerTexts()).join(" | "));
  await look("05-list");

  // EP-010: a third piece, published and never opened
  await api("POST", "/api/project/final", { path: project, file: videoOf(project, PIECES[2]) });
  await api("POST", "/api/project/open-review", { path: project, file: videoOf(project, PIECES[2]) });
  // the same file in this test: it counts as a duplicate on each place where it is
  const draft = { path: project, piece: PIECES[2], connection: "demo-brand", targets: [{ account: "a-ig", text: "again" }] };
  const { duplicates } = await api("POST", "/api/project/publish/validate", draft);
  await api("POST", "/api/project/publish", { ...draft, sha256, requestId: randomUUID(), confirm: true, allowDuplicates: duplicates.map(({ account, publication }) => ({ account, publication })) });
  await until(async () => (await api("POST", "/api/project/publish/refresh", { path: project })).publications.every((p) => p.targets.every((t) => t.state === "published")));
  await page.goto(`${url}/dashboard?project=${project}`);
  await page.locator('.dash-row[data-sec="published"]').nth(2).waitFor();
  check("the dashboard has the three pieces as published, also the one posted elsewhere, and asks nothing", (await page.locator('.dash-row[data-sec="published"]').count()) === 3 && (await page.getByText("No views known yet").count()) === 1 && (await page.getByText("Includes a post made outside Frameback.").count()) === 1);
  await look("06-dashboard");
  await page.getByRole("button", { name: "Performance" }).click();
  await page.locator(".perf-tile").filter({ hasText: "Instagram" }).getByText("3 videos", { exact: true }).waitFor();
  check("Performance gets the numbers nobody had asked for; each piece is one video", (await page.locator(".perf-tile").first().innerText()).includes("3 videos") && !/with data/.test(await page.locator(".perf-tiles").innerText()), await page.locator(".perf-tiles").innerText());
  await page.getByText("Getting the latest numbers").waitFor({ state: "detached" });
  await look("07-performance");

  await open(PIECES[1]);
  await linked.getByRole("button", { name: "Unlink" }).click();
  await linked.getByRole("button", { name: "Yes, unlink it" }).click();
  await linked.waitFor({ state: "detached" });
  check("unlinked", (await api("GET", `/api/project/publish?path=${project}`)).linked.length === 0);
  check("no errors in the page", errors.length === 0, errors.join(" | "));
  await context.close();
}

let browser;
try {
  await until(() => fetch(url).then((r) => r.ok, () => false));
  browser = await webkit.launch();
  for (const v of VIEWPORTS) await flow(browser, v);
  const before = (await api("GET", "/api/board")).metrics;
  const closed = new Promise((r) => server.once("exit", r));
  server.kill();
  await closed;
  server = serve();
  await until(() => fetch(url).then((r) => r.ok, () => false));
  const after = (await api("GET", "/api/board")).metrics;
  check("after a restart the numbers are still there", before.length === 8 && after.every((m) => m.numbers) && JSON.stringify(after) === JSON.stringify(before), `${before.length} / ${after.length}`);
} catch (e) {
  check("the whole flow", false, e.stack);
} finally {
  await browser?.close();
  server.kill();
  await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
console.log(failed ? `\nFAIL (${failed})` : "\nPASS");
process.exit(failed ? 1 : 0);
