#!/usr/bin/env node
/**
 * End-to-end smoke test, no browser needed. Requires a built CLI (`npm run build`) and ffmpeg for the demo.
 *
 *   1. start `frameback open` on a throwaway copy of the demo video, with its script sidecar (frozen, status ok)
 *   2. POST a comment (with a tiny snapshot) and a comment anchored to the script (`target`) through the HTTP API
 *   3. `frameback watch --json --exit-on review.submitted` must see both comment.created (with the target)
 *   4. `frameback update` an agent status and read it back through the API
 *   5. the agent writes a script change proposal with the CLI; the reviewer accepts it over HTTP; watch sees
 *      comment.proposal_accepted before review.submitted
 *   6. a general comment about the whole video (`anchor.scope: "video"`, BL-080): watch sees data.scope, `list` prints whole-video
 *   6b. BL-089: `reply --attach` two files, fetch one over HTTP, refuse one outside the project, answer about one (watch sees `about`)
 *   7. open a copied `_v2` file (script v2, same ids): all comments are carried, the script one by target, the general one intact
 *   8. BL-058 (EP-004): `frameback open` a cover variant of the asset fixtures: an image-set review (variants a|b|c, previous
 *      v01 carried), comment on a region of variant b, unknown variant refused, choose b (choice.set), fetch variant b,
 *      an svg disguised as jpg is 415
 *
 * Navigation (EP-006, BL-054), on a second server, after the loop above (which runs exactly as before: no root, no gbo-video):
 *   8. `frameback serve --root` over the synthetic projects demo (examples/make-projects-demo.mjs) → Home lists the
 *      projects (/api/projects) and the web UI answers /
 *   9. Files: list raw/; upload a file to raw/ (resumable session, one chunk); it is listed; the name never overwrites
 *  10. open the review of the current version (open-review), comment, approve it as final (409 with open comments,
 *      then acknowledged): the copy lands in final/<piece>/, the manifest points at it
 *  10b. BL-061: the package of the piece shows the video ✓ final and `Download package` streams a zip holding it
 *  11. an old `/?r=<rid>` link: the page is served and the project detail resolves the rid to its project route
 *  12. adopt dry-run on the legacy project (CLI `adopt --json` and HTTP plan): a plan, nothing moved
 *
 * Publishing (EP-004, BL-063), on a third server: `serve --root` over a copy of the asset fixture project:
 *  13. open the cover with variants (open-review) → comment a region of variant b → ask for variants (request x3 from b)
 *      → choose b (choice.set) → approve the chosen variant as final (letter dropped, in final/<piece>/) → the package
 *      shows the cover ✓ final and `Download package` streams a zip with safe names holding exactly the finals
 *
 * FRAMEBACK_SMOKE_PORT picks the port (default: a free one); the navigation server takes the next one, publishing the
 * one after.
 * Exits 0 on PASS, 1 on FAIL.
 */
import { spawn, execFile } from "node:child_process";
import { access, copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist/cli/index.js");
const demoVideo = path.join(root, "examples/demo/edit/final_demo_v1.mp4");
const demoScript = demoVideo.replace(/\.mp4$/, ".script.json");
const ONE_PIXEL_JPEG =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

const children = [];
let tmp = null;
const results = [];

function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${!ok && detail ? ` -- ${detail}` : ""}`);
  if (!ok) throw new Error(`assertion failed: ${name}`);
}

const exists = (f) => access(f).then(() => true, () => false);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const fb = (...args) => run(process.execPath, [cli, ...args], { maxBuffer: 16 * 1024 * 1024 });

async function waitFor(fn, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${what}${last ? ` (${last.message})` : ""}`);
}

