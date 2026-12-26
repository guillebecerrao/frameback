/**
 * BL-127 — reopen an approved final for changes, and undo it (PROTOCOL §9.9.1). The core promise: `final/` and the
 * manifest do not change by a single byte. Made-up names.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startServer, type RunningServer } from "./index.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";
import { watchReview } from "../cli/watch.js";
import * as S from "../core/store.js";

const PROJECT = "2026-11-20_demo_calle";
const V01 = "entregas/reel/demo_calle_reel_v01.mp4";
const V02 = "entregas/reel/demo_calle_reel_v02.mp4";
const FINAL = "final/reel/demo_calle_reel_final.mp4";
const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };

let tmp: string;
let proj: string;
let dir1: string;
let s: RunningServer;
const P = (rel: string) => path.join(proj, ...rel.split("/"));
const dirOf = (rel: string) => S.reviewDirForVideo(P(rel));

type Reply = { status: number; json: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
function call(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: s.port, path: p, method, headers: { Host: `127.0.0.1:${s.port}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers } }, (res) => {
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
const approve = (file: string, extra = {}) => call("POST", "/api/project/final", { path: PROJECT, file, ...extra });
const reopen = (file = V01, headers = {}) => call("POST", "/api/project/final/reopen", { path: PROJECT, file }, headers);
const keep = (file = V01, headers = {}) => call("POST", "/api/project/final/keep", { path: PROJECT, file }, headers);
const detail = async () => (await call("GET", `/api/project?path=${PROJECT}`)).json;
const row = async (file: string) => (await detail()).reviewables.find((r: { file: string }) => r.file === file);
const pkgVideo = async () => (await call("GET", `/api/project/package?path=${PROJECT}&piece=reel`)).json.pieces[0].elements.find((e: { key: string }) => e.key === "video");
const types = async (d = dir1) => (await S.readEvents(d)).map((e) => e.type);
const comment = (d = dir1, body = "shorter intro") => S.createComment(d, { anchor: { time: { start: 0, end: null } }, category: "cut", body } as never);

/** Every file under final/ (dot folders included) plus the manifest: path, bytes, mtime and inode. */
async function frozen(): Promise<string[]> {
  const out: string[] = [];
  const add = async (abs: string) => {
    const st = await fs.lstat(abs);
    out.push(`${path.relative(proj, abs)}|${st.ino}|${st.mtimeMs}|${(await fs.readFile(abs)).toString("base64")}`);
  };
  const walk = async (d: string) => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) await (e.isDirectory() ? walk(path.join(d, e.name)) : add(path.join(d, e.name)));
  };
  await walk(P("final"));
  await add(P("proyecto.json"));
  return out.sort();
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-bl127-"));
  const root = path.join(tmp, "root");
  proj = path.join(root, PROJECT);
  await fs.mkdir(P("entregas/reel"), { recursive: true });
  await fs.writeFile(P("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo" }, null, 2));
  await fs.writeFile(P(V01), "video-v01");
  await fs.writeFile(P(V01.replace(".mp4", ".srt")), "subs-v01");
  dir1 = (await S.openReview(P(V01))).dir;
  s = await startServer({ port: 0, serveWeb: false, root, share: "tailscale", shareNetwork: NET });
  expect((await approve(V01)).status).toBe(200);
});
afterEach(async () => {
  await s.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("reopen and keep: final/ and the pointer stay byte for byte", () => {
  it("reopen → comment → submit → keep: nothing under final/ nor the manifest is touched; comments stay", async () => {
    const before = await frozen();
    const r = await reopen();
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ piece: "reel", changed: true, final: { file: FINAL, source: V01, version: 1, reopened: { newer: null } } });
    expect(await frozen()).toEqual(before);

    const c = await comment();
    expect((await call("POST", `/api/reviews/${(await row(V01)).rid ?? (await s.registry.register(P(V01), {})).entry.rid}/submit`)).status).toBe(200);
    expect(await frozen()).toEqual(before);

    const k = await keep();
    expect(k.status).toBe(200);
    expect(k.json).toMatchObject({ changed: true, final: { reopened: null } });
    expect(await frozen()).toEqual(before);
    expect((await S.readComment(dir1, c.id)).human.status).toBe("open"); // never deleted, never resolved
    expect((await S.readReview(dir1)).state).toBe("reviewing"); // the round was taken back
    expect((await S.readEvents(dir1)).at(-1)).toMatchObject({ type: "review.final_kept", actor: "human", data: { file: FINAL, from: V01, openComments: 1 } });
    // reopened again: the kept comment is there to be sent
    expect((await reopen()).json.changed).toBe(true);
    expect((await row(V01)).review.counts.toProcess).toBe(1);
  });

  it("the list, Publish and the project say the same, derived from one state", async () => {
    const facts = async () => {
      const d = await detail();
      const r = d.reviewables.find((x: { file: string }) => x.file === V01);
      return {
        list: [r.isFinal, r.finalReopened ?? false],
        topbar: !!d.pieces[0].artifacts[0].finalState.reopened,
        publish: [(await pkgVideo()).status, !!(await pkgVideo()).finalState.reopened],
        home: d.project.reopenedFinals ?? 0,
      };
    };
    const asFinal = { list: [true, false], topbar: false, publish: ["final", false], home: 0 };
    expect(await facts()).toEqual(asFinal);
    await reopen();
    expect(await facts()).toEqual({ list: [true, true], topbar: true, publish: ["final", true], home: 1 });
    await keep();
    expect(await facts()).toEqual(asFinal);
  });
});

