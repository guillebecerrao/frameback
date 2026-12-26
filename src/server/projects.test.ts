import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OpenReviewResponse, ProjectDetail, ProjectsResponse } from "../core/api.js";
import { createApp } from "./app.js";
import { startServer, type RunningServer } from "./index.js";
import { Registry } from "./registry.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../core/__fixtures__/projects/root");
const TEMPLATE = "clientes/2026-11-20_ia_entrevista-calle";
const LEGACY = "2026-10-03_marca-personal_charla";
const BROKEN = "2026-09-15_ia_manifiesto-roto";

let tmp: string;
let root: string;
let server: RunningServer;
let bare: RunningServer;
const savedEnv = process.env.FRAMEBACK_ROOT;

const video = (...p: string[]) => writeFileSync(path.join(root, ...p), Buffer.alloc(2000, 7));

const call = (srv: RunningServer, p: string, init: RequestInit & { json?: unknown } = {}) =>
  fetch(`${srv.url}${p}`, {
    ...init,
    headers: { ...(init.json !== undefined ? { "Content-Type": "application/json" } : {}), ...init.headers },
    body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
  });
const get = (p: string) => call(server, p);
const list = async (q = "") => (await (await get(`/api/projects${q}`)).json()) as ProjectsResponse;
const detail = async (p: string) => (await (await get(`/api/project?path=${encodeURIComponent(p)}`)).json()) as ProjectDetail;
const openReview = (p: string, file: string) => call(server, "/api/project/open-review", { method: "POST", json: { path: p, file } });

beforeAll(async () => {
  delete process.env.FRAMEBACK_ROOT;
  tmp = mkdtempSync(path.join(os.tmpdir(), "fb-projects-"));
  root = path.join(tmp, "root");
  cpSync(FIXTURE, root, { recursive: true });
  // real bytes for the videos we open; the fixture's `{}` review.json is not a real review
  rmSync(path.join(root, TEMPLATE, "entregas/review"), { recursive: true });
  for (const f of ["entregas/ia_entrevista-calle_reel_v07.mp4", "entregas/anteriores/ia_entrevista-calle_reel_v06.mp4", "entregas/anteriores/ia_entrevista-calle_reel_v05.mp4", "final/ia_entrevista-calle_reel_final.mp4", "raw/clip-0001.mov", "edit/gbo_render.py"]) {
    video(TEMPLATE, ...f.split("/"));
  }
  video(LEGACY, "edit", "reel_v2.mp4");
  // BL-086: free-named legacy videos (root, edit/), and the traps around them
  rmSync(path.join(root, LEGACY, "edit/review"), { recursive: true });
  for (const f of ["edit/preview_madre_v3.mp4", "edit/reel_v1.mp4", "edit/final_charla_v4.mp4", "Video final.mp4", "RAW/cam-a-001.mp4", "edit/_reemplazados/reel_v0.mp4"]) video(LEGACY, ...f.split("/"));
  video(LEGACY, "edit", ".hidden_v1.mp4");
  mkdirSync(path.join(root, LEGACY, "edit", "review", "x"), { recursive: true });
  video(LEGACY, "edit", "review", "x", "inside_review.mp4");
  video(LEGACY, "edit", "review", "loose.mp4");
  mkdirSync(path.join(root, LEGACY, "edit", "work_preview"));
  video(LEGACY, "edit", "work_preview", "seg_01.mp4");
  mkdirSync(path.join(root, LEGACY, "final"));
  video(LEGACY, "final", "entrega.mp4");
  symlinkSync(path.join(root, LEGACY, "RAW", "cam-a-001.mp4"), path.join(root, LEGACY, "edit", "raw_link.mp4"));
  symlinkSync(path.join(tmp, "outside", "secret_v01.mp4"), path.join(root, LEGACY, "edit", "outside_link.mp4"));
  symlinkSync(path.join(root, LEGACY, "RAW"), path.join(root, LEGACY, "edit", "rawdir"));
  writeFileSync(path.join(root, LEGACY, "edit", "fake.mp4.srt"), "1\n");
  mkdirSync(path.join(tmp, "outside"));
  writeFileSync(path.join(tmp, "outside", "secret_v01.mp4"), Buffer.alloc(2000, 9));
  writeFileSync(path.join(tmp, "outside", "proyecto.json"), "{}");
  symlinkSync(path.join(tmp, "outside"), path.join(root, "escape-dir"));
  symlinkSync(path.join(tmp, "outside", "secret_v01.mp4"), path.join(root, TEMPLATE, "entregas", "ia_entrevista-calle_reel_v09.mp4"));
  symlinkSync(path.join(root, TEMPLATE, "entregas", "ia_entrevista-calle_reel_v07.mp4"), path.join(root, "clientes/2026-11-01_ia_taller-mixto/entregas/ia_taller-mixto_feed_v10.mp4"));
  server = await startServer({ port: 0, serveWeb: false, root });
  bare = await startServer({ port: 0, serveWeb: false });
});

