#!/usr/bin/env node
/**
 * Browser check for "Publish to…" (BL-134), in WebKit at 1440 px and on an iPhone 13 (390 px), with the fake provider: it
 * publishes nothing and opens no connection. Not part of `npm test`: it needs ffmpeg and Playwright, installed as
 * scripts/browser-reopen-final.mjs explains:
 *
 *   npm run build && PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-publish-to.mjs
 *
 * Synthetic data only. On each viewport: choose the connection → a missing choice is asked, not filled in → summary → a
 * double press makes one publication → one network fails and only it is retried → remembered accounts, the repeated video
 * needs its own yes → a lost answer pressed again does not publish twice → scheduled → reopening offers to cancel it → in
 * doubt, "I checked" and a date that has passed. Also: no polling when settled or hidden; nothing for a reviewer or without a
 * connection; a press that lands where the publish button appears, a final or a connection that changes meanwhile, and an answer
 * that is lost while they do. SCREENSHOT_DIR saves the screenshots. Exits 0 on PASS.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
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
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${!ok && detail !== "" ? ` -- ${detail}` : ""}`);
  if (!ok) failed++;
};

const TEXT = `## Instagram

Three review rounds became one. Here is how we did it, step by step.

#videoediting #workflow

## TikTok

Three rounds became one.

## YouTube title

From three review rounds to one

## YouTube description

How we went from three review rounds to one.
`;
const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-publish-to-"));
const rootDir = path.join(tmp, "root");
const ffmpeg = (...args) => run(process.env.FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
const PIECES = ["reel", "reel-2-tip"];
for (const [i, piece] of PIECES.entries())
  await ffmpeg("-f", "lavfi", "-i", `testsrc2=s=360x640:r=10:d=${3 + i}`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", path.join(tmp, `${piece}.mp4`));
await ffmpeg("-f", "lavfi", "-i", "color=c=0x35508c:s=360x640", "-frames:v", "1", path.join(tmp, "cover.jpg"));
// the next versions of the final: plain red and plain green, to tell on screen which one is shown
for (const [v, color] of [[2, "red"], [3, "green"]]) {
  await ffmpeg("-f", "lavfi", "-i", `color=c=${color}:s=360x640:r=10:d=3`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", path.join(tmp, `v${v}.mp4`));
  await ffmpeg("-f", "lavfi", "-i", `color=c=${color}:s=360x640`, "-frames:v", "1", path.join(tmp, `v${v}.jpg`));
}

const VIEWPORTS = [{ tag: "1440", phone: false, project: "2026-12-01_demo_talk" }, { tag: "390", phone: true, project: "2026-12-02_demo_class" }];
/** other projects: what must not be published, or shown, by mistake */
const CAREFUL = [{ tag: "1440", phone: false, project: "2026-12-03_demo_care" }, { tag: "390", phone: true, project: "2026-12-04_demo_calm" }];
/** other projects: the answer is lost and the video, or only the cover, is another one when the person comes back */
const DOUBTS = ["video", "cover"].flatMap((what, i) => [{ tag: "1440", phone: false, what, project: `2026-12-0${5 + i}_demo_${what}wide` }, { tag: "390", phone: true, what, project: `2026-12-0${7 + i}_demo_${what}phone` }]);
/** other projects: the same is confirmed again on purpose, and a request that hangs */
const AGAIN = [{ tag: "1440", phone: false, project: "2026-12-09_demo_again" }, { tag: "390", phone: true, project: "2026-12-10_demo_more" }];
/** other projects: where a tap lands while the page loads, and after the OK */
const TAPS = [{ tag: "1440", phone: false, project: "2026-12-11_demo_taps" }, { tag: "390", phone: true, project: "2026-12-12_demo_touch" }];
const base = (project) => project.slice(11);
const videoOf = (project, piece, v = 1) => `entregas/${piece}/${base(project)}_${piece}_v0${v}.mp4`;
const coverOf = (project, v = 1) => `entregas/reel/publicacion/cover-9x16/${base(project)}_reel_cover-9x16_v0${v}.jpg`;
const postOf = (project, v) => `entregas/reel/publicacion/post/${base(project)}_reel_post_v0${v}.md`;
for (const { project } of [...VIEWPORTS, ...CAREFUL, ...DOUBTS, ...AGAIN, ...TAPS]) {
  const P = (rel) => path.join(rootDir, project, ...rel.split("/"));
  for (const d of ["entregas/reel-2-tip", "entregas/reel/publicacion/cover-9x16", "entregas/reel/publicacion/post"]) await mkdir(P(d), { recursive: true });
  for (const piece of PIECES) await copyFile(path.join(tmp, `${piece}.mp4`), P(videoOf(project, piece)));
  await copyFile(path.join(tmp, "cover.jpg"), P(coverOf(project)));
  await writeFile(P(postOf(project, 1)), TEXT);
  await writeFile(P("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: project, pieces: PIECES.map((id) => ({ id })) }));
}

const serve = (port, home, extra) => {
  const env = { ...process.env, FRAMEBACK_HOME: path.join(tmp, home), ...extra };
  for (const k of Object.keys(env)) if (k.startsWith("FRAMEBACK_PUBLISH_CONNECTION_") && !(k in extra)) delete env[k];
  return spawn(process.execPath, [path.join(root, "dist/cli/index.js"), "serve", "--root", rootDir, "--port", String(port), "--no-open"], { stdio: "ignore", env });
};
const [port, bare] = [await freePort(), await freePort()];
const url = `http://127.0.0.1:${port}`;
const servers = [
  serve(port, "home", { FRAMEBACK_FAKE_PROVIDER: "1", FRAMEBACK_PUBLISH_CONNECTION_DEMO_BRAND: "fake:not-a-real-key", FRAMEBACK_PUBLISH_CONNECTION_DEMO_OTHER: "fake:not-a-real-key-2" }),
  serve(bare, "home-bare", {}), // nobody configured anything
];
const api = async (method, p, body) => {
  const r = await fetch(`${url}${p}`, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${await r.text()}`);
  return r.json();
};
const until = async (fn, ms = 20_000) => {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 100))) {
    if (await fn()) return true;
    if (Date.now() > end) return false;
  }
};
let browser;

async function flow({ tag, phone, project }) {
  console.log(`\n${tag} px`);
  const P = (rel) => path.join(rootDir, project, ...rel.split("/"));
  const records = async (piece = "reel") => (await api("GET", `/api/project/publish?path=${project}&piece=${piece}`)).publications;
  for (const f of [videoOf(project, "reel"), videoOf(project, "reel-2-tip"), coverOf(project), postOf(project, 1)]) await api("POST", "/api/project/final", { path: project, file: f });
  // the server publishes a final only when it can read whether its review was reopened
  for (const piece of PIECES) await api("POST", "/api/project/open-review", { path: project, file: videoOf(project, piece) });

  const context = await browser.newContext({ ...(phone ? devices["iPhone 13"] : { viewport: { width: 1440, height: 900 } }), timezoneId: "America/Santiago" });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  let refreshes = 0;
  page.on("request", (r) => { if (r.url().endsWith("/publish/refresh")) refreshes++; });
  const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, `${tag}-${name}.png`) }); };
  const fits = async (name) => {
    check(`${name}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(".pt-scroll, .ps, .modal-body")].every((e) => e.scrollWidth <= e.clientWidth + 1)));
    if (!phone) return;
    const small = await page.evaluate(() => {
      const box = document.querySelector(".pt, .modal") ?? document.querySelector(".ps");
      return [...box.querySelectorAll("button, a, select, summary, label.pt-check, input:not([type=checkbox]):not([type=radio])")].filter((e) => e.offsetParent && e.getBoundingClientRect().height < 43.5).map((e) => `${e.tagName} ${e.textContent.slice(0, 20)} ${e.getBoundingClientRect().height}`)
        .concat([...box.querySelectorAll("textarea, select, input:not([type=checkbox]):not([type=radio]):not([type=range])")].filter((e) => parseFloat(getComputedStyle(e).fontSize) < 16).map((e) => `${e.tagName} font`));
    });
    check(`${name}: touches of 44px and fields of 16px`, small.length === 0, small.join(" | "));
  };
  const panel = page.locator("[data-publish-panel]");
  const dialog = page.locator("[data-publish-dialog]");
  const at = (step) => page.locator(`[data-publish-dialog="${step}"]`).waitFor();
  const button = (name, within = dialog) => within.getByRole("button", { name, exact: true });
  const ok = dialog.locator("[data-publish-ok]");
  const row = (network, state) => panel.locator(`[data-network="${network}"][data-state="${state}"]`);
  const field = (network, label) => dialog.locator(`.pt-network[data-network="${network}"]`).getByRole("textbox", { name: label });
  const option = (network, id) => dialog.locator(`[data-network="${network}"] [data-option="${id}"] select`);
  /** a button that publishes ignores presses until it has been in reach for a moment, each time it appears or is enabled */
  const ready = async (b) => { await b.waitFor(); await page.waitForFunction((e) => !e.disabled, await b.elementHandle()); await page.waitForTimeout(700); return b; };
  const toPublish = async (piece = "reel") => { await page.goto(`${url}/p/${project}/publish/${piece}`); await panel.waitFor(); };

  // ---- first time: the connection is asked, never guessed
  await toPublish();
  await shot("01-piece");
  await panel.locator("[data-publish-to]").click();
  await at("connection");
  await dialog.getByText("demo-brand").click();
  await dialog.getByText("Brand A").first().waitFor();
  check("the profile is not chosen for the person", await button("Use this one").isDisabled());
  await dialog.getByText("Brand A").first().click();
  await shot("02-connection");
  await fits("connection");
  await button("Use this one").click();
  await at("compose");
  check("no account is chosen the first time", (await dialog.locator("[data-account] input:checked").count()) === 0);
  for (const a of ["a-ig", "a-tt", "a-yt"]) await dialog.locator(`[data-account="${a}"] input`).check();
  check("the texts of the piece are there", (await field("instagram", "Text").inputValue()).startsWith("Three review rounds") && (await field("youtube", "Title").inputValue()) === "From three review rounds to one");
  check("the approved cover is there", (await dialog.locator("[data-publish-cover]").inputValue()) === "cover-9x16");
  await shot("03-compose");
  await fits("compose");
  if (phone) {
    const size = page.viewportSize();
    await page.setViewportSize({ width: size.width, height: 360 });
    await field("instagram", "Text").focus();
    await page.waitForFunction(() => document.querySelector(".pt").getBoundingClientRect().height <= 361);
    const b = await button("Review").boundingBox();
    check("with the keyboard's height gone, the main button stays in view", b.y >= 0 && b.y + b.height <= 360);
    await shot("04-keyboard");
    await page.setViewportSize(size);
  }

  // ---- a choice a network obliges to make
  await button("Review").click();
  await dialog.locator('[data-network="tiktok"] .pt-problem').waitFor();
  check("TikTok's visibility is asked, not filled in", (await option("tiktok", "visibility").inputValue()) === "-1" && (await dialog.locator('[data-network="tiktok"] .pt-problem').innerText()).includes("Who can watch it"));
  await shot("05-missing-choice");
  await option("tiktok", "visibility").selectOption({ label: "Only me" });
  await field("instagram", "Text").fill("Three rounds became one. #fail");

  // ---- collaborators and tags (BL-143): only where the provider takes them, and folded
  const people = dialog.locator('[data-people="instagram"]');
  const who = (id) => people.locator(`[data-people-field="${id}"]`);
  check("only Instagram offers people, folded, with nobody in it", (await dialog.locator("[data-people]").count()) === 1 && !(await who("collaborators").isVisible()) && (await people.locator("summary").innerText()) === "Invite collaborators or tag people");
  await people.locator("summary").click();
  check("it says what a collaborator needs", (await who("collaborators").innerText()).includes("public Business or Creator account, and must accept"));
  check("nobody was used before, so nobody is suggested", (await people.locator("[data-people-recent]").count()) === 0);
  await who("collaborators").getByRole("textbox").fill("@Creator.One");
  await who("collaborators").getByRole("textbox").press("Enter");
  await who("collaborators").getByRole("textbox").fill("https://www.instagram.com/dropped.person/?hl=en, creator.one ");
  check("with @, as a link and without repeating", (await who("collaborators").locator(".pt-persons li").allInnerTexts()).map((t) => t.replace(/[^@\w.]/g, "")).join() === "@creator.one,@dropped.person");
  const wrong = dialog.locator('[data-network="instagram"] .pt-problem');
  await who("collaborators").getByRole("textbox").fill("third_one, not/one ");
  check("full, the field stays with what is not a user, and says it once", (await who("collaborators").getByRole("textbox").inputValue()) === "not/one" && (await wrong.count()) === 1);
  await people.locator("summary").click();
  await button("Review").click();
  await wrong.waitFor();
  check("a review opens the field again and says it once", (await wrong.innerText()).includes("“not/one” is not a user") && (await wrong.isVisible()) && (await dialog.getAttribute("data-publish-dialog")) === "compose");
  await shot("05a-people-wrong");
  await who("collaborators").getByRole("textbox").fill("");
  check("full and with nothing written, there is no field", (await who("collaborators").getByRole("textbox").count()) === 0 && (await wrong.count()) === 0);
  await people.getByRole("button", { name: "Take out @third_one" }).click();
  await who("userTags").getByRole("textbox").fill("friend_2"); // left as written: the review takes it
  await people.scrollIntoViewIfNeeded();
  await shot("05b-people");
  await fits("people");
  if (phone) check("people: touches of 44px and fields of 16px", await people.evaluate((e) => [...e.querySelectorAll("button, input, summary")].every((b) => b.getBoundingClientRect().height >= 43.5) && [...e.querySelectorAll("input")].every((i) => parseFloat(getComputedStyle(i).fontSize) >= 16)));
  await button("Review").click();
  await at("summary");
  await ok.click({ noWaitAfter: true });
  check("a second tap on “Review” is not taken for the OK", (await records()).length === 0 && (await dialog.getAttribute("data-publish-dialog")) === "summary");
  await page.waitForTimeout(700);
  const summary = await dialog.innerText();
  check("the summary says what, when, where and that it is public", ["v01", "Now", "Instagram @brand.a, TikTok @brand.a and YouTube Brand A", "demo-brand · Brand A", "#fail", "Only me", "public address", "cannot take it back", "Collaborators: @creator.one, @dropped.person", "Tagged: @friend_2"].every((t) => summary.includes(t)), summary);
  await shot("06-summary");
  await dialog.locator('[data-summary="a-ig"]').scrollIntoViewIfNeeded();
  await shot("06b-summary-people");
  await fits("summary");
  await dialog.getByText("Also save my changes").click();
  await ok.evaluate((b) => { b.click(); b.click(); }); // a double tap
  await dialog.waitFor({ state: "detached" });
  await row("instagram", "failed").waitFor();
  check("a double press made one publication", (await records()).length === 1);
  await row("tiktok", "published").waitFor();
  check("it links to what is published", (await row("tiktok", "published").getByRole("link").getAttribute("rel")) === "noopener noreferrer");
  check("the double press saved one text", await page.locator(".toast").allInnerTexts().then((t) => !t.join().includes("not saved")));
  check("the text was saved as v02, exactly as sent", await until(async () => (await readFile(P(postOf(project, 2)), "utf8").catch(() => "")).includes("Three rounds became one. #fail")));
  await panel.scrollIntoViewIfNeeded();
  await shot("07-published-and-failed");
  await fits("status");
  const before = refreshes;
  await page.waitForTimeout(6500); // longer than the 5 s between questions
  check("once settled it stops asking", refreshes === before, `${refreshes - before} more`);

  // what Zernio answers for a post deleted there; the fake provider cannot
  await page.route("**/api/project/publish/retry", (route) => route.fulfill({ status: 409, contentType: "application/json", body: '{"error":"the provider does not have this post any more: publish it again","code":"provider_error"}' }));
  const retry = row("instagram", "failed").getByRole("button", { name: "Retry on Instagram" });
  await retry.click();
  const what = row("instagram", "failed").locator("[data-retry-what]");
  check("a retry first shows what it sends", await what.innerText().then((x) => ["Instagram @brand.a", "Connection demo-brand", "v01", "Now", "Three rounds became one. #fail", "@creator.one, @dropped.person", "Tagged: @friend_2"].every((t) => x.includes(t))));
  await shot("07b-retry");
  await fits("retry");
  const send = row("instagram", "failed").getByRole("button", { name: "Send it again" });
  await send.click();
  await page.waitForTimeout(300);
  check("a second press where “Send it again” appears sends nothing", (await row("instagram", "failed").count()) === 1 && (await row("instagram", "failed").getByRole("alert").count()) === 0);
  await (await ready(send)).click();
  await row("instagram", "failed").getByRole("alert").waitFor();
  check("a refused retry gives the reason", (await row("instagram", "failed").getByRole("alert").innerText()).includes("publish it again"));
  await page.unroute("**/api/project/publish/retry");
  await (await ready(send)).evaluate((b) => { b.click(); b.click(); });
  await row("instagram", "published").waitFor();
  check("only the failed network was sent again, once", (await records()).length === 1);
  check("the piece says what is published and where", (await panel.locator("[data-published]").innerText()).includes("v01 is published on Instagram (@brand.a), TikTok (@brand.a) and YouTube (Brand A)"));
  const gone = await row("instagram", "published").innerText();
  check("who the network left out is told by name, apart from who was invited", gone.includes("Instagram left out @dropped.person") && /Collaborators: @creator\.one(?!,)/.test(gone), gone);
  await row("instagram", "published").scrollIntoViewIfNeeded();
  await shot("08-published");
  await fits("published");

  // ---- again, on a date: remembered accounts, duplicates, a lost answer
  await panel.locator("[data-publish-to]").click();
  await at("compose");
  await dialog.locator("[data-account]").first().waitFor();
  check("the accounts of last time are chosen", (await dialog.locator("[data-account] input:checked").count()) === 3);
  await dialog.locator('[data-people="instagram"] summary').click();
  const offered = dialog.locator('[data-people-field="collaborators"] [data-people-recent] button');
  check("the last people are suggested, never chosen", (await offered.allInnerTexts()).join() === "+ @creator.one,+ @dropped.person,+ @friend_2" && (await dialog.locator(".pt-persons li").count()) === 0, (await offered.allInnerTexts()).join());
  await offered.first().click();
  check("a suggestion is added with a press", (await dialog.locator('[data-people-field="collaborators"] .pt-persons li').innerText()).includes("@creator.one"));
  await shot("08b-people-again");
  await dialog.getByRole("button", { name: "Take out @creator.one" }).click();
  for (const a of ["a-tt", "a-yt"]) await dialog.locator(`[data-account="${a}"] input`).uncheck();
  await dialog.getByText("On a date").click();
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago" }).format(Date.now() + 86_400_000);
  await dialog.locator('input[type="datetime-local"]').fill(`${day}T09:00`);
  check("the date is read back in words", (await dialog.locator(".pt-when").innerText()).includes("Tomorrow 9:00, Santiago time"));
  await dialog.locator(".pt-when").scrollIntoViewIfNeeded();
  await shot("09-date");
  await fits("date");
  await button("Review").click();
  await at("summary");
  const yes = dialog.locator("[data-duplicate] input");
  check("the repeated video needs its own yes", !(await yes.isChecked()) && (await ok.isDisabled()));
  await dialog.locator("[data-duplicate]").scrollIntoViewIfNeeded();
  await shot("10-duplicate");
  await fits("duplicate");
  await dialog.locator("[data-duplicate] strong").evaluate((e) => { e.dataset.was = e.textContent; e.textContent = "a".repeat(120); });
  check("a very long account name stays inside the notice", await dialog.locator("[data-duplicate]").evaluate((e) => e.scrollWidth <= e.clientWidth));
  await dialog.locator("[data-duplicate] strong").evaluate((e) => { e.textContent = e.dataset.was; });
  await yes.check();
  await page.waitForTimeout(700);
  await shot("11-scheduled-summary");
  let cut = true;
  await page.route("**/api/project/publish", async (route) => {
    if (route.request().method() !== "POST" || !cut) return route.fallback();
    cut = false;
    await page.route("**/api/project/publish?*", (r) => r.abort()); // nor can it ask for now
    await route.fetch(); // it arrives, and its answer is lost
    await route.abort();
  });
  await ok.click();
  await dialog.getByText("not known whether").waitFor();
  check("the reason is in sight", await dialog.getByRole("alert").first().evaluate((e) => e.getBoundingClientRect().top > 0 && e.getBoundingClientRect().bottom < window.innerHeight));
  check("a lost answer says that pressing again is safe", (await dialog.innerText()).includes("never published twice"));
  await shot("12-lost-answer");
  await fits("lost answer");
  await (await ready(button("Send the same again"))).click();
  await page.unroute("**/api/project/publish?*");
  await page.locator('[data-publish-dialog="arrived"]').waitFor();
  check("it says that it already had it", (await dialog.innerText()).includes("Nothing new was sent"));
  await button("Done").click();
  await dialog.waitFor({ state: "detached" });
  await row("instagram", "scheduled").waitFor();
  check("pressing again made no second publication", (await records()).length === 2);
  check("it says when it goes out", (await row("instagram", "scheduled").innerText()).includes("tomorrow 9:00, Santiago time"));
  await shot("13-scheduled");

  // ---- the Review list, and reopening with something scheduled
  await page.goto(`${url}/p/${project}/review?list=1`);
  await page.locator('.q-row[data-key="reel"] .q-toggle').click();
  check("the Review list says what is published and scheduled", await page.locator("[data-published-line]").waitFor().then(async () => /v01 is published on[\s\S]*v01 scheduled for tomorrow 9:00/.test(await page.locator("[data-published-line]").innerText()), () => false));
  await shot("14-review-list");
  const { rid } = await api("POST", "/api/project/open-review", { path: project, file: videoOf(project, "reel") });
  await page.goto(`${url}/p/${project}/review/reel?r=${rid}`);
  await page.locator(".topbar").waitFor();
  if (phone) await page.getByRole("button", { name: "More" }).click();
  await page.locator(".topbar").getByRole(phone ? "menuitem" : "button", { name: "Reopen for changes" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Reopen for changes" }).click();
  const still = page.locator("[data-scheduled-after-reopen]");
  await still.waitFor();
  await page.waitForTimeout(800); // the page reads the project again meanwhile: the dialog must stay
  check("reopening says what is still scheduled", (await still.innerText()).includes("was not cancelled"));
  await shot("15-reopened");
  await fits("reopened");
  await button("Done", page.getByRole("dialog")).click();
  await toPublish();
  check("a reopened final has no “Publish to…”, and still says what is published", (await panel.locator("[data-publish-to]").count()) === 0 && (await panel.locator("[data-published]").innerText()).includes("v01 is published"));
  check("and warns that the date still stands", (await panel.innerText()).includes("You reopened this final"));
  await shot("16-reopened-panel");
  await button("Cancel what is scheduled", panel).click();
  await button("Yes, cancel it", panel).click();
  await row("instagram", "cancelled").waitFor();
  check("it can be cancelled", (await records())[0].targets[0].state === "cancelled");

  // ---- in doubt: a record whose answer never came, with a date that has passed
  const dir = P(".frameback/publications");
  const old = JSON.parse(await readFile(path.join(dir, (await readdir(dir))[0]), "utf8"));
  const video = await readFile(path.join(tmp, "reel-2-tip.mp4"));
  const id = `pub-${"d".repeat(24)}`;
  const { signature: _s, ...unsigned } = old;
  const record = {
    ...unsigned, id, requestId: "in-doubt-request-1", piece: "reel-2-tip", ref: null, sender: null, missingSince: null, idempotencyKey: "never-arrived", when: new Date(Date.now() - 3_600_000).toISOString(), cover: null, allowDuplicates: [], retryOf: null,
    video: { ...old.video, file: `final/reel-2-tip/${base(project)}_reel-2-tip_final.mp4`, from: videoOf(project, "reel-2-tip"), sha256: createHash("sha256").update(video).digest("hex"), size: video.length },
    targets: [{ account: "a-ig", network: "instagram", accountName: "@brand.a", text: "A tip", options: {}, state: "checking", sends: 1, url: null, error: null, closedByOwner: null },
      { account: "a-tt", network: "tiktok", accountName: "@brand.a", text: "A tip", options: { visibility: "private" }, state: "checking", sends: 1, url: null, error: { code: "unconfirmed", message: "the network took too long to answer" }, closedByOwner: null }],
  };
  // as somebody who can write in the project but has not the secret of this Frameback
  await writeFile(path.join(dir, `${id}.json`), JSON.stringify({ ...record, targets: record.targets.map((t) => ({ ...t, state: "failed", text: "not yours" })) }));
  await toPublish("reel-2-tip");
  await panel.locator("[data-foreign]").waitFor();
  check("a record not made by this Frameback is only read", (await panel.innerText()).includes("Not made by this Frameback") && (await panel.locator(`[data-publication="${id}"]`).locator("button, a").count()) === 0);
  await shot("16b-foreign");
  await fits("foreign");
  // the same one, signed
  const { secret } = JSON.parse(await readFile(path.join(tmp, "home", "publish-signature.json"), "utf8"));
  const signature = createHmac("sha256", Buffer.from(secret, "hex")).update(JSON.stringify(["frameback.publication", await realpath(P(".")), record])).digest("hex");
  await writeFile(path.join(dir, `${id}.json`), JSON.stringify({ ...record, signature }));
  await toPublish("reel-2-tip");
  const doubt = row("instagram", "checking");
  await doubt.waitFor();
  check("in doubt is explained, without a retry", (await doubt.innerText()).includes("may have been posted or not") && (await doubt.getByRole("button", { name: /Retry/ }).count()) === 0);
  check("a failure without proof gives the provider's reason and the way out", /took too long[\s\S]*does not prove[\s\S]*I checked, it was not posted/i.test(await row("tiktok", "checking").innerText()));
  await until(() => refreshes > before + 1);
  await page.evaluate(() => { Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }); document.dispatchEvent(new Event("visibilitychange")); });
  const hidden = refreshes;
  await page.waitForTimeout(6500);
  check("hidden, it stops asking", refreshes - hidden === 0, `${refreshes - hidden} more`);
  await page.evaluate(() => { delete document.visibilityState; document.dispatchEvent(new Event("visibilitychange")); });
  check("back in sight, it asks again", await until(() => refreshes > hidden));
  await doubt.getByRole("button", { name: "I checked, it was not posted" }).click();
  await shot("17-in-doubt");
  await fits("in doubt");
  await doubt.getByRole("button", { name: "Yes, it is not there" }).click();
  const closed = row("instagram", "failed");
  await closed.getByRole("button", { name: /Retry/ }).click();
  await closed.locator("[data-retry-date]").waitFor();
  check("what it sends is shown with the question of its date", (await closed.locator("[data-retry-what]").innerText()).includes("A tip"));
  check("its date has passed: now or another one", (await closed.locator("[data-retry-date]").innerText()).includes("has passed"));
  await shot("18-choose-date");
  await fits("choose date");
  await (await ready(closed.getByRole("button", { name: "Publish now" }))).click();
  await row("instagram", "published").waitFor();
  check("the retry went out once", (await records("reel-2-tip")).length === 2 && (await panel.innerText()).includes("You sent it again"));
  await shot("19-retried");

  // ---- nobody else sees anything
  await page.route("**/api/publish", (route) => route.fulfill({ status: 403, contentType: "application/json", body: '{"error":"not available for this access","code":"forbidden"}' }));
  await page.goto(`${url}/p/${project}/publish/reel`);
  await page.locator(".pp-zip").waitFor();
  await page.waitForLoadState("networkidle");
  check("without access there is nothing", (await panel.count()) === 0 && !(await page.locator(".pp-page").innerText()).includes("Social networks"));
  await page.unroute("**/api/publish");
  await api("POST", "/api/project/final/keep", { path: project, file: videoOf(project, "reel") });
  check("no page errors", errors.length === 0, errors.join(" | "));
  await context.close();
}

