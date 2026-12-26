/** BL-168 — GET /api/reviews/:rid/changes: the previous version of the chain, its timeline, and who may ask. Made-up names only. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as S from "../core/store.js";
import { resolveTimeline } from "../core/timeline.js";
import type { RoundChangesView } from "../core/changes.js";
import { reviewChanges } from "./changes.js";
import { startServer, type RunningServer } from "./index.js";
import { remoteAllowed } from "./share.js";
import { mayCall } from "./capabilities.js";

const PROJECT = "2026-12-01_demo_charla";
const V1 = "entregas/yt/anteriores/demo_charla_yt_v01.mp4";
const V2 = "entregas/yt/demo_charla_yt_v02.mp4";

let tmp: string;
let root: string;
let proj: string;
const servers: RunningServer[] = [];
const P = (rel: string) => path.join(proj, ...rel.split("/"));
const open = async (rel: string) => S.openReview(P(rel), { timeline: await resolveTimeline(P(rel)) });

async function video(rel: string, cuts: [number, number][] | null) {
  await fs.mkdir(path.dirname(P(rel)), { recursive: true });
  await fs.writeFile(P(rel), `video ${rel}`);
  if (!cuts) return;
  let at = 0;
  const items = cuts.map(([s, e], i) => ({ id: `range:${i}`, type: "range", start: at, end: (at += e - s), source: { name: "cam", start: s, end: e } }));
  await fs.writeFile(P(rel).replace(/\.mp4$/, ".timeline.json"), JSON.stringify({ schemaVersion: 1, duration: at, tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items }] }));
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-bl168-")));
  root = path.join(tmp, "root");
  proj = path.join(root, PROJECT);
  await fs.mkdir(proj, { recursive: true });
  await fs.writeFile(path.join(proj, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo", pieces: [{ id: "yt" }] }));
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("reviewChanges", () => {
  it("compares with the frozen timeline of the previous review in anteriores/", async () => {
    await video(V1, [[0, 10], [20, 30], [40, 50]]);
    const prev = await open(V1);
    await fs.writeFile(P(V1).replace(/\.mp4$/, ".timeline.json"), "{}"); // the frozen copy wins over a later sidecar
    await video(V2, [[0, 10], [20, 25], [40, 50]]);
    const cur = await open(V2);
    expect(prev).toBeTruthy();
    const r = await reviewChanges(cur.dir);
    expect(r.previous).toBe("demo_charla_yt_v01.mp4");
    expect(r.before).toBe(30);
    expect(r.after).toBe(25);
    expect(r.spans.map((s) => [s.start, s.end, s.kinds])).toEqual([[14.5, 15.5, ["cut"]]]);
  });

  it("a previous version never reviewed: its sidecar", async () => {
    await video(V1, [[0, 10]]);
    await video(V2, [[0, 10], [30, 35]]);
    const cur = await open(V2);
    const r = await reviewChanges(cur.dir);
    expect(r.previous).toBe("demo_charla_yt_v01.mp4");
    expect(r.spans.length).toBe(1);
    expect(r.spans[0].notes).toContain("new material");
  });

  it("no previous version, or no timeline on either side: no spans and the reason", async () => {
    await video(V2, [[0, 10]]);
    const cur = await open(V2);
    expect(await reviewChanges(cur.dir)).toEqual({ previous: null, reason: "no_previous", spans: [] });
    await video(V1, null);
    expect(await reviewChanges(cur.dir)).toEqual({ previous: "demo_charla_yt_v01.mp4", reason: "no_timeline", spans: [] });
  });
});

describe("reviewChanges: bounds and guards (security review)", () => {
  it("a never-reviewed previous version whose sidecar is a symlink out of the project: not read", async () => {
    await video(V1, null);
    const outside = path.join(tmp, "outside.timeline.json");
    await fs.writeFile(outside, JSON.stringify({ schemaVersion: 1, duration: 10, tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "r", type: "range", start: 0, end: 10, source: { name: "cam", start: 0, end: 10 } }] }] }));
    await fs.symlink(outside, P(V1).replace(/\.mp4$/, ".timeline.json"));
    await video(V2, [[0, 10], [30, 35]]);
    const cur = await open(V2);
    expect(await reviewChanges(cur.dir)).toEqual({ previous: "demo_charla_yt_v01.mp4", reason: "no_timeline", spans: [] });
  });

  it("the answer is cached until one of the two timelines changes", async () => {
    await video(V1, [[0, 10]]);
    await video(V2, [[0, 10], [30, 35]]);
    const cur = await open(V2);
    const a = await reviewChanges(cur.dir);
    expect(await reviewChanges(cur.dir)).toBe(a);
    await new Promise((r) => setTimeout(r, 20));
    await video(V1, [[0, 10], [30, 35]]); // the previous sidecar changed: compared again
    const b = await reviewChanges(cur.dir);
    expect(b).not.toBe(a);
    expect(b.spans).toEqual([]);
  });

  it("the cache notices a sidecar rewritten at the same size with its mtime put back", async () => {
    await video(V1, [[0, 10]]);
    await video(V2, [[0, 10], [30, 35]]);
    const cur = await open(V2);
    const a = await reviewChanges(cur.dir);
    expect(a.spans).toHaveLength(1);
    const side = P(V1).replace(/\.mp4$/, ".timeline.json");
    const st = await fs.stat(side);
    const same = (await fs.readFile(side, "utf8")).replace('"end":10,"source":{"name":"cam","start":0,"end":10}', '"end":15,"source":{"name":"cam","start":0,"end":15}');
    await fs.writeFile(side, same.replace('"duration":10', '"duration":15'));
    await fs.utimes(side, st.atimeMs / 1000, st.mtimeMs / 1000);
    const now = await fs.stat(side);
    expect([now.size, Math.round(now.mtimeMs)]).toEqual([st.size, Math.round(st.mtimeMs)]);
    const b = await reviewChanges(cur.dir);
    expect(b).not.toBe(a);
  });

  it("a previous review folder that is a symlink out of the project is not read", async () => {
    const elsewhere = path.join(tmp, "elsewhere");
    const outV1 = path.join(elsewhere, "demo_charla_yt_v01.mp4");
    await fs.mkdir(elsewhere, { recursive: true });
    await fs.writeFile(outV1, "video");
    await fs.writeFile(outV1.replace(/\.mp4$/, ".timeline.json"), JSON.stringify({ schemaVersion: 1, duration: 10, tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "r", type: "range", start: 0, end: 10, source: { name: "cam", start: 0, end: 10 } }] }] }));
    const outside = await S.openReview(outV1, { timeline: await resolveTimeline(outV1) });
    await video(V1, null);
    await fs.mkdir(path.join(path.dirname(P(V1)), "review"), { recursive: true });
    await fs.symlink(outside.dir, path.join(path.dirname(P(V1)), "review", "demo_charla_yt_v01"));
    await video(V2, [[0, 10], [30, 35]]);
    const cur = await open(V2);
    expect(await reviewChanges(cur.dir)).toMatchObject({ reason: "no_timeline", spans: [] });
  });

  it("timelines past the bound answer too_large without comparing", async () => {
    const many = Array.from({ length: 6000 }, (_, i) => [i * 2, i * 2 + 1] as [number, number]);
    await video(V1, many);
    await video(V2, many.slice(1));
    const cur = await open(V2);
    const t = performance.now();
    expect(await reviewChanges(cur.dir)).toMatchObject({ previous: "demo_charla_yt_v01.mp4", reason: "too_large", spans: [] });
    expect(performance.now() - t).toBeLessThan(2000);
  });
});

describe("who may ask", () => {
  it("outside the reviewer allowlist; owner and local may call it", () => {
    const p = "/api/reviews/demo_charla_yt_v02/changes";
    expect(remoteAllowed("GET", p)).toBe(false);
    expect((["local", "owner", "reviewer"] as const).map((who) => mayCall(who, "GET", p))).toEqual([true, true, false]);
  });

  it("a reviewer link is refused; the owner gets the spans", async () => {
    await video(V1, [[0, 10], [20, 30]]);
    await video(V2, [[0, 10], [20, 25]]);
    const s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: { links: [{ host: "review-mac.example.ts.net", kind: "tailscale" }], accepted: ["review-mac.example.ts.net"], listen: [] }, root });
    servers.push(s);
    const { entry } = await s.registry.register(P(V2));
    const http = await import("node:http");
    const { ownerCookieName, shareCookieName } = await import("./share.js");
    const get = (p: string, cookie: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: s.port, path: p, headers: { Host: `review-mac.example.ts.net:${s.port}`, Cookie: cookie } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c)).on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }).on("error", reject);
    });
    const url = `/api/reviews/${entry.rid}/changes`;
    const reviewer = `${shareCookieName(s.share!)}=${s.share!.key}`;
    for (const p of [url, `${url}/`, url.replace("/api", "/API")]) {
      const r = await get(p, reviewer);
      expect(r.status, p).toBe(403);
      expect(r.body).not.toMatch(/v01/);
    }
    const owner = await get(url, `${ownerCookieName(s.share!)}=${s.share!.ownerKey}`);
    expect(owner.status).toBe(200);
    expect((JSON.parse(owner.body) as RoundChangesView).spans.length).toBe(1);
  });
});