afterAll(async () => {
  await server.close();
  await bare.close();
  rmSync(tmp, { recursive: true, force: true });
  if (savedEnv === undefined) delete process.env.FRAMEBACK_ROOT;
  else process.env.FRAMEBACK_ROOT = savedEnv;
});

describe("without a root", () => {
  it("GET /api/projects reports root.configured=false and the rest keeps working", async () => {
    const res = await call(bare, "/api/projects");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ root: { configured: false }, projects: [], truncated: false, total: 0, cursor: null, otherReviews: [] });
    expect((await call(bare, "/api/health")).status).toBe(200);
    expect((await call(bare, "/api/reviews")).status).toBe(200);
  });

  it("project routes answer 404 no_root", async () => {
    const a = await call(bare, "/api/project?path=x");
    expect(a.status).toBe(404);
    expect(await a.json()).toMatchObject({ code: "no_root" });
    expect((await call(bare, "/api/project/open-review", { method: "POST", json: { path: "x", file: "y" } })).status).toBe(404);
  });

  it("lists registered reviews as other reviews, without reviewDir", async () => {
    const v = path.join(tmp, "loose_v1.mp4");
    writeFileSync(v, Buffer.alloc(1000, 5));
    await call(bare, "/api/reviews", { method: "POST", json: { video: v } });
    const body = (await (await call(bare, "/api/projects")).json()) as ProjectsResponse;
    expect(body.otherReviews.map((r) => r.rid)).toEqual(["loose_v1"]);
    expect(JSON.stringify(body)).not.toContain(tmp);
  });
});

