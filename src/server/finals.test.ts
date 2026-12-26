/**
 * BL-051 / EP-006 N9 — "Approve as final" and the attacks on it. Generic, made-up names only (public repo).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { startServer, type RunningServer } from "./index.js";
import { Registry } from "./registry.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";
import type { FinalOptions } from "./finals.js";
import { finalNameOf, parseAssetName } from "../core/project.js";
import * as S from "../core/store.js";

const PROJECT = "2026-11-20_demo_calle";
const LEGACY = "2026-10-01_demo_antiguo";
const MANIFEST = { schemaVersion: 1, kind: "frameback.project", name: "Demo", extraKey: { keep: true } };
const V07 = "entregas/reel/demo_calle_reel_v07.mp4";
const V06 = "entregas/reel/anteriores/demo_calle_reel_v06.mp4";
const FINAL = "final/reel/demo_calle_reel_final.mp4";
const FINAL_SRT = "final/reel/demo_calle_reel_final.srt";

interface Res {
  status: number;
  body: string;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

function request(port: number, method: string, p: string, headers: Record<string, string> = {}, body?: string): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let json: unknown = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not json */
        }
        resolve({ status: res.statusCode ?? 0, body: text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

let tmp: string;
let root: string;
let proj: string;
const closers: (() => Promise<void> | void)[] = [];
const P = (rel: string) => path.join(proj, ...rel.split("/"));

async function put(rel: string, data: string, base = proj) {
  const abs = path.join(base, ...rel.split("/"));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, data);
}

async function makeRoot(): Promise<void> {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-finals-"));
  root = path.join(tmp, "root");
  proj = path.join(root, PROJECT);
  await fs.mkdir(path.join(proj, "raw"), { recursive: true });
  await fs.writeFile(path.join(proj, "proyecto.json"), JSON.stringify(MANIFEST, null, 2));
  await put(V07, "video-v07");
  await put("entregas/reel/demo_calle_reel_v07.srt", "1\n00:00:00,000 --> 00:00:01,000\nhola\n");
  await put(V06, "video-v06");
  await put("entregas/reel/demo_calle_reel_cover-9x16_b_v02.jpg", "cover-b");
  await put("entregas/reel/demo_calle_reel_cover-9x16_a_v02.jpg", "cover-a");
  await put("entregas/Mi Video Final.mp4", "unclassified");
  await put("raw/clip.mov", "raw");
  // a legacy project (no manifest): brief + edit/
  const legacy = path.join(root, LEGACY);
  await put("brief.md", "# brief", legacy);
  await put("edit/reel_v6.mp4", "legacy", legacy);
}

async function local(finals: FinalOptions = {}): Promise<number> {
  const app = createApp({ registry: new Registry(), root, finals });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(
    () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  );
  return (server.address() as AddressInfo).port;
}

const approve = (port: number, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  request(port, "POST", "/api/project/final", { "Content-Type": "application/json", ...headers }, JSON.stringify({ path: PROJECT, ...body }));

const read = (rel: string) => fs.readFile(P(rel), "utf8");
const exists = (rel: string) => fs.lstat(P(rel)).then(() => true, () => false);
const manifest = async () => JSON.parse(await read("proyecto.json"));
const logLines = async () => (await read(".frameback/project.log.ndjson").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const ls = async (rel: string) => (await fs.readdir(P(rel)).catch(() => [] as string[])).sort();

beforeEach(makeRoot);
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("finalNameOf", () => {
  it("drops the version and the variant letter; the result parses as a final", () => {
    for (const [from, to] of [
      ["demo_calle_reel_v07.mp4", "demo_calle_reel_final.mp4"],
      ["demo_calle_reel-2-backstage_cover-9x16_b_v02.jpg", "demo_calle_reel-2-backstage_cover-9x16_final.jpg"],
      ["demo_calle_yt_b_v100.mov", "demo_calle_yt_final.mov"],
      ["demo_calle_reel_post_v02.md", "demo_calle_reel_post_final.md"],
    ]) {
      const p = parseAssetName(from);
      expect(p.ok).toBe(true);
      const name = finalNameOf((p as { asset: Parameters<typeof finalNameOf>[0] }).asset);
      expect(name).toBe(to);
      const back = parseAssetName(name);
      expect(back.ok && back.asset.final).toBe(true);
    }
  });
});

describe("AC1 · approve copies to final/<piece>/ (+ .srt), writes the pointer and a log line", () => {
  it("copies v07 and its .srt, keeps the source, records `finals` with `from`, logs, keeps unknown manifest keys", async () => {
    const port = await local();
    const r = await approve(port, { file: V07 });
    expect(r.status, r.body).toBe(200);
    expect(r.json).toMatchObject({ piece: "reel", artifact: "video", replaced: null, final: { file: FINAL, from: V07, srt: FINAL_SRT } });
    expect(await read(FINAL)).toBe("video-v07");
    expect(await read(FINAL_SRT)).toContain("hola");
    expect(await read(V07)).toBe("video-v07"); // copied, not moved
    expect(await ls("final/reel")).toEqual(["demo_calle_reel_final.mp4", "demo_calle_reel_final.srt"]); // no temp left
    const m = await manifest();
    expect(m.finals.reel.video).toEqual({ file: FINAL, from: V07, at: r.json.final.at, srt: FINAL_SRT, sha256: createHash("sha256").update(await fs.readFile(P(V07))).digest("hex") });
    expect(m.extraKey).toEqual({ keep: true });
    expect(m.name).toBe("Demo");
    const log = await logLines();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actor: "human", principal: "local", action: "final", from: V07, to: FINAL, srt: FINAL_SRT, replaced: null });
    expect(r.body).not.toContain(tmp);
    // GET /api/project shows the pointer
    const d = await request(port, "GET", `/api/project?path=${PROJECT}`);
    const reel = d.json.pieces.find((p: { id: string }) => p.id === "reel");
    expect(reel.artifacts.find((a: { artifact: string }) => a.artifact === "video").final).toMatchObject({ file: FINAL, from: V07 });
    expect(d.json.project.hasFinal).toBe(true);
  });

  it("a previous version can be approved too; a cover variant drops its letter and has no .srt", async () => {
    const port = await local();
    expect((await approve(port, { file: V06 })).json.final).toMatchObject({ file: FINAL, from: V06 });
    expect(await read(FINAL)).toBe("video-v06");
    const c = await approve(port, { file: "entregas/reel/demo_calle_reel_cover-9x16_b_v02.jpg" });
    expect(c.status, c.body).toBe(200);
    expect(c.json).toMatchObject({ piece: "reel", artifact: "cover-9x16", final: { file: "final/reel/demo_calle_reel_cover-9x16_final.jpg" } });
    expect(c.json.final.srt).toBeUndefined();
    expect(await read("final/reel/demo_calle_reel_cover-9x16_final.jpg")).toBe("cover-b");
    const m = await manifest();
    expect(Object.keys(m.finals.reel).sort()).toEqual(["cover-9x16", "video"]);
  });

  it("dryRun says what would happen and writes nothing", async () => {
    const port = await local();
    const before = await read("proyecto.json");
    const r = await approve(port, { file: V07, dryRun: true });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ dryRun: true, piece: "reel", artifact: "video", from: V07, to: FINAL, srt: FINAL_SRT, replaces: null, openComments: 0, seen: `sha256:${createHash("sha256").update("video-v07").digest("hex")}`, variant: null, choice: null });
    expect(await exists("final")).toBe(false);
    expect(await exists(".frameback")).toBe(false);
    expect(await read("proyecto.json")).toBe(before);
  });

  it("works with the rename fallback when the file system has no hard links", async () => {
    const port = await local({ link: async () => { throw Object.assign(new Error("no links"), { code: "EPERM" }); } });
    expect((await approve(port, { file: V07 })).status).toBe(200);
    expect(await read(FINAL)).toBe("video-v07");
    expect(await ls("final/reel")).toEqual(["demo_calle_reel_final.mp4", "demo_calle_reel_final.srt"]);
  });
});