describe("approving ends the reopening", () => {
  it("a newer version: the old final goes to .previous/, nothing is reopened, the undo is closed", async () => {
    await reopen();
    await fs.writeFile(P(V02), "video-v02");
    const dir2 = (await S.openReview(P(V02))).dir;
    const late = await keep();
    expect(late.status).toBe(409);
    expect(late.json).toMatchObject({ code: "newer_version", newer: "demo_calle_reel_v02.mp4" });
    const r = await approve(V02);
    expect(r.status).toBe(200);
    expect(await fs.readFile(P(FINAL), "utf8")).toBe("video-v02");
    expect(await fs.readFile(P(r.json.replaced), "utf8")).toBe("video-v01");
    expect(await types(dir2)).toContain("review.final_approved");
    expect((await row(V02)).isFinal).toBe(true);
    expect((await row(V01)).finalReopened).toBeUndefined();
    expect((await detail()).project.reopenedFinals).toBeUndefined();
    // v01 is approved again later: the old mark does not come back
    expect((await approve(V01)).status).toBe(200);
    expect((await row(V01)).finalReopened).toBeUndefined();
    expect(await S.readFinalReopened(dir1)).toBeNull();
  });

  it("the same version again: final/ untouched, also with a newer one; open comments still ask first", async () => {
    await reopen();
    await comment();
    await fs.writeFile(P(V02), "video-v02");
    const before = await frozen();
    expect((await approve(V01, { dryRun: true })).json).toMatchObject({ alreadyFinal: true, replaces: null, openComments: 1 });
    expect((await approve(V01)).json).toMatchObject({ code: "open_comments", open: 1 });
    expect((await row(V01)).finalReopened).toBe(true);
    expect((await approve(V01, { acknowledgeOpen: true })).status).toBe(200);
    expect(await frozen()).toEqual(before);
    expect((await row(V01)).finalReopened).toBeUndefined();
    expect(await types()).toContain("review.final_kept");
  });

  it("the producer archived the reopened version: v01 is still named as the final until v02 is approved", async () => {
    await reopen();
    await fs.mkdir(P("entregas/reel/anteriores/review"), { recursive: true });
    const archived = "entregas/reel/anteriores/demo_calle_reel_v01.mp4";
    await fs.rename(P(V01), P(archived));
    await fs.rename(dir1, dirOf(archived));
    await fs.writeFile(P(V02), "video-v02");
    expect(await row(archived)).toMatchObject({ isFinal: true, finalReopened: true });
    expect((await pkgVideo()).finalState).toMatchObject({ source: archived, version: 1, reopened: { newer: "demo_calle_reel_v02.mp4" } });
  });
});