describe("GET /api/projects", () => {
  it("lists the root's projects with chips, sorted by recent activity", async () => {
    const body = await list();
    expect(body.root).toMatchObject({ configured: true });
    expect(body.truncated).toBe(false);
    expect(body.cursor).toBeNull();
    const byPath = new Map(body.projects.map((p) => [p.path, p]));
    expect([...byPath.keys()].sort()).toEqual(
      [BROKEN, "2026-09-16_ia_no-json", LEGACY, "a/b/c/d/2026-01-01_ia_profundo", "clientes/2026-11-01_ia_taller-mixto", TEMPLATE].sort(),
    );
    expect(body.total).toBe(byPath.size);
    expect(byPath.get(TEMPLATE)).toMatchObject({ template: "v1", manifest: "ok", currentVersion: 7, hasFinal: true });
    expect(byPath.get(BROKEN)).toMatchObject({ template: "none", manifest: "invalid" });
    expect(byPath.get(BROKEN)?.manifestError).toBeTruthy();
    expect(byPath.get(LEGACY)).toMatchObject({ template: "none", manifest: "none", hasFinal: false });
    const at = body.projects.map((p) => p.activityAt ?? "");
    expect(at).toEqual([...at].sort().reverse());
  });

  it("orders by activity: touching a file in entregas/ moves a project to the top and updates activityAt (cache)", async () => {
    const old = new Date("2020-01-01T00:00:00Z");
    for (const p of [TEMPLATE, "clientes/2026-11-01_ia_taller-mixto"]) {
      for (const sub of ["entregas", "deliveries", "final", "proyecto.json", "frameback.project.json"]) {
        try {
          utimesSync(path.join(root, p, sub), old, old);
        } catch {
          /* absent */
        }
      }
    }
    const f = path.join(root, TEMPLATE, "entregas/ia_entrevista-calle_reel_post_v02.md");
    utimesSync(f, old, old);
    for (const f2 of ["entregas/ia_entrevista-calle_reel_v07.mp4", "entregas/ia_entrevista-calle_yt_thumb-16x9_v03.jpg", "entregas/Video Final.mp4"]) utimesSync(path.join(root, TEMPLATE, f2), old, old);
    const before = (await list()).projects.find((p) => p.path === TEMPLATE)!.activityAt;
    // the fixture has several files in entregas/; bring all of them to the past, then touch one
    const later = new Date(Math.floor(Date.now() / 1000) * 1000 + 5000); // whole seconds: exact on every disk
    utimesSync(f, later, later);
    const after = await list();
    const t = after.projects.find((p) => p.path === TEMPLATE)!;
    expect(t.activityAt).toBe(later.toISOString());
    expect(t.activityAt! > (before ?? "")).toBe(true);
    expect(after.projects[0].path).toBe(TEMPLATE);
    const detailAt = (await detail(TEMPLATE)).project.activityAt;
    expect(detailAt).toBe(later.toISOString());
  });

  it("a new project appears on the next call (cache invalidated by directory mtime)", async () => {
    expect((await list()).projects.some((p) => p.path === "nuevos/2026-11-22_x_y")).toBe(false);
    mkdirSync(path.join(root, "nuevos/2026-11-22_x_y/raw"), { recursive: true });
    writeFileSync(path.join(root, "nuevos/2026-11-22_x_y/brief.md"), "# x");
    const body = await list();
    expect(body.projects.some((p) => p.path === "nuevos/2026-11-22_x_y")).toBe(true);
    rmSync(path.join(root, "nuevos"), { recursive: true });
    expect((await list()).projects.some((p) => p.path === "nuevos/2026-11-22_x_y")).toBe(false);
  });

  it("filters by name and path, ignoring case and accents", async () => {
    expect((await list("?q=ENTREVISTA")).projects.map((p) => p.path)).toEqual([TEMPLATE]);
    expect((await list("?q=" + encodeURIComponent("marca-personal"))).total).toBe(1);
    expect((await list("?q=zzz-none")).projects).toEqual([]);
  });

  it("pages by 200 with a cursor", async () => {
    const big = mkdtempSync(path.join(tmp, "big-"));
    for (let i = 0; i < 205; i++) {
      const d = path.join(big, `p${String(i).padStart(3, "0")}`);
      mkdirSync(path.join(d, "raw"), { recursive: true });
      writeFileSync(path.join(d, "brief.md"), "x");
    }
    const srv = await startServer({ port: 0, serveWeb: false, root: big });
    try {
      const first = (await (await call(srv, "/api/projects")).json()) as ProjectsResponse;
      expect(first.projects).toHaveLength(200);
      expect(first.total).toBe(205);
      expect(first.cursor).toBe("200");
      const second = (await (await call(srv, `/api/projects?cursor=${first.cursor}`)).json()) as ProjectsResponse;
      expect(second.projects).toHaveLength(5);
      expect(second.cursor).toBeNull();
      expect(new Set([...first.projects, ...second.projects].map((p) => p.path)).size).toBe(205);
    } finally {
      await srv.close();
    }
  });

  it("rejects a malformed cursor", async () => {
    expect((await get("/api/projects?cursor=abc")).status).toBe(400);
  });

  it("never contains an absolute path of this machine", async () => {
    const text = await (await get("/api/projects")).text();
    expect(text).not.toContain(tmp);
    expect(text).not.toContain(os.tmpdir());
    expect(text).not.toMatch(/"\/[A-Za-z]/);
    const d = await (await get(`/api/project?path=${encodeURIComponent(TEMPLATE)}`)).text();
    expect(d).not.toContain(tmp);
  });

  it("an unreadable root reports root.error without an absolute path", async () => {
    const gone = await startServer({ port: 0, serveWeb: false, root: path.join(tmp, "does-not-exist") });
    try {
      const body = (await (await call(gone, "/api/projects")).json()) as ProjectsResponse;
      expect(body.root.configured).toBe(true);
      expect(body.root.error).toMatch(/not accessible/);
      expect(JSON.stringify(body)).not.toContain(tmp);
    } finally {
      await gone.close();
    }
  });
});

describe("GET /api/project", () => {
  it("returns pieces, artifacts, versions, finals, unclassified and linked reviews", async () => {
    const d = await detail(TEMPLATE);
    expect(d.project).toMatchObject({ path: TEMPLATE, template: "v1", currentVersion: 7 });
    expect(d.manifest?.name).toBe("ia_entrevista-calle");
    expect(d.layout.deliveries).toBe("entregas");
    expect(d.pieces.map((p) => p.id)).toEqual(["reel", "reel-2-backstage", "yt"]);
    const reel = d.pieces[0];
    expect(reel).toMatchObject({ declared: true, format: "reel", platforms: ["instagram", "tiktok"] });
    const video = reel.artifacts.find((a) => a.artifact === "video")!;
    expect(video.current.map((e) => e.name)).toEqual(["ia_entrevista-calle_reel_v07.mp4"]);
    expect(video.previous.map((e) => e.asset?.version)).toEqual([6, 5]);
    expect(video.final?.file).toBe("final/ia_entrevista-calle_reel_final.mp4");
    expect(reel.artifacts.find((a) => a.artifact === "post")?.current[0].name).toBe("ia_entrevista-calle_reel_post_v02.md");
    const backstage = d.pieces[1].artifacts.find((a) => a.artifact === "cover-9x16")!;
    expect(backstage.current.map((e) => e.asset?.variant)).toEqual(["a", "b"]);
    expect(d.pieces[2].artifacts.map((a) => a.artifact)).toEqual(["thumb-16x9"]);
    // names outside the convention are shown, never hidden; sidecars and symlinks are not listed
    expect(d.unclassified.map((e) => e.name).sort()).toEqual(["Video Final.mp4", "ia_entrevista-calle_reel-2_v01.mp4"]);
    const names = JSON.stringify(d);
    expect(names).not.toContain("v09.mp4"); // symlink
    expect(names).not.toContain(".script.json");
    expect(names).not.toContain(".timeline.json");
    expect(d.reviews).toEqual([]);
  });

  it("derives pieces and finals from file names when the manifest declares none", async () => {
    const d = await detail("clientes/2026-11-01_ia_taller-mixto");
    expect(d.project).toMatchObject({ template: "v1", manifest: "ok" });
    expect(d.pieces.length).toBeGreaterThan(0);
    expect(d.pieces.every((p) => p.declared === false || d.manifest?.pieces?.some((x) => x.id === p.id))).toBe(true);
  });

  it("legacy and invalid-manifest projects are described without a template", async () => {
    expect(await detail(LEGACY)).toMatchObject({ manifest: null, project: { template: "none", manifest: "none" }, pieces: [] });
    expect(await detail(BROKEN)).toMatchObject({ manifest: null, project: { manifest: "invalid" } });
  });

  it("a path that is not a project is 404; the root and containers too", async () => {
    for (const p of ["clientes", "notas", "no-existe", `${TEMPLATE}/raw`, `${TEMPLATE}/subproyecto-anidado`]) {
      const res = await get(`/api/project?path=${encodeURIComponent(p)}`);
      expect(res.status, p).toBe(404);
      expect(((await res.json()) as { code: string }).code, p).toMatch(/not_found/);
    }
    expect((await get("/api/project")).status).toBe(400);
    expect((await get("/api/project?path=")).status).toBe(400);
    expect((await get("/api/project?path=a&path=b")).status).toBe(400);
  });
});

describe("attacks (every path goes through safeResolve)", () => {
  const traversal = [
    "../outside",
    `${TEMPLATE}/../../../outside`,
    "..",
    "%2e%2e/outside",
    "%2e%2e%2foutside",
    "%252e%252e%252foutside",
    `${TEMPLATE}/%2e%2e/%2e%2e/outside`,
    "/etc",
    "/etc/passwd",
    "C:/Windows",
    "~/x",
    `${TEMPLATE}\\..\\..\\..\\outside`,
    `${TEMPLATE}//raw`,
    `./${TEMPLATE}`,
    `${TEMPLATE}/./raw`,
    `${TEMPLATE}/raw\u0000.mov`,
    `${TEMPLATE}/raw\u0007`,
  ];

  it("GET /api/project: traversal, absolute, encoded, backslash and NUL → 400, no absolute path leaked", async () => {
    for (const p of traversal) {
      // sent both raw-encoded once (what a client does) and as given
      const res = await get(`/api/project?path=${encodeURIComponent(p)}`);
      expect(res.status, JSON.stringify(p)).toBe(400);
      const text = await res.text();
      expect(text).not.toContain(tmp);
      expect(JSON.parse(text)).toMatchObject({ code: expect.stringMatching(/invalid_path/) });
    }
  });

  it("open-review: the same attacks on `path` and on `file` → 400", async () => {
    for (const p of traversal) {
      expect((await openReview(p, "entregas/ia_entrevista-calle_reel_v07.mp4")).status, `path ${JSON.stringify(p)}`).toBe(400);
      expect((await openReview(TEMPLATE, p)).status, `file ${JSON.stringify(p)}`).toBe(400);
    }
  });

  it("a symlink that leaves the root → 403 (as a project path and as a file)", async () => {
    expect((await get("/api/project?path=escape-dir")).status).toBe(403);
    expect((await get("/api/project?path=escape-dir/secret_v01.mp4")).status).toBe(403);
    const r = await openReview(TEMPLATE, "entregas/ia_entrevista-calle_reel_v09.mp4");
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ code: "outside_root" });
  });

  it("a symlink to another project (inside the root, outside this project) → 403 on open-review", async () => {
    const r = await openReview("clientes/2026-11-01_ia_taller-mixto", "entregas/ia_taller-mixto_feed_v10.mp4");
    expect(r.status).toBe(403);
  });

  it("a review/ directory that is a symlink out of the project is not followed", async () => {
    const dir = path.join(root, TEMPLATE, "entregas", "review");
    mkdirSync(path.join(tmp, "evil-reviews", "ia_entrevista-calle_reel_v07"), { recursive: true });
    writeFileSync(path.join(tmp, "evil-reviews", "ia_entrevista-calle_reel_v07", "review.json"), "{}");
    symlinkSync(path.join(tmp, "evil-reviews"), dir);
    try {
      const d = await detail(TEMPLATE);
      expect(d.reviews).toEqual([]);
    } finally {
      rmSync(dir);
    }
  });

  it("malformed bodies → 400", async () => {
    for (const body of [{}, { path: TEMPLATE }, { path: 1, file: "x" }, { path: TEMPLATE, file: ["a"] }, { path: "", file: "x" }]) {
      expect((await call(server, "/api/project/open-review", { method: "POST", json: body })).status).toBe(400);
    }
    expect((await call(server, "/api/project/open-review", { method: "POST", body: "{nope", headers: { "Content-Type": "application/json" } })).status).toBe(400);
  });

  it("foreign Host / Origin never reach the routes", async () => {
    const res = await fetch(`${server.url}/api/projects`, { headers: { Origin: "http://evil.example" } });
    expect(res.status).toBe(403);
  });
});