describe("stale temp copies", () => {
  it("the next approval sweeps temp copies older than 24 h left by a crash; fresh ones and other dot-files stay", async () => {
    await put("final/reel/.demo_calle_reel_final.mp4.0123456789abcdef.tmp", "old");
    await put("final/reel/.demo_calle_reel_final.mp4.fedcba9876543210.tmp", "fresh");
    await put("final/reel/.keepme", "x");
    const old = (Date.now() - 25 * 3_600_000) / 1000;
    await fs.utimes(P("final/reel/.demo_calle_reel_final.mp4.0123456789abcdef.tmp"), old, old);
    const port = await local();
    expect((await approve(port, { file: V07 })).status).toBe(200);
    const names = await ls("final/reel");
    expect(names).not.toContain(".demo_calle_reel_final.mp4.0123456789abcdef.tmp");
    expect(names).toContain(".demo_calle_reel_final.mp4.fedcba9876543210.tmp");
    expect(names).toContain(".keepme");
  });
});

describe("BL-090 · one final folder per piece; the flat layout is still read", () => {
  it("each piece gets its own final/<piece>/ (several reels of one long form)", async () => {
    const port = await local();
    await put("entregas/reel-1-hook/demo_calle_reel-1-hook_v02.mp4", "hook-v02");
    await put("entregas/reel-2-consejo/anteriores/demo_calle_reel-2-consejo_v01.mp4", "consejo-v01");
    const a = await approve(port, { file: "entregas/reel-1-hook/demo_calle_reel-1-hook_v02.mp4" });
    expect(a.status, a.body).toBe(200);
    expect(a.json).toMatchObject({ piece: "reel-1-hook", final: { file: "final/reel-1-hook/demo_calle_reel-1-hook_final.mp4" } });
    const b = await approve(port, { file: "entregas/reel-2-consejo/anteriores/demo_calle_reel-2-consejo_v01.mp4" });
    expect(b.json.final.file).toBe("final/reel-2-consejo/demo_calle_reel-2-consejo_final.mp4");
    expect(await ls("final")).toEqual(["reel-1-hook", "reel-2-consejo"]);
    const m = await manifest();
    expect(Object.keys(m.finals).sort()).toEqual(["reel-1-hook", "reel-2-consejo"]);
  });

  it("a file in the wrong piece folder is not approvable (400 not_versioned)", async () => {
    const port = await local();
    await put("entregas/yt/demo_calle_reel_v08.mp4", "misplaced");
    const r = await approve(port, { file: "entregas/yt/demo_calle_reel_v08.mp4" });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("not_versioned");
  });

  it("flat compat: a flat source still approves (into final/<piece>/) and a flat final of the same artifact is moved aside, never overwritten", async () => {
    const fixed = new Date("2026-11-22T11:00:00.000Z");
    const port = await local({ now: () => fixed });
    await put("entregas/demo_calle_reel_v08.mp4", "flat-v08");
    // a pre BL-090 approval: flat final + its pointer, and a hand-made file under the same name in final/reel/
    await put("final/demo_calle_reel_final.mp4", "old-flat-final");
    await put(FINAL, "piece-final");
    await fs.writeFile(P("proyecto.json"), JSON.stringify({ ...MANIFEST, finals: { reel: { video: { file: "final/demo_calle_reel_final.mp4", from: "entregas/demo_calle_reel_v06.mp4", at: "2026-11-01T00:00:00.000Z" } } } }, null, 2));
    const r = await approve(port, { file: "entregas/demo_calle_reel_v08.mp4" });
    expect(r.status, r.body).toBe(200);
    expect(r.json.final).toMatchObject({ file: FINAL, from: "entregas/demo_calle_reel_v08.mp4" });
    expect(await read(FINAL)).toBe("flat-v08");
    const prev = "final/reel/.previous/2026-11-22T11-00-00.000Z";
    expect(await ls(prev)).toEqual(["demo_calle_reel_final.mp4", "legacy-demo_calle_reel_final.mp4"]);
    expect(await read(`${prev}/demo_calle_reel_final.mp4`)).toBe("piece-final");
    expect(await read(`${prev}/legacy-demo_calle_reel_final.mp4`)).toBe("old-flat-final");
    expect(await exists("final/demo_calle_reel_final.mp4")).toBe(false);
    expect((await manifest()).finals.reel.video.file).toBe(FINAL);
  });
});

