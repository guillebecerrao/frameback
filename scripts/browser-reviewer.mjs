#!/usr/bin/env node
/**
 * Browser check for what a reviewer link shows of a multicam review: the cut, its filmstrip and the speakers' names, no
 * speaker lane, no refused request and no error toast; the owner keeps the lanes. Chromium and WebKit, desktop and phone.
 * Synthetic media. Not part of `npm test`: it needs playwright-core, its browsers and ffmpeg, and a built web UI.
 *
 *   npm run build
 *   PLAYWRIGHT_CORE=<folder of playwright-core> [CHROMIUM_PATH=…] [WEBKIT_PATH=…] PORT=4776 npx tsx scripts/browser-reviewer.mjs
 *
 * The browser counts as another computer because it sends X-Forwarded-For (see `isTrustedLocal`). Exits 1 on FAIL.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile, copyFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const core = process.env.PLAYWRIGHT_CORE;
if (!core) {
  console.error("Set PLAYWRIGHT_CORE to the folder of playwright-core (see the header of this script).");
  process.exit(1);
}
const { chromium, webkit, devices } = createRequire(import.meta.url)(path.resolve(core));
const ffmpeg = process.env.FFMPEG || "ffmpeg";
const tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-reviewer-"));
process.env.FRAMEBACK_HOME = path.join(tmp, "home");
const { startServer } = await import("../src/server/index.ts");

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${detail ? ` -- ${detail}` : ""}`);
  if (!ok) failed++;
};

const proj = path.join(tmp, "project");
await mkdir(path.join(proj, "raw"), { recursive: true });
execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=10:duration=20", "-f", "lavfi", "-i", "sine=duration=20",
  "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-g", "10", "-c:a", "aac", "-shortest", path.join(proj, "talk_v1.mp4")]);
for (const f of ["host.mp4", "guest.mp4"]) await copyFile(path.join(proj, "talk_v1.mp4"), path.join(proj, "raw", f));
const speaker = (id, label) => ({ id, label, video: [{ file: `raw/${id}.mp4`, at: 0 }], audio: { file: `raw/${id}.mp4`, at: 0 } });
await writeFile(path.join(proj, "talk_v1.timeline.json"), JSON.stringify({
  schemaVersion: 1, duration: 20,
  tracks: [
    { id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "c1", type: "range", start: 0, end: 20, source: { name: "session", start: 0, end: 20 } }] },
    { id: "words", label: "Words", kind: "segments", items: [{ id: "w1", type: "word", start: 1, end: 2, label: "hello", meta: { speaker: "host" } }, { id: "w2", type: "word", start: 3, end: 4, label: "there", meta: { speaker: "guest" } }] },
  ],
  muted: [{ speaker: "guest", start: 5, end: 7 }],
  multicam: { clock: "session", speakers: [speaker("host", "Host"), speaker("guest", "Guest")] },
}));

const server = await startServer({ port: Number(process.env.PORT || 4776), share: "tailscale", shareNetwork: { links: [{ host: "127.0.0.1", kind: "tailscale" }], accepted: [], listen: [] } });
try {
  const base = `http://127.0.0.1:${server.port}`;
  const post = await fetch(`${base}/api/reviews`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ video: path.join(proj, "talk_v1.mp4") }) });
  check("the review is registered", post.ok, String(post.status));

  for (const [engine, type, executablePath] of [["chromium", chromium, process.env.CHROMIUM_PATH], ["webkit", webkit, process.env.WEBKIT_PATH]]) {
    const browser = await type.launch(executablePath ? { executablePath } : {});
    try {
      for (const [size, options] of [["desktop", { viewport: { width: 1440, height: 900 } }], ["phone", devices["iPhone 13"]]]) {
        for (const who of ["reviewer", "owner"]) {
          const context = await browser.newContext({ ...options, extraHTTPHeaders: { "X-Forwarded-For": "10.0.0.9" } });
          const page = await context.newPage();
          const bad = [], errors = [], asked = [];
          page.on("request", (r) => asked.push(new URL(r.url()).pathname));
          page.on("response", (r) => { if (r.status() >= 400) bad.push(`${r.status()} ${new URL(r.url()).pathname}`); });
          page.on("pageerror", (e) => errors.push(e.message));
          await page.goto(`${base}/?r=talk_v1&key=${who === "owner" ? server.share.ownerKey : server.share.key}`);
          await page.locator("video").first().waitFor();
          if (size === "phone" && !(await page.locator(".mt-toggle.open").count())) await page.locator(".mt-toggle").click();
          await page.waitForTimeout(4000);
          const name = `${engine} ${size} ${who}`;
          const lanes = await page.locator("[data-lane]").evaluateAll((els) => els.map((e) => e.getAttribute("data-lane")));
          const sources = asked.filter((p) => /\/multicam\/|\/thumbs\/(host|guest)\./.test(p));
          if (who === "reviewer") {
            // `/api/me` and `/api/projects` answer 403 to a reviewer by design: the page reads it as "not the owner"
            const refused = bad.filter((b) => !["403 /api/me", "403 /api/projects"].includes(b));
            check(`${name}: no refused request`, refused.length === 0, refused.join(", "));
            check(`${name}: nothing of the recordings asked`, sources.length === 0, sources.join(", "));
            check(`${name}: no speaker lane`, !lanes.includes("host") && !lanes.includes("guest"), lanes.join(","));
            check(`${name}: no empty speakers block`, (await page.locator(".mc-phone").count()) === 0);
            if (size === "desktop") check(`${name}: filmstrip of the cut`, lanes.includes("__film") && asked.some((p) => p.includes("/thumbs/video/")));
          } else {
            check(`${name}: speaker lanes`, lanes.includes("host") && lanes.includes("guest"), lanes.join(","));
          }
          const toasts = await page.locator(".toast.error, .toast-error, [role=alert]").allTextContents();
          check(`${name}: no error shown`, toasts.length === 0 && errors.length === 0, [...toasts, ...errors].join(" | "));
          await page.screenshot({ path: path.join(os.tmpdir(), `frameback-reviewer-${engine}-${size}-${who}.png`) });
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  await server.close();
  await rm(tmp, { recursive: true, force: true });
}
console.log(failed ? `FAIL (${failed})` : "PASS");
process.exit(failed ? 1 : 0);
