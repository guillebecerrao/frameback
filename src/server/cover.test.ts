/**
 * BL-105 — the accepted cover / thumb is a pending change of the piece's video (PROTOCOL §10.10): one general comment with
 * `request: {kind: "cover"}` on the current video review. Owner / local only; never generates anything by itself.
 * Generic, made-up names only (public repo).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { startServer, type RunningServer } from "./index.js";
import { ownerCookieName, type ShareNetwork } from "./share.js";
import { ASSET_PROJECT } from "../core/__fixtures__/assets/index.js";
import { Comment, findBinary, formatRequest, isQuarterTurn, validateCommentRequest } from "../core/index.js";
import { coverArtifactForSize, readPendingCovers } from "./cover-state.js";
import { readEvents } from "../core/store.js";
import { formatEventText } from "../cli/format.js";

const ffmpeg = await findBinary("ffmpeg");
/** a real video of the given size (the cover to use depends on its aspect ratio) */
function makeVideo(file: string, w: number, h: number): void {
  execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=${w}x${h}:rate=25:duration=1`, "-pix_fmt", "yuv420p", "-c:v", "libx264", file]);
}

const PROJECT = "2026-11-22_ia_charla";
const PIECE = "reel-1-hook";
const D = `entregas/${PIECE}`;
const STEM_B = `ia_charla_${PIECE}_cover-9x16_b_v02`;
const STEM_A = `ia_charla_${PIECE}_cover-9x16_a_v02`;
const VIDEO = `${D}/ia_charla_${PIECE}_v02.mp4`;
const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };

interface Raw { status: number; body: string; json: any } // eslint-disable-line @typescript-eslint/no-explicit-any
function raw(port: number, p: string, headers: Record<string, string>, method = "GET", body?: unknown): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers: { ...headers, ...(data ? { "Content-Type": "application/json" } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let json: unknown = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode ?? 0, body: text, json });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

let tmp: string;
let root: string;
let proj: string;
let s: RunningServer;
const P = (rel: string) => path.join(proj, ...rel.split("/"));
const owner = (p: string, method = "GET", body?: unknown) => raw(s.port, p, { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=${s.share!.ownerKey}` }, method, body);
const local = (p: string, method = "GET", body?: unknown) => raw(s.port, p, { Host: `127.0.0.1:${s.port}` }, method, body);
/** a reviewer link issued for one review, like `frameback open --share` */
async function reviewerFor(rid: string): Promise<(p: string, method?: string, body?: unknown) => Promise<Raw>> {
  const link = await local(`/api/share?rid=${encodeURIComponent(rid)}`);
  const key = new URL(link.json.links[0].url).searchParams.get("key")!;
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: s.port, path: `/?r=${encodeURIComponent(rid)}&key=${encodeURIComponent(key)}`, headers: { Host: TS_NAME } }, (m) => (m.resume(), resolve(m)));
    r.on("error", reject);
    r.end();
  });
  const ck = String(res.headers["set-cookie"]![0]).split(";")[0];
  return (p, method = "GET", body) => raw(s.port, p, { Host: TS_NAME, Cookie: ck }, method, body);
}

const coverPost = (basedOn: string | null, piece = PIECE) => ({ path: PROJECT, piece, basedOn });
async function videoRid(): Promise<string> {
  const r = await owner("/api/project/open-review", "POST", { path: PROJECT, file: VIDEO });
  expect(r.status, r.body).toBe(200);
  return r.json.rid;
}
const commentsOf = async (rid: string): Promise<Comment[]> => (await owner(`/api/reviews/${rid}/comments`)).json;
const pkg = async () => (await owner(`/api/project/package?path=${PROJECT}&piece=${PIECE}`)).json.pieces[0];

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-cover-"));
});
afterAll(async () => {
  await s?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});
beforeEach(async () => {
  await s?.close();
  root = path.join(tmp, `root-${Math.random().toString(36).slice(2)}`);
  proj = path.join(root, PROJECT);
  await fs.cp(ASSET_PROJECT, proj, { recursive: true });
  if (ffmpeg) makeVideo(P(VIDEO), 180, 320); // 9:16
  s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET, root });
});

