#!/usr/bin/env node
/**
 * Browser check for three fixes of daily use, in WebKit at 1440 px and on an iPhone 13 (390 px), with the fake provider: it
 * publishes nothing and opens no connection. Not part of `npm test`: it needs Playwright, installed as
 * scripts/browser-reopen-final.mjs explains, and ffmpeg:
 *
 *   npm run build && PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-use-fixes.mjs
 *
 * Synthetic data only. BL-158: the messages of the agent do not count as open, a question does until it is closed, also in a round already sent.
 * BL-156: choose a cover → every screen says it is not approved → approve cover and text from the dashboard, seeing them first → choose
 * from the dashboard. BL-157: a post whose file is another piece's → the warning → link it there, or here anyway.
 * What is approved is what was seen: a cover or a video changed in place, or another cover chosen, while the owner looks.
 * SCREENSHOT_DIR saves the screenshots.
 */
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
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

const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-use-"));
const rootDir = path.join(tmp, "root");
const ffmpeg = (...args) => run(process.env.FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
await ffmpeg("-f", "lavfi", "-i", "testsrc2=s=360x640:r=10:d=3", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(tmp, "v.mp4"));
const COVERS = { a: "0x7a3b2e", b: "0x2e5f7a" };
for (const [v, color] of Object.entries(COVERS)) await ffmpeg("-f", "lavfi", "-i", `color=${color}:s=540x960,drawbox=x=90:y=300:w=360:h=200:color=white:t=fill`, "-frames:v", "1", path.join(tmp, `${v}.jpg`));
const TEXT = "## Instagram\n\nThree review rounds became one.\n\nThis is the whole caption, down to its last line.\n\n## TikTok\n\nOne round is enough.\n";
const VIEWPORTS = [{ tag: "1440", phone: false, project: "2026-12-01_demo_talk" }, { tag: "390", phone: true, project: "2026-12-02_demo_talk" }];
const PIECES = ["reel", "reel-2-hook"];
const videoOf = (piece) => `entregas/${piece}/demo_talk_${piece}_v01.mp4`;
const coverOf = (piece, v) => `entregas/${piece}/publicacion/cover-9x16/demo_talk_${piece}_cover-9x16_${v}_v01.jpg`;
const textOf = (piece) => `entregas/${piece}/publicacion/post/demo_talk_${piece}_post_v01.md`;
const put = async (file, data) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, data); };
for (const { project } of VIEWPORTS) {
  const at = (rel) => path.join(rootDir, project, rel);
  for (const piece of PIECES) {
    await put(at(videoOf(piece)), await readFile(path.join(tmp, "v.mp4")));
    for (const v of Object.keys(COVERS)) await put(at(coverOf(piece, v)), await readFile(path.join(tmp, `${v}.jpg`)));
    await put(at(textOf(piece)), TEXT);
  }
  await truncate(at(videoOf("reel-2-hook")), 2_000_000); // the size that the fake provider tells of its first post
  await writeFile(at("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo talk", pieces: PIECES.map((id) => ({ id })) }));
}
const env = { ...process.env, FRAMEBACK_HOME: path.join(tmp, "home"), FRAMEBACK_FAKE_PROVIDER: "1" };
for (const k of Object.keys(env)) if (k.startsWith("FRAMEBACK_PUBLISH_CONNECTION_")) delete env[k];
env.FRAMEBACK_PUBLISH_CONNECTION_DEMO_BRAND = "fake:not-a-real-key";
const cli = path.join(root, "dist/cli/index.js");
const server = spawn(process.execPath, [cli, "serve", "--root", rootDir, "--port", String(port), "--no-open"], { stdio: "ignore", env });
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
  const open = async (file) => (await api("POST", "/api/project/open-review", { path: project, file })).rid;
  const sayOn = (file, ...args) => run(process.execPath, [cli, "reply", path.join(rootDir, project, file), "--general", ...args], { env });
  const say = (...args) => sayOn(videoOf("reel"), ...args);
  /** what the piece bar says of a part */
  const bar = (part) => page.locator(`.pb-part[data-part="${part}"]`).getAttribute("aria-label");
  const dot = () => page.locator(".nav-dot").count();
  const context = await browser.newContext({ ...(phone ? devices["iPhone 13"] : { viewport: { width: 1440, height: 900 } }), timezoneId: "UTC" });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const look = async (name, box) => {
    if (box) await page.locator(box).first().scrollIntoViewIfNeeded();
    if (shots) await page.screenshot({ path: path.join(shots, `${tag}-${name}.png`) });
    check(`${name}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  };

  // ---- BL-158
  const rid = await open(videoOf("reel"));
  await say("Three covers are ready to choose from.");
  await say("Which opening do you prefer?", "--ask");
  const openNow = async () => (await api("POST", "/api/project/final", { path: project, file: videoOf("reel"), dryRun: true })).openComments;
  check("only the question is open", (await openNow()) === 1, await openNow());
  await api("POST", `/api/reviews/${encodeURIComponent(rid)}/submit`, {});
  await page.goto(`${url}/p/${project}/review/reel?r=${encodeURIComponent(rid)}`);
  if (phone) await page.locator("[data-sheet] .sheet-tab, .sheet [role=tab]").first().click().catch(() => {});
  const closing = page.locator("[data-close-message]");
  await closing.first().waitFor({ state: "attached" });
  check("each message has its button, with the round already sent", (await closing.count()) === 2, await closing.count());
  await look("158-messages", "[data-close-message]");
  const ask = page.getByRole("button", { name: "Close without answering" });
  await ask.scrollIntoViewIfNeeded();
  await ask.click();
  await until(async () => (await openNow()) === 0);
  await until(async () => !/to answer/.test(await bar("video")), 5000).then(() => check("the piece bar follows, without a reload", true), async () => check("the piece bar follows, without a reload", false, await bar("video")));
  check("and so does the mark of Review in the navigation", (await dot()) === 0);
  check("closed, nothing is open and the round is the same", (await api("GET", `/api/reviews/${encodeURIComponent(rid)}`)).review.state === "submitted");
  await page.getByRole("button", { name: /^Resolved/ }).first().click();
  await page.locator(".resolved-group button").nth(1).click(); // its row
  await page.getByRole("button", { name: "Open again" }).first().scrollIntoViewIfNeeded();
  await look("158-closed");
  const barSays = (name, test) => until(async () => test(await bar("video")), 5000).then(() => check(name, true), async () => check(name, false, await bar("video")));
  await page.getByRole("button", { name: "Open again" }).first().click();
  await barSays("opened again, it waits for an answer, and the piece bar says so", (t) => /1 to answer/.test(t));
  check("it counts as open again, with its mark in the navigation", (await openNow()) === 1 && (await dot()) === 1, `${await openNow()} / ${await dot()}`);
  const answer = page.getByPlaceholder("Answer the agent…");
  await answer.scrollIntoViewIfNeeded();
  await answer.fill("The second one.");
  await look("158-open-again", ".reply:has(textarea)");
  await page.locator(".reply:has(textarea)").getByRole("button").last().click();
  await barSays("answered, the piece bar follows", (t) => !/to answer/.test(t));
  check("what was answered stays open, with its mark: it may be an instruction", (await dot()) === 1 && (await openNow()) === 1, `${await dot()} / ${await openNow()}`);
  await page.getByText("Answered, waiting for the agent.").waitFor();
  check("and it is closed with one tap", (await page.locator("[data-close-message]", { hasText: /^\s*Close$/ }).count()) >= 1);
  await look("158-answered");
  const answered = (await api("GET", `/api/reviews/${encodeURIComponent(rid)}/comments`)).find((c) => c.thread.some((m) => m.author === "human"));
  await say("Ok.");
  await run(process.execPath, [cli, "reply", path.join(rootDir, project, videoOf("reel")), answered.id, "Ok."], { env });
  check("an ok of the agent does not settle it", (await openNow()) === 1, await openNow());
  const apply = () => run(process.execPath, [cli, "update", path.join(rootDir, project, videoOf("reel")), answered.id, "--status", "applied"], { env });
  const { stdout: told } = await apply();
  check("applied without having read it, it stays open and the agent is told what it says", (await openNow()) === 1 && /The second one\./.test(told), told);
  await apply();
  check("applied, nothing is open", (await openNow()) === 0, await openNow());

  // ---- a video replaced in place after the page opened it
  const video = path.join(rootDir, project, videoOf("reel"));
  const bytes = await readFile(video);
  const approveButton = page.locator(".approve-final").first();
  const openApprove = async () => {
    if (await approveButton.isVisible().catch(() => false)) return approveButton.click();
    await page.getByRole("button", { name: "More", exact: false }).first().click();
    await page.getByRole("menuitem", { name: /Approve as final/ }).or(page.getByRole("button", { name: /Approve as final/ })).first().click();
  };
  await page.goto(`${url}/p/${project}/review/reel?r=${encodeURIComponent(rid)}`);
  await page.waitForLoadState("networkidle").catch(() => {});
  check("and the mark is gone", (await dot()) === 0, await dot());
  await openApprove();
  await page.getByRole("dialog").getByText("Destination").waitFor();
  check("a video that did not change is not shown again", (await page.locator("[data-approve-preview]").count()) === 0 && (await page.locator("[data-file-changed]").count()) === 0);
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await writeFile(video, Buffer.concat([bytes, Buffer.alloc(64)]));
  await openApprove();
  await page.locator("[data-file-changed]").waitFor();
  check("a video replaced after it was opened says so and shows the new one", (await page.getByRole("dialog").locator("video").count()) === 1);
  await look("seen-video-changed");
  // it is approved meanwhile, and replaced again: the final is the earlier one
  await api("POST", "/api/project/final", { path: project, file: videoOf("reel"), acknowledgeOpen: true });
  await writeFile(video, Buffer.concat([bytes, Buffer.alloc(128)]));
  await page.getByRole("dialog").getByRole("button", { name: /^Approve/ }).click();
  await page.locator("[data-changed-since-final]").waitFor();
  await look("seen-changed-since-final", "[data-changed-since-final]");
  await page.getByRole("dialog").getByRole("button", { name: /^Approve/ }).click();
  const result = await page.getByRole("dialog").getByRole("status").innerText();
  check("a final whose version changed says so, and approving makes the new one the final", /Copied to/.test(result) && /previous final was kept/.test(result), result);
  await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
  await writeFile(video, bytes);

  // ---- BL-156
  for (const piece of PIECES) await api("POST", "/api/project/final", { path: project, file: videoOf(piece), acknowledgeOpen: true });
  const covers = await open(coverOf("reel", "a"));
  await page.goto(`${url}/p/${project}/publish/reel/covers?r=${encodeURIComponent(covers)}`);
  await page.locator(".pb-part").first().waitFor();
  for (const [part, file, where] of [["text", textOf("reel"), "reel"], ["cover", coverOf("reel", "a"), "reel/covers"]]) {
    const at = await open(file);
    await sayOn(file, "Is this the tone you want?", "--ask");
    await page.goto(`${url}/p/${project}/publish/${where}?r=${encodeURIComponent(at)}`);
    if (phone) await page.locator(".sheet [role=tab]").first().click().catch(() => {});
    const close = page.getByRole("button", { name: "Close without answering" });
    await close.waitFor({ state: "attached" });
    check(`${part}: the piece bar says that there is something to answer`, /1 to answer/.test(await bar(part)), await bar(part));
    await look(`158-${part}`, "[data-close-message]");
    await close.scrollIntoViewIfNeeded();
    await close.click();
    await until(async () => !/to answer/.test(await bar(part)), 5000).then(() => check(`${part}: closed, the piece bar follows`, true), async () => check(`${part}: closed, the piece bar follows`, false, await bar(part)));
    await look(`158-${part}-closed`);
  }
  await page.goto(`${url}/p/${project}/publish/reel/covers?r=${encodeURIComponent(covers)}`);
  await page.locator('[data-choose="b"]').first().click();
  await page.locator("[data-chosen-not-final]").waitFor();
  check("Review says both steps", /B is chosen but not approved as final/.test(await page.locator("[data-chosen-not-final]").innerText()));
  check("and it can be approved right there, without a reload", await page.locator(".cr-header .approve-final").isEnabled());
  await page.locator(".cr-header .approve-final").waitFor();
  await page.waitForLoadState("networkidle").catch(() => {});
  await look("156-review-chosen");
  await page.goto(`${url}/p/${project}/publish/reel`);
  await page.getByText("Chosen but not approved as final").first().waitFor();
  await look("156-publish", ".pp-card-cover-9x16");
  await page.goto(`${url}/dashboard?project=${project}`);
  const card = page.locator(".dash-row", { has: page.locator('[data-settle="cover"]') });
  await card.waitFor();
  check("the dashboard says the same", /Cover chosen but not approved as final and text not approved as final/.test(await card.innerText()), await card.innerText());
  await look("156-dashboard");
  const approve = async (button, name, seen) => {
    await button.click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("[data-approve-preview]").waitFor();
    const ok = dialog.getByRole("button", { name: "Approve as final" });
    await until(() => ok.isEnabled());
    check(`${name}: it is seen before approving it`, await seen(dialog));
    await look(name);
    await ok.click();
    await dialog.getByText("Approved ✓").waitFor();
    await dialog.getByRole("button", { name: "Done" }).click();
  };
  await page.route("**/media/project/file?*", async (r) => { await new Promise((d) => setTimeout(d, 600)); await r.continue().catch(() => {}); });
  await page.locator('[data-settle="cover"]').first().click();
  check("nothing can be approved before it is on screen", await page.getByRole("dialog").getByRole("button", { name: "Approve as final" }).isDisabled());
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await page.unroute("**/media/project/file?*");
  // the file changes under the same name, and then the choice, while the owner looks at the dialog
  const b = path.join(rootDir, project, coverOf("reel", "b"));
  const was = await readFile(b);
  await page.locator('[data-settle="cover"]').first().click();
  const asking = page.getByRole("dialog");
  const go = asking.getByRole("button", { name: /^Approve/ });
  await until(() => go.isEnabled());
  const before = await asking.locator("img").getAttribute("src");
  await writeFile(b, await readFile(path.join(tmp, "a.jpg")));
  await go.click();
  await page.locator("[data-file-changed]").waitFor();
  await until(() => go.isEnabled());
  check("a cover changed meanwhile is not approved, and the new one is on screen", (await asking.locator("img").getAttribute("src")) !== before && (await asking.getByText("Approved ✓").count()) === 0);
  await look("seen-cover-changed");
  await api("POST", `/api/reviews/${encodeURIComponent(covers)}/choice`, { variant: "a" });
  await go.click();
  await page.locator("[data-other-chosen]").waitFor();
  check("another choice meanwhile is said before approving", /You chose cover A, and this is B/.test(await asking.innerText()) && (await asking.getByText("Approved ✓").count()) === 0, await asking.innerText());
  await look("seen-choice-changed");
  await asking.getByRole("button", { name: "Cancel" }).click();
  await api("POST", `/api/reviews/${encodeURIComponent(covers)}/choice`, { variant: "b" });
  await writeFile(b, was);
  await approve(page.locator('[data-settle="cover"]'), "156-approve-cover", (d) => d.locator("img").evaluate((i) => i.naturalWidth === 540 && i.src.includes("_b_v01")));
  await until(async () => (await page.locator('[data-settle="cover"]').count()) === 0);
  const texts = page.locator('[data-settle="text"]');
  const mine = page.locator(".dash-row", { hasText: /Text not approved as final/ });
  await mine.first().waitFor();
  check("the card follows the approval", (await mine.count()) === 1 && (await texts.count()) === 2, `${await mine.count()} / ${await texts.count()}`);
  await approve(mine.locator('[data-settle="text"]'), "156-approve-text", async (d) => /down to its last line\.[\s\S]*One round is enough/.test(await d.innerText()));
  await page.getByText("✓ Cover and text ready").waitFor();
  await look("156-dashboard-ready");
  await page.locator('[data-settle="choose"]').click();
  await page.locator("[data-cover-review]").waitFor();
  check("with none chosen it leads to the covers of that piece", page.url().includes("/publish/reel-2-hook/covers?r="), page.url());

  // ---- BL-157
  await api("PUT", "/api/project/publish/settings", { path: project, connection: "demo-brand", profile: "brand-a", accounts: [] });
  const linked = async () => (await api("GET", `/api/project/publish?path=${project}`)).linked;
  const pick = async () => {
    await page.goto(`${url}/p/${project}/publish/reel`);
    await page.locator("[data-link-post]").click();
    await page.locator('[data-ref="fake-direct-1"] > button').click();
    await page.locator("[data-other-piece]").waitFor();
  };
  await pick();
  check("it names the other piece and nothing is linked yet", /This looks like “2 · Hook”/.test(await page.locator("[data-other-piece]").innerText()) && (await linked()).length === 0, await page.locator("[data-other-piece]").innerText());
  await look("157-other-piece", "[data-other-piece]");
  await page.locator("[data-link-other]").click();
  await page.locator("[data-linked-to]").waitFor();
  const [first] = await linked();
  check("the main action links it to the right piece", first?.piece === "reel-2-hook", first?.piece);
  await look("157-linked", "[data-linked-to]");
  await api("POST", "/api/project/publish/unlink", { path: project, id: first.id });
  await pick();
  // two approved videos with one name do not happen by themselves here: only the answer of the server is made up
  await page.route("**/api/project/publish/link", (r) => r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "other piece", code: "other_piece", pieces: ["reel-2-hook", "reel"] }) }));
  await page.locator('[data-ref="fake-direct-1"] > button').click();
  await page.getByText("This may be another piece.").waitFor();
  const several = await page.locator("[data-other-piece]").innerText();
  check("of several it names them all and picks none", /“2 · Hook” and “/.test(several) && (await page.locator("[data-link-other]").count()) === 0 && (await page.locator("[data-link-anyway]").count()) === 1, several);
  await look("157-several", "[data-other-piece]");
  await page.unroute("**/api/project/publish/link");
  await page.locator("[data-link-anyway]").click();
  await until(async () => (await linked())[0]?.piece === "reel");
  check("the owner can still link it to this piece", true);
  check("no page error", errors.length === 0, errors.join(" | "));
  await context.close();
}

let browser;
try {
  await until(() => fetch(url).then((r) => r.ok, () => false));
  browser = await webkit.launch();
  for (const v of VIEWPORTS) await flow(browser, v);
} catch (e) {
  check("the whole flow", false, e.stack);
} finally {
  await browser?.close();
  server.kill();
  await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
console.log(failed ? `\nFAIL (${failed})` : "\nPASS");
process.exit(failed ? 1 : 0);