describe("POST /api/project/open-review", () => {
  it("registers a current video and returns a rid, without reviewDir", async () => {
    const res = await openReview(TEMPLATE, "entregas/ia_entrevista-calle_reel_v07.mp4");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(tmp);
    const body = JSON.parse(text) as OpenReviewResponse;
    expect(body.rid).toBe("ia_entrevista-calle_reel_v07");
    expect(body.videoName).toBe("ia_entrevista-calle_reel_v07.mp4");
    expect(body).not.toHaveProperty("reviewDir");
    // the review now serves
    expect((await get(`/api/reviews/${body.rid}`)).status).toBe(200);
    // idempotent
    expect(((await (await openReview(TEMPLATE, "entregas/ia_entrevista-calle_reel_v07.mp4")).json()) as OpenReviewResponse).rid).toBe(body.rid);
  });

  it("registers a previous version too", async () => {
    const res = await openReview(TEMPLATE, "entregas/anteriores/ia_entrevista-calle_reel_v06.mp4");
    expect(res.status).toBe(200);
    expect(((await res.json()) as OpenReviewResponse).rid).toBe("ia_entrevista-calle_reel_v06");
  });

  it("shows the review linked in the project detail, with its rid, and out of Other reviews", async () => {
    const d = await detail(TEMPLATE);
    const r = d.reviews.find((x) => x.file === "entregas/ia_entrevista-calle_reel_v07.mp4");
    expect(r).toMatchObject({ rid: "ia_entrevista-calle_reel_v07", counts: { total: 0, open: 0 } });
    const cur = d.pieces[0].artifacts.find((a) => a.artifact === "video")!.current[0];
    expect(cur.rid).toBe("ia_entrevista-calle_reel_v07");
    expect((await list()).otherReviews).toEqual([]);
  });

  it("any other file is 400: final, raw, workshop, sidecars, unclassified, legacy, directories (covers and post text open asset reviews since BL-058)", async () => {
    const bad: [string, string][] = [
      [TEMPLATE, "final/ia_entrevista-calle_reel_final.mp4"],
      [TEMPLATE, "raw/clip-0001.mov"],
      [TEMPLATE, "edit/gbo_render.py"],
      [TEMPLATE, "entregas/ia_entrevista-calle_reel_v07.srt"],
      [TEMPLATE, "entregas/ia_entrevista-calle_reel_v07.script.json"],
      [TEMPLATE, "entregas/Video Final.mp4"],
      [TEMPLATE, "entregas/ia_entrevista-calle_reel-2_v01.mp4"],
      [TEMPLATE, "entregas/anteriores"],
      [TEMPLATE, "brief.md"],
    ];
    for (const [p, f] of bad) {
      const res = await openReview(p, f);
      expect(res.status, f).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("invalid_path");
    }
  });

  it("a file outside the project (but inside the root) is not reachable through another project's path", async () => {
    expect((await openReview(TEMPLATE, "../2026-11-01_ia_taller-mixto/entregas/ia_taller-mixto_feed_v09.mp4")).status).toBe(400);
  });

  it("missing file → 404, non-project path → 404", async () => {
    expect((await openReview(TEMPLATE, "entregas/ia_entrevista-calle_reel_v99.mp4")).status).toBe(404);
    expect((await openReview("notas", "ideas.md")).status).toBe(404);
  });
});