describe("contract (core)", () => {
  it("validateCommentRequest: a cover request belongs to the video review only, to cover-9x16 / thumb-16x9, with a full stem or null", () => {
    const video = { subject: undefined };
    const ok = (r: object) => validateCommentRequest(video, r as never);
    expect(ok({ kind: "cover", artifact: "cover-9x16", basedOn: STEM_B })).toBeNull();
    expect(ok({ kind: "cover", artifact: "thumb-16x9", basedOn: null })).toBeNull();
    expect(ok({ kind: "cover", basedOn: STEM_B })).toBeNull();
    expect(ok({ kind: "cover", basedOn: null })?.code).toBe("invalid_request");
    expect(ok({ kind: "cover", artifact: "cover-4x5", basedOn: null })).toBeNull(); // a 4:5 video takes the 4:5 cover
    expect(ok({ kind: "cover", artifact: "post", basedOn: null })?.code).toBe("invalid_request");
    expect(ok({ kind: "cover", artifact: "cover-9x16", basedOn: "b" })?.code).toBe("invalid_request");
    expect(validateCommentRequest({ subject: { kind: "post" } } as never, { kind: "cover", artifact: "cover-9x16", basedOn: STEM_B })?.code).toBe("invalid_request");
    expect(formatRequest({ kind: "cover", artifact: "cover-9x16", basedOn: STEM_B })).toContain(`use ${STEM_B}`);
    expect(formatRequest({ kind: "cover", artifact: "cover-9x16", basedOn: null })).toContain("no cover");
  });
});

describe("POST /api/project/cover (owner, local)", () => {
  it("records ONE general comment on the current video review; same again = unchanged; another cover = updated in place", async () => {
    const before = await fs.readdir(P(D));
    const r1 = await owner("/api/project/cover", "POST", coverPost(STEM_B));
    expect(r1.status, r1.body).toBe(200);
    expect(r1.json.result).toBe("created");
    const rid = r1.json.rid;
    let list = (await commentsOf(rid)).filter((c) => c.request?.kind === "cover");
    expect(list).toHaveLength(1);
    expect(list[0].anchor).toEqual({ scope: "video" });
    expect(list[0].request).toMatchObject({ kind: "cover", artifact: "cover-9x16", basedOn: STEM_B });
    expect(list[0].human.status).toBe("open");

    expect((await local("/api/project/cover", "POST", coverPost(STEM_B))).json.result).toBe("unchanged");
    const r3 = await owner("/api/project/cover", "POST", coverPost(STEM_A));
    expect(r3.json.result).toBe("updated");
    expect(r3.json.commentId).toBe(list[0].id);
    list = (await commentsOf(rid)).filter((c) => c.request?.kind === "cover");
    expect(list).toHaveLength(1);
    expect(list[0].request).toMatchObject({ basedOn: STEM_A });
    expect(list[0].human.revision).toBe(2);

    // "no cover" is a valid option (the video carries a cover, so removing it is a change)
    await fs.writeFile(P(`${D}/ia_charla_${PIECE}_v02.timeline.json`), JSON.stringify({ schemaVersion: 1, tracks: [], cover: `ia_charla_${PIECE}_cover-9x16_a_v01`, coverFrames: 1 }));
    expect((await owner("/api/project/cover", "POST", coverPost(null))).json.result).toBe("updated");
    expect((await commentsOf(rid)).find((c) => c.request?.kind === "cover")!.request).toMatchObject({ kind: "cover", basedOn: null });

    // it never generates anything: no file appeared next to the video (only the review dir the comment lives in)
    const after = await fs.readdir(P(D));
    expect(after.filter((n) => !before.includes(n) && !n.endsWith(".timeline.json"))).toEqual([]); // (the sidecar is the test's own)
  });

  it("the package says what the video carries (timeline sidecar `cover` / `coverFrames`), what is wanted and what is pending", async () => {
    let p = await pkg();
    expect(p.elements.find((e: { key: string }) => e.key === "video").cover).toMatchObject({ artifact: "cover-9x16", carries: null, coverFrames: 0, pending: null });
    await fs.writeFile(P(`${D}/ia_charla_${PIECE}_v02.timeline.json`), JSON.stringify({ schemaVersion: 1, tracks: [], cover: `ia_charla_${PIECE}_cover-9x16_a_v01`, coverFrames: 1 }));
    await owner("/api/project/cover", "POST", coverPost(STEM_B));
    p = await pkg();
    expect(p.elements.find((e: { key: string }) => e.key === "video").cover).toMatchObject({
      artifact: "cover-9x16", carries: `ia_charla_${PIECE}_cover-9x16_a_v01`, coverFrames: 1, pending: { basedOn: STEM_B },
    });
  });

  it("validates basedOn against real files of the piece and artifact", async () => {
    for (const basedOn of [`ia_charla_${PIECE}_cover-9x16_z_v09`, `ia_charla_${PIECE}_cover-4x5_v01`, `ia_charla_${PIECE}_thumb-16x9_a_v01`, "b", "../../etc/passwd", `ia_charla_reel-2-other_cover-9x16_a_v02`]) {
      const r = await owner("/api/project/cover", "POST", coverPost(basedOn));
      expect([400, 409], basedOn).toContain(r.status);
      expect(r.status === 400 || r.json.code === "no_video", basedOn).toBe(true);
    }
    expect((await owner("/api/project/cover", "POST", { path: PROJECT, piece: PIECE })).status).toBe(400);
    expect((await owner("/api/project/cover", "POST", { path: PROJECT, piece: PIECE, basedOn: STEM_B, extra: 1 })).status).toBe(400);
    expect((await owner("/api/project/cover", "POST", coverPost(STEM_B, "yt"))).status).toBeGreaterThanOrEqual(400);
  });

  it("a review that was delivered (nothing newer) is reopened, like 'more feedback'", async () => {
    const rid = await videoRid();
    await owner(`/api/reviews/${rid}/submit`, "POST");
    // the agent delivers without a newer version
    await fs.writeFile(path.join(P(`${D}/review/ia_charla_${PIECE}_v02`), "x"), "").catch(() => undefined);
    const dir = P(`${D}/review/ia_charla_${PIECE}_v02`);
    const r = JSON.parse(await fs.readFile(path.join(dir, "review.json"), "utf8"));
    await fs.writeFile(path.join(dir, "review.json"), JSON.stringify({ ...r, state: "delivered" }));
    const res = await owner("/api/project/cover", "POST", coverPost(STEM_B));
    expect(res.status, res.body).toBe(200);
    expect(res.json.result).toBe("created");
  });
});

