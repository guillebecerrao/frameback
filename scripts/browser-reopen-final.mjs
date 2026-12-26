#!/usr/bin/env node
/**
 * Browser check for "Reopen for changes" on an approved final (BL-127), in WebKit with a desktop and an iPhone 13
 * viewport. Not part of `npm test`: it needs Playwright (not a dependency of Frameback) and ffmpeg. Install Playwright in
 * a throwaway folder and point this script at it:
 *
 *   npm run build
 *   (mkdir -p /tmp/fb-pw && cd /tmp/fb-pw && npm init -y >/dev/null && npm i playwright && npx playwright install webkit)
 *   PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-reopen-final.mjs
 *
 * Synthetic data only: one project per viewport with two reels. On each:
 *   1. approve → reopen (confirmation) → comment → Process review available → "Keep as final": the comment stays, and the
 *      list, Publish and the top bar agree at every step; a second page open on the same review follows without a reload;
 *   2. approve → reopen → the agent delivers v02 → v01 is still named as the final → approve v02: nothing is reopened and
 *      the old copy is in `.previous/`;
 *   3. `final/` and the manifest are compared byte for byte around reopen, comment and undo; no horizontal overflow.
 * FRAMEBACK_BROWSER_PORT picks the port (default: a free one); SCREENSHOT_DIR saves the screenshots.
 * Exits 0 on PASS, 1 on FAIL.
 */
