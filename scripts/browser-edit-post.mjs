#!/usr/bin/env node
/**
 * Browser check for editing the post text (BL-137), in WebKit with a desktop and an iPhone 13 viewport. Not part of
 * `npm test`: it needs Playwright, installed as scripts/browser-reopen-final.mjs explains:
 *
 *   npm run build && PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-edit-post.mjs
 *
 * Synthetic data only. On each viewport: edit → reload → the draft is there → save v02 → its review opens with the
 * comments; a version delivered while editing asks what to do; `## ` is refused in place; Publish shows that the final is
 * still the old one until "Save and approve as final"; the phone keeps Save in view with the keyboard's height taken away
 * (Playwright opens no keyboard: the viewport is shortened). SCREENSHOT_DIR saves the screenshots. Exits 0 on PASS.
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!process.env.PLAYWRIGHT_DIR) {
  console.error("Set PLAYWRIGHT_DIR to a folder where `playwright` is installed.");
  process.exit(1);
}
const { webkit, devices } = createRequire(path.join(path.resolve(process.env.PLAYWRIGHT_DIR), "package.json"))("playwright");
const shots = process.env.SCREENSHOT_DIR || null;
if (shots) await mkdir(shots, { recursive: true });
const port = await new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
});
const base = `http://127.0.0.1:${port}`;
let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${!ok && detail !== "" ? ` -- ${detail}` : ""}`);
  if (!ok) failed++;
};

const TEXT = `## Instagram

Three review rounds became one. Here is how we did it, step by step.

Save this for your next edit.

#videoediting #workflow

## TikTok

Three rounds became one.

## My newsletter

A block of a platform Frameback does not know.

## YouTube title

From three review rounds to one
`;
const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-edit-post-"));
const rootDir = path.join(tmp, "root");
const VIEWPORTS = [{ tag: "desktop", phone: false, project: "2026-12-01_demo_talk" }, { tag: "iphone", phone: true, project: "2026-12-02_demo_class" }];
const post = (project, v) => `entregas/reel/publicacion/post/${project.slice(11)}_reel_post_v0${v}.md`;
for (const { project } of VIEWPORTS) {
  await mkdir(path.join(rootDir, project, "entregas/reel/publicacion/post"), { recursive: true });
  await writeFile(path.join(rootDir, project, post(project, 1)), TEXT);
  await writeFile(path.join(rootDir, project, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: project, pieces: [{ id: "reel" }] }));
}
const server = spawn(process.execPath, [path.join(root, "dist/cli/index.js"), "serve", "--root", rootDir, "--port", String(port), "--no-open"], { stdio: "ignore", env: { ...process.env, FRAMEBACK_HOME: path.join(tmp, "home") } });
const api = async (method, p, body) => {
  const r = await fetch(`${base}${p}`, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${await r.text()}`);
  return r.json();
};
let browser;

async function flow({ tag, phone, project }) {
  console.log(`\n${tag}`);
  const file = (rel) => readFile(path.join(rootDir, project, rel), "utf8");
  const context = await browser.newContext(phone ? { ...devices["iPhone 13"] } : { viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, `${tag}-${name}.png`) }); };
  const flat = async (name) => check(`${name}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  const editor = page.locator("[data-post-editor]");
  const field = (id) => editor.locator(`[data-edit-block="${id}"] textarea`);
  const button = (name) => editor.getByRole("button", { name, exact: true });
  const edit = async () => { await page.locator("[data-edit-text]").click(); await field("instagram").waitFor(); };

  const { rid } = await api("POST", "/api/project/open-review", { path: project, file: post(project, 1) });
  for (const [id, quote, text] of [["instagram", "step by step", "Too long"], ["youtube-title", "three review rounds", "Say the benefit"]]) {
    await api("POST", `/api/reviews/${rid}/comments`, { comment: { anchor: { target: { kind: "copy", id, quote } }, category: "caption", priority: "should", body: text } });
  }
  await page.goto(`${base}/p/${project}/review?r=${rid}`);
  await page.locator("[data-edit-text]").waitFor();
  await shot("01-review");
  await edit();
  check("four fields, the unknown platform included", (await editor.locator("textarea").count()) === 4);
  check("fields of 16px or more", await editor.locator("textarea").evaluateAll((els) => els.every((e) => parseFloat(getComputedStyle(e).fontSize) >= 16)));
  check("a field shows its whole text", await field("instagram").evaluate((e) => e.scrollHeight <= e.clientHeight + 1));
  check("nothing to save yet", await button("Save").isDisabled());
  await shot("02-editor");

  await field("instagram").fill("One round, not three.\n## Offer");
  check("a “## ” line is explained and cannot be saved", (await editor.getByText(/Line 2 starts with/).first().isVisible()) && (await button("Save").isDisabled()));
  await shot("03-heading-line");
  await field("instagram").fill("One round, not three.\n\n#videoediting");
  await field("youtube-title").fill("x".repeat(112));
  check("live counter over the limit", (await editor.locator('[data-edit-block="youtube-title"] .pr-count').innerText()) === "112 / 100");
  await shot("04-over-limit");
  await field("youtube-title").fill("From three review rounds to one");
  await flat("editor");
  if (phone) {
    const size = page.viewportSize();
    await page.setViewportSize({ width: size.width, height: 360 });
    await field("youtube-title").focus();
    const inView = async (l) => { const b = await l.boundingBox(); return b && b.y >= 0 && b.y + b.height <= 360; };
    await page.waitForFunction(() => document.querySelector("[data-post-editor]").getBoundingClientRect().height <= 361);
    check("with the keyboard's height gone, Save stays in view", await inView(button("Save")));
    check("buttons of 44px", (await button("Save").boundingBox()).height >= 44);
    await shot("05-keyboard");
    await page.setViewportSize(size);
  }

  await page.reload();
  const again = page.locator("[data-edit-text]", { hasText: "Continue editing" });
  await again.waitFor();
  check("after a reload the review offers to continue", true);
  await again.click();
  check("the unsaved text is back", (await field("instagram").inputValue()) === "One round, not three.\n\n#videoediting");

  await button("Save").click();
  await page.waitForURL(/post_v02/);
  await page.locator("[data-post-versions]").waitFor();
  await page.locator(".pr-version[aria-current]", { hasText: "edited by you" }).waitFor();
  check("v01 is as the agent wrote it", (await file(post(project, 1))) === TEXT);
  const v2 = await file(post(project, 2));
  check("v02 changes only that block", v2 === TEXT.replace(/Three review rounds became one\.[\s\S]*?#workflow/, "One round, not three.\n\n#videoediting"), v2);
  await page.locator("[data-detached]").first().waitFor({ state: "attached" });
  check("both comments came along; one says its text is gone", (await page.locator("[data-target-link]").count()) === 2 && (await page.locator("[data-detached]").count()) === 1);
  await flat("review");
  await shot("06-saved");
  await page.locator("[data-detached]").first().scrollIntoViewIfNeeded();
  await shot("07-comment-text-gone");
  await page.locator(".pr-version", { hasText: "v01" }).click();
  await page.waitForURL(/post_v01/);
  check("the agent's version is still viewable", await page.getByText("Save this for your next edit.").waitFor().then(() => true, () => false));

  // an agent delivers while the owner types
  await page.locator("[data-edit-text]").click();
  await field("tiktok").fill("My TikTok text.");
  await writeFile(path.join(rootDir, project, post(project, 3)), TEXT.replace("## TikTok\n\nThree rounds became one.", "## TikTok\n\nThe agent's new TikTok text."));
  await button("Save").click();
  await editor.locator(".pe-conflict").waitFor();
  check("a version that arrived stops the save and shows its text", (await editor.locator(".pe-theirs").innerText()).includes("The agent's new TikTok text.") && (await field("tiktok").inputValue()) === "My TikTok text.");
  check("nothing was written", await file(post(project, 4)).then(() => false, () => true));
  await flat("conflict");
  await shot("08-new-version");
  await editor.getByRole("button", { name: /Keep my text on top of v03/ }).click();
  await button("Save").click();
  await page.waitForURL(/post_v04/);
  check("v04 is v03 with the owner's block", (await file(post(project, 4))) === (await file(post(project, 3))).replace("The agent's new TikTok text.", "My TikTok text."));

  // a final
  await api("POST", "/api/project/final", { path: project, file: post(project, 4) });
  const final = `final/reel/${project.slice(11)}_reel_post_final.md`;
  const approved = await file(final);
  await page.goto(`${base}/p/${project}/publish/reel`);
  const card = page.locator(".pp-card-post");
  await page.locator("[data-edit-text]").waitFor();
  await edit();
  check("the editor says which version is the final", await editor.getByText(/v04 is the final/).isVisible());
  await field("my-newsletter").fill("Read it on Sunday.");
  await button("Save").click();
  await card.locator(".pp-newer").waitFor();
  check("saving leaves final/ alone and Publish says so", (await file(final)) === approved);
  await card.scrollIntoViewIfNeeded();
  await shot("09-publish-newer");
  await flat("publish");
  await edit();
  await field("my-newsletter").fill("Read it on Monday.");
  await button("Save and approve as final").click();
  await card.locator(".pp-newer").waitFor({ state: "detached" });
  await editor.waitFor({ state: "detached" });
  check("save and approve replaces the final", (await file(final)) === (await file(post(project, 6))) && (await file(final)).includes("Monday"));
  await card.scrollIntoViewIfNeeded();
  await shot("10-publish-final");
  check("no page errors", errors.length === 0, errors.join(" | "));
  await context.close();
}

try {
  for (let i = 0; ; i++) {
    if (await fetch(`${base}/api/projects`).then((r) => r.ok, () => false)) break;
    if (i > 200) throw new Error("the server did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
  browser = await webkit.launch();
  for (const v of VIEWPORTS) await flow(v).catch((e) => check(`${v.tag} flow`, false, e.message));
} finally {
  await browser?.close();
  const gone = new Promise((r) => server.once("exit", r));
  server.kill();
  await gone;
  await rm(tmp, { recursive: true, force: true });
}
console.log(failed ? `\nFAIL (${failed})` : "\nPASS");
process.exit(failed ? 1 : 0);