describe("AC2 · re-approving moves the previous copy to final/.previous/<iso>/ (nothing is deleted)", () => {
  it("v06 then v07: the v06 copy and its .srt move to .previous; the pointer and log name it", async () => {
    let t = Date.parse("2026-11-22T10:00:00.000Z");
    const port = await local({ now: () => new Date((t += 1000)) });
    await put("entregas/reel/anteriores/demo_calle_reel_v06.srt", "srt-v06");
    expect((await approve(port, { file: V06 })).status).toBe(200);
    const r = await approve(port, { file: V07 });
    expect(r.status, r.body).toBe(200);
    expect(r.json.replaced).toBe("final/reel/.previous/2026-11-22T10-00-02.000Z/demo_calle_reel_final.mp4");
    expect(await read(FINAL)).toBe("video-v07");
    expect(await read(r.json.replaced)).toBe("video-v06");
    expect(await read("final/reel/.previous/2026-11-22T10-00-02.000Z/demo_calle_reel_final.srt")).toBe("srt-v06");
    expect((await manifest()).finals.reel.video.from).toBe(V07);
    const log = await logLines();
    expect(log).toHaveLength(2);
    expect(log[1].replaced).toBe(r.json.replaced);
    expect(log[1].moved.sort()).toEqual(["final/reel/.previous/2026-11-22T10-00-02.000Z/demo_calle_reel_final.mp4", "final/reel/.previous/2026-11-22T10-00-02.000Z/demo_calle_reel_final.srt"]);
    // the sources are untouched
    expect(await read(V06)).toBe("video-v06");
    expect(await read(V07)).toBe("video-v07");
  });

  it("a file the producer left under the final name is never overwritten: it moves to .previous", async () => {
    const port = await local();
    await put(FINAL, "hand-made");
    const pre = await approve(port, { file: V07, dryRun: true });
    expect(pre.json.replaces).toBe(FINAL);
    const r = await approve(port, { file: V07 });
    expect(r.status).toBe(200);
    expect(await read(FINAL)).toBe("video-v07");
    expect(await read(r.json.replaced)).toBe("hand-made");
  });

  it("the same second twice never collides: the .previous folder gets a suffix", async () => {
    const fixed = new Date("2026-11-22T10:00:00.000Z");
    const port = await local({ now: () => fixed });
    for (const f of [V06, V07, V06]) expect((await approve(port, { file: f })).status).toBe(200);
    expect(await ls("final/reel/.previous")).toEqual(["2026-11-22T10-00-00.000Z", "2026-11-22T10-00-00.000Z-2"]);
    expect(await read(FINAL)).toBe("video-v06");
  });
});

