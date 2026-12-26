/**
 * BL-074 / BL-075: the version chain survives deliver.py archiving the previous version into
 * entregas/<piece>/anteriores/ (BL-090), and into the flat entregas/anteriores/ of the pre-piece template.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as S from "../core/store.js";
import type { ReviewBundle } from "../core/api.js";
import { startServer, type RunningServer } from "./index.js";

const FIX = path.join(import.meta.dirname, "..", "core", "__fixtures__", "script");
let tmp: string;
let server: RunningServer;
let n = 0;

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-chain-")));
  server = await startServer({ port: 0, serveWeb: false });
});
afterAll(async () => {
  await server.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const api = (p: string, init: RequestInit = {}) => fetch(`${server.url}${p}`, { redirect: "manual", ...init });
const post = (p: string, json: unknown) => api(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(json) });
const NAME = (v: number, ext = "mp4", base = "ia_entrevista-calle_reel") => `${base}_v${String(v).padStart(2, "0")}.${ext}`;
const rid = (v: number) => NAME(v, "mp4").replace(/\.mp4$/, "");

/**
 * deliver.py layout: v01 archived in entregas/anteriores/ (video, sidecar, review/<stem>/), v02 current in entregas/
 * with its review. v01's nextVideo is still `../../<v02>` (it resolved before archiving) and v02.previous = v01's id.
 */
