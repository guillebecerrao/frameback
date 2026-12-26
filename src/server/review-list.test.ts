/**
 * BL-123 / BL-122 — the Review list's facts in the project detail: the owner's first open (`seenAt`, owner and local
 * only), comment tallies from the existing states, "is the final" from the pointer on every row (not the review state),
 * who attends a review and a Process review nobody took. Made-up names only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { Registry } from "./registry.js";
import { startServer, type RunningServer } from "./index.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";
import { OWNER_STATE_FILE, markSeen, readSeenAt } from "./seen.js";
import * as S from "../core/store.js";
import { writeCursorFile } from "../core/presence.js";
import type { NewComment } from "../core/schema.js";
import type { ProjectDetail, ReviewableVideo } from "../core/api.js";

const PROJECT = "2026-12-01_demo_charla";
const REEL1 = "entregas/reel/anteriores/demo_charla_reel_v01.mp4";
const REEL2 = "entregas/reel/demo_charla_reel_v02.mp4";
const YT = "entregas/yt/demo_charla_yt_v01.mp4";
const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };

let tmp: string;
let root: string;
let proj: string;
const closers: (() => Promise<void> | void)[] = [];
const P = (rel: string) => path.join(proj, ...rel.split("/"));
const nc = (body: string, start = 1): NewComment => ({ anchor: { time: { start, end: null } }, category: "cut", body });

function call(port: number, method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const t = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode ?? 0, json: (() => { try { return JSON.parse(t); } catch { return null; } })() });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

async function local(): Promise<number> {
  const server = http.createServer(createApp({ registry: new Registry(), root }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }));
  return (server.address() as AddressInfo).port;
}

const detail = async (port: number) => (await call(port, "GET", `/api/project?path=${PROJECT}`)).json as ProjectDetail;
const row = (d: ProjectDetail, file: string) => d.reviewables.find((r) => r.file === file) as ReviewableVideo;

let reel1Dir: string;
let reel2Dir: string;
let ytDir: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-bl123-"));
  root = path.join(tmp, "root");
  proj = path.join(root, PROJECT);
  for (const d of ["entregas/reel/anteriores", "entregas/yt"]) await fs.mkdir(P(d), { recursive: true });
  await fs.writeFile(P("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo", pieces: [{ id: "yt" }, { id: "reel" }] }, null, 2));
  for (const f of [REEL1, REEL2, YT]) await fs.writeFile(P(f), `video ${f}`);
  reel1Dir = (await S.openReview(P(REEL1))).dir;
  reel2Dir = (await S.openReview(P(REEL2))).dir;
  ytDir = (await S.openReview(P(YT))).dir;

  // reel v01 (archived): one comment the agent applied, then the agent delivered v02
  const applied = await S.createComment(reel1Dir, nc("tighten the hook"));
  await S.updateCommentAgent(reel1Dir, applied.id, { status: "applied", appliedIn: "demo_charla_reel_v02" });
  await S.submitReview(reel1Dir);
  await S.setReviewState(reel1Dir, "delivered", { nextVideo: P(REEL2) });
  await S.carryComments(reel1Dir, reel2Dir); // → one comment to verify on v02

  // reel v02: a question from the agent, a new comment not yet sent, a verified one
  const asked = await S.createComment(reel2Dir, nc("music too loud", 2));
  await S.addThreadMessage(reel2Dir, asked.id, "agent", "Lower by 3 dB or 6 dB?", { asks: true });
  await S.createComment(reel2Dir, nc("cut the pause", 3));
  const done = await S.createComment(reel2Dir, nc("fix the title", 4));
  await S.updateCommentAgent(reel2Dir, done.id, { status: "applied" });
  await S.setHumanStatus(reel2Dir, done.id, "verified");

  // yt v01: sent with Process review, no agent event since
  await S.createComment(ytDir, nc("color is off"));
  await S.submitReview(ytDir);
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("BL-123 · tallies from the existing comment states", () => {
  it("counts total, resolved, to verify, to answer and to process", async () => {
    const d = await detail(await local());
    expect(row(d, REEL2).review!.counts).toEqual({ total: 4, open: 3, resolved: 1, toVerify: 1, toAnswer: 1, toProcess: 1, needsSince: expect.any(String) });
    // a submitted review has nothing left to press Process for
    expect(row(d, YT).review!.counts).toMatchObject({ total: 1, open: 1, toProcess: 0 });
  });
});

describe("BL-123 · the owner's first open (seenAt)", () => {
  it("never opened → null; POST seen records the first open once, without an event, and the detail reports it", async () => {
    const port = await local();
    expect(row(await detail(port), REEL2).review!.seenAt).toBeNull();
    const eventsBefore = await fs.readFile(path.join(reel2Dir, "events.ndjson"), "utf8");
    const rid = (await call(port, "POST", "/api/project/open-review", { path: PROJECT, file: REEL2 })).json.rid as string;
    const first = await call(port, "POST", `/api/reviews/${encodeURIComponent(rid)}/seen`);
    expect(first.status).toBe(200);
    expect(first.json.first).toBe(true);
    const again = await call(port, "POST", `/api/reviews/${encodeURIComponent(rid)}/seen`);
    expect(again.json).toEqual({ seenAt: first.json.seenAt, first: false });
    expect(await fs.readFile(path.join(reel2Dir, "events.ndjson"), "utf8")).toBe(eventsBefore);
    expect(row(await detail(port), REEL2).review!.seenAt).toBe(first.json.seenAt);
    // nothing written outside the review dir (final/ untouched, no project state)
    await expect(fs.access(P("final"))).rejects.toThrow();
  });

  it("firstHumanAt reports the first human event (a version someone already worked on)", async () => {
    const d = await detail(await local());
    expect(row(d, REEL2).review!.firstHumanAt).toEqual(expect.any(String));
  });

  it("markSeen ignores a symlinked or oversized owner file and never follows it", async () => {
    const outside = path.join(tmp, "outside.json");
    await fs.writeFile(outside, JSON.stringify({ seenAt: "2026-01-01T00:00:00.000Z" }));
    await fs.symlink(outside, path.join(ytDir, OWNER_STATE_FILE));
    expect(await readSeenAt(ytDir)).toBeNull();
    const r = await markSeen(ytDir, new Date("2026-12-01T10:00:00.000Z"));
    expect(r).toEqual({ seenAt: "2026-12-01T10:00:00.000Z", first: true });
    expect((await fs.lstat(path.join(ytDir, OWNER_STATE_FILE))).isSymbolicLink()).toBe(false);
    expect(JSON.parse(await fs.readFile(outside, "utf8")).seenAt).toBe("2026-01-01T00:00:00.000Z");
  });

  describe("share mode: owner yes, reviewer never", () => {
    let s: RunningServer;
    let rid: string;
    beforeEach(async () => {
      s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET, root });
      closers.push(() => s.close());
      rid = (await call(s.port, "POST", "/api/project/open-review", { path: PROJECT, file: YT })).json.rid;
    });
    const remote = (cookie: string) => ({ Host: TS_NAME, Cookie: cookie });

    it("a reviewer link gets 403 and nothing is written", async () => {
      const r = await call(s.port, "POST", `/api/reviews/${encodeURIComponent(rid)}/seen`, undefined, remote(`${shareCookieName(s.share!)}=${s.share!.key}`));
      expect(r.status).toBe(403);
      expect(await readSeenAt(ytDir)).toBeNull();
    });

    it("the owner (paired device / owner link) records it", async () => {
      const r = await call(s.port, "POST", `/api/reviews/${encodeURIComponent(rid)}/seen`, undefined, remote(`${ownerCookieName(s.share!)}=${s.share!.ownerKey}`));
      expect(r.status).toBe(200);
      expect(await readSeenAt(ytDir)).toBe(r.json.seenAt);
    });
  });
});

describe("BL-123 · final from the pointer, never from the review state", () => {
  it("an approved version reads isFinal on the row while its review stays `reviewing`", async () => {
    const port = await local();
    expect((await call(port, "POST", "/api/project/final", { path: PROJECT, file: REEL2, acknowledgeOpen: true })).status).toBe(200);
    const d = await detail(port);
    const r = row(d, REEL2);
    expect(r.review!.state).toBe("reviewing");
    expect(r.isFinal).toBe(true);
    expect(r.review!.isFinal).toBe(true);
    expect(row(d, REEL1).isFinal ?? false).toBe(false);
  });

  it("a version without a review approved as final is marked too", async () => {
    const v3 = "entregas/reel/demo_charla_reel_v03.mp4";
    await fs.writeFile(P(v3), "video v03");
    const port = await local();
    expect((await call(port, "POST", "/api/project/final", { path: PROJECT, file: v3 })).status).toBe(200);
    const r = row(await detail(port), v3);
    expect(r.review).toBeNull();
    expect(r.isFinal).toBe(true);
  });
});

describe("BL-122 · who attends a review, and a Process review nobody took", () => {
  it("a submitted review without agent events reports notTakenSince; a live listener is named", async () => {
    await writeCursorFile(ytDir, "agent-yt", { seq: 0, kind: "watch", heartbeatAt: new Date().toISOString(), ttlMs: 20_000, startedAt: new Date().toISOString() });
    const d = await detail(await local());
    const yt = row(d, YT).review!.agent!;
    expect(yt.presence).toBe("listening");
    expect(yt.listeners).toEqual(["agent-yt"]);
    const submit = (await S.readEvents(ytDir)).find((e) => e.type === "review.submitted")!;
    expect(yt.notTakenSince).toBe(submit.at);
    expect(row(d, REEL2).review!.agent).toMatchObject({ presence: "none", listeners: [], notTakenSince: null });
  });

  it("an agent event after the submit means it was taken", async () => {
    await S.setReviewState(ytDir, "processing");
    const d = await detail(await local());
    expect(row(d, YT).review!.agent!.notTakenSince).toBeNull();
  });
});
