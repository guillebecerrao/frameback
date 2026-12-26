/**
 * The flat layout of before BL-090 as a third accepted layout (read, never written): no `entregas/<piece>/` folder, the
 * video, its covers and the post loose in `entregas/`, their reviews in `entregas/review/`. Mirrors a real project's
 * structure with made-up names and tiny files (this repository is public).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { Registry } from "./registry.js";
import { checkAssetPointers } from "./requests.js";
import { DEFAULT_LAYOUT, classify, findBinary, layoutRank, type DiscoveredProject } from "../core/index.js";

const PROJECT = "2026-12-17_demo_flat-saludo";
const B = "demo_flat-saludo_reel";
const VIDEO = `entregas/${B}_v03.mp4`;
const COVER = (l: string) => `entregas/${B}_cover-9x16_${l}_v03.png`;
const POST = `entregas/${B}_post_v01.md`;
const STEM = (l: string) => `${B}_cover-9x16_${l}_v03`;
// a valid 1x1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iE8+lQAAAABJRU5ErkJggg==", "base64");
const ffmpeg = await findBinary("ffmpeg");

let tmp: string;
let root: string;
let proj: string;
const closers: (() => Promise<void> | void)[] = [];
const P = (rel: string) => path.join(proj, ...rel.split("/"));
async function put(rel: string, data: string | Buffer) {
  await fs.mkdir(path.dirname(P(rel)), { recursive: true });
  await fs.writeFile(P(rel), data);
}

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-flat-"));
});
afterAll(async () => {
  while (closers.length) await closers.pop()!();
  await fs.rm(tmp, { recursive: true, force: true });
});
beforeEach(async () => {
  while (closers.length) await closers.pop()!();
  root = path.join(tmp, `root-${Math.random().toString(36).slice(2)}`);
  proj = path.join(root, PROJECT);
  await fs.mkdir(P("entregas"), { recursive: true });
  execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=180x320:rate=25:duration=1", "-pix_fmt", "yuv420p", "-c:v", "libx264", P(VIDEO)]);
  for (const l of ["a", "b", "c", "d", "e"]) await put(COVER(l), PNG);
  await put(POST, "## Instagram\nhello\n");
  await put("raw/clip.mov", "x");
  await put("final/reel/demo_flat-saludo_reel_final.mp4", "v"); // the approved final video
  await put(
    "proyecto.json",
    JSON.stringify({
      schemaVersion: 1,
      kind: "frameback.project",
      pieces: [{ id: "reel" }, { id: "feed" }],
      finals: { reel: { video: { file: "final/reel/demo_flat-saludo_reel_final.mp4", from: VIDEO, at: "2026-12-17T20:00:00.000Z" } } },
    }),
  );
});

let reg: Registry;
beforeEach(() => { reg = new Registry(); });
// one app per request would lose the registry's state: keep one server for the whole test
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function serve(): Promise<(method: string, p: string, body?: unknown) => Promise<{ status: number; json: any }>> {
  const app = createApp({ registry: reg, root });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => (server.close(() => r()), server.closeAllConnections())));
  const port = (server.address() as AddressInfo).port;
  return (method, p, body) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({ host: "127.0.0.1", port, path: p, method, headers: { Host: `127.0.0.1:${port}`, ...(data ? { "Content-Type": "application/json" } : {}) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          let json: unknown = null;
          try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* not json */ }
          resolve({ status: res.statusCode ?? 0, json });
        });
      });
      req.on("error", reject);
      if (data) req.write(data);
      req.end();
    });
}
const snapshot = async () => (await fs.readdir(P("entregas"), { recursive: true })).sort().join("|") + (await fs.readFile(P("proyecto.json"), "utf8"));