/** A press that lands where the publish button appears publishes nothing, and what is shown is what would be sent. */
async function careful({ tag, phone, project }) {
  console.log(`\n${tag} px, presses and changes`);
  const P = (rel) => path.join(rootDir, project, ...rel.split("/"));
  const sent = async () => (await api("GET", `/api/project/publish?path=${project}&piece=reel`)).publications.length;
  const approve = async (v) => {
    if (v > 1) { await copyFile(path.join(tmp, `v${v}.mp4`), P(videoOf(project, "reel", v))); await copyFile(path.join(tmp, `v${v}.jpg`), P(coverOf(project, v))); }
    for (const f of [videoOf(project, "reel", v), coverOf(project, v)]) await api("POST", "/api/project/final", { path: project, file: f });
    await api("POST", "/api/project/open-review", { path: project, file: videoOf(project, "reel", v) });
  };
  await approve(1);
  const { accounts } = await api("GET", "/api/publish/accounts?connection=demo-brand");
  await api("PUT", "/api/project/publish/settings", { path: project, connection: "demo-brand", profile: accounts.find((a) => a.id === "a-ig").profile, accounts: ["a-ig"] });
  const context = await browser.newContext({ ...(phone ? devices["iPhone 13"] : { viewport: { width: 1440, height: 900 } }), timezoneId: "America/Santiago" });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, `${tag}-${name}.png`) }); };
  const dialog = page.locator("[data-publish-dialog]");
  const at = (step) => page.locator(`[data-publish-dialog="${step}"]`).waitFor();
  const button = (name) => dialog.getByRole("button", { name, exact: true });
  const ok = dialog.locator("[data-publish-ok]");
  const open = async () => {
    await page.goto(`${url}/p/${project}/publish/reel`);
    await page.locator("[data-publish-to]").click();
    await at("compose");
    await dialog.locator("[data-account]").first().waitFor();
    await dialog.getByRole("textbox", { name: "Text" }).first().fill("Changed here");
  };
  const review = async () => { await button("Review").click(); await at("summary"); await page.waitForTimeout(700); };
  const still = async (name) => { await page.waitForTimeout(300); check(name, (await sent()) === 0 && (await dialog.count()) === 1, `${await sent()} sent`); };
  const twice = async (b) => { const r = await b.boundingBox(); const [x, y] = [r.x + r.width / 2, r.y + r.height / 2]; for (const _ of [1, 2]) await (phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y)); };
  const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

  await open();
  await twice(button("Review"));
  await at("summary");
  await still("a double press on “Review” publishes nothing");
  await page.waitForTimeout(700);
  const okBox = await ok.boundingBox();
  await button("Close").click();
  await shot("20-stay");
  check("“Stay” is not where the publish button is", !overlap(await button("Stay").boundingBox(), okBox));
  await twice(button("Stay"));
  await still("a double press on “Stay” publishes nothing");
  if ((await sent()) === 0) {
    await page.waitForTimeout(700);
    await button("Close").click();
    await button("Stay").focus();
    await page.keyboard.down("Enter");
    for (let i = 0; i < 12; i++) { await page.waitForTimeout(80); await page.keyboard.down("Enter"); } // held: the browser repeats it
    await page.keyboard.up("Enter");
    await still("holding Enter on “Stay” publishes nothing");
    check("the focus does not land on the publish button", await page.evaluate(() => !document.activeElement?.matches("[data-publish-ok]")));
    await ok.focus();
    await page.keyboard.down("Shift"); // any key: what counts is the repeat below
    await page.keyboard.up("Shift");
    await ok.evaluate((b) => b.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true })) ? null : b.setAttribute("data-refused", ""));
    check("a repeated key on the publish button is refused", (await ok.getAttribute("data-refused")) !== null);
    await button("Back").click();
    await at("compose");
    await twice(button("Review"));
    await at("summary");
    await still("nor a double press on “Review” after going back");
  }

  // ---- the final changes with the dialog open
  const colorOf = (sel) => dialog.locator(sel).evaluate(async (e) => {
    if (e.tagName === "VIDEO") for (let i = 0; i < 50 && e.readyState < 2; i++) await new Promise((r) => setTimeout(r, 100));
    else await e.decode();
    const c = Object.assign(document.createElement("canvas"), { width: 1, height: 1 });
    const g = c.getContext("2d");
    g.drawImage(e, 0, 0, 1, 1);
    const [r, gr, b] = g.getImageData(0, 0, 1, 1).data;
    return r > 150 && gr < 90 ? "red" : gr > 80 && r < 90 && b < 90 ? "green" : "other";
  });
  for (const [v, color, from] of [[2, "red", "the first step"], [3, "green", "the summary"]]) {
    await open();
    if (v === 3) await review();
    await approve(v);
    await (v === 3 ? ok : button("Review")).click();
    const said = await dialog.getByRole("alert").first().waitFor().then(() => dialog.getByRole("alert").first().innerText(), () => "");
    check(`a final approved meanwhile is said, from ${from}`, /changed while this was open/.test(said) && said.includes(`v0${v}`), said);
    if (v === 2) await shot("21-final-changed");
    if (await page.locator('[data-publish-dialog="compose"]').count()) {
      check("what was written stays", (await dialog.getByRole("textbox", { name: "Text" }).first().inputValue()) === "Changed here");
      check(`the first step shows v0${v}`, (await colorOf("video")) === color && (await colorOf("img")) === color);
      await review();
    }
    const { finals } = JSON.parse(await readFile(P("proyecto.json"), "utf8"));
    check(`the summary shows v0${v}, video and cover`, (await colorOf("video")) === color && (await colorOf("img")) === color, `${await colorOf("video")} ${await colorOf("img")}`);
    check("by their content", (await dialog.locator("video").getAttribute("src")).includes(finals.reel.video.sha256) && (await dialog.locator("img").getAttribute("src")).includes(finals.reel["cover-9x16"].sha256));
    check("and says the version of the cover", new RegExp(`Cover\\s+v0${v}`).test(await dialog.innerText()), await dialog.innerText());
    check("and that the text is not the approved one", /not approved as final/.test(await dialog.locator("[data-publish-summary]").innerText()));
    if (v === 3) await shot("22-summary-after-change");
  }
  check("nothing was sent in all this", (await sent()) === 0);

  // ---- the project publishes somewhere else meanwhile
  await open();
  await api("PUT", "/api/project/publish/settings", { path: project, connection: "demo-other", profile: accounts.find((a) => a.id === "a-ig").profile, accounts: ["a-ig"], confirmChange: true });
  await button("Review").click();
  check("a connection changed in another tab is said", await dialog.getByRole("alert").filter({ hasText: "demo-other" }).waitFor().then(async () => { await page.waitForTimeout(500); return dialog.getByRole("alert").filter({ hasText: "demo-other" }).isVisible(); }, () => false));
  await shot("23-other-connection");
  await context.close();
}

