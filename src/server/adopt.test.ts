/**
 * BL-053 — adopt over HTTP: plan for local and owner; apply / undo for the trusted local client only (owner and
 * reviewer → 403); plan_stale → 409; this server's open reviews follow their moved videos. Synthetic fixture only.
 */
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildHelloWorldLike } from "../core/__fixtures__/adopt-legacy.js";
import { startServer, type RunningServer } from "./index.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";

const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };
const PROJECT = "HelloWorld-Frameback";

let tmp: string;
let root: string;
let s: RunningServer;

function raw(p: string, headers: Record<string, string>, json?: unknown, method = "POST"): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: s.port, path: p, method, headers: { ...headers, ...(json !== undefined ? { "Content-Type": "application/json" } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    if (json !== undefined) req.write(JSON.stringify(json));
    req.end();
  });
}
const local = (p: string, json?: unknown, method = "POST") => raw(p, { Host: `127.0.0.1:${s.port}` }, json, method);
const owner = (p: string, json?: unknown) => raw(p, { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=${s.share!.ownerKey}` }, json);
const reviewer = (p: string, json?: unknown) => raw(p, { Host: TS_NAME, Cookie: `${shareCookieName(s.share!)}=${s.share!.key}` }, json);

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-adopt-http-"));
  root = path.join(tmp, "root");
  await buildHelloWorldLike(root);
  s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET, root });
});
afterAll(async () => {
  await s?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("adopt over HTTP", () => {
  it("plan: local and owner get it (project-relative, nothing absolute); reviewer 403", async () => {
    const a = await local("/api/project/adopt/plan", { path: PROJECT });
    expect(a.status).toBe(200);
    const plan = JSON.parse(a.body);
    expect(plan.path).toBe(PROJECT);
    expect(plan.status).toBe("ready");
    expect(a.body).not.toContain(tmp);
    expect((await owner("/api/project/adopt/plan", { path: PROJECT })).status).toBe(200);
    expect((await reviewer("/api/project/adopt/plan", { path: PROJECT })).status).toBe(403);
  });

  it("apply and undo: owner and reviewer → 403 and nothing moves", async () => {
    const plan = JSON.parse((await local("/api/project/adopt/plan", { path: PROJECT })).body);
    for (const who of [owner, reviewer]) {
      expect((await who("/api/project/adopt/apply", { path: PROJECT, planHash: plan.planHash })).status).toBe(403);
      expect((await who("/api/project/adopt/undo", { path: PROJECT, log: "20261122T000000000Z-abcdef" })).status).toBe(403);
    }
    await fs.access(path.join(root, PROJECT, "edit/yt_hello-world_v3.mp4"));
    await expect(fs.access(path.join(root, PROJECT, ".frameback"))).rejects.toThrow();
  });

  it("apply: stale hash → 409 plan_stale; bad body → 400; outside the root → rejected", async () => {
    const stale = await local("/api/project/adopt/apply", { path: PROJECT, planHash: "0".repeat(64) });
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.body).code).toBe("plan_stale");
    expect((await local("/api/project/adopt/apply", { path: PROJECT, planHash: "zz" })).status).toBe(400);
    expect((await local("/api/project/adopt/apply", { path: "../x", planHash: "0".repeat(64) })).status).toBe(400);
  });

  it("local apply → the open review follows its video; local undo → back", async () => {
    // register a legacy video in this server (like `frameback open edit/yt_hello-world_v3.mp4` did)
    const reg = await local("/api/reviews", { video: path.join(root, PROJECT, "edit/yt_hello-world_v3.mp4") });
    expect(reg.status).toBe(200);
    const rid = JSON.parse(reg.body).rid as string;
    // the fixture's reviews were just written: the server refuses (busy) by its default quiet window
    const plan = JSON.parse((await local("/api/project/adopt/plan", { path: PROJECT })).body);
    const busy = await local("/api/project/adopt/apply", { path: PROJECT, planHash: plan.planHash });
    expect(busy.status).toBe(409);
    expect(JSON.parse(busy.body).code).toBe("busy");
    // age the reviews past the quiet window (as if nobody touched them for a while)
    const old = new Date(Date.now() - 10 * 60_000);
    const age = async (d: string) => {
      for (const n of await fs.readdir(d)) {
        const p = path.join(d, n);
        if ((await fs.lstat(p)).isDirectory()) await age(p);
        await fs.utimes(p, old, old);
      }
    };
    await age(path.join(root, PROJECT, "edit/review"));
    const plan2 = JSON.parse((await local("/api/project/adopt/plan", { path: PROJECT })).body);
    const applied = await local("/api/project/adopt/apply", { path: PROJECT, planHash: plan2.planHash });
    expect(applied.status).toBe(200);
    const r = JSON.parse(applied.body);
    expect(r.state).toBe("complete");
    expect(r.log).toMatch(/^\.frameback\/adopt\//);
    expect(applied.body).not.toContain(tmp);
    const bundle = await local(`/api/reviews/${rid}`, undefined, "GET");
    expect(bundle.status).toBe(200);
    expect((await local(`/media/${rid}/video`, undefined, "GET")).status).toBe(200);
    // the project is now template v1
    const d = JSON.parse((await local(`/api/project?path=${encodeURIComponent(PROJECT)}`, undefined, "GET")).body);
    expect(d.project.template).toBe("v1");

    const undone = await local("/api/project/adopt/undo", { path: PROJECT, log: r.log });
    expect(undone.status).toBe(200);
    expect(JSON.parse(undone.body).state).toBe("undone");
    await fs.access(path.join(root, PROJECT, "edit/yt_hello-world_v3.mp4"));
    expect((await local(`/media/${rid}/video`, undefined, "GET")).status).toBe(200);
    expect((await local("/api/project/adopt/undo", { path: PROJECT, log: "../../etc/passwd" })).status).toBe(400);
  });
});
