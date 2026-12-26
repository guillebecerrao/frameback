/** BL-126 — GET /api/reviews/:rid/reel-usage: current versions, statuses, the cache and who may ask. Made-up names only. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as S from "../core/store.js";
import type { ReelUsageView } from "../core/api.js";
import { resolveTimeline } from "../core/timeline.js";
import { startServer, type RunningServer } from "./index.js";
import { ProjectIndex } from "./projects.js";
import { CutsCache, reelUsage } from "./reel-usage.js";
import { Registry } from "./registry.js";
import { remoteAllowed } from "./share.js";
import { mayCall } from "./capabilities.js";

const PROJECT = "2026-12-01_demo_charla";
const YT = "entregas/yt/demo_charla_yt_v01.mp4";
const R1 = "entregas/reel-1-hook/demo_charla_reel-1-hook_v01.mp4";
const R2_OLD = "entregas/reel-2-idea/anteriores/demo_charla_reel-2-idea_v01.mp4";
const R2 = "entregas/reel-2-idea/demo_charla_reel-2-idea_v02.mp4";

let tmp: string;
let root: string;
let proj: string;
const servers: RunningServer[] = [];
const P = (rel: string) => path.join(proj, ...rel.split("/"));
const sidecarOf = (rel: string) => P(rel.replace(/\.mp4$/, ".timeline.json"));

/** A video and its sidecar; cuts are [source start, source end], played back to back. */
async function video(rel: string, cuts: [number, number][], type = "cut") {
  await fs.mkdir(path.dirname(P(rel)), { recursive: true });
  await fs.writeFile(P(rel), `video ${rel}`);
  let at = 0;
  const items = cuts.map(([s, e], i) => ({ id: `${type}:${i}`, type, start: at, end: (at += e - s), source: { name: "session", start: s, end: e } }));
  await fs.writeFile(sidecarOf(rel), JSON.stringify({ schemaVersion: 1, duration: at, tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items }] }));
}
const manifest = (finals = {}) => fs.writeFile(P("proyecto.json"), JSON.stringify({
  schemaVersion: 1, kind: "frameback.project", name: "Demo", pieces: [{ id: "yt" }, { id: "reel-1-hook", label: "The hook" }, { id: "reel-2-idea" }], finals,
}));