import { spawn, execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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
const shots = process.env.SCREENSHOT_DIR || null;
if (shots) await mkdir(shots, { recursive: true });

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

const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-reopen-"));
const rootDir = path.join(tmp, "root");
const clip = path.join(tmp, "clip.mp4");
await run(process.env.FFMPEG || "ffmpeg", [
  "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=0x203040:s=180x320:r=10:d=2",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", clip,
]);

const port = Number(process.env.FRAMEBACK_BROWSER_PORT) || (await freePort());
const base = `http://127.0.0.1:${port}`;
const env = { ...process.env, FRAMEBACK_HOME: path.join(tmp, "home") };
const VIEWPORTS = [{ tag: "desktop", phone: false, project: "2026-12-01_demo_charla" }, { tag: "iphone", phone: true, project: "2026-12-02_demo_taller" }];
const baseName = (project) => project.slice(11);
const fileOf = (project, piece, v) => `entregas/${piece}/${baseName(project)}_${piece}_v0${v}.mp4`;
for (const { project } of VIEWPORTS) {
  const P = (rel) => path.join(rootDir, project, ...rel.split("/"));
  for (const piece of ["reel", "reel-2-tip"]) {
    await mkdir(P(`entregas/${piece}`), { recursive: true });
    await copyFile(clip, P(fileOf(project, piece, 1)));
  }
  await writeFile(P("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: project, pieces: [{ id: "reel" }, { id: "reel-2-tip" }] }, null, 2));
}

const server = spawn(process.execPath, [cli, "serve", "--root", rootDir, "--port", String(port), "--no-open"], { stdio: "ignore", env });
const api = async (method, p, body) => {
  const r = await fetch(`${base}${p}`, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${await r.text()}`);
  return r.json();
};
const agent = (...args) => run(process.execPath, [cli, ...args], { env });
let browser;

async function flow({ tag, phone, project }) {
  const P = (rel) => path.join(rootDir, project, ...rel.split("/"));
  const frozen = async () => {
    const out = [(await readFile(P("proyecto.json"))).toString("base64")];
    for (const e of (await readdir(P("final"), { recursive: true, withFileTypes: true })).filter((x) => x.isFile()))
      out.push(`${e.parentPath ?? e.path}/${e.name}:${(await readFile(path.join(e.parentPath ?? e.path, e.name))).toString("base64")}`);
    return JSON.stringify(out.sort());
  };
  const context = await browser.newContext(phone ? { ...devices["iPhone 13"] } : { viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, `reopen-${name}-${tag}.png`) }); };
  const visible = (loc) => loc.waitFor({ state: "visible", timeout: 10000 }).then(() => true, () => false);
  /** approving or keeping a final makes the page re-read the project: wait for that answer, and fail if it never comes */
  const settles = async (fn) => {
    for (const end = Date.now() + 10000; ; await new Promise((ok) => setTimeout(ok, 100))) {
      if (await fn()) return true;
      if (Date.now() > end) return false;
    }
  };
  const open = async (pg, piece, v) => {
    const { rid } = await api("POST", "/api/project/open-review", { path: project, file: fileOf(project, piece, v) });
    await pg.goto(`${base}/p/${project}/review/${piece}?r=${encodeURIComponent(rid)}`);
    await pg.locator(".topbar").waitFor();
    return rid;
  };
  const process = page.getByRole("button", { name: phone ? "Submit round" : "Process review" }).first();
  /** an action of the top bar: a button on the desktop, an entry of the ⋯ menu on the phone */
  const topAction = async (name) => {
    if (phone) await page.getByRole("button", { name: "More" }).click();
    await page.locator(".topbar").getByRole(phone ? "menuitem" : "button", { name }).click();
  };
  const topState = async () => {
    if (!phone) return (await page.locator(".topbar .state").allInnerTexts()).join(" | ");
    await page.getByRole("button", { name: "More" }).click();
    const t = (await page.locator(".overflow-status .state").allInnerTexts()).join(" | ");
    await page.keyboard.press("Escape");
    return t;
  };
  const dialog = page.getByRole("dialog");
  const approve = async () => {
    await topAction(/Approve as final/);
    await dialog.getByRole("button", { name: /^Approve/ }).click();
    await dialog.getByRole("button", { name: "Done" }).click();
  };
  const overflow = async (where) => {
    const n = await page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
    check(`${tag}: no horizontal overflow (${where})`, n <= 1, String(n));
  };
  /** the file name of the phone header ends before the agent pill */
  const headerFits = async (where) => {
    const [name, pill] = await Promise.all([page.locator(".topbar .video-name").boundingBox(), page.locator(".topbar .presence").boundingBox()]);
    check(`${tag}: the file name does not run under the agent pill (${where})`, name.width > 40 && name.x + name.width <= pill.x + 0.5, JSON.stringify({ name, pill }));
  };
  const list = async (piece) => {
    await page.goto(`${base}/p/${project}/review?list=1`);
    await page.locator(".q-group").first().or(page.locator(".q-row").first()).first().waitFor();
    for (const g of await page.locator('.q-group[aria-expanded="false"]').all()) await g.click(); // Quiet starts folded on a phone
    const sec = page.locator(`.q-row[data-key="${piece}"]`);
    await sec.waitFor();
    return sec.textContent();
  };
  const publish = async (piece) => {
    await page.goto(`${base}/p/${project}/publish/${piece}`);
    await page.locator(".pp-card-video").waitFor();
    return page.locator(".pp-card-video").innerText();
  };

  // ---- 1. approve → reopen → comment → Process → keep
  const rid = await open(page, "reel", 1);
  await approve();
  await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));
  check(`${tag}: approved: the top bar says Final ✓`, await settles(async () => (await topState()) === "Final ✓"), await topState());
  check(`${tag}: approved: Process review is off`, await process.isDisabled());
  const before = await frozen();
  // another device on the same review
  const other = await context.newPage();
  await open(other, "reel", 1);

  // the bundle that reopening asks for is held (read before the comment) and lands last, after the comment's own refetch
  let release, heldWith;
  const gate = new Promise((r) => { release = r; });
  const held = new Promise((r) => { heldWith = r; });
  const pathOf = (u) => decodeURIComponent(new URL(u).pathname);
  let used = false;
  const isBundle = (u) => pathOf(u.href) === `/api/reviews/${rid}`;
  await page.route(isBundle, async (r) => {
    if (used) return r.continue();
    used = true;
    const response = await r.fetch();
    heldWith((await response.json()).comments.length);
    await gate;
    await r.fulfill({ response });
  });

  await topAction(/Reopen for changes/);
  check(`${tag}: the confirmation says the final does not change`, /v01 is still the final, and its file does not change/.test(await dialog.innerText()));
  await shot("1-confirm");
  await dialog.getByRole("button", { name: "Reopen for changes" }).click();
  const banner = page.locator(".reopened-banner");
  check(`${tag}: reopened: the banner names the final that stands`, (await visible(banner)) && /Reopened for changes\. v01 is still the final/.test(await banner.innerText()));
  check(`${tag}: reopened: the top bar says Reopened (the banner has the rest)`, (await topState()) === "Reopened", await topState());
  if (!phone) {
    const chip = page.locator(".topbar .state-reopened");
    check(`${tag}: …with the full text as title and label`, (await chip.getAttribute("title")) === "Reopened · v01 is still the final" && (await chip.getAttribute("aria-label")) === "Reopened · v01 is still the final");
  }
  check(`${tag}: the other page follows without a reload`, await visible(other.locator(".reopened-banner")));
  check(`${tag}: nothing to send yet`, await process.isDisabled());

  await page.getByRole("button", { name: phone ? "Comment here" : /Comment/ }).first().click();
  await page.getByLabel("Comment text").fill("Shorter intro, please");
  check(`${tag}: the delayed answer was read before the comment`, (await held) === 0);
  const refetched = page.waitForResponse((r) => r.request().method() === "GET" && pathOf(r.url()) === `/api/reviews/${rid}/comments`);
  await page.locator(".composer").getByRole("button", { name: "Send" }).click();
  await page.getByLabel("Comment text").waitFor({ state: "detached" });
  check(`${tag}: after a comment, Process review is available at once`, await process.isEnabled());
  await (await refetched).finished();
  // every frame from here on: the comment on screen and Process review enabled
  await page.evaluate((name) => {
    window.__bad = [];
    const look = () => {
      const b = [...document.querySelectorAll("button")].find((x) => (x.getAttribute("aria-label") ?? x.textContent).trim() === name);
      if (!document.body.textContent.includes("Shorter intro, please")) window.__bad.push("comment gone");
      if (!b || b.disabled) window.__bad.push("process off");
      requestAnimationFrame(look);
    };
    look();
  }, phone ? "Submit round" : "Process review");
  const landed = page.waitForResponse((r) => isBundle(new URL(r.url())));
  release();
  await (await landed).finished();
  await page.waitForTimeout(1500);
  const bad = await page.evaluate(() => [...new Set(window.__bad)].join(", "));
  check(`${tag}: a late answer from before the comment does not take it off the screen`, bad === "", bad);
  await page.unroute(isBundle);
  await shot("2-reopened");
  await overflow("reopened review");
  if (phone) await headerFits("reopened review");
  check(`${tag}: final/ and the manifest are byte for byte the same after reopening and commenting`, (await frozen()) === before);

  const l1 = await list("reel");
  check(`${tag}: the list says Reopened`, /Reopened/.test(l1), l1);
  check(`${tag}: the list asks for what waits`, /comments? to send/.test(l1), l1);
  await shot("3-list");
  await overflow("list");
  const p1 = await publish("reel");
  check(`${tag}: Publish says the same, and the final is still offered`, /Reopened/.test(p1) && /v01 is still the final/.test(p1) && /_final\.mp4/.test(p1), p1);
  await shot("4-publish");
  await overflow("publish");
  await page.goto(base);
  check(`${tag}: the home says Reopened`, await visible(page.getByText("Reopened", { exact: true }).first()));

  await open(page, "reel", 1);
  await banner.getByRole("button", { name: "Keep as final" }).click();
  check(`${tag}: keep: the dialog says the comment is kept`, /1 open comment will be kept/.test(await dialog.innerText()));
  await shot("5-keep");
  await dialog.getByRole("button", { name: "Keep as final" }).click();
  await banner.waitFor({ state: "detached" });
  check(`${tag}: kept: Final ✓ again, Process off`, await settles(async () => (await topState()) === "Final ✓" && (await process.isDisabled())));
  check(`${tag}: kept: the other page follows`, await other.locator(".reopened-banner").waitFor({ state: "detached", timeout: 10000 }).then(() => true, () => false));
  // a closed final with a comment that was never sent: say why, next to Process review, and offer the way out
  const unsent = page.locator(".unsent-final");
  check(`${tag}: kept: the unsent comment is explained`, (await visible(unsent)) && /1 comment is not sent: this version is the approved final/.test(await unsent.innerText()));
  const [u, pr] = await Promise.all([unsent.boundingBox(), process.boundingBox()]);
  const gap = phone ? pr.y - (u.y + u.height) : u.y - (pr.y + pr.height);
  check(`${tag}: …right next to Process review`, gap >= 0 && gap < 24, String(gap));
  check(`${tag}: …Reopen for changes is offered there`, await unsent.getByRole("button", { name: "Reopen for changes" }).isVisible());
  if (!phone) check(`${tag}: …and only there`, (await page.getByRole("button", { name: "Reopen for changes" }).count()) === 1);
  await overflow("unsent comments");
  await shot("8-unsent");
  await unsent.getByRole("button", { name: "Reopen for changes" }).click();
  await dialog.getByRole("button", { name: "Reopen for changes" }).click();
  check(`${tag}: …it reopens and Process review can send it`, (await visible(banner)) && (await process.isEnabled()) && (await unsent.count()) === 0);
  await banner.getByRole("button", { name: "Keep as final" }).click();
  await dialog.getByRole("button", { name: "Keep as final" }).click();
  await banner.waitFor({ state: "detached" });
  const kept = await api("GET", `/api/reviews/${encodeURIComponent(rid)}/comments`);
  check(`${tag}: kept: the comment is still there, open`, kept.length === 1 && kept[0].human.status === "open");
  check(`${tag}: kept: final/ and the manifest are byte for byte the same`, (await frozen()) === before);
  const l2 = await list("reel");
  check(`${tag}: kept: the list says Final`, /Final/.test(l2) && !/Reopened/.test(l2), l2);
  const p2 = await publish("reel");
  check(`${tag}: kept: Publish says Final`, /Final/.test(p2) && !/Reopened/.test(p2), p2);
  await open(page, "reel", 1);
  await page.getByRole("button", { name: phone ? "Comment here" : /Comment/ }).first().click();
  await page.getByLabel("Comment text").fill("Louder music");
  await page.locator(".composer").getByRole("button", { name: "Send" }).click();
  check(`${tag}: commenting on a closed final is allowed and says it was saved, not sent`, await visible(page.getByText(/^Comment c-\d+ saved\. Reopen this final to send it to the agent\./)));
  check(`${tag}: …and the notice counts it`, await visible(page.locator(".unsent-final", { hasText: "2 comments are not sent" })));
  await other.close();

  // ---- 2. approve → reopen → v02 → approve v02
  const piece = "reel-2-tip";
  const rid2 = await open(page, piece, 1);
  await approve();
  await topAction(/Reopen for changes/);
  await dialog.getByRole("button", { name: "Reopen for changes" }).click();
  await banner.waitFor();
  await api("POST", `/api/reviews/${encodeURIComponent(rid2)}/comments`, { comment: { anchor: { time: { start: 0.5, end: null } }, category: "cut", body: "tighter" } });
  await api("POST", `/api/reviews/${encodeURIComponent(rid2)}/submit`);
  await agent("review", P(fileOf(project, piece, 1)), "--state", "processing");
  const l3 = await list(piece);
  check(`${tag}: sent: the list says Reopened and Agent working`, /Reopened/.test(l3) && /Agent working/.test(l3), l3);
  await writeFile(P(fileOf(project, piece, 2)), Buffer.concat([await readFile(clip), Buffer.from("\0\0\0\x0cfreev02!")]));
  await agent("review", P(fileOf(project, piece, 1)), "--state", "delivered", "--next-video", P(fileOf(project, piece, 2)));
  await open(page, piece, 2);
  await page.locator(".topbar").waitFor();
  if (!phone) await visible(page.locator(".topbar .state-reopened"));
  check(`${tag}: v02: the top bar says v01 is still the final`, /Reopened · v01 is still the final/.test(await topState()), await topState());
  await shot("6-next-version");
  const l4 = await list(piece);
  check(`${tag}: v02 delivered: the list still names v01 as the final`, /Final: v1/.test(l4), l4);
  await open(page, piece, 2);
  await approve();
  check(`${tag}: v02 approved: Final ✓`, await settles(async () => (await topState()) === "Final ✓"), await topState());
  const l5 = await list(piece);
  check(`${tag}: v02 approved: nothing is reopened`, /Final/.test(l5) && !/Reopened/.test(l5), l5);
  await shot("7-list-done");
  const prev = (await readdir(P(`final/${piece}/.previous`), { recursive: true })).filter((f) => f.endsWith(".mp4"));
  check(`${tag}: the old final is in .previous/`, prev.length === 1 && (await readFile(P(`final/${piece}/.previous/${prev[0]}`))).equals(await readFile(clip)));
  await context.close();
}

try {
  browser = await webkit.launch();
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not yet */ }
    if (i > 150) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
  for (const v of VIEWPORTS) await flow(v);
} catch (e) {
  failed++;
  console.error(e);
} finally {
  await browser?.close();
  server.kill();
  await rm(tmp, { recursive: true, force: true });
}
console.log(failed ? `FAIL (${failed})` : "PASS");
process.exit(failed ? 1 : 0);
