/**
 * BL-164: "opened" is recorded by the server when the owner loads the render's own review; a client flag counts for
 * nothing, and a reviewer link or the draft's review do not count. Made-up names only (public repo).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startServer, type RunningServer } from "./index.js";
import { approveFinal, deliverFullRender } from "./finals.js";
import { readDraftsState } from "./drafts.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";
import { projectAt } from "../core/project.js";
import { resolveTimeline } from "../core/timeline.js";
import * as S from "../core/store.js";

const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };
const PROJECT = "2026-12-21_demo_charla";
const DRAFT = "entregas/reel/demo_charla_reel_v03.mp4";
const FULL = "entregas/reel/demo_charla_reel_v04.mp4";
const montage = { schemaVersion: 1, duration: 10, tracks: [] };
const sizes: Record<string, object> = { "demo_charla_reel_v03.mp4": { duration: 10, width: 540, height: 960 }, "demo_charla_reel_v04.mp4": { duration: 10, width: 1080, height: 1920 } };
const opts = { probe: async (abs: string) => (sizes[path.basename(abs)] as never) ?? null };

let tmp: string, root: string, proj: string, s: RunningServer;
const P = (rel: string) => path.join(proj, ...rel.split("/"));
const put = async (rel: string, data: string | object) => {
  await fs.mkdir(path.dirname(P(rel)), { recursive: true });
  await fs.writeFile(P(rel), typeof data === "string" ? data : JSON.stringify(data));
};
const dp = async () => (await projectAt(proj, PROJECT))!;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-drafts-http-"));
  root = path.join(tmp, "root");
  proj = path.join(root, PROJECT);
  await put("proyecto.json", { schemaVersion: 1, kind: "frameback.project", name: "Demo" });
  await put(DRAFT, Buffer.alloc(3000, 1).toString());
  await put(DRAFT.replace(".mp4", ".timeline.json"), { ...montage, quality: "draft" });
  await put(FULL, Buffer.alloc(3000, 2).toString());
  await put(FULL.replace(".mp4", ".timeline.json"), { ...montage, renderOf: path.basename(DRAFT) });
  await S.openReview(P(DRAFT), { timeline: await resolveTimeline(P(DRAFT)) });
  await approveFinal(proj, await dp(), { file: DRAFT, principal: "owner" }, opts);
  await deliverFullRender(proj, await dp(), { file: FULL }, opts);
  s = await startServer({ port: 0, serveWeb: false, root, share: "tailscale", shareNetwork: NET });
});
afterAll(async () => {
  await s.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

function req(p: string, headers: Record<string, string>, method = "GET", body?: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: s.port, path: p, method, headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    r.on("error", reject);
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}
const local = (p: string, method = "GET", body?: unknown) => req(p, { Host: `127.0.0.1:${s.port}` }, method, body);
const reviewer = (p: string) => req(p, { Host: TS_NAME, Cookie: `${shareCookieName(s.share!)}=${s.share!.key}` });
const owner = (p: string) => req(p, { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=${s.share!.ownerKey}` });
const opened = async () => !!(await readDraftsState(proj)).requests.reel?.openedSeen;

describe("the server records that the render's review was opened (BL-164)", () => {
  it("a client flag is refused; the draft's review and a reviewer link do not count; the owner's load of it does", async () => {
    const flag = await local("/api/project/final", "POST", { path: PROJECT, file: FULL, dryRun: true, opened: true });
    expect(flag.status).toBe(400);
    expect(await opened()).toBe(false);
    const { entry: draftEntry } = await s.registry.register(P(DRAFT));
    await local(`/api/reviews/${draftEntry.rid}`);
    expect(await opened()).toBe(false);
    const { entry } = await s.registry.register(P(FULL));
    await reviewer(`/api/reviews/${entry.rid}`);
    expect(await opened()).toBe(false);
    expect((await owner(`/api/reviews/${entry.rid}`)).status).toBe(200);
    expect(await opened()).toBe(true);
  });
});