describe("AC3 · open comments → 409 unless acknowledged", () => {
  it("409 open_comments with the count; acknowledgeOpen proceeds; resolved comments do not block", async () => {
    const { dir } = await S.openReview(P(V07));
    const c1 = await S.createComment(dir, { anchor: { time: { start: 1 } }, category: "cut", body: "tighten" });
    await S.createComment(dir, { anchor: { time: { start: 2 } }, category: "cut", body: "louder" });
    const port = await local();
    const r = await approve(port, { file: V07 });
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ code: "open_comments", open: 2 });
    expect(await exists("final")).toBe(false);
    expect((await approve(port, { file: V07, dryRun: true })).json.openComments).toBe(2);
    await S.setHumanStatus(dir, c1.id, "resolved");
    expect((await approve(port, { file: V07 })).json).toMatchObject({ code: "open_comments", open: 1 });
    const ok = await approve(port, { file: V07, acknowledgeOpen: true });
    expect(ok.status, ok.body).toBe(200);
    expect(await read(FINAL)).toBe("video-v07");
  });

  it("BL-158: messages the agent opened before this version do not count, and are not rewritten; a question or a reply does", async () => {
    const { dir } = await S.openReview(P(V07));
    const info = await S.openAgentComment(dir, "Here are three covers.");
    const file = path.join(dir, "comments", `${info.id}.json`);
    const before = await fs.readFile(file, "utf8");
    const port = await local();
    const open = async () => (await approve(port, { file: V07, dryRun: true })).json.openComments;
    expect(await open()).toBe(0);
    expect(await fs.readFile(file, "utf8")).toBe(before);
    await S.addThreadMessage(dir, info.id, "human", "use the second one");
    expect(await open()).toBe(1);
    await S.addThreadMessage(dir, info.id, "agent", "ok");
    expect(await open()).toBe(1); // saying it is not doing it
    await S.updateCommentAgent(dir, info.id, { status: "applied", seenMessages: 3 });
    expect(await open()).toBe(0);
    await S.addThreadMessage(dir, info.id, "human", "and the title in blue");
    expect(await open()).toBe(1);
    await S.updateCommentAgent(dir, info.id, { reply: "ok" });
    await S.updateCommentAgent(dir, info.id, { status: "needs_info" });
    expect(await open()).toBe(1);
    await S.updateCommentAgent(dir, info.id, { status: "applied", seenMessages: 4 });
    expect(await open()).toBe(0);
    const question = await S.openAgentComment(dir, "Which one?", { asks: true });
    expect((await approve(port, { file: V07 })).json).toMatchObject({ code: "open_comments", open: 1 });
    await S.submitReview(dir); // closing works on a locked round too
    const [review, seq] = [await S.readReview(dir), await S.lastSeq(dir)];
    const closed = await S.setHumanStatus(dir, question.id, "resolved_by_human");
    expect(closed.agent).toEqual(question.agent); // no work for the agent
    expect(await S.readReview(dir)).toEqual(review); // no round, no approval
    expect(await S.readEvents(dir, seq)).toMatchObject([{ type: "comment.human_status", actor: "human", data: { status: "resolved_by_human" } }]);
    expect((await approve(port, { file: V07 })).status).toBe(200);
  });
});