async function api(base, method, route, body) {
  const res = await fetch(base + route, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${await res.text()}`);
  return res.json();
}

async function main() {
  if (!(await exists(cli))) throw new Error("dist/cli/index.js not found: run `npm run build` first");
  if (!(await exists(demoVideo)) || !(await exists(demoScript))) {
    console.log("generating demo media...");
    await run(process.execPath, [path.join(root, "examples/make-demo.mjs"), ...((await exists(demoVideo)) ? ["--force"] : [])]);
  }

  tmp = await mkdtemp(path.join(os.tmpdir(), "frameback-smoke-"));
  const editDir = path.join(tmp, "edit");
  await mkdir(editDir);
  const v1 = path.join(editDir, "final_smoke_v1.mp4");
  const v2 = path.join(editDir, "final_smoke_v2.mp4");
  await copyFile(demoVideo, v1);
  await copyFile(demoVideo, v2);
  // script sidecars (synthetic demo content): v1 as the demo wrote it, v2 = next version with the same ids
  const script1 = JSON.parse(await readFile(demoScript, "utf8"));
  script1.video.file = path.basename(v1);
  await writeFile(v1.replace(/\.mp4$/, ".script.json"), JSON.stringify(script1));
  const script2 = { ...script1, version: 2, video: { ...script1.video, file: path.basename(v2) }, original: null };
  await writeFile(v2.replace(/\.mp4$/, ".script.json"), JSON.stringify(script2));
  const hook = script1.sections.find((s) => s.id === "s-hook");
  const quote = hook.text.split(" ").slice(0, 4).join(" ");

  const port = Number(process.env.FRAMEBACK_SMOKE_PORT) || (await freePort());
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [cli, "open", v1, "--no-open", "--port", String(port)], { stdio: ["ignore", "ignore", "inherit"] });
  children.push(server);

  const health = await waitFor(() => fetch(`${base}/api/health`).then((r) => r.json()), "server health");
  check("server answers /api/health", health.app === "frameback");
  const rid = "final_smoke_v1";
  // the server listens before it finishes registering the video (probe + timeline), so wait for the review
  await waitFor(() => fetch(`${base}/api/reviews`).then((r) => r.json()).then((list) => JSON.stringify(list).includes(`"${rid}"`)), "review registered");

  const events = [];
  const watcher = spawn(process.execPath, [cli, "watch", v1, "--json", "--exit-on", "review.submitted"], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(watcher);
  let buffer = "";
  watcher.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const l of lines) if (l.trim()) events.push(JSON.parse(l));
  });
  const watcherDone = new Promise((resolve) => watcher.on("exit", resolve));

  const comment = await api(base, "POST", `/api/reviews/${rid}/comments`, {
    comment: {
      anchor: { time: { start: 2.5, end: 4 }, region: { shape: "rect", x: 0.2, y: 0.2, w: 0.4, h: 0.3 } },
      category: "framing",
      action: "change",
      priority: "must",
      body: "Smoke test: center the speaker.",
    },
    snapshotDataUrl: ONE_PIXEL_JPEG,
  });
  check("comment created with a snapshot", comment.id === "c-0001" && Boolean(comment.snapshot));

  await waitFor(() => events.some((e) => e.type === "comment.created"), "comment.created on watch");
  check("watch --json received comment.created", events.find((e) => e.type === "comment.created").commentId === comment.id);

  // the script: frozen with the review, served in the bundle
  const bundle = await api(base, "GET", `/api/reviews/${rid}`);
  check("open freezes the script sidecar (status ok, sections served)", bundle.scriptStatus === "ok" && bundle.script?.sections?.some((s) => s.id === "s-hook"), `status=${bundle.scriptStatus}`);
  const badTarget = await fetch(`${base}/api/reviews/${rid}/comments`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ comment: { anchor: { target: { kind: "section", id: "s-nope" } }, category: "other", body: "x" } }),
  });
  check("a target that is not in the script is refused (400 invalid_target)", badTarget.status === 400 && (await badTarget.json()).code === "invalid_target");
  const offset = hook.text.indexOf(quote);
  const scriptComment = await api(base, "POST", `/api/reviews/${rid}/comments`, {
    comment: {
      anchor: {
        time: { start: hook.ranges[0].start, end: hook.ranges[0].end },
        target: { kind: "text", id: "s-hook", field: "text", quote, offsets: { start: offset, end: offset + quote.length }, label: "Hook", scriptVersion: 1 },
      },
      category: "other",
      body: "Smoke test: sharper opening line.",
    },
  });
  check("comment anchored to the script (target) created", scriptComment.anchor.target?.id === "s-hook");
  await waitFor(() => events.some((e) => e.type === "comment.created" && e.commentId === scriptComment.id), "script comment on watch");
  check("watch --json shows the target", events.find((e) => e.commentId === scriptComment.id).data.target?.quote === quote);

  // BL-080: a general comment about the whole video (no time, no target, no snapshot)
  const generalComment = await api(base, "POST", `/api/reviews/${rid}/comments`, {
    comment: { anchor: { scope: "video" }, category: "pacing", body: "Smoke test: the whole video drags." },
  });
  check("general comment (scope video) created without time or snapshot", JSON.stringify(generalComment.anchor) === '{"scope":"video"}' && !generalComment.snapshot);
  await waitFor(() => events.some((e) => e.type === "comment.created" && e.commentId === generalComment.id), "general comment on watch");
  check("watch --json shows data.scope = video", events.find((e) => e.commentId === generalComment.id).data.scope === "video");
  const listed = (await fb("list", v1)).stdout;
  check("`frameback list` prints the general comment first as whole-video", /^c-0003 {2}whole-video/m.test(listed) && listed.indexOf("c-0003") < listed.indexOf("c-0001"), listed);

  // BL-089: the agent delivers files in the thread; the reviewer previews one and answers about it
  await mkdir(path.join(editDir, "variaciones"));
  const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
  await writeFile(path.join(editDir, "variaciones", "a.png"), PNG);
  await writeFile(path.join(editDir, "variaciones", "b.png"), PNG);
  const attached = (await fb("reply", v1, comment.id, "Two options", "--ask", "--attach", path.join(editDir, "variaciones", "a.png"), "--label", "A", "--attach", path.join(editDir, "variaciones", "b.png"))).stdout;
  check("`frameback reply --attach` delivers two files", attached.includes(`${comment.id} asked with 2 attachments`), attached);
  const withFiles = await api(base, "GET", `/api/reviews/${rid}/comments/${comment.id}`);
  const files = withFiles.thread.at(-1).attachments ?? [];
  check("the comment carries them relative to the video folder", files.map((a) => a.path).join(",") === "variaciones/a.png,variaciones/b.png" && files[0].label === "A" && files[0].kind === "image", JSON.stringify(files));
  const msgIdx = withFiles.thread.length - 1;
  const media = await fetch(`${base}/media/${rid}/attachments/${comment.id}/${msgIdx}/1`);
  const bytes = Buffer.from(await media.arrayBuffer());
  check("GET /media/:rid/attachments/… serves the file (image/png, nosniff)", media.status === 200 && media.headers.get("content-type") === "image/png" && media.headers.get("x-content-type-options") === "nosniff" && bytes.equals(PNG), `status=${media.status}`);
  check("an attachment index that does not exist is 404", (await fetch(`${base}/media/${rid}/attachments/${comment.id}/${msgIdx}/7`)).status === 404);
  const outside = await fb("reply", v1, comment.id, "x", "--attach", path.join(tmp, "nope.png")).then(() => null, (e) => e);
  check("an attachment outside the project is refused by the CLI", outside && /outside the project folder|not found/.test(outside.stderr), outside?.stderr);
  await api(base, "POST", `/api/reviews/${rid}/comments/${comment.id}/thread`, { text: "Keep B", about: { path: "variaciones/b.png" } });
  await waitFor(() => events.some((e) => e.type === "thread.message" && e.data?.about?.path === "variaciones/b.png"), "thread.message with about on watch");
  check("watch --json shows the human answer about the attachment", events.some((e) => e.type === "thread.message" && e.actor === "human" && e.data.about.path === "variaciones/b.png"));

  await fb("update", v1, comment.id, "--status", "prepared", "--plan", "smoke plan", "--reply", "smoke reply");
  const afterUpdate = (await api(base, "GET", `/api/reviews/${rid}/comments`)).find((c) => c.id === comment.id);
  check("agent update is visible through the API", afterUpdate?.agent.status === "prepared" && afterUpdate.agent.plan === "smoke plan");

  // the agent proposes a change to the script line; the reviewer accepts it
  const proposed = "Here is the sharper opening line.";
  await fb("update", v1, scriptComment.id, "--status", "prepared", "--propose-target", "text:s-hook:text", "--propose-before", quote, "--propose-after", proposed);
  const withProposal = await api(base, "GET", `/api/reviews/${rid}/comments/${scriptComment.id}`);
  check("agent proposal written by the CLI is visible through the API", withProposal.agent.proposal?.revision === 1 && withProposal.agent.proposal.after === proposed);
  const accepted = await api(base, "POST", `/api/reviews/${rid}/comments/${scriptComment.id}/accept-proposal`, { revision: 1 });
  check("reviewer accepts the proposal", accepted.human.acceptedProposal?.revision === 1);
  await waitFor(() => events.some((e) => e.type === "comment.proposal_accepted"), "comment.proposal_accepted on watch");
  check("watch --json shows comment.proposal_accepted", events.find((e) => e.type === "comment.proposal_accepted").data.after === proposed);
  const frozen = await api(base, "GET", `/api/reviews/${rid}`);
  check("the frozen script did not change", frozen.script.sections.find((s) => s.id === "s-hook").text === hook.text);

  await api(base, "POST", `/api/reviews/${rid}/submit`);
  const exitCode = await Promise.race([watcherDone, new Promise((r) => setTimeout(() => r("timeout"), 10_000))]);
  check("watch exits 0 after review.submitted", exitCode === 0, `exit=${exitCode}`);
  const types = events.map((e) => e.type);
  check("events arrive in order (created before submitted)", types.indexOf("comment.created") !== -1 && types.indexOf("comment.created") < types.indexOf("review.submitted"), types.join(","));

  await fb("review", v1, "--state", "processing");
  await fb("review", v1, "--state", "delivered", "--next-video", v2);
  await fb("open", v2, "--no-open", "--port", String(port));
  const carried = await waitFor(async () => {
    const list = await api(base, "GET", "/api/reviews/final_smoke_v2/comments");
    return list.length >= 3 ? list : null;
  }, "carried comments on v2");
  const first = carried.find((c) => c.carriedFrom?.id === comment.id);
  check("v2 carries the comment for verification", first?.human.status === "open");
  const byTarget = carried.find((c) => c.carriedFrom?.id === scriptComment.id);
  check(
    "v2 carries the script comment by target (script v2)",
    byTarget?.carriedFrom?.remap?.method === "target" && byTarget.anchor.target?.scriptVersion === 2 && byTarget.anchor.target?.quote === quote,
    JSON.stringify(byTarget?.carriedFrom),
  );
  const carriedGeneral = carried.find((c) => c.carriedFrom?.id === generalComment.id);
  check(
    "v2 carries the general comment with its anchor intact (identity / exact)",
    JSON.stringify(carriedGeneral?.anchor) === '{"scope":"video"}' && carriedGeneral.carriedFrom.remap?.method === "identity" && carriedGeneral.carriedFrom.remap?.status === "exact",
    JSON.stringify(carriedGeneral),
  );

  // 8. BL-058: publishing asset review (image-set) on a copy of the asset fixtures
  const assetsRoot = path.join(tmp, "assets");
  await cp(path.join(root, "src/core/__fixtures__/assets/project"), assetsRoot, { recursive: true });
  const piece = path.join(assetsRoot, "2026-11-22_ia_charla", "entregas", "reel-1-hook");
  await rm(path.join(piece, "review", "ia_charla_reel-1-hook_cover-9x16_v02"), { recursive: true, force: true });
  const coverB = path.join(piece, "ia_charla_reel-1-hook_cover-9x16_b_v02.jpg");
  await fb("open", coverB, "--no-open", "--port", String(port));
  const arid = "ia_charla_reel-1-hook_cover-9x16_v02";
  const asset = await api(base, "GET", `/api/reviews/${arid}`);
  check(
    "open <cover> creates an image-set review with variants a|b|c (previous v01, carried)",
    asset.review.subject?.kind === "image-set" && asset.asset?.variants.map((v) => v.id).join("") === "abc" && asset.review.previous === "ia_charla_reel-1-hook_cover-9x16_v01" && asset.comments.length === 3,
    JSON.stringify(asset.asset),
  );
  const regionComment = await api(base, "POST", `/api/reviews/${arid}/comments`, {
    comment: { anchor: { target: { kind: "image", id: "cover-9x16", variant: "b" }, region: { shape: "rect", x: 0.1, y: 0.6, w: 0.8, h: 0.2 } }, category: "framing", body: "Smoke: title too low on B." },
  });
  check("comment on a region of variant b", regionComment.anchor.target?.variant === "b" && regionComment.anchor.region?.shape === "rect");
  const listedAsset = (await fb("list", coverB)).stdout;
  check("`frameback list <cover>` shows cover-9x16/b", listedAsset.includes("cover-9x16/b"), listedAsset);
  const badVariant = await fetch(`${base}/api/reviews/${arid}/comments`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ comment: { anchor: { target: { kind: "image", id: "cover-9x16", variant: "z" } }, category: "other", body: "x" } }),
  });
  check("a variant that does not exist is refused (400 invalid_target)", badVariant.status === 400 && (await badVariant.json()).code === "invalid_target");
  const chosen = await api(base, "POST", `/api/reviews/${arid}/choice`, { variant: "b" });
  check("POST choice stores variant b", chosen.choice?.variant === "b");
  const assetEvents = (await readFile(path.join(piece, "review", arid, "events.ndjson"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  check("choice.set is in the event log", assetEvents.at(-1).type === "choice.set" && assetEvents.at(-1).data.variant === "b", JSON.stringify(assetEvents.at(-1)));
  const img = await fetch(`${base}/media/${arid}/asset/b`);
  const imgBytes = Buffer.from(await img.arrayBuffer());
  check(
    "GET /media/:rid/asset/b serves the jpg (image/jpeg, nosniff)",
    img.status === 200 && img.headers.get("content-type") === "image/jpeg" && img.headers.get("x-content-type-options") === "nosniff" && imgBytes.equals(await readFile(coverB)),
    `status=${img.status}`,
  );
  await copyFile(path.join(root, "src/core/__fixtures__/assets/attacks/ia_charla_reel-1-hook_cover-9x16_d_v02.jpg"), path.join(piece, "ia_charla_reel-1-hook_cover-9x16_d_v02.jpg"));
  await fb("open", path.join(piece, "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"), "--no-open", "--port", String(port));
  const disguised = await fetch(`${base}/media/${arid}/asset/d`);
  check("an svg disguised as jpg is refused (415); an unknown variant is 404", disguised.status === 415 && (await fetch(`${base}/media/${arid}/asset/z`)).status === 404, `status=${disguised.status}`);
}

// ------------------------------------------------------------------------------------------- navigation --

async function navigation() {
  const projects = path.join(tmp, "projects");
  await run(process.execPath, [path.join(root, "examples/make-projects-demo.mjs"), "--out", projects, "--no-media"]);
  const P = "clientes/2026-11-20_ia_entrevista-calle";
  const LEGACY = "2026-10-03_marca-personal_charla";
  const proj = path.join(projects, ...P.split("/"));
  const v07 = "entregas/ia_entrevista-calle_reel_v07.mp4";
  // a real, playable video for the current version; its fixture review is dropped so the smoke starts clean
  await copyFile(demoVideo, path.join(proj, ...v07.split("/")));
  await rm(path.join(proj, "entregas", "review"), { recursive: true, force: true });

  const wanted = (Number(process.env.FRAMEBACK_SMOKE_PORT) || 0) ? Number(process.env.FRAMEBACK_SMOKE_PORT) + 1 : await freePort();
  const server = spawn(process.execPath, [cli, "serve", "--root", projects, "--no-open", "--port", String(wanted)], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(server);
  let out = "";
  server.stdout.on("data", (c) => (out += c));
  const base = await waitFor(() => /Frameback: (http:\/\/127\.0\.0\.1:\d+)\//.exec(out)?.[1], "serve --root to listen");
  const q = encodeURIComponent;

  const page = await fetch(`${base}/`);
  check("serve --root: the web UI answers /", page.status === 200 && (page.headers.get("content-type") ?? "").includes("text/html"));
  const home = await api(base, "GET", "/api/projects");
  check("Home lists the projects of the root (template, legacy), with relative paths only", home.root?.configured === true && home.projects.some((p) => p.path === P && p.template === "v1") && home.projects.some((p) => p.path === LEGACY && p.template === "none") && !JSON.stringify(home).includes(projects), JSON.stringify(home.projects?.map((p) => p.path)));

  const rawBefore = await api(base, "GET", `/api/project/files?path=${q(P)}&dir=raw`);
  check("Files: raw/ is listed (hidden .part uploads are not)", Array.isArray(rawBefore.entries) && rawBefore.entries.some((e) => e.name === "clip-0001.mov") && !rawBefore.entries.some((e) => e.name.endsWith(".part")), JSON.stringify(rawBefore.entries?.map((e) => e.name)));
  const content = Buffer.from("smoke upload from the phone");
  const session = await api(base, "POST", "/api/project/uploads", { path: P, dest: "raw", name: "clip-0001.mov", size: content.length, lastModified: Date.now() });
  check("upload session: an existing name gets a suffix (never overwrites)", session.offset === 0 && session.finalName === "clip-0001-2.mov", JSON.stringify(session));
  const put = await fetch(`${base}/api/uploads/${session.uploadId}`, { method: "PUT", headers: { "content-type": "application/octet-stream", "upload-offset": "0" }, body: content });
  const putBody = await put.json();
  check("upload: one chunk completes the file", put.status === 200 && putBody.done === true && putBody.offset === content.length, JSON.stringify(putBody));
  const rawAfter = await api(base, "GET", `/api/project/files?path=${q(P)}&dir=raw`);
  check("the uploaded file is listed in raw/ and matches byte for byte", rawAfter.entries.some((e) => e.name === "clip-0001-2.mov") && (await readFile(path.join(proj, "raw", "clip-0001-2.mov"))).equals(content));

  const opened = await api(base, "POST", "/api/project/open-review", { path: P, file: v07 });
  check("open-review registers the current version (no absolute path in the answer)", typeof opened.rid === "string" && !JSON.stringify(opened).includes(projects), JSON.stringify(opened));
  const rid = opened.rid;
  await waitFor(() => fetch(`${base}/api/reviews/${rid}`).then((r) => r.ok), "the opened review");
  await api(base, "POST", `/api/reviews/${rid}/comments`, { comment: { anchor: { scope: "video" }, category: "other", body: "Smoke: one open note." } });
  const blocked = await fetch(`${base}/api/project/final`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: P, file: v07 }) });
  check("approve as final with an open comment → 409 open_comments", blocked.status === 409 && (await blocked.json()).code === "open_comments");
  const approved = await api(base, "POST", "/api/project/final", { path: P, file: v07, acknowledgeOpen: true });
  const finalRel = "final/reel/ia_entrevista-calle_reel_final.mp4";
  check("approve as final (acknowledged) copies to final/<piece>/", JSON.stringify(approved).includes(finalRel) && (await readFile(path.join(proj, ...finalRel.split("/")))).equals(await readFile(demoVideo)), JSON.stringify(approved));
  const manifest = JSON.parse(await readFile(path.join(proj, "proyecto.json"), "utf8"));
  check("the manifest points at the new final, from v07", manifest.finals?.reel?.video?.file === finalRel && manifest.finals.reel.video.from === v07, JSON.stringify(manifest.finals));

  // 10b. BL-061: the publishing package of the piece shows the final video and the zip streams it
  const pkg = await api(base, "GET", `/api/project/package?path=${q(P)}&piece=reel`);
  const video = pkg.pieces?.[0]?.elements?.find((e) => e.key === "video");
  check("package: the video is ✓ final; the zip lists final/reel/ only", video?.status === "final" && video.file.path === finalRel && pkg.pieces[0].zip.disabled === null && pkg.pieces[0].zip.entries.every((e) => e.path.startsWith("final/reel/")), JSON.stringify(pkg.pieces?.[0]?.zip));
  const zip = await fetch(`${base}/media/project/package?path=${q(P)}&piece=reel`);
  const zipBuf = Buffer.from(await zip.arrayBuffer());
  check("package zip: 200 application/zip, exact length, PK header, the final's bytes inside", zip.status === 200 && zip.headers.get("content-type") === "application/zip" && Number(zip.headers.get("content-length")) === zipBuf.length && zipBuf.readUInt32LE(0) === 0x04034b50 && zipBuf.includes((await readFile(demoVideo)).subarray(0, 4096)), `status=${zip.status}`);

  const old = await fetch(`${base}/?r=${q(rid)}`);
  check("an old /?r=<rid> link still serves the page", old.status === 200 && (old.headers.get("content-type") ?? "").includes("text/html"));
  const detail = await api(base, "GET", `/api/project?path=${q(P)}`);
  const linked = detail.reviews.find((r) => r.rid === rid);
  const piece = detail.reviewables?.find((r) => r.rid === rid || r.file === linked?.file)?.piece ?? null;
  const target = `/p/${P.split("/").map(q).join("/")}/review${piece ? `/${q(piece)}` : ""}?r=${q(rid)}`;
  const landed = await fetch(`${base}${target}`);
  check("…and its rid resolves to the project route the UI redirects to (served by the SPA)", linked?.file === v07 && piece === "reel" && landed.status === 200 && (landed.headers.get("content-type") ?? "").includes("text/html"), `${target} piece=${piece}`);

  const legacyDir = path.join(projects, LEGACY);
  const plan = JSON.parse((await fb("adopt", legacyDir, "--json")).stdout);
  const httpPlan = await api(base, "POST", "/api/project/adopt/plan", { path: LEGACY });
  check("adopt dry-run: the CLI and the HTTP plan agree (same planHash), with moves", /^[0-9a-f]{64}$/.test(plan.planHash) && plan.planHash === httpPlan.planHash && (plan.ops?.length ?? plan.moves?.length ?? 0) > 0, JSON.stringify({ cli: plan.planHash, http: httpPlan.planHash }));
  check("adopt dry-run moved nothing (RAW/ still there, no manifest written)", (await exists(path.join(legacyDir, "RAW"))) && !(await exists(path.join(legacyDir, "proyecto.json"))) && !(await exists(path.join(legacyDir, ".frameback"))));
}

// ------------------------------------------------------------------------------------------- publishing --

/** Central directory names of a store zip (enough to check what is inside, no unzip needed). */
function zipNames(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const names = [];
  for (let i = 0; i < count && off < buf.length; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) return null;
    const n = buf.readUInt16LE(off + 28), x = buf.readUInt16LE(off + 30), c = buf.readUInt16LE(off + 32);
    names.push(buf.subarray(off + 46, off + 46 + n).toString("utf8"));
    off += 46 + n + x + c;
  }
  return names;
}

async function publishing() {
  const projects = path.join(tmp, "publish");
  await cp(path.join(root, "src/core/__fixtures__/assets/project"), projects, { recursive: true });
  const P = "2026-11-22_ia_charla";
  const PIECE = "reel-1-hook";
  const dir = `entregas/${PIECE}`;
  const coverB = `${dir}/ia_charla_reel-1-hook_cover-9x16_b_v02.jpg`;
  const base0 = Number(process.env.FRAMEBACK_SMOKE_PORT) || 0;
  const wanted = base0 ? base0 + 2 : await freePort();
  const server = spawn(process.execPath, [cli, "serve", "--root", projects, "--no-open", "--port", String(wanted)], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(server);
  let out = "";
  server.stdout.on("data", (c) => (out += c));
  const base = await waitFor(() => /Frameback: (http:\/\/127\.0\.0\.1:\d+)\//.exec(out)?.[1], "serve --root (publishing) to listen");
  const q = encodeURIComponent;
  const post = (route, body) => fetch(base + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const opened = await api(base, "POST", "/api/project/open-review", { path: P, file: coverB });
  const rid = opened.rid;
  const bundle = await api(base, "GET", `/api/reviews/${q(rid)}`);
  const ids = bundle.asset?.variants?.map((v) => v.id) ?? [];
  check("publishing: open-review of a cover opens its image-set (variants a|b|c)", bundle.asset?.kind === "image-set" && ["a", "b", "c"].every((v) => ids.includes(v)), JSON.stringify(ids));
  const region = await post(`/api/reviews/${q(rid)}/comments`, { comment: { anchor: { target: { kind: "image", id: "cover-9x16", variant: "b" }, region: { shape: "rect", x: 0.1, y: 0.1, w: 0.5, h: 0.2 } }, category: "framing", body: "Smoke: title too close to the edge" } });
  check("comment a region of variant b → 201", region.status === 201, `status=${region.status}`);
  const ask = await post(`/api/reviews/${q(rid)}/comments`, { comment: { anchor: { scope: "video" }, category: "other", body: "Smoke: three more like b", request: { kind: "variants", count: 3, basedOn: "b" } } });
  const askBody = await ask.json();
  check("ask for variants (request variants x3 based on b) → stored on the comment", ask.status === 201 && askBody.request?.kind === "variants" && askBody.request.count === 3 && askBody.request.basedOn === "b", JSON.stringify(askBody.request));
  const badChoice = await post(`/api/reviews/${q(rid)}/choice`, { variant: "z" });
  const chosen = await api(base, "POST", `/api/reviews/${q(rid)}/choice`, { variant: "b" });
  check("choose b (an unknown variant is 400)", badChoice.status === 400 && chosen.choice?.variant === "b", JSON.stringify(chosen.choice));

  let pkg = await api(base, "GET", `/api/project/package?path=${q(P)}&piece=${PIECE}`);
  let cover = pkg.pieces[0].elements.find((e) => e.key === "cover-9x16");
  check("package: the cover is ★ chosen b and approve points at variant b", cover?.status === "chosen" && cover.chosen === "b" && cover.approve === coverB, JSON.stringify(cover));
  let fin = await post("/api/project/final", { path: P, file: cover.approve });
  if (fin.status === 409) fin = await post("/api/project/final", { path: P, file: cover.approve, acknowledgeOpen: true });
  const finalRel = `final/${PIECE}/ia_charla_reel-1-hook_cover-9x16_final.jpg`;
  check("approve the chosen cover as final: the letter is dropped, the bytes are variant b's", fin.status === 200 && (await readFile(path.join(projects, P, ...finalRel.split("/")))).equals(await readFile(path.join(projects, P, ...coverB.split("/")))), `status=${fin.status}`);

  pkg = await api(base, "GET", `/api/project/package?path=${q(P)}&piece=${PIECE}`);
  cover = pkg.pieces[0].elements.find((e) => e.key === "cover-9x16");
  check("package: the cover is ✓ final; the zip is enabled", cover?.status === "final" && pkg.pieces[0].zip.disabled === null, JSON.stringify(pkg.pieces[0].zip));
  const head = await fetch(`${base}/media/project/package?path=${q(P)}&piece=${PIECE}`, { method: "HEAD" });
  const zip = await fetch(`${base}/media/project/package?path=${q(P)}&piece=${PIECE}`);
  const buf = Buffer.from(await zip.arrayBuffer());
  const names = zipNames(buf);
  check(
    "Download package: application/zip attachment, exact length (HEAD agrees), safe names, exactly the finals",
    zip.status === 200 && zip.headers.get("content-type") === "application/zip" && /^attachment/.test(zip.headers.get("content-disposition") ?? "") &&
      Number(zip.headers.get("content-length")) === buf.length && head.status === 200 && head.headers.get("content-length") === zip.headers.get("content-length") &&
      JSON.stringify(names) === JSON.stringify(["ia_charla_reel-1-hook_cover-9x16_final.jpg"]) && buf.includes(await readFile(path.join(projects, P, ...coverB.split("/")))),
    JSON.stringify({ status: zip.status, names }),
  );
  const events = (await readFile(path.join(projects, P, dir, "review", rid, "events.ndjson"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  check("the event log has the region comment, the request and choice.set", events.some((e) => e.type === "comment.created" && e.data?.region) && events.some((e) => e.type === "comment.created" && e.data?.request?.kind === "variants") && events.some((e) => e.type === "choice.set" && e.data?.variant === "b"));
}

function cleanup() {
  for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
}

let failed = false;
try {
  await main();
  await navigation();
  await publishing();
} catch (err) {
  failed = true;
  console.error(`\n${err.message}`);
} finally {
  cleanup();
  if (tmp) await rm(tmp, { recursive: true, force: true });
}
console.log(failed ? "\nSMOKE: FAIL" : `\nSMOKE: PASS (${results.length} checks)`);
process.exit(failed ? 1 : 0);