// the artifact depends on the video's aspect ratio, never on the piece id
describe("cover per aspect ratio", () => {
  it("coverArtifactForSize: 9:16, 16:9 and 4:5 (2 % tolerance); anything else or unknown: none", () => {
    expect(coverArtifactForSize(1080, 1920)).toBe("cover-9x16");
    expect(coverArtifactForSize(1920, 1080)).toBe("thumb-16x9");
    expect(coverArtifactForSize(1080, 1350)).toBe("cover-4x5");
    expect(coverArtifactForSize(1078, 1920)).toBe("cover-9x16");
    for (const [w, h] of [[1000, 1000], [1080, 1080], [4, 3], [1080, 1440], [0, 10]] as const) expect(coverArtifactForSize(w, h), `${w}x${h}`).toBeNull();
    expect(coverArtifactForSize(null, 100)).toBeNull();
    expect(coverArtifactForSize(undefined, undefined)).toBeNull();
  });
  it("a rotated stream (side data or the old tag) swaps width and height", () => {
    expect(isQuarterTurn({ side_data_list: [{ rotation: -90 }] })).toBe(true);
    expect(isQuarterTurn({ side_data_list: [{ rotation: 90 }] })).toBe(true);
    expect(isQuarterTurn({ tags: { rotate: "270" } })).toBe(true);
    expect(isQuarterTurn({ tags: { rotate: "180" } })).toBe(false);
    expect(isQuarterTurn({})).toBe(false);
  });

  const THUMB = `ia_charla_${PIECE}_thumb-16x9_a_v01`;
  const C45 = `ia_charla_${PIECE}_cover-4x5_v01`;
  beforeEach(async () => {
    await fs.copyFile(P(`${D}/ia_charla_${PIECE}_cover-9x16_a_v02.jpg`), P(`${D}/${THUMB}.jpg`));
  });
  it.each([
    ["16:9", 320, 180, THUMB, "thumb-16x9"],
    ["4:5", 400, 500, C45, "cover-4x5"],
    ["9:16", 180, 320, STEM_B, "cover-9x16"],
  ])("a %s video takes the %s cover, whatever the piece is called", async (_n, w, h, stem, artifact) => {
    makeVideo(P(VIDEO), w as number, h as number);
    const r = await owner("/api/project/cover", "POST", coverPost(stem as string));
    expect(r.status, r.body).toBe(200);
    const rid = r.json.rid;
    expect((await commentsOf(rid)).find((c) => c.request?.kind === "cover")!.request).toMatchObject({ artifact, basedOn: stem });
    expect((await pkg()).elements.find((e: { key: string }) => e.key === "video").cover).toMatchObject({ artifact, pending: { basedOn: stem } });
  });
  it("the other ratios' covers are refused (a 4:5 file on a 9:16 video; a 9:16 one on a 16:9 video)", async () => {
    expect((await owner("/api/project/cover", "POST", coverPost(C45))).status).toBe(400);
  });
  it("a 9:16 cover on a 16:9 video is refused", async () => {
    makeVideo(P(VIDEO), 320, 180);
    const r = await owner("/api/project/cover", "POST", coverPost(STEM_B));
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("invalid_cover");
  });
  it("any other ratio: no cover suggested (409 no_cover_for_ratio), and the package says so", async () => {
    makeVideo(P(VIDEO), 300, 300);
    const r = await owner("/api/project/cover", "POST", coverPost(STEM_B));
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("no_cover_for_ratio");
    expect((await owner("/api/project/cover", "POST", coverPost(null))).json.code).toBe("no_cover_for_ratio");
    expect((await pkg()).elements.find((e: { key: string }) => e.key === "video").cover).toMatchObject({ artifact: null, size: { width: 300, height: 300 } });
  });
});

