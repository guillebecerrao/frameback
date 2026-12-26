/** A `--share` reviewer never learns that a live version exists. Made-up names only (this repository is public). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setReviewState } from "../core/index.js";
import { mayCall } from "./capabilities.js";
import { startServer, type RunningServer } from "./index.js";
import { eventForReviewer, reviewForReviewer } from "./reviewer-view.js";
import { ownerCookieName, remoteAllowed } from "./share.js";

const TS_NAME = "review-mac.example.ts.net";
let tmp: string;
let s: RunningServer;
let reviewDir: string;
let reviewer: string;
let owner: string;
const RID = "talk_v1";

/** A request as another computer sends it. An event stream is read for a moment and cut. */
function remote(p: string, cookie?: string, method = "GET", json?: unknown): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const headers = { Host: TS_NAME, ...(cookie ? { Cookie: cookie } : {}), ...(method !== "GET" ? { Origin: `http://${TS_NAME}`, "Content-Type": "application/json" } : {}) };
    const req = http.request({ host: "127.0.0.1", port: s.port, path: p, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      const done = () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() });
      res.on("data", (c) => chunks.push(c));
      res.on("end", done);
      if (String(res.headers["content-type"]).startsWith("text/event-stream")) setTimeout(() => { done(); req.destroy(); }, 700);
    });
    req.on("error", reject);
    req.end(json === undefined ? undefined : JSON.stringify(json));
  });
}

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-reviewer-view-"));
  await fs.writeFile(path.join(tmp, "talk_v1.mp4"), Buffer.alloc(3000, 5));
  await fs.mkdir(path.join(tmp, "talk_v2.round"));
  s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] } });
  const post = await fetch(`${s.url}/api/reviews`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ video: path.join(tmp, "talk_v1.mp4") }) });
  expect(post.status).toBe(200);
  reviewDir = ((await post.json()) as { reviewDir: string }).reviewDir;
  reviewer = String((await remote(`/?key=${s.share!.key}`)).headers["set-cookie"]![0]).split(";")[0];
  owner = `${ownerCookieName(s.share!)}=${s.share!.ownerKey}`;
  // the agent delivers the next version as a live folder
  await setReviewState(reviewDir, "delivered", { nextVideo: path.join(tmp, "talk_v2.round"), force: true });
});
afterAll(async () => {
  await s?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("a live version, to a reviewer", () => {
  it("is not in the review bundle", async () => {
    const theirs = await remote(`/api/reviews/${RID}`, reviewer);
    expect(theirs.status).toBe(200);
    expect(theirs.body).not.toContain(".round");
    expect(JSON.parse(theirs.body)).toMatchObject({ review: { state: "delivered", nextVideo: null }, next: null });
    expect((await remote(`/api/reviews/${RID}`, owner)).body).toContain("talk_v2.round");
    expect((await remote(`/api/reviews/${RID}`)).status).toBe(401);
  });

  it("is not in the events, replayed or followed", async () => {
    const theirs = await remote(`/api/reviews/${RID}/events?since=0`, reviewer);
    expect(theirs.body).toContain("review.state");
    expect(theirs.body).not.toContain(".round");
    expect((await remote(`/api/reviews/${RID}/events?since=0`, owner)).body).toContain("talk_v2.round");
    expect((await remote(`/api/reviews/${RID}/events`)).status).toBe(401);
  });

  it("is not in the review that reopen and submit answer, nor followed by next", async () => {
    const next = await remote(`/media/${RID}/next`, reviewer);
    expect(next.status).toBe(404);
    expect(next.body).not.toContain(".round");
    // a live folder is not a next video file, so the delivered review can still be reopened
    const reopen = await remote(`/api/reviews/${RID}/reopen`, reviewer, "POST", {});
    expect(reopen.status, reopen.body).toBe(200);
    expect(JSON.parse(reopen.body)).toMatchObject({ state: "reviewing", nextVideo: null });
    const submit = await remote(`/api/reviews/${RID}/submit`, reviewer, "POST", {});
    expect(submit.status, submit.body).toBe(200);
    expect(JSON.parse(submit.body)).toMatchObject({ state: "submitted", nextVideo: null });
    expect((await remote(`/api/reviews/${RID}/reopen`, undefined, "POST", {})).status).toBe(401);
    const theirs = await remote(`/api/reviews/${RID}/reopen`, owner, "POST", {});
    expect(theirs.body).toContain("talk_v2.round");
  });

  it("keeps the live trial page and routes from them", () => {
    for (const p of ["/live", "/live/", "/LIVE", "/live/app.js", "/api/live", "/api/live/changes", `/media/live/${"a".repeat(24)}/${"b".repeat(16)}/index.m3u8`, `/api/reviews/x/tracks/a/waveform`, `/api/reviews/x/changes`]) {
      expect(mayCall("reviewer", "GET", p), p).toBe(false);
    }
    for (const p of ["/live", "/live/app.js"]) expect(mayCall("owner", "GET", p), p).toBe(true);
    for (const p of ["/api/reviews/x/options", "/api/reviews/x/volumes", "/api/live/review"]) {
      expect(mayCall("reviewer", "POST", p), p).toBe(false);
      expect(mayCall("owner", "POST", p), p).toBe(true);
    }
    expect(remoteAllowed("GET", "/lively")).toBe(true);
  });

  it("scrubs only live folders, and never what a person wrote", () => {
    expect(reviewForReviewer({ nextVideo: "../../x_v05.mp4" })).toEqual({ nextVideo: "../../x_v05.mp4" });
    expect(reviewForReviewer({ nextVideo: "../../x_v04.round" })).toEqual({ nextVideo: null });
    const ev = { seq: 1, at: "2026-12-01T00:00:00Z", type: "review.link_repaired" as const, review: "x", actor: "agent" as const, data: { from: "a_v02.round", to: "b_v03.round", body: "see the .round" } };
    expect(eventForReviewer(ev).data).toEqual({ from: null, to: null, body: "see the .round" });
    expect(eventForReviewer({ ...ev, type: "review.final_requested", data: { options: { a: true } } }).data).toEqual({});
  });
});