/** The answer is lost: nothing else is said or sent until the server tells whether that very confirmation arrived. */
async function doubts({ tag, phone, what, project }) {
  console.log(`\n${tag} px, a lost answer and another ${what}`);
  const P = (rel) => path.join(rootDir, project, ...rel.split("/"));
  const records = async () => (await api("GET", `/api/project/publish?path=${project}&piece=reel`)).publications;
  const approve = async (v, parts) => {
    for (const part of parts) {
      const [file, ext] = part === "video" ? [videoOf(project, "reel", v), "mp4"] : [coverOf(project, v), "jpg"];
      if (v > 1) await copyFile(path.join(tmp, `v${v}.${ext}`), P(file));
      await api("POST", "/api/project/final", { path: project, file });
      if (part === "video") await api("POST", "/api/project/open-review", { path: project, file });
    }
  };
  await approve(1, ["video", "cover"]);
  const { accounts } = await api("GET", "/api/publish/accounts?connection=demo-brand");
  const settings = { path: project, profile: accounts.find((a) => a.id === "a-ig").profile, accounts: ["a-ig"], confirmChange: true };
  await api("PUT", "/api/project/publish/settings", { ...settings, connection: "demo-brand" });
  const context = await browser.newContext({ ...(phone ? devices["iPhone 13"] : { viewport: { width: 1440, height: 900 } }), timezoneId: "America/Santiago" });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, `${tag}-${name}-${what}.png`) }); };
  const dialog = page.locator("[data-publish-dialog]");
  const at = (step) => page.locator(`[data-publish-dialog="${step}"]`).waitFor();
  const button = (name) => dialog.getByRole("button", { name, exact: true });
  const ok = dialog.locator("[data-publish-ok]");
  const ids = [];
  let arrives = false, mute = true; // does the request reach the server; does the page get to ask
  await page.route("**/api/project/publish", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    ids.push(route.request().postDataJSON().requestId);
    if (arrives) await route.fetch();
    await route.abort();
  });
  await page.route("**/api/project/publish?*", (route) => (mute && ids.length ? route.abort() : route.fallback()));
  const open = async () => { await page.locator("[data-publish-to]").click(); await dialog.waitFor(); };
  const send = async () => { await button("Review").click(); await at("summary"); await page.waitForTimeout(700); await ok.click(); await dialog.getByText("not known whether").waitFor(); };
  const back = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const doubtful = async (name) => {
    const text = await dialog.innerText();
    check(`${name}: still in doubt, and no other version can be sent`, text.includes("not known whether") && !/Nothing (was|is) sent|not arrive|changed while/.test(text) && (await button("Review").count()) + (await button("Back").count()) + (await dialog.locator('[data-publish-ok]:not([data-again] *)').count()) === 0, text);
  };

  // ---- it did not arrive
  await page.goto(`${url}/p/${project}/publish/reel`, { waitUntil: "networkidle" }); // nothing moves under the click
  await open();
  await at("compose");
  await dialog.getByRole("textbox", { name: "Text" }).first().fill("Changed here");
  mute = false;
  const started = Date.now();
  await send();
  await page.waitForTimeout(2500);
  await doubtful("just after the cut");
  await dialog.getByText("did not arrive").waitFor();
  check("it is not given up at once, and then it is said", Date.now() - started > 9000 && (await records()).length === 0);
  check("what was written stays", (await dialog.getByRole("textbox", { name: "Text" }).first().inputValue()) === "Changed here");
  await shot("24-did-not-arrive");

  // ---- it arrived; meanwhile another final, and another connection
  mute = true;
  arrives = true;
  await send();
  check("the same content keeps its requestId", ids.length === 2 && ids[0] === ids[1]);
  await approve(2, [what]);
  await api("PUT", "/api/project/publish/settings", { ...settings, connection: "demo-other" });
  await back();
  await page.waitForTimeout(800);
  await doubtful("another final and another connection");
  await shot("25-in-doubt");
  if (phone) check("in doubt: no overflow and touches of 44px", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(".pt button")].every((b) => b.getBoundingClientRect().height >= 43.5)));
  await button("Close").click();
  await dialog.waitFor({ state: "detached" });
  await open();
  await at("doubt");
  await doubtful("closed and opened again");
  await (async () => { await page.waitForTimeout(700); await button("Send the same again").click(); await page.waitForFunction(() => !document.querySelector(".pt .btn:disabled")); })();
  check("the same again has the same requestId and makes no second publication", ids.length === 3 && ids[2] === ids[0] && (await records()).length === 1);
  await doubtful("sent again without an answer");
  mute = false;
  await at("arrived");
  const said = await dialog.innerText();
  check("found by its requestId: it arrived, with its real state", said.includes("It arrived") && said.includes("v01") && /Publish(ing|ed)|Uploading/.test(said), said);
  await shot("26-arrived");
  await button("Done").click();
  await dialog.waitFor({ state: "detached" });
  check("one publication in the end, of v01", await records().then((r) => r.length === 1 && r[0].video.from.includes("_v01")));
  await open();
  await at("compose");
  check("then another one can be prepared", await button("Review").waitFor().then(() => true, () => false));
  await context.close();
}