// a change made while the review is sent / processing is queued and posted when a review can take it
describe("queued cover change", () => {
  const V03 = `${D}/ia_charla_${PIECE}_v03.mp4`;
  it("sent -> queued (nothing lost, last one wins) -> v03 opens -> ONE comment with the last choice", async () => {
    const rid = await videoRid();
    expect((await owner(`/api/reviews/${rid}/submit`, "POST")).status).toBe(200);
    const q1 = await owner("/api/project/cover", "POST", coverPost(STEM_A));
    expect(q1.status, q1.body).toBe(200);
    expect(q1.json).toMatchObject({ result: "queued", commentId: null });
    expect((await owner("/api/project/cover", "POST", coverPost(STEM_B))).json.result).toBe("queued");
    expect((await commentsOf(rid)).filter((c) => c.request?.kind === "cover")).toHaveLength(0);
    expect(Object.keys(await readPendingCovers(proj))).toEqual([PIECE]);
    expect((await readPendingCovers(proj))[PIECE]).toMatchObject({ basedOn: STEM_B, artifact: "cover-9x16" });
    expect((await pkg()).elements.find((e: { key: string }) => e.key === "video").cover.queued).toEqual({ basedOn: STEM_B });
    // the agent delivers v03; its review opens
    makeVideo(P(V03), 180, 320);
    const open = await owner("/api/project/open-review", "POST", { path: PROJECT, file: V03 });
    expect(open.status, open.body).toBe(200);
    const cover = (await commentsOf(open.json.rid)).filter((c) => c.request?.kind === "cover");
    expect(cover).toHaveLength(1);
    expect(cover[0].request).toMatchObject({ basedOn: STEM_B });
    expect(cover[0].anchor).toEqual({ scope: "video" });
    expect(await readPendingCovers(proj)).toEqual({});
    // still nothing generated or sent
    expect((await owner(`/api/reviews/${open.json.rid}`)).json.review.state).toBe("reviewing");
    // opening it again adds nothing
    await owner("/api/project/open-review", "POST", { path: PROJECT, file: V03 });
    expect((await commentsOf(open.json.rid)).filter((c) => c.request?.kind === "cover")).toHaveLength(1);
  });
  it("'No cover' queues the same way", async () => {
    const rid = await videoRid();
    await fs.writeFile(P(`${D}/ia_charla_${PIECE}_v02.timeline.json`), JSON.stringify({ schemaVersion: 1, tracks: [], cover: STEM_A, coverFrames: 1 }));
    await owner(`/api/reviews/${rid}/submit`, "POST");
    expect((await owner("/api/project/cover", "POST", coverPost(null))).json.result).toBe("queued");
    makeVideo(P(V03), 180, 320);
    await fs.writeFile(P(V03.replace(".mp4", ".timeline.json")), JSON.stringify({ schemaVersion: 1, tracks: [], cover: STEM_A, coverFrames: 1 })); // v03 still carries a cover
    const open = await owner("/api/project/open-review", "POST", { path: PROJECT, file: V03 });
    expect((await commentsOf(open.json.rid)).find((c) => c.request?.kind === "cover")!.request).toMatchObject({ basedOn: null });
  });
  it("the current review returning to reviewing (reopen) also posts it", async () => {
    const rid = await videoRid();
    await owner(`/api/reviews/${rid}/submit`, "POST");
    await owner("/api/project/cover", "POST", coverPost(STEM_B));
    expect((await owner(`/api/reviews/${rid}/reopen`, "POST")).status).toBe(200);
    expect((await commentsOf(rid)).filter((c) => c.request?.kind === "cover")).toHaveLength(1);
    expect(await readPendingCovers(proj)).toEqual({});
  });
  it("a version that already carries the queued cover just clears the queue (no comment)", async () => {
    const rid = await videoRid();
    await owner(`/api/reviews/${rid}/submit`, "POST");
    await owner("/api/project/cover", "POST", coverPost(STEM_B));
    makeVideo(P(V03), 180, 320);
    await fs.writeFile(P(V03.replace(".mp4", ".timeline.json")), JSON.stringify({ schemaVersion: 1, tracks: [], cover: STEM_B, coverFrames: 0 }));
    const open = await owner("/api/project/open-review", "POST", { path: PROJECT, file: V03 });
    expect((await commentsOf(open.json.rid)).filter((c) => c.request?.kind === "cover")).toHaveLength(0);
    expect(await readPendingCovers(proj)).toEqual({});
    // coverFrames 0 = only embedded as cover art: still shown as carried
    expect((await pkg()).elements.find((e: { key: string }) => e.key === "video").cover).toMatchObject({ carries: STEM_B, coverFrames: 0 });
  });
  it("a reviewer link cannot queue a change", async () => {
    const rid = await videoRid();
    await owner(`/api/reviews/${rid}/submit`, "POST");
    const rv = await reviewerFor(rid);
    expect((await rv("/api/project/cover", "POST", coverPost(STEM_B))).status).toBe(403);
    expect(await readPendingCovers(proj)).toEqual({});
  });
});

