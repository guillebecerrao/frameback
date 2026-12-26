/**
 * BL-163 — "do not mute" over HTTP: the owner and the local client ask it as a structured request; a reviewer link
 * cannot; it must name a speaker of the video and a range inside it. The agent reads it in list/show (CLI) and MCP.
 * Generic, made-up names only (this repository is public).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Comment, ReviewBundle } from "../core/api.js";
import { startServer, type RunningServer } from "./index.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";
import { formatCommentRow } from "../cli/format.js";

const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };

let tmp: string;
let s: RunningServer;
let rid: string;
let reviewDir: string;
beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-unmute-"));
  s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET });
  const video = path.join(tmp, "talk_v1.mp4");
  await fs.writeFile(video, Buffer.alloc(3000, 5));
  await fs.writeFile(path.join(tmp, "talk_v1.timeline.json"), JSON.stringify({
    schemaVersion: 1, duration: 60, tracks: [],
    multicam: { speakers: [{ id: "host", label: "Host", video: [{ file: "raw/host.mp4", at: 0 }] }, { id: "guest", label: "Guest", video: [{ file: "raw/guest.mp4", at: 0 }] }] },
    muted: [{ speaker: "guest", start: 10, end: 12.5 }],
  }));
  const { entry } = await s.registry.register(video, { videoInfo: { duration: 60 } });
  rid = entry.rid;
  reviewDir = entry.reviewDir;
});
afterAll(async () => {
  await s.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

function raw(p: string, headers: Record<string, string>, method = "GET", body?: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: s.port, path: p, method, headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}
const local = (p: string, method = "GET", body?: unknown) => raw(p, { Host: `127.0.0.1:${s.port}` }, method, body);
const owner = (p: string, method = "GET", body?: unknown) => raw(p, { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=${s.share!.ownerKey}` }, method, body);
const reviewer = (p: string, method = "GET", body?: unknown) => raw(p, { Host: TS_NAME, Cookie: `${shareCookieName(s.share!)}=${s.share!.key}` }, method, body);

const ask = (request: Record<string, unknown>, anchor: Record<string, unknown> = { time: { start: 10, end: 12.5 } }) =>
  ({ comment: { anchor, category: "audio", action: "keep", priority: "must", body: "Do not mute Guest here.", request } });

describe("unmute requests (BL-163)", () => {
  it("the bundle carries the muted ranges for the lanes", async () => {
    const b = JSON.parse((await local(`/api/reviews/${rid}`)).body) as ReviewBundle;
    expect(b.timeline?.muted).toEqual([{ speaker: "guest", start: 10, end: 12.5 }]);
  });

  it("the owner asks for a range and for the whole piece; the agent reads them", async () => {
    const r = await owner(`/api/reviews/${rid}/comments`, "POST", ask({ kind: "unmute", scope: "range", speaker: "guest", start: 10, end: 12.5 }));
    expect(r.status, r.body).toBe(201);
    const c = JSON.parse(r.body) as Comment;
    expect(c.request).toEqual({ kind: "unmute", scope: "range", speaker: "guest", start: 10, end: 12.5 });
    expect(formatCommentRow(c, reviewDir)).toContain("request(unmute guest 00:10.00–00:12.50)");
    const piece = await local(`/api/reviews/${rid}/comments`, "POST", ask({ kind: "unmute", scope: "piece", speaker: "guest" }, { scope: "video" }));
    expect(piece.status, piece.body).toBe(201);
  });

  it("a reviewer link cannot ask it", async () => {
    expect((await reviewer(`/api/reviews/${rid}/comments`, "POST", ask({ kind: "unmute", scope: "piece", speaker: "guest" }, { scope: "video" }))).status).toBe(403);
  });

  it("refuses an unknown speaker, a range past the end and a malformed request", async () => {
    for (const request of [
      { kind: "unmute", scope: "piece", speaker: "cohost" },
      { kind: "unmute", scope: "range", speaker: "guest", start: 50, end: 75 },
      { kind: "unmute", scope: "range", speaker: "guest", start: 12 },
      { kind: "unmute", scope: "piece", speaker: "guest", start: 1, end: 2 },
    ]) {
      const r = await local(`/api/reviews/${rid}/comments`, "POST", ask(request));
      expect(r.status, JSON.stringify(request)).toBe(400);
    }
  });

  it("a reviewer link cannot change, clear, resolve or delete the owner's request", async () => {
    const r = await owner(`/api/reviews/${rid}/comments`, "POST", ask({ kind: "unmute", scope: "range", speaker: "guest", start: 10, end: 12 }));
    const id = (JSON.parse(r.body) as Comment).id;
    const at = `/api/reviews/${rid}/comments/${id}`;
    expect((await reviewer(at, "PATCH", { request: null })).status).toBe(403);
    expect((await reviewer(at, "PATCH", { body: "mute it after all" })).status).toBe(403);
    expect((await reviewer(`${at}/status`, "POST", { status: "resolved_by_human" })).status).toBe(403);
    expect((await reviewer(at, "DELETE")).status).toBe(403);
    const after = JSON.parse((await local(at)).body) as Comment;
    expect(after.request).toEqual({ kind: "unmute", scope: "range", speaker: "guest", start: 10, end: 12 });
    expect(after.body).toBe("Do not mute Guest here.");
  });

  it("a change by the owner is checked like a new request", async () => {
    const r = await owner(`/api/reviews/${rid}/comments`, "POST", ask({ kind: "unmute", scope: "range", speaker: "guest", start: 10, end: 12 }));
    const at = `/api/reviews/${rid}/comments/${(JSON.parse(r.body) as Comment).id}`;
    expect((await owner(at, "PATCH", { request: { kind: "unmute", scope: "range", speaker: "cohost", start: 10, end: 12 } })).status).toBe(400);
    expect((await owner(at, "PATCH", { request: { kind: "unmute", scope: "range", speaker: "guest", start: 10, end: 99999 } })).status).toBe(400);
    expect((await owner(at, "PATCH", { request: { kind: "unmute", scope: "range", speaker: "guest", start: 11, end: 12 } })).status).toBe(200);
  });
});

describe("unmute without a known duration (BL-163)", () => {
  it("refuses an absurd end", async () => {
    const dir = path.join(tmp, "nodur");
    await fs.mkdir(dir);
    const video = path.join(dir, "clip_v1.mp4");
    await fs.writeFile(video, Buffer.alloc(3000, 6));
    await fs.writeFile(path.join(dir, "clip_v1.timeline.json"), JSON.stringify({ schemaVersion: 1, tracks: [], muted: [{ speaker: "guest", start: 1, end: 2 }] }));
    const { entry } = await s.registry.register(video);
    const r = await local(`/api/reviews/${entry.rid}/comments`, "POST", ask({ kind: "unmute", scope: "range", speaker: "guest", start: 1, end: 1e308 }, { time: { start: 1 } }));
    expect(r.status, r.body).toBe(400);
  });
});
