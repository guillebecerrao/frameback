/**
 * BL-136 — the project detail says where each piece's cover and post text stand (`pieces[].assets`), what the owner saw
 * is kept on the server (owner and local only), and the list gets small pictures. Made-up names only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createApp } from "./app.js";
import { Registry } from "./registry.js";
import { startServer } from "./index.js";
import { OWNER_SEEN_FILE } from "./owner-seen.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";
import * as S from "../core/store.js";
import { findBinary } from "../core/probe.js";
import type { AssetStatus, ProjectDetail } from "../core/api.js";
import type { BoardResponse } from "../core/board.js";

const PROJECT = "2026-12-01_demo_charla";
const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };
const VIDEO = "entregas/reel/demo_charla_reel_9x16_v01.mp4";
const PUB = "entregas/reel/publicacion";
const OLD = "entregas/reel/anteriores/publicacion";
const coverName = (x: string, v: number) => `demo_charla_reel_cover-9x16_${x}_v0${v}.png`;
const cover = (x: string, v: number, dir = PUB) => `${dir}/cover-9x16/${coverName(x, v)}`;
const post = (v: number) => `${PUB}/post/demo_charla_reel_post_v0${v}.md`;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

let tmp: string;
let root: string;
let proj: string;
let port: number;
const closers: (() => Promise<void> | void)[] = [];
const P = (rel: string) => path.join(proj, ...rel.split("/"));

function raw(p: number, method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; type: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: p, path: url, method, headers: { Host: `127.0.0.1:${p}`, "Content-Type": "application/json", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, type: res.headers["content-type"] ?? "", body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}
const call = async (method: string, url: string, body?: unknown) => {
  const r = await raw(port, method, url, body);
  return { status: r.status, json: JSON.parse(r.body.toString()) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const write = async (rel: string, data: string | Buffer = PNG) => {
  await fs.mkdir(path.dirname(P(rel)), { recursive: true });
  await fs.writeFile(P(rel), data);
};
const detail = async () => (await call("GET", `/api/project?path=${PROJECT}`)).json as ProjectDetail;
const assets = async (piece = "reel") => (await detail()).pieces.find((p) => p.id === piece)!.assets!;
const coverOf = async () => (await assets())[0];
const postOf = async () => (await assets()).at(-1)!;
const open = async (file: string) => (await call("POST", "/api/project/open-review", { path: PROJECT, file })).json.rid as string;
const seen = (rid: string) => call("POST", `/api/reviews/${encodeURIComponent(rid)}/seen`);
const choose = (rid: string, variant: string) => call("POST", `/api/reviews/${encodeURIComponent(rid)}/choice`, { variant });
const commentOn = async (rid: string, body: string) => (await call("POST", `/api/reviews/${encodeURIComponent(rid)}/comments`, { comment: { anchor: { scope: "video" }, category: "other", body } })).json.id as string;
const ask = async (asset: Record<string, unknown>) => (await call("POST", "/api/project/requests", { path: PROJECT, kind: asset.kind, text: "please", pieces: ["reel"], asset })).json.id as string;
const answer = (id: string, state: string, note?: string) => write(`contexto/pedidos/${id}.status.json`, JSON.stringify({ state, note }));
/** the producer delivers the next round: the previous one, with its review, goes to `anteriores/` */
const archiveCovers = async (v: number, letters: string[]) => {
  await fs.mkdir(P(`${OLD}/cover-9x16/review`), { recursive: true });
  for (const x of letters) await fs.rename(P(cover(x, v)), P(cover(x, v, OLD)));
  const dir = `cover-9x16/review/demo_charla_reel_cover-9x16_v0${v}`;
  await fs.rename(P(`${PUB}/${dir}`), P(`${OLD}/${dir}`)).catch(() => {});
};

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-bl136-")));
  root = path.join(tmp, "root");
  proj = path.join(root, PROJECT);
  await write("proyecto.json", JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo", pieces: [{ id: "reel" }, { id: "yt" }] }));
  await write(VIDEO, "not a real video: the name says 9x16");
  const server = http.createServer(createApp({ registry: new Registry(), root, thumbCacheDir: path.join(tmp, "cache") }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("pieces[].assets", () => {
  it("BL-156: the dashboard gets the file to approve of what is chosen, and the covers to choose from", async () => {
    const settle = async () => ((await call("GET", "/api/board")).json as BoardResponse).pieces.find((p) => p.id === "reel")!.settle;
    const approve = async (file: string) => expect((await call("POST", "/api/project/final", { path: PROJECT, file })).status).toBe(200);
    await approve(VIDEO);
    expect(await settle()).toEqual({ cover: null, text: null });
    await write(cover("a", 1));
    await write(cover("b", 1));
    await write(post(1), "One");
    await write(post(2), "Two");
    expect(await settle()).toEqual({ cover: { file: cover("a", 1), choose: true }, text: { file: post(2) } });
    await choose(await open(cover("a", 1)), "b");
    expect(await settle()).toEqual({ cover: { file: cover("b", 1), choose: false }, text: { file: post(2) } });
    await archiveCovers(1, ["a", "b"]); // an archived one cannot be approved: the newer options are to be decided
    await write(cover("a", 2));
    expect((await settle()).cover).toEqual({ file: cover("a", 2), choose: true });
    await choose(await open(cover("a", 2)), "a");
    await approve(cover("a", 2));
    await approve(post(2));
    expect(await settle()).toEqual({ cover: null, text: null });
  });

  it("no cover and no text; a horizontal piece expects a thumbnail", async () => {
    expect((await assets()).map((a) => [a.artifact, a.decision])).toEqual([["cover-9x16", "none"], ["post", "none"]]);
    expect((await assets("yt")).map((a) => a.artifact)).toEqual(["thumb-16x9", "post"]);
  });

  it("options → seen → chosen → change by comment → new round (chosen found in anteriores/) → keep or choose", async () => {
    await write(cover("a", 1));
    await write(cover("b", 1));
    expect(await coverOf()).toMatchObject({ decision: "options", options: 2, news: { seen: false }, thumb: { file: cover("a", 1), option: true }, needs: 1 });
    const r1 = await open(cover("a", 1));
    expect((await coverOf()).news).not.toBeNull(); // registered, but the owner has not opened it
    await seen(r1);
    expect(await coverOf()).toMatchObject({ decision: "options", news: null, open: { rid: r1 } });

    await choose(r1, "b");
    // choosing asks for the video to carry it: that is the video's work, and the cover goes in the next version
    expect(await coverOf()).toMatchObject({ decision: "chosen", version: 1, variant: "b", inVideo: "next", needs: 0, waiting: null, thumb: { file: cover("b", 1), option: false } });

    const c = await commentOn(r1, "Warmer background");
    expect(await coverOf()).toMatchObject({ decision: "chosen", variant: "b", waiting: { change: true } });
    const reviewDir = P(`${PUB}/cover-9x16/review/demo_charla_reel_cover-9x16_v01`);
    await S.updateCommentAgent(reviewDir, c, { status: "in_progress" });
    expect(await coverOf()).toMatchObject({ decision: "chosen", waiting: null, working: { change: true } });
    await S.updateCommentAgent(reviewDir, c, { status: "applied" });

    await archiveCovers(1, ["a", "b"]);
    await write(cover("a", 2));
    expect(await coverOf()).toMatchObject({ decision: "chosen", version: 1, variant: "b", working: null, news: { version: 2, count: 1, seen: false }, needs: 1, thumb: { file: cover("b", 1, OLD) }, open: { file: cover("a", 2) } });
    const r2 = await open(cover("a", 2));
    await seen(r2);
    expect(await coverOf()).toMatchObject({ decision: "chosen", version: 1, news: { seen: true } }); // opened is not decided

    expect((await call("POST", "/api/project/seen", { path: PROJECT, keep: { piece: "reel", artifact: "cover-9x16", version: 2 } })).status).toBe(200);
    expect(await coverOf()).toMatchObject({ decision: "chosen", version: 1, news: null });
    await choose(r2, "a");
    expect(await coverOf()).toMatchObject({ decision: "chosen", version: 2, variant: "a", news: null });
  });

  it("final, and the cover the video carries", async () => {
    await write(cover("a", 1));
    expect((await call("POST", "/api/project/final", { path: PROJECT, file: cover("a", 1), acknowledgeOpen: true })).status).toBe(200);
    expect(await coverOf()).toMatchObject({ decision: "final", version: 1, inVideo: "next", thumb: { file: "final/reel/demo_charla_reel_cover-9x16_final.png" } });
    await write(VIDEO.replace(".mp4", ".timeline.json"), JSON.stringify({ schemaVersion: 1, tracks: [], cover: "demo_charla_reel_cover-9x16_a_v01", coverFrames: 1 }));
    expect((await coverOf()).inVideo).toBe("carried");
    // BL-139: another one chosen after it: the list and Publish both say there is a final, and which one was chosen
    await write(cover("b", 1));
    const packaged = async () => ((await call("GET", `/api/project/package?path=${PROJECT}&piece=reel`)).json.pieces[0].elements as { key: string; status: string; chosenAfter?: unknown }[]).find((e) => e.key === "cover-9x16");
    expect((await packaged())!.chosenAfter).toBeNull();
    await choose(await open(cover("b", 1)), "b");
    expect(await coverOf()).toMatchObject({ decision: "chosen", version: 1, variant: "b", final: { version: 1, variant: "a" } });
    expect(await packaged()).toMatchObject({ status: "final", chosenAfter: { variant: "b", version: 1, file: cover("b", 1) } });
    await archiveCovers(1, ["a", "b"]); // also once that round is in anteriores/
    await write(cover("c", 2));
    expect(await coverOf()).toMatchObject({ decision: "chosen", final: { variant: "a" }, news: { version: 2 } });
    expect(await packaged()).toMatchObject({ status: "final", chosenAfter: { variant: "b", version: 1, file: null } });
    expect((await call("POST", "/api/project/final", { path: PROJECT, file: cover("c", 2), acknowledgeOpen: true })).status).toBe(200);
    await fs.rm(P("final/reel/demo_charla_reel_cover-9x16_final.png"));
    expect(await coverOf()).toMatchObject({ decision: "unknown", why: "The final file is missing" });
  });

  it("a request is counted once, for its asset and never as work on the video", async () => {
    // an agent listens to the video review: Publish also leaves the notice comment there (PROTOCOL §10.9)
    const rid = await open(VIDEO);
    const id = await ask({ kind: "generate", artifact: "post" });
    const request = { kind: "generate", artifact: "post", requestId: id, baseVideo: "demo_charla_reel_9x16_v01" };
    const notice = await call("POST", `/api/reviews/${encodeURIComponent(rid)}/comments`, { comment: { anchor: { scope: "video" }, category: "other", body: "please", request } });
    expect(notice.status).toBe(201);
    const d = await detail();
    const [c, p] = d.pieces.find((x) => x.id === "reel")!.assets!;
    expect(c).toMatchObject({ artifact: "cover-9x16", waiting: null });
    expect(p).toMatchObject({ artifact: "post", decision: "none", waiting: { change: false } });
    expect(d.reviewables.find((r) => r.file === VIDEO)!.review!.counts).toEqual({ total: 0, open: 0, resolved: 0, toVerify: 0, toAnswer: 0, toProcess: 0, needsSince: null });
    await answer(id, "picked");
    expect(await postOf()).toMatchObject({ waiting: null, working: { change: false } });
    await write(post(1), "## instagram\nHello\n");
    await answer(id, "done", "Delivered v01");
    expect(await postOf()).toMatchObject({ decision: "review", working: null, answered: null, news: { version: 1, seen: false }, needs: 1 });
  });

  it("declined with its reason, until the owner opens the piece's package", async () => {
    await answer(await ask({ kind: "generate", artifact: "cover-9x16" }), "declined", "No frame is sharp enough");
    expect(await coverOf()).toMatchObject({ decision: "none", declined: { note: "No frame is sharp enough", file: true }, open: null, needs: 1 });
    await call("POST", "/api/project/seen", { path: PROJECT, piece: "reel" });
    expect(await coverOf()).toMatchObject({ declined: null, needs: 0 });
  });

  it("unreadable files read as unknown, and recover when repaired", async () => {
    await write(cover("a", 1));
    await open(cover("a", 1));
    const manifest = P(`${PUB}/cover-9x16/review/demo_charla_reel_cover-9x16_v01/review.json`);
    const good = await fs.readFile(manifest);
    await fs.writeFile(manifest, "{");
    expect(await coverOf()).toMatchObject({ decision: "unknown", why: "A review cannot be read" });
    await fs.writeFile(manifest, good);
    expect((await coverOf()).decision).toBe("options");
    await answer(await ask({ kind: "generate", artifact: "post" }), "nonsense");
    expect(await postOf()).toMatchObject({ decision: "none", unreadable: true });
    // the requests folder is not a plain folder: nobody knows what was asked
    await fs.rename(P("contexto/pedidos"), path.join(tmp, "elsewhere"));
    await fs.symlink(path.join(tmp, "elsewhere"), P("contexto/pedidos"));
    expect(await coverOf()).toMatchObject({ unreadable: true });
  });
});

describe("POST /api/project/seen", () => {
  const mark = (body: object) => call("POST", "/api/project/seen", { path: PROJECT, ...body });
  const requestsSeen = async () => (await call("GET", `/api/project/requests?path=${PROJECT}`)).json.seenAt;

  it("the requests marker is the project's, only moves forward and never into the future", async () => {
    expect(await requestsSeen()).toBeNull();
    await mark({ requests: "2026-12-01T10:00:00.000Z" });
    await mark({ requests: "2026-11-01T10:00:00.000Z" });
    expect(await requestsSeen()).toBe("2026-12-01T10:00:00.000Z");
    expect((await detail()).project.requests ?? null).toBeNull(); // no requests folder yet
    const r = await mark({ requests: "2999-01-01T00:00:00.000Z" });
    expect(Date.parse(r.json.requestsSeenAt)).toBeLessThanOrEqual(Date.now());
  });
  it("refuses bad input and an unsafe .frameback; a broken file reads as nothing seen", async () => {
    for (const body of [{}, { requests: "yesterday" }, { piece: "../x" }, { piece: "reel", requests: "2026-12-01T10:00:00.000Z" }, { keep: { piece: "reel", artifact: "video", version: 1 } }]) expect((await mark(body)).status).toBe(400);
    await fs.mkdir(P(".frameback"));
    await fs.writeFile(P(`.frameback/${OWNER_SEEN_FILE}`), "{ broken");
    expect(await requestsSeen()).toBeNull();
    await fs.rm(P(".frameback"), { recursive: true });
    await fs.mkdir(path.join(tmp, "outside"));
    await fs.symlink(path.join(tmp, "outside"), P(".frameback"));
    expect((await mark({ piece: "reel" })).status).toBe(403);
    expect(await fs.readdir(path.join(tmp, "outside"))).toEqual([]);
  });
});

describe("GET /media/project/thumb", () => {
  const thumb = (file: string) => raw(port, "GET", `/media/project/thumb?path=${PROJECT}&file=${encodeURIComponent(file)}`);

  it("a small JPEG of a cover, cached; only covers of the project", async () => {
    const ffmpeg = await findBinary("ffmpeg");
    if (ffmpeg) {
      await fs.mkdir(path.dirname(P(cover("a", 1))), { recursive: true });
      await promisify(execFile)(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1080x1920", "-frames:v", "1", P(cover("a", 1))]);
      const r = await thumb(cover("a", 1));
      expect(r).toMatchObject({ status: 200, type: "image/jpeg" });
      expect(r.body.length).toBeLessThan((await fs.stat(P(cover("a", 1)))).size / 5);
      expect((await fs.readdir(path.join(tmp, "cache"))).length).toBe(1);
      expect((await thumb(cover("a", 1))).body.equals(r.body)).toBe(true);
    }
    if (ffmpeg) {
      // BL-139: a larger one for large rows, and a frame of a video, also of one shorter than the second it is taken at
      expect((await raw(port, "GET", `/media/project/thumb?path=${PROJECT}&size=480&file=${encodeURIComponent(cover("a", 1))}`)).status).toBe(200);
      const short = VIDEO.replace("v01", "v02");
      await promisify(execFile)(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=180x320:d=1", "-pix_fmt", "yuv420p", P(short)]);
      expect(await thumb(short)).toMatchObject({ status: 200, type: "image/jpeg" });
    }
    expect((await raw(port, "GET", `/media/project/thumb?path=${PROJECT}&size=4000&file=${encodeURIComponent(cover("a", 1))}`)).status).toBe(400);
    await write(cover("b", 1), "<svg/>"); // not a real image
    await write("raw/photo.png");
    await fs.symlink(path.join(tmp, "outside.png"), P(cover("c", 1)));
    await fs.writeFile(path.join(tmp, "outside.png"), PNG);
    for (const f of [cover("b", 1), cover("c", 1), cover("d", 1), VIDEO, "raw/photo.png", "proyecto.json"]) expect([403, 404]).toContain((await thumb(f)).status);
    expect((await thumb("../outside.png")).status).toBe(400);
  });
});

describe("share mode: the owner yes, a reviewer link nothing new", () => {
  it("403 on the detail, the marks and the pictures; nothing is written", async () => {
    await write(cover("a", 1));
    const s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET, root });
    closers.push(() => s.close());
    const as = (cookie: string) => ({ Host: TS_NAME, Cookie: cookie });
    const reviewer = as(`${shareCookieName(s.share!)}=${s.share!.key}`);
    const owner = as(`${ownerCookieName(s.share!)}=${s.share!.ownerKey}`);
    const body = { path: PROJECT, piece: "reel" };
    expect((await raw(s.port, "GET", `/api/project?path=${PROJECT}`, undefined, reviewer)).status).toBe(403);
    expect((await raw(s.port, "POST", "/api/project/seen", body, reviewer)).status).toBe(403);
    expect((await raw(s.port, "GET", `/media/project/thumb?path=${PROJECT}&file=${encodeURIComponent(cover("a", 1))}`, undefined, reviewer)).status).toBe(403);
    await expect(fs.access(P(".frameback"))).rejects.toThrow();
    expect((await raw(s.port, "POST", "/api/project/seen", body, owner)).status).toBe(200);
    const d = JSON.parse((await raw(s.port, "GET", `/api/project?path=${PROJECT}`, undefined, owner)).body.toString()) as ProjectDetail;
    expect((d.pieces[0].assets as AssetStatus[])[0].decision).toBe("options");
  });
});