describe("what accepts a cover", () => {
  it("choosing a variant (owner) records the cover; the reviewer's choice does not mark anything", async () => {
    const rid = await videoRid();
    const open = await owner("/api/project/open-review", "POST", { path: PROJECT, file: `${D}/ia_charla_${PIECE}_cover-9x16_a_v02.jpg` });
    expect(open.status, open.body).toBe(200);
    const coverRid = open.json.rid;
    // the reviewer of the cover review picks b: allowed as before, but not a pending change of the video
    const rv = await reviewerFor(coverRid);
    expect((await rv(`/api/reviews/${coverRid}/choice`, "POST", { variant: "a" })).status).toBe(200);
    expect((await commentsOf(rid)).filter((c) => c.request?.kind === "cover")).toHaveLength(0);
    // the owner picks b: the video review gets the cover comment
    expect((await owner(`/api/reviews/${coverRid}/choice`, "POST", { variant: "b" })).status).toBe(200);
    const cover = (await commentsOf(rid)).filter((c) => c.request?.kind === "cover");
    expect(cover).toHaveLength(1);
    expect(cover[0].request).toMatchObject({ basedOn: STEM_B });
    // changing the choice replaces it in place (still one pending change)
    expect((await owner(`/api/reviews/${coverRid}/choice`, "POST", { variant: "a" })).status).toBe(200);
    expect((await commentsOf(rid)).filter((c) => c.request?.kind === "cover").map((c) => (c.request as { basedOn: string }).basedOn)).toEqual([STEM_A]);
  });

  // BL-105 r2 (real use): after ★ the cover's own review has nothing to process; the change is on the VIDEO review, it is
  // what its Process review sends, and the agent's stream (watch) carries it like any comment.
  it.skipIf(!ffmpeg)("★ leaves the cover review empty; the video review sends the cover change and watch emits it", async () => {
    const open = await owner("/api/project/open-review", "POST", { path: PROJECT, file: `${D}/ia_charla_${PIECE}_cover-9x16_a_v02.jpg` });
    const coverRid = open.json.rid;
    const before = (await commentsOf(coverRid)).length;
    expect((await owner(`/api/reviews/${coverRid}/choice`, "POST", { variant: "b" })).status).toBe(200);
    // nothing was added to the cover review: its Process review has nothing new to send
    expect((await commentsOf(coverRid)).length).toBe(before);
    const rid = await videoRid();
    const open1 = (await commentsOf(rid)).filter((c) => c.human.status === "open");
    expect(open1).toHaveLength(1);
    expect(open1[0].request).toMatchObject({ kind: "cover", artifact: "cover-9x16", basedOn: STEM_B });
    const sent = await owner(`/api/reviews/${rid}/submit`, "POST");
    expect(sent.status, sent.body).toBe(200);
    expect(sent.json.state).toBe("submitted");
    const dir = P(`${D}/review/ia_charla_${PIECE}_v02`);
    const evs = await readEvents(dir);
    const submitted = evs.find((e) => e.type === "review.submitted")!;
    expect(submitted.data).toMatchObject({ counts: { total: 1, pending: 1, must: 1 } });
    const created = evs.find((e) => e.type === "comment.created")!;
    expect(formatEventText(created, dir)).toContain(`request(cover use ${STEM_B})`);
  });

  it("Approve as final of the cover records it too, with the stem of the approved file", async () => {
    const rid = await videoRid();
    const r = await owner("/api/project/final", "POST", { path: PROJECT, file: `${D}/ia_charla_${PIECE}_cover-9x16_b_v02.jpg`, acknowledgeOpen: true });
    expect(r.status, r.body).toBe(200);
    expect((await commentsOf(rid)).find((c) => c.request?.kind === "cover")!.request).toMatchObject({ basedOn: STEM_B });
  });
});