describe("legacy projects (BL-086)", () => {
  it("open-review accepts free-named videos in edit/ and the project root, and lists them in the detail", async () => {
    for (const f of ["edit/preview_madre_v3.mp4", "Video final.mp4", "edit/reel_v2.mp4"]) {
      const res = await openReview(LEGACY, f);
      expect(res.status, f).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(tmp);
      expect((JSON.parse(text) as OpenReviewResponse).videoName).toBe(f.split("/").pop());
    }
    const d = await detail(LEGACY);
    const files = d.reviewables.map((r) => r.file);
    expect(files).toEqual(expect.arrayContaining(["edit/preview_madre_v3.mp4", "edit/reel_v1.mp4", "edit/reel_v2.mp4", "edit/final_charla_v4.mp4", "Video final.mp4"]));
    for (const f of files) expect(f, f).not.toMatch(/RAW\/|_reemplazados|work_preview|review\/|\.hidden|_link|rawdir|^final\/|\.srt$|\.wav$/);
    const madre = d.reviewables.find((r) => r.file === "edit/preview_madre_v3.mp4")!;
    expect(madre).toMatchObject({ dir: "edit", name: "preview_madre_v3.mp4", version: 3, piece: null, missing: false, openable: true, review: { state: "reviewing", round: 1, counts: { total: 0, open: 0 } } });
    expect(madre.rid).toBeTruthy();
    expect(d.reviewables.find((r) => r.file === "edit/reel_v1.mp4")).toMatchObject({ review: null, rid: null, openable: true, version: 1 });
    // the reviews of a legacy project are in `reviews` too (the `/?r=` compat link finds its project)
    expect(d.reviews.map((r) => r.file).sort()).toEqual(["Video final.mp4", "edit/preview_madre_v3.mp4", "edit/reel_v2.mp4"]);
    // most recent first
    const times = d.reviewables.map((r) => r.activityAt ?? "");
    expect([...times].sort().reverse()).toEqual(times);
    expect(JSON.stringify(d)).not.toContain(tmp);
  });

  it("a review whose video is gone is listed as missing and not openable", async () => {
    const src = path.join(root, LEGACY, "edit", "review", "reel_v2");
    const dst = path.join(root, LEGACY, "edit", "review", "ghost_v9");
    cpSync(src, dst, { recursive: true });
    const rj = path.join(dst, "review.json");
    const json = JSON.parse(readFileSync(rj, "utf8"));
    json.id = "ghost_v9";
    json.video.file = "../../ghost_v9.mp4";
    writeFileSync(rj, JSON.stringify(json));
    const row = (await detail(LEGACY)).reviewables.find((r) => r.file === "edit/ghost_v9.mp4");
    expect(row).toMatchObject({ missing: true, openable: false, rid: null, mtime: null });
    rmSync(dst, { recursive: true });
  });

  it("open-review in a legacy project still refuses everything else (attacks)", async () => {
    const bad: [string, number[]][] = [
      ["RAW/cam-a-001.mp4", [400]],
      ["edit/_reemplazados/reel_v0.mp4", [400]],
      ["edit/work_preview/seg_01.mp4", [400]],
      ["edit/review/x/inside_review.mp4", [400]],
      ["edit/review/loose.mp4", [400]],
      ["edit/review/preview_madre_v3/review.json", [400]],
      ["edit/review/preview_madre_v3/events.ndjson", [400, 404]],
      ["edit/.hidden_v1.mp4", [400]],
      ["edit/preview_madre_v3.srt", [400]],
      ["edit/fake.mp4.srt", [400]],
      ["edit/voice.wav", [400]],
      ["edit/notes.txt", [400]],
      ["edit/edl.json", [400]],
      ["edit/transcript.json", [400]],
      ["final/entrega.mp4", [400]],
      ["brief.md", [400]],
      ["edit", [400]],
      ["edit/raw_link.mp4", [400]], // symlink inside the project → raw
      ["edit/rawdir/cam-a-001.mp4", [400]], // symlinked folder inside the project
      ["edit/outside_link.mp4", [403]], // symlink out of the project
      ["edit/../RAW/cam-a-001.mp4", [400]],
      ["edit/%2e%2e/RAW/cam-a-001.mp4", [400]],
      ["edit/..%252fRAW/cam-a-001.mp4", [400, 404]],
      ["/etc/passwd", [400]],
      ["edit\\reel_v1.mp4", [400]],
      ["edit/reel_v1.mp4\u0000.txt", [400]],
      ["./edit/reel_v1.mp4", [400]],
      ["edit//reel_v1.mp4", [400]],
      ["EDIT/reel_v1.mp4", [400, 404]],
      ["Edit/reel_v1.mp4", [400, 404]],
      ["raw/cam-a-001.mp4", [400, 404]],
      ["edit/missing_v1.mp4", [404]],
    ];
    for (const [f, statuses] of bad) {
      const res = await openReview(LEGACY, f);
      expect(statuses, `${JSON.stringify(f)} → ${res.status}`).toContain(res.status);
      expect(await res.text()).not.toContain(tmp);
    }
    // a project with template keeps the strict rule: free names are refused even in edit/ or its root
    video(TEMPLATE, "edit", "libre_v1.mp4");
    video(TEMPLATE, "suelto.mp4");
    for (const f of ["edit/libre_v1.mp4", "suelto.mp4", "entregas/Video Final.mp4"]) expect((await openReview(TEMPLATE, f)).status, f).toBe(400);
    expect((await detail(TEMPLATE)).reviewables.map((r) => r.file)).not.toEqual(expect.arrayContaining(["edit/libre_v1.mp4"]));
  });

  it("Files marks the reviewable videos (\"Open in review\") and only those", async () => {
    const ls = async (dir: string) => ((await (await get(`/api/project/files?path=${encodeURIComponent(LEGACY)}&dir=${encodeURIComponent(dir)}`)).json()) as { entries: { path: string; reviewable?: boolean; rid?: string | null }[] }).entries;
    const edit = await ls("edit");
    const flag = (p: string) => edit.find((e) => e.path === p)?.reviewable ?? false;
    expect(flag("edit/reel_v1.mp4")).toBe(true);
    expect(flag("edit/preview_madre_v3.mp4")).toBe(true);
    expect(edit.find((e) => e.path === "edit/preview_madre_v3.mp4")?.rid).toBeTruthy();
    expect(flag("edit/preview_madre_v3.srt")).toBe(false);
    expect(flag("edit/voice.wav")).toBe(false);
    expect(edit.some((e) => e.path.includes("_link"))).toBe(false);
    expect((await ls("")).find((e) => e.path === "Video final.mp4")?.reviewable).toBe(true);
    expect((await ls("RAW")).every((e) => !e.reviewable)).toBe(true);
    expect((await ls("edit/_reemplazados")).every((e) => !e.reviewable)).toBe(true);
  });
});