describe("edge cases", () => {
  it("twice, and two devices at once: one event, both 200", async () => {
    const rs = await Promise.all([reopen(), reopen(), reopen()]);
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(rs.filter((r) => r.json.changed)).toHaveLength(1);
    expect((await types()).filter((t) => t === "review.final_reopened")).toHaveLength(1);
    const ks = await Promise.all([keep(), keep()]);
    expect(ks.map((r) => r.status)).toEqual([200, 200]);
    expect((await types()).filter((t) => t === "review.final_kept")).toHaveLength(1);
  });

  it("reopen and approve another version at the same time never leaves the new final reopened", async () => {
    await fs.writeFile(P(V02), "video-v02");
    const [r, a] = await Promise.all([reopen(), approve(V02)]);
    expect(a.status).toBe(200);
    expect([200, 409]).toContain(r.status);
    expect((await detail()).pieces[0].artifacts[0].finalState).toMatchObject({ source: V02, reopened: null });
  });

  it("a version that is no longer the final, or never was: 409 not_final, nothing written", async () => {
    await fs.writeFile(P(V02), "video-v02");
    expect((await reopen(V02)).json).toMatchObject({ code: "not_final", final: V01 });
    await approve(V02);
    const before = await types();
    const r = await reopen(V01);
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ code: "not_final", final: V02 });
    expect(r.json.error).toContain("v02");
    expect((await keep(V01)).status).toBe(409);
    expect(await types()).toEqual(before);
  });

  it("a submitted review goes back to reviewing with a new round; a delivered one with its next version does not", async () => {
    await comment();
    await S.submitReview(dir1);
    expect((await reopen()).status).toBe(200);
    expect(await S.readReview(dir1)).toMatchObject({ state: "reviewing", round: 2 });
    expect((await types()).slice(-2)).toEqual(["review.state", "review.final_reopened"]);
    await keep();
    await S.submitReview(dir1);
    await fs.writeFile(P(V02), "video-v02");
    await S.setReviewState(dir1, "delivered", { nextVideo: P(V02) });
    const before = await types();
    expect((await reopen()).json).toMatchObject({ code: "newer_version" });
    expect(await types()).toEqual(before);
    expect(await S.readFinalReopened(dir1)).toBeNull();
  });

  it("review folder missing: 409 review_missing and no folder is created; the final still reads as final", async () => {
    await fs.rm(dir1, { recursive: true });
    const before = await frozen();
    expect((await reopen()).json).toMatchObject({ code: "review_missing" });
    expect((await keep()).json).toMatchObject({ changed: false });
    await expect(fs.stat(dir1)).rejects.toThrow();
    expect(await frozen()).toEqual(before);
    expect((await detail()).pieces[0].artifacts[0].finalState.reopened).toBeNull();
    // deleted while it was reopened: the final stands, as if kept
    dir1 = (await S.openReview(P(V01))).dir;
    expect((await reopen()).status).toBe(200);
    await fs.rm(dir1, { recursive: true });
    expect((await pkgVideo()).finalState.reopened).toBeNull();
  });

  it("bad input is refused: other files, unsafe paths, unknown keys", async () => {
    expect((await reopen("../x_v01.mp4")).status).toBe(400);
    expect((await reopen("entregas/reel/demo_calle_reel_cover-9x16_a_v01.jpg")).status).toBe(400);
    expect((await reopen("")).status).toBe(400);
    expect((await call("POST", "/api/project/final/reopen", { path: PROJECT, file: V01, force: true })).status).toBe(400);
  });
});

describe("who may: the same guards as approving", () => {
  it("a reviewer gets 403 on both and nothing changes; the owner may; foreign Origin and Host are 403", async () => {
    await s.registry.register(P(V01), {});
    const reviewer = { Host: TS_NAME, Cookie: `${shareCookieName(s.share!)}=${s.share!.key}` };
    const owner = { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=${s.share!.ownerKey}` };
    const before = [await frozen(), await types()];
    expect((await reopen(V01, reviewer)).status).toBe(403);
    expect((await keep(V01, reviewer)).status).toBe(403);
    expect((await reopen(V01, { ...owner, Origin: "http://evil.example.com" })).status).toBe(403);
    expect((await reopen(V01, { ...owner, Host: "evil.example.com" })).status).toBe(403);
    expect((await reopen(V01, { Origin: "http://evil.example.com" })).status).toBe(403);
    expect((await reopen(V01, { Host: TS_NAME })).status).toBe(401);
    expect([await frozen(), await types()]).toEqual(before);
    expect((await reopen(V01, owner)).status).toBe(200);
    expect((await keep(V01, reviewer)).status).toBe(403);
    expect((await row(V01)).finalReopened).toBe(true);
    expect((await keep(V01, owner)).status).toBe(200);
  });
});

describe("the agent", () => {
  it("watch delivers both events; an older CLI skips them and keeps the reopening when it rewrites review.json", async () => {
    const since = await S.lastSeq(dir1);
    await reopen();
    await keep();
    const lines: string[] = [];
    await watchReview({ target: P(V01), since, exitOn: "review.final_kept", actors: ["human", "system"], format: "json", write: async (l) => void lines.push(l), log: () => undefined });
    expect(lines.map((l) => JSON.parse(l).type)).toEqual(["review.final_reopened", "review.final_kept"]);
    expect(JSON.parse(lines[0]).data).toMatchObject({ file: FINAL, from: V01 });
    // what an old CLI does with `review --state`: parse, drop unknown keys, write back
    await reopen();
    await comment();
    await S.submitReview(dir1);
    await S.setReviewState(dir1, "processing");
    expect((await row(V01))).toMatchObject({ finalReopened: true, review: { state: "processing" } });
    expect(Object.keys(JSON.parse(await fs.readFile(path.join(dir1, "review.json"), "utf8"))).some((k) => /reopen/i.test(k))).toBe(false);
  });

  it("a failing event write leaves the review exactly as it was", async () => {
    await comment();
    await S.submitReview(dir1);
    const snap = async () => Promise.all((await fs.readdir(dir1)).filter((n) => n.endsWith(".json") || n.endsWith(".ndjson")).sort().map(async (n) => `${n}:${await fs.readFile(path.join(dir1, n), "utf8")}`));
    const before = await snap();
    const real = fs.appendFile;
    const spy = vi.spyOn(fs, "appendFile").mockImplementation((async (f: never, d: never) => {
      if (String(d).includes("review.final_reopened")) throw Object.assign(new Error("full"), { code: "ENOSPC" });
      return real(f, d);
    }) as never);
    expect((await reopen()).status).toBe(507);
    spy.mockRestore();
    expect(await snap()).toEqual(before);
  });
});