describe("AC4 · template required; only versioned files", () => {
  it("a legacy project (no proyecto.json) → 409 template_required; nothing is created there", async () => {
    const port = await local();
    const r = await request(port, "POST", "/api/project/final", { "Content-Type": "application/json" }, JSON.stringify({ path: LEGACY, file: "edit/reel_v6.mp4" }));
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("template_required");
    expect(r.json.error).toMatch(/Adopt the template first/);
    expect((await fs.readdir(path.join(root, LEGACY))).sort()).toEqual(["brief.md", "edit"]);
  });

  it("an invalid manifest → 409 invalid_manifest", async () => {
    await fs.writeFile(P("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", layout: { final: "../x" } }));
    const port = await local();
    const r = await approve(port, { file: V07 });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("invalid_manifest");
  });

  it("unclassified, final, sidecar, raw, workshop, missing → 400/404 and nothing written", async () => {
    await put(FINAL, "existing-final");
    await put("edit/demo_calle_reel_v03.mp4", "ws");
    const port = await local();
    for (const file of ["entregas/Mi Video Final.mp4", FINAL, "entregas/reel/demo_calle_reel_v07.srt", "raw/clip.mov", "edit/demo_calle_reel_v03.mp4", "proyecto.json", "entregas"]) {
      const r = await approve(port, { file });
      expect(r.status, file).toBe(400);
      expect(r.json.code, file).toBe("not_versioned");
    }
    expect((await approve(port, { file: "entregas/reel/demo_calle_reel_v99.mp4" })).status).toBe(404);
    expect(await ls("final/reel")).toEqual(["demo_calle_reel_final.mp4"]);
    expect(await read(FINAL)).toBe("existing-final");
  });
});