describe("piece folders (BL-090)", () => {
  const MULTI = "2026-11-22_ia_charla-larga";
  const at = (...p: string[]) => path.join(root, MULTI, ...p);
  const mk = (rel: string) => {
    mkdirSync(path.dirname(at(...rel.split("/"))), { recursive: true });
    video(MULTI, ...rel.split("/"));
  };
  beforeAll(() => {
    mkdirSync(at("raw"), { recursive: true });
    writeFileSync(at("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", pieces: [{ id: "yt" }, { id: "reel-1-hook" }, { id: "reel-2-consejo" }] }));
    for (const f of [
      "entregas/yt/ia_charla-larga_yt_v03.mp4",
      "entregas/yt/ia_charla-larga_yt_thumb-16x9_v02.jpg",
      "entregas/yt/anteriores/ia_charla-larga_yt_v02.mp4",
      "entregas/reel-1-hook/ia_charla-larga_reel-1-hook_v02.mp4",
      "entregas/reel-1-hook/anteriores/ia_charla-larga_reel-1-hook_v01.mp4",
      "entregas/reel-2-consejo/ia_charla-larga_reel-2-consejo_v01.mp4",
      "entregas/reel-2-consejo/ia_charla-larga_yt_v09.mp4", // wrong piece folder
      "entregas/muestras/01_graficos.mp4", // not a piece folder
      "final/reel-1-hook/ia_charla-larga_reel-1-hook_final.mp4",
    ])
      mk(f);
  });

  it("the detail buckets every piece from its folder; finals per piece; misplaced files are unclassified", async () => {
    const d = await detail(MULTI);
    expect(d.pieces.map((p) => p.id)).toEqual(["yt", "reel-1-hook", "reel-2-consejo"]);
    const video = (id: string) => d.pieces.find((p) => p.id === id)!.artifacts.find((a) => a.artifact === "video")!;
    expect(video("yt").current.map((f) => f.path)).toEqual(["entregas/yt/ia_charla-larga_yt_v03.mp4"]);
    expect(video("yt").previous.map((f) => f.path)).toEqual(["entregas/yt/anteriores/ia_charla-larga_yt_v02.mp4"]);
    expect(video("reel-1-hook").final?.file).toBe("final/reel-1-hook/ia_charla-larga_reel-1-hook_final.mp4");
    expect(d.unclassified.map((f) => f.path).sort()).toEqual(["entregas/muestras", "entregas/reel-2-consejo/ia_charla-larga_yt_v09.mp4"]);
    expect(d.project.currentVersion).toBe(3); // main piece = the first declared (yt)
  });

  it("reviewables list the piece folders (current + anteriores) with their piece; reviews inside piece folders are found", async () => {
    expect((await openReview(MULTI, "entregas/reel-1-hook/ia_charla-larga_reel-1-hook_v02.mp4")).status).toBe(200);
    expect((await openReview(MULTI, "entregas/yt/anteriores/ia_charla-larga_yt_v02.mp4")).status).toBe(200);
    expect((await openReview(MULTI, "entregas/muestras/01_graficos.mp4")).status).toBe(400);
    expect((await openReview(MULTI, "final/reel-1-hook/ia_charla-larga_reel-1-hook_final.mp4")).status).toBe(400);
    const d = await detail(MULTI);
    const rows = Object.fromEntries(d.reviewables.map((r) => [r.file, r]));
    expect(Object.keys(rows).sort()).toEqual([
      "entregas/reel-1-hook/anteriores/ia_charla-larga_reel-1-hook_v01.mp4",
      "entregas/reel-1-hook/ia_charla-larga_reel-1-hook_v02.mp4",
      "entregas/reel-2-consejo/ia_charla-larga_reel-2-consejo_v01.mp4",
      "entregas/yt/anteriores/ia_charla-larga_yt_v02.mp4",
      "entregas/yt/ia_charla-larga_yt_thumb-16x9_v02.jpg", // BL-058: one row per asset artifact + version
      "entregas/yt/ia_charla-larga_yt_v03.mp4",
    ]);
    expect(rows["entregas/yt/ia_charla-larga_yt_thumb-16x9_v02.jpg"]).toMatchObject({ subject: "image-set", piece: "yt", review: null, openable: true });
    expect(rows["entregas/reel-1-hook/ia_charla-larga_reel-1-hook_v02.mp4"]).toMatchObject({ piece: "reel-1-hook", review: { state: "reviewing" } });
    expect(rows["entregas/yt/anteriores/ia_charla-larga_yt_v02.mp4"]).toMatchObject({ piece: "yt", dir: "entregas/yt/anteriores", review: { state: "reviewing" } });
    expect(d.reviews.map((r) => r.file).sort()).toEqual(["entregas/reel-1-hook/ia_charla-larga_reel-1-hook_v02.mp4", "entregas/yt/anteriores/ia_charla-larga_yt_v02.mp4"]);
  });

  it("an adopted legacy name in a piece folder is reviewable and takes the folder's piece", async () => {
    mk("entregas/reel-2-consejo/anteriores/reel_v6.mp4");
    expect((await openReview(MULTI, "entregas/reel-2-consejo/anteriores/reel_v6.mp4")).status).toBe(200);
    const row = (await detail(MULTI)).reviewables.find((r) => r.file === "entregas/reel-2-consejo/anteriores/reel_v6.mp4");
    expect(row).toMatchObject({ piece: "reel-2-consejo", version: 6, openable: true });
  });
});

describe("capabilities", () => {
  it("a reviewer principal is denied (403) on every project route", async () => {
    const outer = express();
    outer.use((_req, res, next) => {
      res.locals.principal = "reviewer";
      next();
    });
    outer.use(createApp({ registry: new Registry(), root }));
    const srv = http.createServer(outer);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      for (const [method, p] of [["GET", "/api/projects"], ["GET", `/api/project?path=${TEMPLATE}`], ["POST", "/api/project/open-review"]] as const) {
        const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { "Content-Type": "application/json" }, body: method === "POST" ? "{}" : undefined });
        expect(res.status, p).toBe(403);
        expect(await res.json()).toMatchObject({ code: "forbidden" });
      }
    } finally {
      srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
    }
  });
});