describe("a reviewer link cannot set the cover or mark a pending change", () => {
  it("403 on the cover route; 403 creating a cover comment; 403 changing, resolving or deleting the owner's one", async () => {
    const rid = await videoRid();
    const rv = await reviewerFor(rid);
    expect((await rv("/api/project/cover", "POST", coverPost(STEM_B))).status).toBe(403);
    const forged = { comment: { anchor: { scope: "video" }, category: "other", priority: "must", body: "cover", request: { kind: "cover", artifact: "cover-9x16", basedOn: STEM_B } } };
    expect((await rv(`/api/reviews/${rid}/comments`, "POST", forged)).status).toBe(403);
    expect((await commentsOf(rid)).filter((c) => c.request?.kind === "cover")).toHaveLength(0);
    // a plain general comment of the reviewer still works
    const plain = await rv(`/api/reviews/${rid}/comments`, "POST", { comment: { anchor: { scope: "video" }, category: "other", priority: "should", body: "nice" } });
    expect(plain.status).toBe(201);

    const made = await owner("/api/project/cover", "POST", coverPost(STEM_B));
    const id = made.json.commentId;
    expect((await rv(`/api/reviews/${rid}/comments/${id}`, "PATCH", { request: null })).status).toBe(403);
    expect((await rv(`/api/reviews/${rid}/comments/${id}`, "PATCH", { body: "x", request: { kind: "cover", artifact: "cover-9x16", basedOn: null } })).status).toBe(403);
    expect((await rv(`/api/reviews/${rid}/comments/${id}/status`, "POST", { status: "resolved_by_human" })).status).toBe(403);
    expect((await rv(`/api/reviews/${rid}/comments/${id}`, "DELETE")).status).toBe(403);
    expect((await commentsOf(rid)).find((c) => c.id === id)).toMatchObject({ human: { status: "open" }, request: { basedOn: STEM_B } });
  });
  it("no key: 401", async () => {
    expect((await raw(s.port, "/api/project/cover", { Host: TS_NAME }, "POST", coverPost(STEM_B))).status).toBe(401);
  });
});