describe("AC5 · lock, concurrency and no space", () => {
  it("two simultaneous approvals are serialized: one wins, the other is kept in .previous, manifest matches the disk", async () => {
    const port = await local();
    const [a, b] = await Promise.all([approve(port, { file: V06 }), approve(port, { file: V07 })]);
    expect(a.status, a.body).toBe(200);
    expect(b.status, b.body).toBe(200);
    const m = await manifest();
    const winner = await read(FINAL);
    expect(winner).toBe(m.finals.reel.video.from === V07 ? "video-v07" : "video-v06");
    const prev = await ls("final/reel/.previous");
    expect(prev).toHaveLength(1);
    const kept = await read(`final/reel/.previous/${prev[0]}/demo_calle_reel_final.mp4`);
    expect(new Set([winner, kept])).toEqual(new Set(["video-v06", "video-v07"]));
    expect(await logLines()).toHaveLength(2);
    expect((await ls("final/reel")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(await exists(".frameback/.lock")).toBe(false);
  });

  it("not enough free space → 507 before anything is created", async () => {
    const port = await local({ freeBytes: async () => 1024 });
    const before = await read("proyecto.json");
    const r = await approve(port, { file: V07 });
    expect(r.status).toBe(507);
    expect(r.json.code).toBe("no_space");
    expect(await exists("final")).toBe(false);
    expect(await exists(".frameback")).toBe(false);
    expect(await read("proyecto.json")).toBe(before);
  });

  it("ENOSPC while copying the .srt → 507, no temp files, no final, manifest unchanged", async () => {
    const enospc = () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
    const port = await local({ faults: { copy: (k) => (k === "srt" ? enospc() : undefined) } });
    const before = await read("proyecto.json");
    const r = await approve(port, { file: V07 });
    expect(r.status).toBe(507);
    expect(await ls("final/reel")).toEqual([]);
    expect(await read("proyecto.json")).toBe(before);
    expect(await logLines()).toEqual([]);
  });

  it("ENOSPC when writing the manifest → 507 and everything rolled back (previous final back in place)", async () => {
    const good = await local();
    expect((await approve(good, { file: V06 })).status).toBe(200);
    const before = await read("proyecto.json");
    const port = await local({ faults: { beforeManifest: () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); } } });
    const r = await approve(port, { file: V07 });
    expect(r.status).toBe(507);
    expect(await read(FINAL)).toBe("video-v06");
    expect(await ls("final/reel/.previous")).toEqual([]);
    expect(await read("proyecto.json")).toBe(before);
    expect(await logLines()).toHaveLength(1);
    expect((await ls("final/reel")).filter((n) => n.startsWith("."))).toEqual([".previous"]);
  });
});

describe("attacks", () => {
  it("traversal, absolute, encoded, NUL and backslash paths → 400; nothing outside the project is written", async () => {
    const port = await local();
    for (const file of ["../2026-10-01_demo_antiguo/edit/reel_v6.mp4", "/etc/passwd", "entregas/%2e%2e/%2e%2e/x_v01.mp4", "entregas/a\u0000_v01.mp4", "entregas\\demo_calle_reel_v07.mp4", "./entregas/demo_calle_reel_v07.mp4", ""]) {
      const r = await approve(port, { file });
      expect(r.status, JSON.stringify(file)).toBe(400);
    }
    for (const p of ["..", "/tmp", "../root", `${PROJECT}/../${LEGACY}`, "nope"]) {
      const r = await request(port, "POST", "/api/project/final", { "Content-Type": "application/json" }, JSON.stringify({ path: p, file: V07 }));
      expect([400, 403, 404], p).toContain(r.status);
    }
    expect(await exists("final")).toBe(false);
  });

  it("a symlinked source or a final/ symlink that leaves the project → 403, nothing written outside", async () => {
    const outside = path.join(tmp, "outside");
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, "secret.mp4"), "secret");
    await fs.symlink(path.join(outside, "secret.mp4"), P("entregas/reel/demo_calle_reel_v08.mp4"));
    const port = await local();
    expect((await approve(port, { file: "entregas/reel/demo_calle_reel_v08.mp4" })).status).toBe(403);
    // symlink inside the project pointing to another project file: refused too (only real files are approved)
    await fs.symlink(P(V07), P("entregas/reel/demo_calle_reel_v09.mp4"));
    expect((await approve(port, { file: "entregas/reel/demo_calle_reel_v09.mp4" })).status).toBe(403);
    // final/ → outside
    await fs.symlink(outside, P("final"));
    const r = await approve(port, { file: V07 });
    expect(r.status).toBe(403);
    expect(r.body).not.toContain(tmp);
    expect((await fs.readdir(outside)).sort()).toEqual(["secret.mp4"]);
  });

  it("a .frameback symlink is refused (the lock and log never land outside)", async () => {
    const outside = path.join(tmp, "outside2");
    await fs.mkdir(outside);
    await fs.symlink(outside, P(".frameback"));
    const port = await local();
    expect((await approve(port, { file: V07 })).status).toBe(403);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it("extra body keys, wrong types, non-JSON → 400; foreign Origin / Host → 403", async () => {
    const port = await local();
    expect((await approve(port, { file: V07, acknowledgeOpen: "yes" })).status).toBe(400);
    expect((await approve(port, { file: V07, force: true })).status).toBe(400);
    expect((await request(port, "POST", "/api/project/final", { "Content-Type": "text/plain" }, JSON.stringify({ path: PROJECT, file: V07 }))).status).toBe(400);
    expect((await approve(port, { file: V07 }, { Origin: "http://evil.example" })).status).toBe(403);
    expect((await approve(port, { file: V07 }, { Host: "evil.example" })).status).toBe(403);
    expect(await exists("final")).toBe(false);
  });

  it("without a root → 404 no_root", async () => {
    const app = createApp({ registry: new Registry() });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const r = await approve((server.address() as AddressInfo).port, { file: V07 });
    expect(r.status).toBe(404);
    expect(r.json.code).toBe("no_root");
  });
});