/** The route's logic on a fresh registry, without HTTP. */
async function setup() {
  const registry = new Registry();
  const cache = new CutsCache();
  const opts = { registry, cache, index: new ProjectIndex(root), entryOf: () => { throw new Error("unused"); } };
  const ask = async (rel: string) => reelUsage(opts, (await registry.register(P(rel))).entry);
  return { ask, cache, registry };
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-bl126-")));
  root = path.join(tmp, "root");
  proj = path.join(root, PROJECT);
  await video(YT, [[0, 100], [200, 1000]], "range");
  await video(R1, [[300, 330], [20, 30]]);
  await video(R2_OLD, [[600, 640]]);
  await video(R2, [[310, 350], [120, 130]]); // shares 310–330 with reel 1; 120–130 is not in the long video
  await manifest();
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("reelUsage", () => {
  it("each reel's current version on its stretches of the long video; one stretch used by two reels is in both", async () => {
    const { ask } = await setup();
    const { uses } = await ask(YT);
    expect(uses).toEqual([
      { piece: "reel-1-hook", label: "The hook", file: R1, version: 1, rid: null, state: null, isFinal: false, stretches: [{ start: 20, end: 30 }, { start: 200, end: 230 }] },
      { piece: "reel-2-idea", file: R2, version: 2, rid: null, state: null, isFinal: false, stretches: [{ start: 210, end: 250 }] },
    ]);
  });

  it("status: the review state of that version, and Final only from the manifest pointer", async () => {
    await S.openReview(P(R1));
    await S.openReview(P(R2));
    await manifest({ "reel-2-idea": { video: { file: "final/reel-2-idea/demo_charla_reel-2-idea_final.mp4", from: R2, at: "2026-12-02T10:00:00.000Z" } } });
    const { ask, registry } = await setup();
    const { entry } = await registry.register(P(R1));
    const { uses } = await ask(YT);
    expect(uses.map((u) => [u.piece, u.rid, u.state, u.isFinal])).toEqual([["reel-1-hook", entry.rid, "reviewing", false], ["reel-2-idea", null, "reviewing", true]]);
  });

  it("a new version of a reel replaces the old one", async () => {
    const { ask } = await setup();
    await ask(YT);
    await video("entregas/reel-1-hook/demo_charla_reel-1-hook_v02.mp4", [[700, 720]]);
    const u = (await ask(YT)).uses.find((x) => x.piece === "reel-1-hook")!;
    expect([u.version, u.stretches]).toEqual([2, [{ start: 600, end: 620 }]]);
  });

  it("a piece with only archived versions is left out, unless one of them is its final", async () => {
    await fs.rm(P(R2));
    const { ask } = await setup();
    expect((await ask(YT)).uses.map((u) => u.piece)).toEqual(["reel-1-hook"]);
    await manifest({ "reel-2-idea": { video: { file: "final/reel-2-idea/demo_charla_reel-2-idea_final.mp4", from: R2_OLD, at: "2026-12-02T10:00:00.000Z" } } });
    expect((await ask(YT)).uses.map((u) => [u.piece, u.version, u.isFinal])).toEqual([["reel-1-hook", 1, false], ["reel-2-idea", 1, true]]);
  });

  it("a reel's own timeline shows nothing, although another reel shares material with it", async () => {
    const { ask } = await setup();
    expect(await ask(R1)).toEqual({ uses: [] });
    expect(await ask(R2)).toEqual({ uses: [] });
  });

  it("nothing without source times, and an invalid or symlinked sidecar is skipped", async () => {
    const outside = path.join(tmp, "outside.timeline.json");
    await fs.rename(sidecarOf(R1), outside);
    await fs.symlink(outside, sidecarOf(R1));
    await fs.writeFile(sidecarOf(R2), "{ not json");
    const { ask } = await setup();
    expect(await ask(YT)).toEqual({ uses: [] });
    await fs.writeFile(sidecarOf(YT), JSON.stringify({ schemaVersion: 1, tracks: [] }));
    expect(await (await setup()).ask(YT)).toEqual({ uses: [] });
  });

  it("parses each timeline once until its file changes", async () => {
    const { ask, cache } = await setup();
    await ask(YT);
    expect(cache.parsed).toBe(3); // the long video's frozen timeline and the two reels
    await ask(YT);
    expect(cache.parsed).toBe(3);
    await video(R1, [[300, 330]]);
    expect((await ask(YT)).uses[0].stretches).toEqual([{ start: 200, end: 230 }]);
    expect(cache.parsed).toBe(4);
  });

  it("the fixture sidecars are valid timelines", async () => {
    expect((await resolveTimeline(P(YT)))?.warnings).toEqual([]);
  });
});

describe("who may ask", () => {
  it("the route is outside the reviewer allowlist; owner and local may call it", () => {
    const p = "/api/reviews/demo_charla_yt_v01/reel-usage";
    expect(remoteAllowed("GET", p)).toBe(false);
    expect((["local", "owner", "reviewer"] as const).map((who) => mayCall(who, "GET", p))).toEqual([true, true, false]);
  });

  it("a reviewer link of the long video is refused and learns no other piece; the owner gets them", async () => {
    const s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: { links: [{ host: "review-mac.example.ts.net", kind: "tailscale" }], accepted: ["review-mac.example.ts.net"], listen: [] }, root });
    servers.push(s);
    const { entry } = await s.registry.register(P(YT));
    const http = await import("node:http");
    const { ownerCookieName, shareCookieName } = await import("./share.js");
    const get = (p: string, cookie: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: s.port, path: p, headers: { Host: `review-mac.example.ts.net:${s.port}`, Cookie: cookie } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c)).on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }).on("error", reject);
    });
    const url = `/api/reviews/${entry.rid}/reel-usage`;
    const reviewer = `${shareCookieName(s.share!)}=${s.share!.key}`;
    expect((await get(`/api/reviews/${entry.rid}`, reviewer)).status).toBe(200); // the link does open this review
    for (const p of [url, `${url}/`, url.replace("/api", "/API"), url.replace("reel-usage", "Reel-Usage")]) {
      const r = await get(p, reviewer);
      expect(r.status, p).toBe(403);
      expect(r.body).not.toMatch(/hook|idea|reel-\d/);
    }
    const owner = await get(url, `${ownerCookieName(s.share!)}=${s.share!.ownerKey}`);
    expect(owner.status).toBe(200);
    expect((JSON.parse(owner.body) as ReelUsageView).uses.map((u) => u.piece)).toEqual(["reel-1-hook", "reel-2-idea"]);
  });
});