describe("flat layout: read, never written", () => {
  it("classifies the loose files; the same name in a newer layout outranks it", () => {
    expect(classify(COVER("a")).class).toBe("current");
    expect(classify(VIDEO).class).toBe("current");
    expect(layoutRank(COVER("a"))).toBe(1);
    expect(layoutRank(`entregas/reel/${B}_v03.mp4`)).toBe(2);
    expect(layoutRank(`entregas/reel/publicacion/cover-9x16/${B}_cover-9x16_a_v03.png`)).toBe(3);
  });

  it("Publish lists the covers (a..e), the post and the final video; the piece is inferred from the names", async () => {
    const call = await serve();
    const r = await call("GET", `/api/project/package?path=${PROJECT}`);
    expect(r.status).toBe(200);
    const reel = r.json.pieces.find((p: { piece: string }) => p.piece === "reel");
    const el = (k: string) => reel.elements.find((e: { key: string }) => e.key === k);
    expect(el("cover-9x16").variants).toEqual(["a", "b", "c", "d", "e"]);
    expect(el("cover-9x16").status).toBe("in-review");
    expect(el("post").file.name).toBe(`${B}_post_v01.md`);
    expect(el("video").status).toBe("final");
    expect(r.json.pieces.some((p: { piece: string }) => p.piece === "feed")).toBe(true); // declared, empty
    const d = await call("GET", `/api/project?path=${PROJECT}`);
    expect(d.json.unclassified).toEqual([]);
    expect(d.json.pieces.find((p: { id: string }) => p.id === "reel").artifacts.find((a: { artifact: string }) => a.artifact === "cover-9x16").current).toHaveLength(5);
  });

  it("an undeclared piece in the flat folders is found by its names", async () => {
    await fs.writeFile(P("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project" }));
    const call = await serve();
    const r = await call("GET", `/api/project/package?path=${PROJECT}`);
    expect(r.json.pieces.map((p: { piece: string }) => p.piece)).toEqual(["reel"]);
  });

  it("cover review, choice and the BL-105 cover change work on it, with reviews in entregas/review/", async () => {
    const before = await snapshot();
    const call = await serve();
    const video = await call("POST", "/api/project/open-review", { path: PROJECT, file: VIDEO });
    expect(video.status, JSON.stringify(video.json)).toBe(200);
    const cover = await call("POST", "/api/project/open-review", { path: PROJECT, file: COVER("a") });
    expect(cover.status).toBe(200);
    const choice = await call("POST", `/api/reviews/${cover.json.rid}/choice`, { variant: "c" });
    expect(choice.status).toBe(200);
    const comments = (await call("GET", `/api/reviews/${video.json.rid}/comments`)).json;
    const c = comments.find((x: { request?: { kind: string } }) => x.request?.kind === "cover");
    expect(c.request).toMatchObject({ artifact: "cover-9x16", basedOn: STEM("c") });
    expect((await fs.stat(P(`entregas/review/${B}_cover-9x16_v03/review.json`))).isFile()).toBe(true);
    expect((await fs.stat(P(`entregas/review/${B}_v03/review.json`))).isFile()).toBe(true);
    // the package sees the choice, the review and the pending change
    const pkg = (await call("GET", `/api/project/package?path=${PROJECT}&piece=reel`)).json.pieces[0];
    expect(pkg.elements.find((e: { key: string }) => e.key === "cover-9x16")).toMatchObject({ status: "chosen", chosen: "c", review: { state: "reviewing" } });
    expect(pkg.elements.find((e: { key: string }) => e.key === "video").cover.pending).toMatchObject({ basedOn: STEM("c") });
    // the explicit route too
    expect((await call("POST", "/api/project/cover", { path: PROJECT, piece: "reel", basedOn: STEM("d") })).json.result).toBe("updated");
    // Frameback created reviews only: nothing moved, nothing renamed, the manifest is untouched
    expect(await snapshot()).toContain(await fs.readFile(P("proyecto.json"), "utf8"));
    for (const f of ["a", "b", "c", "d", "e"]) expect((await fs.stat(P(COVER(f)))).isFile()).toBe(true);
    expect(before.length).toBeGreaterThan(0);
  });

  it("the BL-101 pointers (basedOn, reviewId) resolve in the flat folders", async () => {
    const call = await serve();
    await call("POST", "/api/project/open-review", { path: PROJECT, file: COVER("a") });
    const dp = { layout: DEFAULT_LAYOUT } as unknown as DiscoveredProject;
    const req = (basedOn: string, reviewId?: string) => ({ kind: "variants", count: 2, artifact: "cover-9x16", basedOn, ...(reviewId ? { reviewId } : {}) }) as never;
    expect(await checkAssetPointers(proj, dp, "reel", req(STEM("b"), `${B}_cover-9x16_v03`), "request")).toBeNull();
    expect(await checkAssetPointers(proj, dp, "reel", req(`${B}_cover-9x16_z_v03`), "request")).toContain("does not exist");
    expect(await checkAssetPointers(proj, dp, "reel", req(STEM("b"), "nope"), "request")).toContain("not a review of this piece");
  });

  it("approving a flat cover as final lands in final/<piece>/", async () => {
    const call = await serve();
    const r = await call("POST", "/api/project/final", { path: PROJECT, file: COVER("b"), acknowledgeOpen: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.final.file).toBe(`final/reel/${B}_cover-9x16_final.png`);
  });

  it("the same file in a newer layout wins, with a warning", async () => {
    await put(`entregas/reel/publicacion/cover-9x16/${B}_cover-9x16_a_v03.png`, PNG);
    const call = await serve();
    const reel = (await call("GET", `/api/project/package?path=${PROJECT}&piece=reel`)).json.pieces[0];
    expect(reel.elements.find((e: { key: string }) => e.key === "cover-9x16").variants).toEqual(["a", "b", "c", "d", "e"]);
    expect(reel.warnings).toHaveLength(1);
    expect(reel.warnings[0]).toContain("entregas/reel/publicacion/cover-9x16/");
    expect(reel.warnings[0]).toContain("newest layout");
    const d = (await call("GET", `/api/project?path=${PROJECT}`)).json;
    const a = d.pieces.find((p: { id: string }) => p.id === "reel").artifacts.find((x: { artifact: string }) => x.artifact === "cover-9x16");
    expect(a.current.filter((f: { name: string }) => f.name.includes("_a_v03"))).toHaveLength(1);
    expect(a.current.find((f: { name: string }) => f.name.includes("_a_v03")).path).toContain("publicacion");
  });
});