describe("principals: owner and local approve; reviewer 403", () => {
  const TS_NAME = "review-mac.example.ts.net";
  const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };
  const servers: RunningServer[] = [];
  afterAll(async () => {
    await Promise.all(servers.map((s) => s.close()));
  });

  it("owner over the network → 200 (logged as owner); reviewer → 403; no key → 401", async () => {
    const s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET, root });
    servers.push(s);
    const owner = { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=${s.share!.ownerKey}` };
    const reviewer = { Host: TS_NAME, Cookie: `${shareCookieName(s.share!)}=${s.share!.key}` };
    expect((await approve(s.port, { file: V07 }, reviewer)).status).toBe(403);
    expect((await approve(s.port, { file: V07, dryRun: true }, reviewer)).status).toBe(403);
    expect((await approve(s.port, { file: V07 }, { Host: TS_NAME })).status).toBe(401);
    expect(await exists("final")).toBe(false);
    const r = await approve(s.port, { file: V07 }, owner);
    expect(r.status, r.body).toBe(200);
    expect(r.body).not.toContain(tmp);
    expect((await logLines())[0].principal).toBe("owner");
  });
});

describe("what was seen is what is approved", () => {
  const COVER_A = "entregas/reel/demo_calle_reel_cover-9x16_a_v02.jpg";
  const look = async (port: number, file: string) => (await approve(port, { path: PROJECT, file, dryRun: true })).json;

  it.each([[COVER_A, "cover-9x16"], [V07, "video"], ["entregas/reel/demo_calle_reel_post_v01.md", "post"]])("%s: changed in place between looking and confirming → 409, nothing approved; looked at again, it is", async (file, artifact) => {
    await put(file, "seen-1234");
    const port = await local();
    const { seen } = await look(port, file);
    const before = await fs.stat(P(file));
    await fs.writeFile(P(file), "other-123"); // same size, same date
    await fs.utimes(P(file), before.atime, before.mtime);
    const body = { path: PROJECT, file, seen, choice: null, acknowledgeOpen: true };
    const r = await approve(port, body);
    expect([r.status, r.json.code]).toEqual([409, "file_changed"]);
    expect(JSON.parse(await fs.readFile(P("proyecto.json"), "utf8")).finals).toBeUndefined();
    expect(await fs.readdir(P("final/reel")).catch(() => [])).toEqual([]);
    const again = await look(port, file);
    const ok = await approve(port, { ...body, seen: again.seen });
    expect(ok.status, ok.body).toBe(200);
    expect(ok.json.artifact).toBe(artifact);
    expect(await fs.readFile(P(ok.json.final.file), "utf8")).toBe("other-123");
  });

  it("changed after it was checked and before it is copied: the copy is what is checked", async () => {
    const { approveFinal } = await import("./finals.js");
    const { projectRefs, ProjectIndex } = await import("./projects.js");
    const [{ abs, dp }] = (await projectRefs(new ProjectIndex(root))).filter((x) => x.dp.path === PROJECT);
    const { seen } = (await approveFinal(abs, dp, { file: COVER_A, dryRun: true, principal: "local" })) as { seen: string };
    const freeBytes = async () => { await fs.writeFile(P(COVER_A), "cover-X"); return 1e12; }; // runs between both
    await expect(approveFinal(abs, dp, { file: COVER_A, seen, principal: "local" }, { freeBytes })).rejects.toMatchObject({ code: "file_changed" });
    expect(await fs.readdir(P("final/reel"))).toEqual([]);
  });

  it("a large video goes by its size, date and file, without reading it whole", async () => {
    await fs.truncate(P(V07), 200 * 1024 ** 2);
    const port = await local();
    const t = Date.now();
    const { seen } = await look(port, V07);
    expect(Date.now() - t).toBeLessThan(1000);
    expect(seen).toMatch(/^stat:/);
    const fh = await fs.open(P(V07), "r+");
    const st = await fh.stat();
    await fh.write("changed", 100 * 1024 ** 2);
    await fh.close();
    await fs.utimes(P(V07), st.atime, st.mtime);
    expect((await approve(port, { path: PROJECT, file: V07, seen })).json.code).toBe("file_changed");
    const ok = await approve(port, { path: PROJECT, file: V07, seen: (await look(port, V07)).seen });
    expect(ok.status, ok.body).toBe(200);
  });

  it.each([[COVER_A, 0], [V07, 0], [V07, 40]])("%s (%i MB): a version that is the final and whose file changed is offered again, and the earlier one is kept", async (file, mb) => {
    const big = async (text: string) => { await put(file, text); if (mb) await fs.truncate(P(file), mb * 1024 ** 2); };
    await big("the first");
    const port = await local();
    const body = { path: PROJECT, file, acknowledgeOpen: true };
    const { final } = (await approve(port, body)).json;
    expect(await look(port, file)).toMatchObject({ alreadyFinal: true, replaces: null });
    await big("other one");
    const now = await look(port, file);
    expect(now).toMatchObject({ changedSinceFinal: true, replaces: final.file });
    expect(now.alreadyFinal).toBeUndefined();
    expect((await read(final.file)).slice(0, 9)).toBe("the first");
    const ok = await approve(port, { ...body, seen: now.seen });
    expect(ok.status, ok.body).toBe(200);
    expect((await read(final.file)).slice(0, 9)).toBe("other one");
    expect((await read(ok.json.replaced)).slice(0, 9)).toBe("the first");
    expect(await look(port, file)).toMatchObject({ alreadyFinal: true });
  });

  it("the file is only shown if it is the one that was checked", async () => {
    const port = await local();
    const { seen } = await look(port, COVER_A);
    const show = (range?: string) => request(port, "GET", `/media/project/file?path=${PROJECT}&file=${encodeURIComponent(COVER_A)}&seen=${encodeURIComponent(seen)}`, range ? { Range: range } : {});
    expect(await show()).toMatchObject({ status: 200, body: "cover-a" });
    expect(await show("bytes=0-4")).toMatchObject({ status: 206, body: "cover" });
    await put(COVER_A, "cover-z");
    expect(await show()).toMatchObject({ status: 409, json: { code: "file_changed" } });
  });

  it("the choice changed from A to B while looking at A → 409; confirmed knowing it, it goes", async () => {
    const { setChoice } = S;
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
    for (const v of ["a", "b"]) await fs.writeFile(P(`entregas/reel/demo_calle_reel_cover-9x16_${v}_v02.jpg`), jpg);
    const port = await local();
    const dir = P("entregas/reel/review/demo_calle_reel_cover-9x16_v02");
    const opened = await request(port, "POST", "/api/project/open-review", { "Content-Type": "application/json" }, JSON.stringify({ path: PROJECT, file: COVER_A }));
    expect(opened.status, opened.body).toBeLessThan(300);
    await setChoice(dir, "a");
    const first = await look(port, COVER_A);
    expect(first).toMatchObject({ variant: "a", choice: "a" });
    await setChoice(dir, "b");
    const body = { path: PROJECT, file: COVER_A, seen: first.seen, choice: first.choice };
    expect((await approve(port, body)).json).toMatchObject({ code: "choice_changed", choice: "b" });
    expect((await look(port, COVER_A)).choice).toBe("b");
    expect((await approve(port, { ...body, choice: "b" })).status).toBe(200);
  });

  it("who does not say what was seen approves as always", async () => {
    const port = await local();
    expect((await approve(port, { path: PROJECT, file: COVER_A })).status).toBe(200);
  });
});