type Kind = "piece" | "piece-no-manifest" | "flat";
async function deliverLayout(kind: Kind = "piece") {
  const doc = JSON.parse(await fs.readFile(path.join(FIX, "prewritten.script.json"), "utf8"));
  const root = path.join(tmp, `2026-11-22_ia_entrevista-calle${++n}`);
  const ent = kind === "flat" ? path.join(root, "entregas") : path.join(root, "entregas", "reel"), old = path.join(ent, "anteriores");
  await fs.mkdir(old, { recursive: true });
  if (kind !== "piece-no-manifest") await fs.writeFile(path.join(root, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project" }));
  const v1 = path.join(ent, NAME(1)), v2 = path.join(ent, NAME(2));
  await fs.writeFile(v1, Buffer.alloc(2000, 5));
  await fs.writeFile(v2, Buffer.alloc(2000, 6));
  const hashed = async (v: string) => ({ ...doc.video, file: path.basename(v), hash: (await S.fingerprintVideo(v)).hash });
  await fs.writeFile(path.join(ent, NAME(1, "script.json")), JSON.stringify({ ...doc, version: 1, title: "First cut", original: undefined, video: await hashed(v1) }));
  await fs.writeFile(path.join(ent, NAME(2, "script.json")), JSON.stringify({ ...doc, video: await hashed(v2) }));
  const r1 = ((await (await post("/api/reviews", { video: v1 })).json()) as { rid: string }).rid;
  const dir1Old = path.join(ent, "review", rid(1));
  await S.createComment(dir1Old, { anchor: { time: { start: 1 }, target: { kind: "section", id: doc.sections[0].id } }, category: "cut", body: "tighten" } as never);
  await S.setReviewState(path.join(ent, "review", rid(1)), "delivered", { nextVideo: v2, force: true });
  const r2 = (await (await post("/api/reviews", { video: v2 })).json()) as { rid: string };
  // deliver.py archives v01 with its sidecar and review dir
  await fs.rename(v1, path.join(old, NAME(1)));
  await fs.rename(path.join(ent, NAME(1, "script.json")), path.join(old, NAME(1, "script.json")));
  await fs.mkdir(path.join(old, "review"), { recursive: true });
  await fs.rename(path.join(ent, "review", rid(1)), path.join(old, "review", rid(1)));
  return { root, ent, old, r1, v1: path.join(old, NAME(1)), v2, r2: r2.rid, dir1: path.join(old, "review", rid(1)), dir2: path.join(ent, "review", rid(2)) };
}

/** register the archived v01 (as after a server restart) */
async function openArchived(f: { v1: string }) {
  return ((await (await post("/api/reviews", { video: f.v1 })).json()) as { rid: string }).rid;
}

describe.each(["piece", "piece-no-manifest", "flat"] as const)("version chain after deliver.py archives the previous version (BL-074, layout: %s)", (kind) => {
  it("next and previous resolve by name; the repaired path persists and is logged once", async () => {
    const f = await deliverLayout(kind);
    expect((await S.readReview(f.dir1)).nextVideo).toBe(`../../${NAME(2)}`);
    const a = await openArchived(f);
    const next = await api(`/media/${a}/next`);
    expect(next.status).toBe(302);
    expect(next.headers.get("location")).toContain(encodeURIComponent(rid(2)));
    expect((await S.readReview(f.dir1)).nextVideo).toBe(`../../../${NAME(2)}`);
    const ev = (await S.readEvents(f.dir1)).filter((e) => e.type === "review.link_repaired");
    expect(ev).toHaveLength(1);
    expect(ev[0].data).toMatchObject({ field: "nextVideo", from: `../../${NAME(2)}`, to: `../../../${NAME(2)}` });
    expect((await api(`/media/${a}/next`)).status).toBe(302);
    expect((await S.readEvents(f.dir1)).filter((e) => e.type === "review.link_repaired")).toHaveLength(1);
    const prev = await api(`/media/${f.r2}/previous`);
    expect(prev.status).toBe(302);
    expect(prev.headers.get("location")).toContain(encodeURIComponent(a));
    const b = (await (await api(`/api/reviews/${a}`)).json()) as ReviewBundle;
    expect(b.next).toEqual({ name: NAME(2), url: `/media/${a}/next` });
    const b2 = (await (await api(`/api/reviews/${f.r2}`)).json()) as ReviewBundle;
    expect(b2.previous).toEqual({ name: NAME(1), url: `/media/${f.r2}/previous` });
  });

  it("ambiguity answers 409 with the candidates and changes nothing", async () => {
    const f = await deliverLayout(kind);
    const a = await openArchived(f);
    // the stored path is dead and two files are the next version (v02.mp4 and v02.mov): never guess
    await fs.writeFile(path.join(f.dir1, "review.json"), JSON.stringify({ ...(await S.readReview(f.dir1)), nextVideo: "../../gone.mp4" }));
    await fs.writeFile(path.join(f.ent, NAME(2, "mov")), Buffer.alloc(2000, 9));
    const res = await api(`/media/${a}/next`);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; candidates: string[] };
    expect(body.code).toBe("ambiguous");
    const at = kind === "flat" ? "entregas" : "entregas/reel";
    expect(body.candidates).toEqual([`${at}/${NAME(2, "mov")}`, `${at}/${NAME(2)}`]);
    expect(JSON.stringify(body)).not.toContain(tmp);
    expect((await S.readReview(f.dir1)).nextVideo).toBe("../../gone.mp4");
    expect((await S.readEvents(f.dir1)).some((e) => e.type === "review.link_repaired")).toBe(false);
  });

  it("a stored path that leaves the project is refused, not repaired", async () => {
    const f = await deliverLayout();
    const a = await openArchived(f);
    for (const evil of ["../../../../../../outside.mp4", "../../../../../../../../../etc/passwd"]) {
      await fs.writeFile(path.join(f.dir1, "review.json"), JSON.stringify({ ...(await S.readReview(f.dir1)), nextVideo: evil }));
      const res = await api(`/media/${a}/next`);
      expect(res.status, evil).toBe(403);
      expect((await S.readReview(f.dir1)).nextVideo).toBe(evil);
    }
  });

  it("a symlink to a video outside the project is never followed", async () => {
    const f = await deliverLayout();
    const a = await openArchived(f);
    const outside = path.join(tmp, "outside_v02.mp4");
    await fs.writeFile(outside, Buffer.alloc(100, 1));
    await fs.rm(f.v2);
    await fs.symlink(outside, f.v2);
    expect((await api(`/media/${a}/next`)).status).toBe(404);
  });

  it("flat projects without entregas/ keep working", async () => {
    const dir = path.join(tmp, `flat${++n}`);
    await fs.mkdir(dir);
    const a = path.join(dir, NAME(1)), b = path.join(dir, NAME(2));
    await fs.writeFile(a, Buffer.alloc(500, 1));
    await fs.writeFile(b, Buffer.alloc(500, 2));
    const ra = (await (await post("/api/reviews", { video: a })).json()) as { rid: string };
    await S.setReviewState(path.join(dir, "review", rid(1)), "delivered", { nextVideo: b, force: true });
    expect((await api(`/media/${ra.rid}/next`)).status).toBe(302);
    expect((await S.readEvents(path.join(dir, "review", rid(1)))).some((e) => e.type === "review.link_repaired")).toBe(false);
    expect((await api(`/media/${ra.rid}/previous`)).status).toBe(404);
  });
});

describe.each(["piece", "flat"] as const)("BL-094: a rid registered before the archive keeps working (layout: %s)", (kind) => {
  it("/media/<old rid>/next answers 302 without going through /previous first", async () => {
    const f = await deliverLayout(kind);
    // the first registration of v01 (rid = stem) now holds a stale video/review path
    const next = await api(`/media/${f.r1}/next`);
    expect(next.status).toBe(302);
    expect(next.headers.get("location")).toContain(encodeURIComponent(f.r2));
    // the entry follows the moved files: its bundle and review reads work too
    expect((await api(`/api/reviews/${f.r1}`)).status).toBe(200);
    expect((await api(`/media/${f.r1}/next`)).status).toBe(302);
  });
});

describe.each(["piece", "flat"] as const)("script versions with an archived previous review (BL-075, layout: %s)", (kind) => {
  it("lists the archived v01 and fetches it", async () => {
    const f = await deliverLayout(kind);
    const list = (await (await api(`/api/reviews/${f.r2}/script-versions`)).json()) as { versions: { id: string; label: string; isCurrent: boolean }[] };
    expect(list.versions.map((v) => [v.id, v.label, v.isCurrent])).toEqual([[rid(1), "v1", false], [rid(2), "v2", true], ["original", "Original", false]]);
    const doc = (await (await api(`/api/reviews/${f.r2}/script-versions/${rid(1)}`)).json()) as { script: { title: string } };
    expect(doc.script.title).toBe("First cut");
  });

  it("a v02 first opened after archiving carries its comments by target from the archived review", async () => {
    const f = await deliverLayout(kind);
    await fs.rm(f.dir2, { recursive: true });
    await post("/api/reviews", { video: f.v2 });
    const carried = (await S.listComments(f.dir2)).filter((c) => c.carriedFrom);
    expect(carried.map((c) => c.body)).toEqual(["tighten"]);
    expect(carried[0].carriedFrom?.remap).toMatchObject({ method: "target" });
    expect((await S.readReview(f.dir2)).previous).toBe(rid(1));
  });
});