// ---- security review rework (D1-D4)
describe("D1 · a cover the video already carries is no change", () => {
  const carry = (cover: string | null) => fs.writeFile(P(`${D}/ia_charla_${PIECE}_v02.timeline.json`), JSON.stringify({ schemaVersion: 1, tracks: [], ...(cover ? { cover } : {}), coverFrames: 1 }));
  it("record: unchanged, no comment, Process review stays off", async () => {
    await carry(STEM_B);
    const rid = await videoRid();
    const r = await owner("/api/project/cover", "POST", coverPost(STEM_B));
    expect(r.json).toMatchObject({ result: "unchanged", commentId: null });
    expect((await commentsOf(rid)).filter((c) => c.request?.kind === "cover")).toHaveLength(0);
    // no cover asked and none carried: also nothing
    await carry(null);
    expect((await owner("/api/project/cover", "POST", coverPost(null))).json.result).toBe("unchanged");
  });
  it("Approve as final of the carried cover records nothing, also when approved again (BL-107 no-op)", async () => {
    await carry(STEM_B);
    const rid = await videoRid();
    const approve = () => owner("/api/project/final", "POST", { path: PROJECT, file: `${D}/ia_charla_${PIECE}_cover-9x16_b_v02.jpg`, acknowledgeOpen: true });
    expect((await approve()).status).toBe(200);
    expect((await approve()).status).toBe(200); // idempotent no-op
    expect((await commentsOf(rid)).filter((c) => c.request?.kind === "cover")).toHaveLength(0);
  });
  it("a no-op re-approval of a DIFFERENT cover than the carried one does not add a second comment after resolving the first", async () => {
    await carry(`ia_charla_${PIECE}_cover-9x16_a_v01`);
    const rid = await videoRid();
    const approve = () => owner("/api/project/final", "POST", { path: PROJECT, file: `${D}/ia_charla_${PIECE}_cover-9x16_b_v02.jpg`, acknowledgeOpen: true });
    await approve();
    const first = (await commentsOf(rid)).filter((c) => c.request?.kind === "cover");
    expect(first).toHaveLength(1);
    await owner(`/api/reviews/${rid}/comments/${first[0].id}/status`, "POST", { status: "resolved_by_human" });
    await approve(); // BL-107: idempotent, writes nothing -> the hook must not run
    expect((await commentsOf(rid)).filter((c) => c.request?.kind === "cover" && c.human.status === "open")).toHaveLength(0);
  });
  it("going back to what the video carries withdraws the open comment", async () => {
    await carry(`ia_charla_${PIECE}_cover-9x16_a_v01`);
    const rid = await videoRid();
    await owner("/api/project/cover", "POST", coverPost(STEM_B));
    expect((await commentsOf(rid)).filter((c) => c.request?.kind === "cover")).toHaveLength(1);
    await carry(STEM_B); // the agent rendered it... then the owner picks the carried one again: nothing to do
    expect((await owner("/api/project/cover", "POST", coverPost(STEM_B))).json.result).toBe("unchanged");
    expect((await commentsOf(rid)).filter((c) => c.request?.kind === "cover")).toHaveLength(0);
  });
});

describe("D2 / D3 / D4 · the queue file and the piece name", () => {
  const FB = () => P(".frameback");
  async function queueOne() {
    const rid = await videoRid();
    await owner(`/api/reviews/${rid}/submit`, "POST");
    return rid;
  }
  it("D2: a .frameback symlink answers a typed 4xx and writes nothing outside the project", async () => {
    const outside = path.join(tmp, `outside-${Math.random().toString(36).slice(2)}`);
    await fs.mkdir(outside);
    await fs.rm(FB(), { recursive: true, force: true });
    await fs.symlink(outside, FB());
    await queueOne();
    const r = await owner("/api/project/cover", "POST", coverPost(STEM_B));
    expect(r.status).toBe(403);
    expect(r.json.code).toBe("frameback_dir_unsafe");
    expect(await fs.readdir(outside)).toEqual([]);
    expect(r.body).not.toContain(tmp);
  });
  it("D3: a corrupt, oversized or non-regular queue file is reported, never silent, never a crash", async () => {
    await fs.mkdir(FB(), { recursive: true });
    for (const content of ["{not json", JSON.stringify({ x: "y".repeat(70 * 1024) }), "[1,2]"]) {
      await fs.writeFile(path.join(FB(), "cover-pending.json"), content);
      const p = await pkg();
      expect(p.elements.find((e: { key: string }) => e.key === "video").cover.queuedProblem, content.slice(0, 12)).toMatch(/could not be read.*choose the cover again/);
    }
    // choosing again while it is sent rewrites a healthy file
    await queueOne();
    expect((await owner("/api/project/cover", "POST", coverPost(STEM_B))).json.result).toBe("queued");
    expect((await pkg()).elements.find((e: { key: string }) => e.key === "video").cover).toMatchObject({ queuedProblem: null, queued: { basedOn: STEM_B } });
  });
  it("a queued change dropped because the ratio changed is shown, not silently lost", async () => {
    const rid = await queueOne();
    await owner("/api/project/cover", "POST", coverPost(STEM_B));
    // v03 comes out 16:9: the queued 9:16 cover no longer fits
    const V03 = `${D}/ia_charla_${PIECE}_v03.mp4`;
    makeVideo(P(V03), 320, 180);
    const open = await owner("/api/project/open-review", "POST", { path: PROJECT, file: V03 });
    expect((await commentsOf(open.json.rid)).filter((c) => c.request?.kind === "cover")).toHaveLength(0);
    void rid;
    const cover = (await pkg()).elements.find((e: { key: string }) => e.key === "video").cover;
    expect(cover.queued).toBeNull();
    expect(cover.queuedProblem).toMatch(/dropped.*choose the cover again/);
  });
  it("D4: an invalid piece is a 400 invalid_piece that does not echo the input", async () => {
    for (const piece of ["../../etc", "<script>alert(1)</script>", "reel/../x", "x".repeat(300), "", "Reel"]) {
      const r = await owner("/api/project/cover", "POST", { path: PROJECT, piece, basedOn: STEM_B });
      expect(r.status, piece).toBe(400);
      expect(r.json.code).toBe("invalid_piece");
      expect(r.body).not.toContain("script");
      expect(r.body).not.toContain("etc");
    }
  });
});