/** Each confirmation is a new publication, also with the same content; one that hangs lets the person go and is followed. */
async function onceMore({ tag, phone, project }) {
  console.log(`\n${tag} px, the same again and a request that hangs`);
  const records = async () => (await api("GET", `/api/project/publish?path=${project}&piece=reel`)).publications;
  await api("POST", "/api/project/final", { path: project, file: videoOf(project, "reel") });
  await api("POST", "/api/project/open-review", { path: project, file: videoOf(project, "reel") });
  await api("PUT", "/api/project/publish/settings", { path: project, connection: "demo-brand", profile: "brand-a", accounts: ["a-ig"] });
  const context = await browser.newContext({ ...(phone ? devices["iPhone 13"] : { viewport: { width: 1440, height: 900 } }), timezoneId: "America/Santiago" });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const dialog = page.locator("[data-publish-dialog]");
  const panel = page.locator("[data-publish-panel]");
  const at = (step) => page.locator(`[data-publish-dialog="${step}"]`).waitFor();
  const button = (name, within = dialog) => within.getByRole("button", { name, exact: true });
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago" }).format(Date.now() + 86_400_000);
  let handle = null; // what happens to the next confirmation
  await page.route("**/api/project/publish", (route) => { const h = handle; handle = null; return route.request().method() === "POST" && h ? h(route) : route.fallback(); });
  const confirm = async (text, later) => {
    await panel.locator("[data-publish-to]").click();
    await dialog.getByRole("textbox", { name: "Text" }).first().fill(text);
    if (later) { await dialog.getByText("On a date").click(); await dialog.locator('input[type="datetime-local"]').fill(`${day}T09:00`); }
    await button("Review").click();
    await at("summary");
    await page.waitForTimeout(700);
    await dialog.locator("[data-publish-ok]").evaluate((b) => { b.click(); b.click(); });
  };
  const cancel = async () => { await button("Cancel what is scheduled", panel).click(); await button("Yes, cancel it", panel).click(); await until(async () => (await records())[0].targets[0].state === "cancelled"); };
  await page.goto(`${url}/p/${project}/publish/reel`, { waitUntil: "networkidle" }); // nothing moves under the click

  // ---- it hangs before reaching the server
  let go;
  const held = new Promise((r) => { go = r; });
  handle = async (route) => { await held; await route.continue(); };
  await confirm("Tomorrow text", true);
  await page.waitForTimeout(5000);
  check("while it is being sent it waits", (await dialog.getAttribute("data-publish-dialog")) === "summary");
  await at("doubt");
  await page.waitForTimeout(2500);
  const text = await dialog.innerText();
  check("a request that hangs is said, without calling it cut or lost", /not known whether/.test(text) && !/cut|not arrive/.test(text) && (await records()).length === 0, text);
  check("and the person can close", await button("Close").isEnabled());
  if (shots) await page.screenshot({ path: path.join(shots, `${tag}-27-hangs.png`) });
  go();
  await dialog.waitFor({ state: "detached" });
  check("when it goes through, it is one publication", (await records()).length === 1);

  // ---- (a) scheduled, cancelled, and the same again
  await cancel();
  await confirm("Tomorrow text", true);
  await dialog.waitFor({ state: "detached" });
  await panel.locator('[data-state="scheduled"]').waitFor();
  check("the same at the same time, after cancelling, is scheduled again, once", await records().then((r) => r.length === 2 && r[0].targets[0].state === "scheduled" && r[1].targets[0].state === "cancelled"));
  await cancel();

  // ---- it arrives, but the answer hangs
  handle = async (route) => { await route.fetch(); await new Promise((r) => setTimeout(r, 25_000)); await route.abort().catch(() => {}); };
  await confirm("Now #fail");
  await at("arrived");
  check("an answer that hangs: the server says that it arrived", (await records()).length === 3 && (await dialog.innerText()).includes("It arrived"));
  await page.waitForTimeout(15_500);
  check("and its late error changes nothing", (await dialog.getAttribute("data-publish-dialog")) === "arrived");
  await button("Done").click();

  // ---- (b) the network refused it, and the same again
  await panel.locator('[data-state="failed"]').first().waitFor();
  await confirm("Now #fail");
  await dialog.waitFor({ state: "detached" });
  check("the same after a failure is a new publication, once", (await records()).length === 4);

  // ---- an answer about an earlier one is not a new one
  const old = (await records()).find((r) => r.targets[0].state === "cancelled");
  handle = (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(old) });
  await panel.locator("[data-publish-to]").click();
  await button("Review").click();
  await at("summary");
  const yes = dialog.locator("[data-duplicate] input");
  if (await yes.count()) await yes.check();
  await page.waitForTimeout(700);
  await dialog.locator("[data-publish-ok]").click();
  await at("arrived");
  check("an earlier publication is not shown as just sent", /already[\s\S]*Nothing new was sent[\s\S]*Cancelled/.test(await dialog.innerText()), await dialog.innerText());
  await context.close();
}

