#!/usr/bin/env node
/**
 * Browser regression test for "Ask the agent" (BL-117), in WebKit with an iPhone 13 and a desktop viewport.
 * Not part of `npm test`: it needs Playwright, which is not a dependency of Frameback. Install it in a throwaway
 * folder and point this script at it:
 *
 *   npm run build
 *   (mkdir -p /tmp/fb-pw && cd /tmp/fb-pw && npm init -y >/dev/null && npm i playwright && npx playwright install webkit)
 *   PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-request-sheet.mjs
 *
 * What it checks, for the sheet opened from Files and from Requests, on a synthetic projects root with context files:
 *   1. the "Tell the agent" textarea takes a click, keeps the focus and keeps what was typed after > 5 s (the poll);
 *      before the fix the dialog stole the focus back in a render loop (Modal effect re-run on every parent render,
 *      while `usePhoneLayout` re-renders the shell on each focusin/focusout);
 *   2. React does not keep committing while the textarea is focused (sanity check on that loop);
 *   3. Save is disabled with the reason shown; picking a context file shows "Everything is in the attached context",
 *      and ticking it enables Save without text; the server saves that request (with the default text).
 * FRAMEBACK_BROWSER_PORT picks the port (default: a free one). Exits 0 on PASS, 1 on FAIL.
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
const PROJECT = "clientes/2026-11-20_ia_entrevista-calle"; // synthetic fixture (examples/make-projects-demo.mjs)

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

const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-browser-"));
const projectsRoot = path.join(tmp, "root");
await run(process.execPath, [path.join(root, "examples/make-projects-demo.mjs"), "--out", projectsRoot, "--no-media"]);
// a freshly written context note and a context file, as when the bug was seen
await writeFile(path.join(projectsRoot, PROJECT, "contexto", "2026-12-18_090000_nota.md"), "Synthetic context note.\n");
await writeFile(path.join(projectsRoot, PROJECT, "contexto", "brief-demo.txt"), "Synthetic brief.\n");

const port = Number(process.env.FRAMEBACK_BROWSER_PORT) || (await freePort());
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [cli, "serve", "--root", projectsRoot, "--port", String(port), "--no-open"], { stdio: "ignore" });
const browser = await webkit.launch();

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not yet */ }
    if (i > 100) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 100));
  }

  const targets = [
    ["iPhone 13", devices["iPhone 13"]],
    ["desktop", { viewport: { width: 1280, height: 800 } }],
  ];
  for (const [device, options] of targets) {
    for (const [from, url, button] of [
      ["Files", `${base}/p/${PROJECT}/files`, ".agent-bar-btn"],
      ["Requests", `${base}/p/${PROJECT}/requests`, ".requests-head .btn"],
    ]) {
      const label = `${device}, from ${from}`;
      const context = await browser.newContext(options);
      // count React commits through the devtools hook (no React DevTools needed)
      await context.addInitScript(() => {
        window.__commits = 0;
        window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
          isDisabled: false, supportsFiber: true, renderers: new Map(), inject: () => 1,
          onCommitFiberRoot: () => { window.__commits++; }, onCommitFiberUnmount: () => {}, onPostCommitFiberRoot: () => {}, checkDCE: () => {},
        };
      });
      const page = await context.newPage();
      await page.goto(url);
      await page.locator(button).first().click();
      const area = page.locator("[data-request-form] textarea");
      await area.waitFor();

      const save = page.locator("[data-save-request]");
      const reason = page.locator("[data-save-why]");
      check(`${label}: Save disabled with the reason shown`, (await save.isDisabled()) && (await reason.count()) === 1 && !!(await reason.textContent())?.startsWith("Write what you need"));

      await area.click();
      await page.keyboard.type("A 30 s reel, captions");
      const before = await page.evaluate(() => window.__commits);
      await page.waitForTimeout(5500); // longer than the 5 s poll of BL-114
      const commits = (await page.evaluate(() => window.__commits)) - before;
      await page.keyboard.type(", hook first");
      const value = await area.inputValue();
      const focused = await area.evaluate((el) => document.activeElement === el);
      check(`${label}: typed text kept after 5.5 s`, value === "A 30 s reel, captions, hook first", JSON.stringify(value));
      check(`${label}: focus stays in the textarea`, focused);
      check(`${label}: no render loop while typing (${commits} commits in 5.5 s)`, commits < 20, String(commits));
      check(`${label}: Save enabled with text`, await save.isEnabled());

      // BL-117: no text, a context file picked, the box ticked → Save enabled
      await area.fill("");
      check(`${label}: no box before a file is picked`, (await page.locator("[data-context-only]").count()) === 0);
      await page.locator(".agent-refs summary").click();
      await page.locator(".agent-ref input").first().check();
      const why = (await reason.count()) ? await reason.textContent() : null;
      check(`${label}: the reason offers the box`, !!why?.includes("Everything is in the attached context"), why ?? "no reason shown");
      const box = page.locator("[data-context-only]");
      if (await box.count()) await box.check();
      check(`${label}: ticked, Save enabled without text`, (await box.count()) === 1 && (await save.isEnabled()));
      if (await save.isEnabled()) {
        await save.click();
        const anyway = page.locator("[data-send-anyway]"); // an earlier run of this loop saved the same request
        await Promise.race([anyway.waitFor({ timeout: 5000 }).then(() => anyway.click()).catch(() => {}), page.getByText("Request saved in the project.").waitFor({ timeout: 5000 }).catch(() => {})]);
        const saved = await page.getByText("Request saved in the project.").waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(`${label}: saved without text (the server takes the default text)`, saved);
      }
      await context.close();
    }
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
