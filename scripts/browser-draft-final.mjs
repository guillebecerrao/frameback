#!/usr/bin/env node
/**
 * Browser check for BL-164 "review a draft, approve its full-quality render", in WebKit (desktop). Not part of `npm test`:
 * it needs Playwright (not a dependency of Frameback) and ffmpeg/ffprobe.
 *
 *   npm run build
 *   PLAYWRIGHT_DIR=/tmp/fb-pw node scripts/browser-draft-final.mjs
 *
 * Synthetic data only. The owner approves a low-resolution draft (v01); the agent delivers its full-quality render (v02)
 * with `frameback final deliver`; nothing is final yet; approving v02 without opening it is refused (also after watching
 * it in the Files preview, whose dialog asks to open its review); the project's Review page shows it ready to approve;
 * "Open to approve" opens its review; Approve as final copies v02 (never v01) to final/.
 * Exits 0 on PASS, 1 on FAIL.
 */
import { spawn, execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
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
  console.error("Set PLAYWRIGHT_DIR to a folder where `playwright` is installed.");
  process.exit(1);
}
const { webkit } = createRequire(path.join(path.resolve(pwDir), "package.json"))("playwright");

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

const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-draft-"));
const rootDir = path.join(tmp, "root");
const project = "2026-12-03_demo_charla";
const P = (rel) => path.join(rootDir, project, ...rel.split("/"));
const DRAFT = "entregas/reel/demo_charla_reel_v01.mp4";
const FULL = "entregas/reel/demo_charla_reel_v02.mp4";
const FINAL = "final/reel/demo_charla_reel_final.mp4";
await mkdir(P("entregas/reel"), { recursive: true });
const clip = (file, size, color) => run(process.env.FFMPEG || "ffmpeg", [
  "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=${size}:r=10:d=2`,
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", file,
]);
await clip(P(DRAFT), "180x320", "0x203040");
await clip(P(FULL), "360x640", "0x405060");
const montage = { schemaVersion: 1, duration: 2, tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "a", type: "range", start: 0, end: 2 }] }] };
await writeFile(P(DRAFT.replace(".mp4", ".timeline.json")), JSON.stringify({ ...montage, quality: "draft" }));
await writeFile(P(FULL.replace(".mp4", ".timeline.json")), JSON.stringify({ ...montage, renderOf: path.basename(DRAFT) }));
await writeFile(P("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: project, pieces: [{ id: "reel" }] }, null, 2));

const port = Number(process.env.FRAMEBACK_BROWSER_PORT) || (await freePort());
const base = `http://127.0.0.1:${port}`;
const env = { ...process.env, FRAMEBACK_HOME: path.join(tmp, "home") };
const server = spawn(process.execPath, [cli, "serve", "--root", rootDir, "--port", String(port), "--no-open"], { stdio: "ignore", env });
const call = async (method, p, body) => {
  const r = await fetch(`${base}${p}`, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const exists = (rel) => stat(P(rel)).then(() => true, () => false);
let browser;

try {
  browser = await webkit.launch();
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not yet */ }
    if (i > 150) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
  // the owner reviews the draft and approves it: a request, nothing in final/
  await call("POST", "/api/project/open-review", { path: project, file: DRAFT });
  const asked = await call("POST", "/api/project/final", { path: project, file: DRAFT });
  check("approving the draft asks for its full-quality render", asked.status === 200 && asked.json?.requested === true, JSON.stringify(asked));
  check("the draft is not in final/", !(await exists(FINAL)));
  // the agent delivers the render: checked, opened for review, not final
  const out = await run(process.execPath, [cli, "final", "deliver", P(FULL)], { env });
  check("the agent's delivery is checked and opened for review", /open for review/.test(out.stdout), out.stdout);
  check("nothing is final yet", !(await exists(FINAL)));
  // approving it without opening its review is refused
  const preview = await call("POST", "/api/project/final", { path: project, file: FULL, dryRun: true });
  const blind = await call("POST", "/api/project/final", { path: project, file: FULL, seen: preview.json?.seen });
  check("approving the render without opening its review is refused", blind.status === 409 && blind.json?.code === "not_opened", JSON.stringify(blind));

  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  // from Files: watching it in the preview does not count; the dialog asks to open its review, with a button
  await page.goto(`${base}/p/${project}/files/entregas/reel`);
  await page.locator(`.files-row[title^="${path.basename(FULL)}"]`).click();
  await page.locator(".files-btn--final").click();
  const filesDialog = page.getByRole("dialog");
  check("from the Files preview, the dialog asks to open its review", await filesDialog.locator("[data-must-open] [data-open-render]").waitFor().then(() => true, () => false), await filesDialog.innerText().catch(() => ""));
  check("from the Files preview, Approve is disabled", await filesDialog.getByRole("button", { name: /^Approve/ }).isDisabled());
  const again = await call("POST", "/api/project/final", { path: project, file: FULL, seen: (await call("POST", "/api/project/final", { path: project, file: FULL, dryRun: true })).json?.seen });
  check("the Files preview did not count as opened", again.status === 409 && again.json?.code === "not_opened", JSON.stringify(again));
  await filesDialog.getByRole("button", { name: "Cancel" }).click();
  // the draft's review does not count either: only the render's own review
  await page.goto(`${base}/p/${project}/review?list=1`);
  const ready = page.locator('[data-final-request="reel"][data-state="ready"]');
  check("the piece shows the render ready to approve", await ready.waitFor().then(() => true, () => false), await page.locator("[data-final-requests]").innerText().catch(() => ""));
  await page.locator('[data-open-ready="reel"]').click();
  await page.locator(".topbar").waitFor();
  check("Open to approve opens the render's review", /v0?2/.test(page.url()) || /demo_charla_reel_v02/.test(await page.locator(".topbar").innerText()), page.url());
  await page.locator(".topbar").getByRole("button", { name: /Approve as final/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /^Approve/ }).waitFor();
  check("from its review, the dialog does not ask to open it", (await dialog.locator("[data-must-open]").count()) === 0);
  await dialog.getByRole("button", { name: /^Approve/ }).click();
  await dialog.getByRole("button", { name: "Done" }).waitFor();
  check("approved: the full-quality render is the final", (await exists(FINAL)) && (await readFile(P(FINAL))).equals(await readFile(P(FULL))));
  check("the draft never reached final/", !(await readFile(P(FINAL))).equals(await readFile(P(DRAFT))));
  await dialog.getByRole("button", { name: "Done" }).click();
  await page.goto(`${base}/p/${project}/review?list=1`);
  check("the piece says the render is the final", await page.locator('[data-final-request="reel"][data-state="delivered"]').waitFor().then(() => true, () => false));
  await context.close();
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