/** A project nobody published from, on a Frameback with no connection: Publish is as it always was. */
/** BL-140: "Publish to…" does not move once it is there, and a double tap on the OK presses nothing under the dialog. BL-144: the list says it. */
async function taps({ tag, phone, project }) {
  console.log(`\n${tag} px, where the taps land`);
  await api("POST", "/api/project/final", { path: project, file: videoOf(project, "reel") });
  await api("POST", "/api/project/open-review", { path: project, file: videoOf(project, "reel") });
  const { accounts } = await api("GET", "/api/publish/accounts?connection=demo-brand");
  await api("PUT", "/api/project/publish/settings", { path: project, connection: "demo-brand", profile: accounts.find((a) => a.id === "a-ig").profile, accounts: ["a-ig"] });
  const context = await browser.newContext({ ...(phone ? devices["iPhone 13"] : { viewport: { width: 1440, height: 900 } }), timezoneId: "America/Santiago" });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const button = page.locator("[data-publish-to]");
  const here = `${url}/p/${project}/publish/reel`;
  // each thing above the button comes late in turn
  for (const late of ["**/api/project?*", "**/api/me", "**/api/project/requests?*"]) {
    await page.route(late, async (route) => { await new Promise((r) => setTimeout(r, 900)); await route.fallback().catch(() => {}); });
    await page.goto(here);
    await button.waitFor();
    const first = (await button.boundingBox()).y;
    await page.waitForLoadState("networkidle");
    const last = (await button.boundingBox()).y;
    check(`it stays where it appears, with ${late} late`, first === last, `${first} → ${last}`);
    await page.unroute(late);
  }
  for (const [i, when] of [null, "tomorrow"].entries()) {
    await page.goto(here, { waitUntil: "networkidle" });
    await button.click();
    const dialog = page.locator("[data-publish-dialog]");
    await dialog.locator("[data-account]").first().waitFor();
    await dialog.getByRole("textbox", { name: "Text" }).first().fill(`Number ${i}`);
    if (when) {
      await dialog.getByText("On a date").click();
      const d = new Date(Date.now() + 86_400_000);
      await dialog.locator('input[type="datetime-local"]').fill(`${new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago" }).format(d)}T09:00`);
    }
    await dialog.getByRole("button", { name: "Review", exact: true }).click();
    await page.locator('[data-publish-dialog="summary"]').waitFor();
    const again = dialog.getByText("publish it there again");
    if (await again.count()) await again.click();
    await page.waitForTimeout(700);
    const r = await dialog.locator("[data-publish-ok]").boundingBox();
    const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
    const tap = () => (phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
    await tap();
    await dialog.waitFor({ state: "detached" }); // the worst moment for the second tap
    await tap();
    await page.waitForTimeout(800);
    check(`a second tap after the OK ${when ? "with a date " : ""}stays in the piece`, page.url() === here && (await dialog.count()) === 0, page.url());
    check("and then the page answers again", await page.locator(".pt-shield").count() === 0);
  }
  check("one publication for each OK", (await api("GET", `/api/project/publish?path=${project}&piece=reel`)).publications.length === 2);
  let asked = 0;
  page.on("request", (r) => { if (/publish\/refresh|publish\/accounts/.test(r.url())) asked++; });
  await page.goto(`${url}/p/${project}/review?list=1`);
  const net = page.locator('.q-row[data-key="reel"] .q-net');
  await net.waitFor();
  check("the list says when it goes out, without opening the row", (await net.innerText()).trim() === "Scheduled · tomorrow 9:00", await net.innerText());
  await page.locator('[data-filter="scheduled"]').click();
  check("and finds it by that", (await page.locator(".q-row").count()) === 1);
  check("the provider was not asked", asked === 0, asked);
  if (shots) await page.screenshot({ path: path.join(shots, `${tag}-30-list-scheduled.png`) });
  await context.close();
}

async function withoutConnection() {
  console.log("\nwithout a connection");
  for (const { project } of VIEWPORTS) await rm(path.join(rootDir, project, ".frameback", "publications"), { recursive: true, force: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${bare}/p/${VIEWPORTS[0].project}/publish/reel`);
  await page.locator(".pp-zip").waitFor();
  await page.waitForLoadState("networkidle");
  check("the final is there and nothing about social networks is", (await page.locator(".pp-badge--final").count()) > 0 && (await page.locator("[data-publish-panel], [data-publish-to]").count()) === 0 && !(await page.locator(".pp-page").innerText()).includes("Social networks"));
  await page.close();
}

try {
  for (const p of [port, bare]) if (!(await until(() => fetch(`http://127.0.0.1:${p}/api/projects`).then((r) => r.ok, () => false), 60_000))) throw new Error("the server did not start");
  browser = await webkit.launch();
  for (const v of VIEWPORTS) await flow(v).catch(async (e) => check(`${v.tag} flow`, false, `${e.message}\n${await browser.contexts()[0]?.pages()[0]?.locator("body").innerText().catch(() => "")}`));
  for (const v of CAREFUL) await careful(v).catch((e) => check(`${v.tag} presses and changes`, false, e.message));
  for (const v of DOUBTS) await doubts(v).catch(async (e) => check(`${v.tag} a lost answer and another ${v.what}`, false, `${e.message}\n${await browser.contexts().at(-1)?.pages()[0]?.locator("[data-publish-dialog]").innerText().catch(() => "")}`));
  for (const v of AGAIN) await onceMore(v).catch(async (e) => check(`${v.tag} the same again`, false, `${e.message}\n${await browser.contexts().at(-1)?.pages()[0]?.locator("[data-publish-dialog]").innerText().catch(() => "")}`));
  for (const v of TAPS) await taps(v).catch((e) => check(`${v.tag} where the taps land`, false, e.message));
  await withoutConnection().catch((e) => check("without a connection", false, e.message));
} finally {
  await browser?.close();
  await Promise.all(servers.map((s) => { const gone = new Promise((r) => s.once("exit", r)); s.kill(); return gone; }));
  await rm(tmp, { recursive: true, force: true });
}
console.log(failed ? `\nFAIL (${failed})` : "\nPASS");
process.exit(failed ? 1 : 0);