describe("D5 · going back to the carried cover mid-round is not lost", () => {
  it("v02 carries b; the owner picks a, sends the review, picks b again: queued for the next round (not unchanged)", async () => {
    await fs.writeFile(P(`${D}/ia_charla_${PIECE}_v02.timeline.json`), JSON.stringify({ schemaVersion: 1, tracks: [], cover: STEM_B, coverFrames: 1 }));
    const rid = await videoRid();
    expect((await owner("/api/project/cover", "POST", coverPost(STEM_A))).json.result).toBe("created");
    expect((await owner(`/api/reviews/${rid}/submit`, "POST")).status).toBe(200);
    const back = await owner("/api/project/cover", "POST", coverPost(STEM_B));
    expect(back.json.result).toBe("queued");
    expect((await readPendingCovers(proj))[PIECE]).toMatchObject({ basedOn: STEM_B });
    // the round in flight still carries a (the agent renders it)
    expect((await commentsOf(rid)).find((c) => c.request?.kind === "cover")!.request).toMatchObject({ basedOn: STEM_A });
    // v03 comes out with a: the queued "back to b" is posted on its review
    const V03 = `${D}/ia_charla_${PIECE}_v03.mp4`;
    makeVideo(P(V03), 180, 320);
    await fs.writeFile(P(V03.replace(".mp4", ".timeline.json")), JSON.stringify({ schemaVersion: 1, tracks: [], cover: STEM_A, coverFrames: 1 }));
    const open = await owner("/api/project/open-review", "POST", { path: PROJECT, file: V03 });
    const cover = (await commentsOf(open.json.rid)).filter((c) => c.request?.kind === "cover" && c.human.status === "open" && (c.request as { basedOn: string }).basedOn === STEM_B);
    expect(cover).toHaveLength(1);
    expect(await readPendingCovers(proj)).toEqual({});
  });
});

describe("a foreign prefix is not this piece's file", () => {
  const FOREIGN = `otherproj_x_${PIECE}_cover-9x16_z_v02`;
  beforeEach(async () => {
    await fs.copyFile(P(`${D}/ia_charla_${PIECE}_cover-9x16_a_v02.jpg`), P(`${D}/${FOREIGN}.jpg`));
  });
  it("is not listed as a variant, not accepted as basedOn, not approvable as final", async () => {
    const cover = (await pkg()).elements.find((e: { key: string }) => e.key === "cover-9x16");
    expect(cover.variants).toEqual(["a", "b", "c"]);
    const r = await owner("/api/project/cover", "POST", coverPost(FOREIGN));
    expect(r.status).toBe(400);
    const fin = await owner("/api/project/final", "POST", { path: PROJECT, file: `${D}/${FOREIGN}.jpg`, acknowledgeOpen: true });
    expect(fin.status).toBe(400);
    expect(fin.json.code).toBe("foreign_base");
    await expect(fs.stat(P(`final/${PIECE}/otherproj_x_${PIECE}_cover-9x16_final.jpg`))).rejects.toThrow();
    // the project view shows it as unclassified with the reason
    const d = (await owner(`/api/project?path=${PROJECT}`)).json;
    expect(d.unclassified.find((e: { name: string }) => e.name === `${FOREIGN}.jpg`).reason).toContain("is not this piece's");
    const art = d.pieces.find((p: { id: string }) => p.id === PIECE).artifacts.find((a: { artifact: string }) => a.artifact === "cover-9x16");
    expect(art.current.map((f: { name: string }) => f.name)).not.toContain(`${FOREIGN}.jpg`);
  });
});
