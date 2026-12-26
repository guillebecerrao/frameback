/**
 * BL-119 — late sidecars over HTTP: who may see and load them (owner and local, never a reviewer link), and what the
 * review serves after loading them. Generic, made-up names only (this repository is public).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { ReloadSidecarsResult, ReviewBundle, SidecarsStatus } from "../core/api.js";
import { conversationTimeline } from "../core/__fixtures__/transcript.js";
import { deriveAutoScript, timelineWords } from "../core/script.js";
import { startServer, type RunningServer } from "./index.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";

const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };

let tmp: string;
let s: RunningServer;
beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-sidecars-http-"));
  s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET });
});
afterAll(async () => {
  await s.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

function raw(p: string, headers: Record<string, string>, method = "GET", body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: s.port, path: p, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
const local = (p: string, method = "GET", json?: unknown) =>
  raw(p, { Host: `127.0.0.1:${s.port}`, ...(json ? { "Content-Type": "application/json" } : {}) }, method, json ? JSON.stringify(json) : undefined);
const owner = (p: string, method = "GET") => raw(p, { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=${s.share!.ownerKey}` }, method);
const reviewer = (p: string, method = "GET") => raw(p, { Host: TS_NAME, Cookie: `${shareCookieName(s.share!)}=${s.share!.key}` }, method);

let n = 0;
async function lateReview() {
  const dir = path.join(tmp, `p${++n}`);
  await fs.mkdir(dir);
  const video = path.join(dir, "talk_v1.mp4");
  await fs.writeFile(video, Buffer.alloc(3000, 5));
  const { entry } = await s.registry.register(video, {});
  return { rid: entry.rid, dir, timeline: path.join(dir, "talk_v1.timeline.json") };
}

describe("late sidecars over HTTP (BL-119)", () => {
  it("a reviewer link can neither see nor load them; the owner and the local client can", async () => {
    const { rid, timeline } = await lateReview();
    await fs.writeFile(timeline, JSON.stringify(conversationTimeline({ seconds: 60 })));
    for (const [p, m] of [[`/api/reviews/${rid}/sidecars`, "GET"], [`/api/reviews/${rid}/sidecars/reload`, "POST"]] as const) {
      expect((await reviewer(p, m)).status).toBe(403);
    }
    const seen = await owner(`/api/reviews/${rid}/sidecars`);
    expect(seen.status).toBe(200);
    const st = JSON.parse(seen.body) as SidecarsStatus;
    expect(st).toMatchObject({ available: true, timeline: { state: "new", file: "talk_v1.timeline.json" } });
    expect(seen.body).not.toContain(tmp);
    // still nothing loaded: the reviewer's request did not write anything
    expect((JSON.parse((await local(`/api/reviews/${rid}`)).body) as ReviewBundle).timeline).toBeNull();
  });

  it("the owner loads a late timeline: the bundle serves its words and the status goes back to `same`", async () => {
    const { rid, timeline } = await lateReview();
    const tl = conversationTimeline({ seconds: 90 });
    await fs.writeFile(timeline, JSON.stringify(tl));
    const res = await owner(`/api/reviews/${rid}/sidecars/reload`, "POST");
    expect(res.status).toBe(200);
    const r = JSON.parse(res.body) as ReloadSidecarsResult;
    expect(r.reloaded).toEqual({ timeline: true, script: false });
    for (const w of r.warnings) expect(w).not.toContain(tmp); // remote: paths redacted
    const b = JSON.parse((await owner(`/api/reviews/${rid}`)).body) as ReviewBundle;
    expect(timelineWords(b.timeline).length).toBe(timelineWords(tl).length);
    expect(JSON.parse((await local(`/api/reviews/${rid}/sidecars`)).body)).toMatchObject({ available: false, timeline: { state: "same" } });
    // nothing more to load: a second POST writes nothing
    expect(JSON.parse((await local(`/api/reviews/${rid}/sidecars/reload`, "POST")).body).reloaded).toEqual({ timeline: false, script: false });
  });

  it("the loaded transcript can be commented on (§8.6 validation uses the re-frozen timeline)", async () => {
    const { rid, timeline } = await lateReview();
    const tl = conversationTimeline({ seconds: 60 });
    await fs.writeFile(timeline, JSON.stringify(tl));
    const words = timelineWords(tl);
    const anchor = {
      time: { start: words[5].start, end: words[7].end },
      target: { kind: "transcript", id: deriveAutoScript(tl)!.sections[0].id, quote: words.slice(5, 8).map((w) => w.label).join(" "), scriptVersion: null },
    };
    const body = JSON.stringify({ comment: { anchor, body: "slower here", category: "other" } });
    const post = () => raw(`/api/reviews/${rid}/comments`, { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=${s.share!.ownerKey}`, "Content-Type": "application/json" }, "POST", body);
    const early = await post();
    expect(early.status).toBe(400); // no timeline yet: the section does not exist
    expect(early.body).toContain("invalid_target");
    await local(`/api/reviews/${rid}/sidecars/reload`, "POST");
    const ok = await post();
    expect(ok.status, ok.body).toBe(201);
  });

  it("BL-161: a review frozen before the lanes were kept shows them on opening, without Load it", async () => {
    const dir = path.join(tmp, `p${++n}`);
    await fs.mkdir(dir);
    const video = path.join(dir, "talk_v1.mp4");
    await fs.writeFile(video, Buffer.alloc(3000, 5));
    const sidecar = { ...conversationTimeline({ seconds: 60 }), multicam: { speakers: [{ id: "host", label: "Host", video: [{ file: "raw/host.mp4", at: 0 }] }] } };
    await fs.writeFile(path.join(dir, "talk_v1.timeline.json"), JSON.stringify(sidecar));
    const { entry } = await s.registry.register(video, {});
    // what an older freezer left: no level, no multicam in the frozen copy
    const reviewFile = path.join(entry.reviewDir, "review.json");
    const review = JSON.parse(await fs.readFile(reviewFile, "utf8"));
    delete review.timeline.level;
    await fs.writeFile(reviewFile, JSON.stringify(review));
    const frozenFile = path.join(entry.reviewDir, "timeline.json");
    const frozen = JSON.parse(await fs.readFile(frozenFile, "utf8"));
    delete frozen.multicam;
    await fs.writeFile(frozenFile, JSON.stringify(frozen));

    const b = JSON.parse((await owner(`/api/reviews/${entry.rid}`)).body) as ReviewBundle;
    expect(b.timeline?.multicam?.speakers[0].id).toBe("host");
    expect(JSON.parse((await owner(`/api/reviews/${entry.rid}/sidecars`)).body)).toMatchObject({ available: false, timeline: { state: "same" } });
  });
});
