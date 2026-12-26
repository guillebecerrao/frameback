/**
 * BL-058 (EP-004 P2, PROTOCOL §10) — the server of publishing asset reviews: open/create an image-set or post review
 * (variants by name, own counter, carry-over), the asset view, variant/post media (extension + magic bytes, confined,
 * bounded), comments that must fit the subject, choosing a variant (`choice.set`), reviewer scope and the version chain.
 * Runs on temp copies of `src/core/__fixtures__/assets/` (made-up names only).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cpSync, rmSync, promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startServer, type RunningServer } from "./index.js";
import { Registry } from "./registry.js";
import type { ShareNetwork } from "./share.js";
import { ASSET_ATTACK_FILES, ASSET_FIXTURES, ASSET_PROJECT } from "../core/__fixtures__/assets/index.js";
import { fingerprintVideo, readEvents, readReview, resolveChainVideo, resolvePreviousReviewDir, reviewDirForVideo, type Review, type ReviewBundle } from "../core/index.js";

const PROJECT_NAME = path.basename(ASSET_PROJECT);
const PIECE = "entregas/reel-1-hook";
const COVER_V02 = "ia_charla_reel-1-hook_cover-9x16_v02";
const COVER_V01 = "ia_charla_reel-1-hook_cover-9x16_v01";
const POST_V01 = "ia_charla_reel-1-hook_post_v01";
const file = (root: string, name: string) => path.join(root, PROJECT_NAME, PIECE, name);

let tmp: string;
const servers: RunningServer[] = [];
let n = 0;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-assets-"));
});
afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
  await fs.rm(tmp, { recursive: true, force: true });
});

/** A fresh copy of the asset fixture project under `<tmp>/<k>/` (the projects root). */
function copyRoot(opts: { dropCoverV02Review?: boolean } = {}): string {
  const root = path.join(tmp, `r${++n}`);
  cpSync(path.join(ASSET_FIXTURES, "project"), root, { recursive: true });
  if (opts.dropCoverV02Review) rmSync(path.join(root, PROJECT_NAME, PIECE, "review", COVER_V02), { recursive: true, force: true });
  return root;
}

interface Raw {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}
function raw(port: number, p: string, headers: Record<string, string>, opts: { method?: string; body?: string } = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method: opts.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}
const json = <T = any>(r: Raw): T => JSON.parse(r.body.toString()) as T;
type Call = (p: string, o?: { method?: string; json?: unknown; headers?: Record<string, string> }) => Promise<Raw>;
const local = (s: RunningServer): Call => (p, o = {}) =>
  raw(s.port, p, { Host: `127.0.0.1:${s.port}`, ...(o.json !== undefined ? { "Content-Type": "application/json" } : {}), ...o.headers }, { method: o.method, body: o.json !== undefined ? JSON.stringify(o.json) : undefined });

async function serve(root: string, extra: Parameters<typeof startServer>[0] = {}): Promise<RunningServer> {
  const s = await startServer({ port: 0, serveWeb: false, root, ...extra });
  servers.push(s);
  return s;
}
async function register(s: RunningServer, abs: string): Promise<{ rid: string; carried: number; warnings: string[] }> {
  const r = await local(s)("/api/reviews", { method: "POST", json: { video: abs } });
  expect(r.status, r.body.toString()).toBe(200);
  return json(r);
}
const comment = (anchor: unknown, extra: Record<string, unknown> = {}) => ({ comment: { anchor, category: "framing", body: "x", ...extra } });

// ------------------------------------------------------------------ open / create --

describe("AC1 · opening a cover creates one image-set review per artifact + version", () => {
  let root: string;
  let reg: Registry;
  beforeAll(() => {
    root = copyRoot({ dropCoverV02Review: true });
    reg = new Registry();
  });

  it("variants a|b|c with a fingerprint each; previous = v01 by its own counter; open comments carried", async () => {
    const { entry, prepared } = await reg.register(file(root, "ia_charla_reel-1-hook_cover-9x16_b_v02.jpg"));
    expect(entry.rid).toBe(COVER_V02);
    expect(entry.reviewDir).toBe(path.join(root, PROJECT_NAME, PIECE, "review", COVER_V02));
    expect(prepared.created).toBe(true);
    const r = await readReview(entry.reviewDir);
    expect(r.subject?.kind).toBe("image-set");
    if (r.subject?.kind !== "image-set") throw new Error("unreachable");
    expect(r.subject.artifact).toBe("cover-9x16");
    expect(r.subject.variants.map((v) => [v.id, v.file])).toEqual([
      ["a", "../../ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"],
      ["b", "../../ia_charla_reel-1-hook_cover-9x16_b_v02.jpg"],
      ["c", "../../ia_charla_reel-1-hook_cover-9x16_c_v02.png"],
    ]);
    for (const v of r.subject.variants) {
      expect(v.fingerprint).toEqual(await fingerprintVideo(path.resolve(entry.reviewDir, v.file)));
      expect([v.width, v.height]).toEqual([90, 160]); // read from the jpg/png headers
    }
    expect(r.video.file).toBe("../../ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"); // mirrors the primary (first) variant
    expect(r.timeline).toBeNull();
    expect(r.script).toBeNull();
    expect(r.choice).toBeNull(); // carry-over never copies the choice of v01 (b)
    expect(r.previous).toBe(COVER_V01);
    expect(prepared.carried).toBe(3);
    const events = await readEvents(entry.reviewDir);
    expect(events[0]).toMatchObject({ type: "review.opened", data: { subject: "image-set" } });
    expect(events.filter((e) => e.type === "comment.carried")).toHaveLength(3);
  });

  it("any variant of the same version is the same review (idempotent)", async () => {
    const a = await reg.register(file(root, "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"));
    const c = await reg.register(file(root, "ia_charla_reel-1-hook_cover-9x16_c_v02.png"));
    expect(a.entry.rid).toBe(COVER_V02);
    expect(c.entry).toBe(a.entry);
    expect(reg.list().filter((e) => e.rid.startsWith(COVER_V02))).toHaveLength(1);
    expect(reg.byVideo(file(root, "ia_charla_reel-1-hook_cover-9x16_b_v02.jpg"))?.rid).toBe(COVER_V02);
  });

  it("a lone file without a letter is variant a; the post text is a post review", async () => {
    const cover = await reg.register(file(root, "ia_charla_reel-1-hook_cover-4x5_v01.jpg"));
    const r = await readReview(cover.entry.reviewDir);
    expect(r.subject).toMatchObject({ kind: "image-set", artifact: "cover-4x5", variants: [{ id: "a", file: "../../ia_charla_reel-1-hook_cover-4x5_v01.jpg" }] });
    const post = await reg.register(file(root, "ia_charla_reel-1-hook_post_v01.md"));
    expect(post.entry.rid).toBe(POST_V01);
    expect((await readReview(post.entry.reviewDir)).subject?.kind).toBe("post");
  });

  it("a variant that appears later is added; a variant that changed is refused (409) unless --force", async () => {
    const d = file(root, "ia_charla_reel-1-hook_cover-9x16_d_v02.jpg");
    await fs.copyFile(file(root, "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"), d);
    const again = await reg.register(d);
    expect(again.prepared.warnings.join(" ")).toMatch(/variant d .* added/);
    const r = await readReview(again.entry.reviewDir);
    expect(r.subject?.kind === "image-set" && r.subject.variants.map((v) => v.id)).toEqual(["a", "b", "c", "d"]);

    const b = file(root, "ia_charla_reel-1-hook_cover-9x16_b_v02.jpg");
    const bytes = await fs.readFile(b);
    await fs.writeFile(b, Buffer.concat([bytes, Buffer.from([0, 0, 0])]));
    await expect(reg.register(b)).rejects.toThrow(/changed after it was opened/);
    const forced = await reg.register(b, { force: true });
    const after = await readReview(forced.entry.reviewDir);
    expect(after.subject?.kind === "image-set" && after.subject.variants.find((v) => v.id === "b")?.fingerprint).toEqual(await fingerprintVideo(b));
    expect((await readEvents(forced.entry.reviewDir)).at(-1)).toMatchObject({ type: "review.video_adopted", data: { files: [expect.objectContaining({ file: "../../ia_charla_reel-1-hook_cover-9x16_b_v02.jpg" })] } });
  });

  it("a lettered and an unlettered file in one artifact + version is refused; svg is never part of a set", async () => {
    const dir = path.join(tmp, `mix${++n}`, "entregas", "reel");
    await fs.mkdir(dir, { recursive: true });
    const jpg = await fs.readFile(file(root, "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"));
    await fs.writeFile(path.join(dir, "x_y_reel_thumb-16x9_v03.jpg"), jpg);
    await fs.writeFile(path.join(dir, "x_y_reel_thumb-16x9_a_v03.jpg"), jpg);
    await expect(reg.register(path.join(dir, "x_y_reel_thumb-16x9_v03.jpg"))).rejects.toThrow(/do not mix a lettered and an unlettered/);
    await fs.rm(path.join(dir, "x_y_reel_thumb-16x9_a_v03.jpg"));
    await fs.copyFile(ASSET_ATTACK_FILES.svg, path.join(dir, "x_y_reel_thumb-16x9_e_v03.svg"));
    const ok = await reg.register(path.join(dir, "x_y_reel_thumb-16x9_v03.jpg"));
    expect(ok.prepared.warnings.join(" ")).toMatch(/never svg/);
    const r = await readReview(ok.entry.reviewDir);
    expect(r.subject?.kind === "image-set" && r.subject.variants.map((v) => v.id)).toEqual(["a"]);
    // only svg / disguised files: nothing to review
    await fs.copyFile(ASSET_ATTACK_FILES.svgAsJpg, path.join(dir, "x_y_reel_thumb-16x9_v04.jpg"));
    await expect(reg.register(path.join(dir, "x_y_reel_thumb-16x9_v04.jpg"))).rejects.toThrow(/none of its variants is a real/);
  });
});

describe("carry-over into a set without the variant", () => {
  it("a carried image target whose variant is gone is flagged missing", async () => {
    const root = copyRoot({ dropCoverV02Review: true });
    await fs.rm(file(root, "ia_charla_reel-1-hook_cover-9x16_b_v02.jpg"));
    const reg = new Registry();
    const { entry } = await reg.register(file(root, "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"));
    const list = (await fs.readdir(path.join(entry.reviewDir, "comments"))).filter((f) => f.endsWith(".json"));
    const targets = await Promise.all(list.map(async (f) => JSON.parse(await fs.readFile(path.join(entry.reviewDir, "comments", f), "utf8")).anchor.target));
    const images = targets.filter((t) => t?.kind === "image");
    expect(images.length).toBeGreaterThan(0);
    for (const t of images) expect(t).toMatchObject({ variant: "b", missing: true });
  });
});

describe("version chain (BL-074/075): assets chain by their own counter", () => {
  it("previous/next of the cover reviews resolve by artifact, not by the video", async () => {
    const root = copyRoot();
    const v02 = path.join(root, PROJECT_NAME, PIECE, "review", COVER_V02);
    const v01 = path.join(root, PROJECT_NAME, PIECE, "anteriores", "review", COVER_V01);
    const prev = await resolveChainVideo(v02, "previous");
    expect(prev?.rel).toBe(`${PIECE}/anteriores/ia_charla_reel-1-hook_cover-9x16_a_v01.jpg`);
    expect(await resolvePreviousReviewDir(v02)).toBe(await fs.realpath(v01));
    const next = await resolveChainVideo(v01, "next");
    expect(next?.rel).toBe(`${PIECE}/ia_charla_reel-1-hook_cover-9x16_a_v02.jpg`);
    expect(reviewDirForVideo(file(root, "ia_charla_reel-1-hook_cover-9x16_c_v02.png"))).toBe(v02);
  });

  it("GET /media/:rid/previous and /next register the other version's asset review", async () => {
    const root = copyRoot();
    const s = await serve(root);
    const { rid } = await register(s, file(root, "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"));
    const prev = await local(s)(`/media/${rid}/previous`);
    expect(prev.status).toBe(302);
    expect(prev.headers.location).toBe(`/?r=${COVER_V01}`);
    const bundle = json<ReviewBundle>(await local(s)(`/api/reviews/${COVER_V01}`));
    expect(bundle.next?.name).toBe("ia_charla_reel-1-hook_cover-9x16_a_v02.jpg");
    expect(bundle.asset).toMatchObject({ kind: "image-set", choice: { variant: "b" } });
  });
});

describe("BL-096 · the version list of an asset review covers the whole chain", () => {
  it("lists the folder of the review and its anteriores/ (v01 archived, v02 current), once per version", async () => {
    const root = copyRoot();
    const s = await serve(root);
    const { rid } = await register(s, file(root, "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"));
    const b = json<ReviewBundle>(await local(s)(`/api/reviews/${rid}`));
    expect(b.versions.map((v) => v.name)).toEqual(["ia_charla_reel-1-hook_cover-9x16_a_v01.jpg", "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"]);
    expect(b.versions.map((v) => v.isCurrent)).toEqual([false, true]);
    // the archived version, seen from its own review, lists the same chain
    const r1 = await register(s, path.join(root, PROJECT_NAME, PIECE, "anteriores", "ia_charla_reel-1-hook_cover-9x16_a_v01.jpg"));
    const old = json<ReviewBundle>(await local(s)(`/api/reviews/${r1.rid}`));
    expect(old.versions.map((v) => v.name)).toEqual(b.versions.map((v) => v.name));
    expect(old.versions.map((v) => v.isCurrent)).toEqual([true, false]);
  });
});

// ------------------------------------------------------------------- HTTP --

describe("AC2/AC3/AC4 · media, choice and comments over HTTP", () => {
  let s: RunningServer;
  let root: string;
  let rid: string;
  let postRid: string;
  let videoRid: string;
  beforeAll(async () => {
    root = copyRoot();
    s = await serve(root);
    rid = (await register(s, file(root, "ia_charla_reel-1-hook_cover-9x16_b_v02.jpg"))).rid;
    postRid = (await register(s, file(root, "ia_charla_reel-1-hook_post_v01.md"))).rid;
    // a plain video review next to them (a placeholder file is enough for the 400s)
    await fs.writeFile(file(root, "ia_charla_reel-1-hook_v03.mp4"), Buffer.alloc(16));
    videoRid = (await register(s, file(root, "ia_charla_reel-1-hook_v03.mp4"))).rid;
  });

  it("the bundle carries the asset view: variants with URLs, the missing slot, the choice; video-only parts are empty", async () => {
    expect(rid).toBe(COVER_V02);
    const b = json<ReviewBundle>(await local(s)(`/api/reviews/${rid}`));
    expect(b.asset).toEqual({
      kind: "image-set",
      artifact: "cover-9x16",
      choice: null,
      variants: [
        { id: "a", name: "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg", url: `/media/${rid}/asset/a`, missing: false, width: 90, height: 160 },
        { id: "b", name: "ia_charla_reel-1-hook_cover-9x16_b_v02.jpg", url: `/media/${rid}/asset/b`, missing: false, width: 90, height: 160 },
        { id: "c", name: "ia_charla_reel-1-hook_cover-9x16_c_v02.png", url: `/media/${rid}/asset/c`, missing: false, width: 90, height: 160 },
        { id: "d", name: "ia_charla_reel-1-hook_cover-9x16_d_v02.jpg", url: `/media/${rid}/asset/d`, missing: true, width: null, height: null },
      ],
    });
    expect(b.timeline).toBeNull();
    expect(b.script).toBeNull();
    expect(b.versions.map((v) => [v.name, v.isCurrent])).toEqual([["ia_charla_reel-1-hook_cover-9x16_a_v01.jpg", false], ["ia_charla_reel-1-hook_cover-9x16_a_v02.jpg", true]]); // BL-096: anteriores/ included
    expect((await local(s)(`/media/${rid}/video`)).status).toBe(404);
    expect((await local(s)(`/api/reviews/${rid}/waveform`)).status).toBe(404);
    // a video review has no `asset`
    expect("asset" in json(await local(s)(`/api/reviews/${videoRid}`))).toBe(false);
  });

  it("GET /media/:rid/asset/:variant serves verified jpg/png only, nosniff; unknown or missing variant → 404", async () => {
    const b = await local(s)(`/media/${rid}/asset/b`);
    expect(b.status).toBe(200);
    expect(b.headers["content-type"]).toBe("image/jpeg");
    expect(b.headers["x-content-type-options"]).toBe("nosniff");
    expect(b.body.equals(await fs.readFile(file(root, "ia_charla_reel-1-hook_cover-9x16_b_v02.jpg")))).toBe(true);
    const c = await local(s)(`/media/${rid}/asset/c`);
    expect(c.status).toBe(200);
    expect(c.headers["content-type"]).toBe("image/png");
    expect((await local(s)(`/media/${rid}/asset/c`, { method: "HEAD" })).status).toBe(200);
    for (const v of ["d", "z", "post", "A", "ab", "..", "%2e%2e"]) expect((await local(s)(`/media/${rid}/asset/${v}`)).status, v).toBe(404);
    expect((await local(s)(`/media/${postRid}/asset/a`)).status).toBe(404);
  });

  it("svg disguised as jpg → 415 (and a missing slot in the view); oversize image → 413", async () => {
    const d = file(root, "ia_charla_reel-1-hook_cover-9x16_d_v02.jpg");
    await fs.copyFile(ASSET_ATTACK_FILES.svgAsJpg, d);
    const res = await local(s)(`/media/${rid}/asset/d`);
    expect(res.status).toBe(415);
    expect(res.body.toString()).not.toContain("<svg");
    expect(json<ReviewBundle>(await local(s)(`/api/reviews/${rid}`)).asset).toMatchObject({ variants: expect.arrayContaining([expect.objectContaining({ id: "d", missing: true })]) });
    // a real jpg header but more than 40 MB (sparse)
    const fh = await fs.open(d, "w");
    await fh.write(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 0, 4, 0);
    await fh.truncate(41 * 1024 * 1024);
    await fh.close();
    expect((await local(s)(`/media/${rid}/asset/d`)).status).toBe(413);
    await fs.rm(d);
    expect((await local(s)(`/media/${rid}/asset/d`)).status).toBe(404);
  });

  it("comment on a region of variant b: 201; unknown variant → 400 invalid_target; wrong kinds → 400", async () => {
    const ok = await local(s)(`/api/reviews/${rid}/comments`, { method: "POST", json: comment({ target: { kind: "image", id: "cover-9x16", variant: "b" }, region: { shape: "rect", x: 0.1, y: 0.6, w: 0.8, h: 0.2 } }) });
    expect(ok.status, ok.body.toString()).toBe(201);
    expect(json(ok).anchor).toMatchObject({ target: { kind: "image", variant: "b" }, region: { shape: "rect" } });
    const bad: [unknown, string][] = [
      [{ target: { kind: "image", id: "cover-9x16", variant: "z" } }, "invalid_target"],
      [{ target: { kind: "image", id: "cover-4x5", variant: "a" } }, "invalid_target"],
      [{ target: { kind: "copy", id: "instagram", quote: "x" } }, "invalid_target"],
      [{ time: { start: 1 } }, "invalid_target"],
      [{ target: { kind: "section", id: "s-hook" } }, "invalid_target"],
    ];
    for (const [anchor, code] of bad) {
      const r = await local(s)(`/api/reviews/${rid}/comments`, { method: "POST", json: comment(anchor) });
      expect(r.status, JSON.stringify(anchor)).toBe(400);
      expect(json(r).code, JSON.stringify(anchor)).toBe(code);
    }
    // a region outside the image is refused like outside the frame
    const out = await local(s)(`/api/reviews/${rid}/comments`, { method: "POST", json: comment({ target: { kind: "image", id: "cover-9x16", variant: "a" }, region: { shape: "rect", x: 0.5, y: 0.5, w: 0.8, h: 0.2 } }) });
    expect(out.status).toBe(400);
    // a video review never accepts image targets or requests
    const onVideo = await local(s)(`/api/reviews/${videoRid}/comments`, { method: "POST", json: comment({ target: { kind: "image", id: "cover-9x16", variant: "a" } }) });
    expect([onVideo.status, json(onVideo).code]).toEqual([400, "invalid_target"]);
    const reqOnVideo = await local(s)(`/api/reviews/${videoRid}/comments`, { method: "POST", json: comment({ time: { start: 0 } }, { request: { kind: "variants", count: 2 } }) });
    expect([reqOnVideo.status, json(reqOnVideo).code]).toEqual([400, "invalid_request"]);
  });

  it("asking for variants: request stored, in the event summary, editable with PATCH; basedOn must exist", async () => {
    const created = await local(s)(`/api/reviews/${rid}/comments`, { method: "POST", json: comment({ target: { kind: "image", id: "cover-9x16", variant: "b" } }, { request: { kind: "variants", count: 3, basedOn: "b" } }) });
    expect(created.status, created.body.toString()).toBe(201);
    const c = json(created);
    expect(c.request).toEqual({ kind: "variants", count: 3, basedOn: "b" });
    const dir = path.join(root, PROJECT_NAME, PIECE, "review", COVER_V02);
    expect((await readEvents(dir)).at(-1)).toMatchObject({ type: "comment.created", commentId: c.id, data: { request: { kind: "variants", count: 3, basedOn: "b" }, target: { variant: "b" } } });
    const patched = await local(s)(`/api/reviews/${rid}/comments/${c.id}`, { method: "PATCH", json: { request: { kind: "variants", count: 2 } } });
    expect(patched.status).toBe(200);
    expect(json(patched)).toMatchObject({ request: { kind: "variants", count: 2 }, human: { revision: 2 } });
    expect((await readEvents(dir)).at(-1)).toMatchObject({ type: "comment.updated", data: { fields: ["request"] } });
    const removed = await local(s)(`/api/reviews/${rid}/comments/${c.id}`, { method: "PATCH", json: { request: null } });
    expect(json(removed).request).toBeNull();
    expect(json(await local(s)(`/api/reviews/${rid}/comments/${c.id}`, { method: "PATCH", json: { request: null } })).human.revision).toBe(3); // no-op
    for (const request of [{ kind: "variants", count: 2, basedOn: "z" }]) {
      const r = await local(s)(`/api/reviews/${rid}/comments`, { method: "POST", json: comment({ scope: "video" }, { request }) });
      expect([r.status, json(r).code]).toEqual([400, "invalid_request"]);
    }
    expect((await local(s)(`/api/reviews/${rid}/comments`, { method: "POST", json: comment({ scope: "video" }, { request: { kind: "variants", count: 7 } }) })).status).toBe(400);
    const onPost = await local(s)(`/api/reviews/${postRid}/comments`, { method: "POST", json: comment({ scope: "video" }, { request: { kind: "variants", count: 1 } }) });
    expect([onPost.status, json(onPost).code]).toEqual([400, "invalid_request"]);
  });

  it("POST /api/reviews/:rid/choice stores the choice and emits choice.set once; null clears; unknown → 400 invalid_choice", async () => {
    const dir = path.join(root, PROJECT_NAME, PIECE, "review", COVER_V02);
    const r = await local(s)(`/api/reviews/${rid}/choice`, { method: "POST", json: { variant: "b" } });
    expect(r.status).toBe(200);
    expect(json<Review>(r).choice?.variant).toBe("b");
    expect((await readEvents(dir)).at(-1)).toMatchObject({ type: "choice.set", actor: "human", data: { variant: "b", previous: null } });
    const seq = (await readEvents(dir)).length;
    expect((await local(s)(`/api/reviews/${rid}/choice`, { method: "POST", json: { variant: "b" } })).status).toBe(200);
    expect((await readEvents(dir)).length).toBe(seq); // same variant again writes nothing
    expect(json<ReviewBundle>(await local(s)(`/api/reviews/${rid}`)).asset).toMatchObject({ choice: { variant: "b" } });
    // allowed in every state: after submitting
    expect((await local(s)(`/api/reviews/${rid}/submit`, { method: "POST" })).status).toBe(200);
    const c = await local(s)(`/api/reviews/${rid}/choice`, { method: "POST", json: { variant: "c" } });
    expect(json<Review>(c)).toMatchObject({ state: "submitted", choice: { variant: "c" } });
    expect((await readEvents(dir)).at(-1)).toMatchObject({ type: "choice.set", data: { variant: "c", previous: "b" } });
    expect(json<Review>(await local(s)(`/api/reviews/${rid}/choice`, { method: "POST", json: { variant: null } })).choice).toBeNull();
    for (const body of [{ variant: "z" }, { variant: "B" }, { variant: 3 }, {}, { variant: "../a" }]) {
      const bad = await local(s)(`/api/reviews/${rid}/choice`, { method: "POST", json: body });
      expect([bad.status, json(bad).code], JSON.stringify(body)).toEqual([400, "invalid_choice"]);
    }
    for (const other of [postRid, videoRid]) {
      const bad = await local(s)(`/api/reviews/${other}/choice`, { method: "POST", json: { variant: "a" } });
      expect([bad.status, json(bad).code]).toEqual([400, "invalid_choice"]);
    }
    expect((await local(s)(`/api/reviews/nope/choice`, { method: "POST", json: { variant: "a" } })).status).toBe(404);
  });

  it("the post text: blocks in the view, raw text as text/plain nosniff; copy comments must fit the text", async () => {
    const b = json<ReviewBundle>(await local(s)(`/api/reviews/${postRid}`));
    expect(b.asset?.kind).toBe("post");
    if (b.asset?.kind !== "post") throw new Error("unreachable");
    expect(b.asset.url).toBe(`/media/${postRid}/asset/post`);
    expect(b.asset.error).toBeNull();
    expect(b.asset.blocks.map((x) => x.id)).toEqual(expect.arrayContaining(["instagram"]));
    const text = await local(s)(`/media/${postRid}/asset/post`);
    expect(text.status).toBe(200);
    expect(text.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(text.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(text.headers["content-security-policy"])).toContain("sandbox");
    expect(text.body.equals(await fs.readFile(file(root, "ia_charla_reel-1-hook_post_v01.md")))).toBe(true);
    const ig = b.asset.blocks.find((x) => x.id === "instagram")!;
    const quote = ig.text.slice(0, 12);
    const ok = await local(s)(`/api/reviews/${postRid}/comments`, { method: "POST", json: comment({ target: { kind: "copy", id: "instagram", quote, offsets: { start: 0, end: quote.length } } }) });
    expect(ok.status, ok.body.toString()).toBe(201);
    for (const anchor of [
      { target: { kind: "copy", id: "instagram", quote: "not in the text at all" } },
      { target: { kind: "copy", id: "linkedin", quote } },
      { target: { kind: "image", id: "cover-9x16", variant: "a" } },
    ]) {
      const r = await local(s)(`/api/reviews/${postRid}/comments`, { method: "POST", json: comment(anchor) });
      expect([r.status, json(r).code], JSON.stringify(anchor)).toEqual([400, "invalid_target"]);
    }
  });
});

// --------------------------------------------------------------------- attacks --

describe("attacks: hostile manifests, symlinks and post text", () => {
  it("a manifest whose variant files leave the project never serves them (403/404/415, no bytes)", async () => {
    const root = copyRoot();
    const s = await serve(root);
    const dir = path.join(root, PROJECT_NAME, PIECE, "review", "ia_charla_reel-1-hook_cover-9x16_v09");
    await fs.mkdir(path.join(dir, "comments"), { recursive: true });
    await fs.copyFile(ASSET_ATTACK_FILES.reviewVariantEscape, path.join(dir, "review.json"));
    await fs.copyFile(file(root, "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"), file(root, "ia_charla_reel-1-hook_cover-9x16_a_v09.jpg"));
    const { rid } = await register(s, file(root, "ia_charla_reel-1-hook_cover-9x16_a_v09.jpg"));
    for (const v of ["a", "b", "c"]) {
      const r = await local(s)(`/media/${rid}/asset/${v}`);
      expect([403, 404, 415], `${v}: ${r.status}`).toContain(r.status);
      expect(r.body.toString()).not.toMatch(/root:|localhost|frameback\.project/);
    }
    const b = json<ReviewBundle>(await local(s)(`/api/reviews/${rid}`));
    expect(b.asset?.kind === "image-set" && b.asset.variants.every((v) => v.missing)).toBe(true);
    expect((await local(s)(`/media/${rid}/video`)).status).toBe(404);
  });

  it("a variant that is a symlink out of the project is never followed", async () => {
    const root = copyRoot();
    const s = await serve(root);
    const outside = path.join(tmp, `outside${++n}.jpg`);
    await fs.copyFile(file(root, "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"), outside);
    const link = file(root, "ia_charla_reel-1-hook_cover-9x16_e_v02.jpg");
    await fs.symlink(outside, link);
    const { rid } = await register(s, file(root, "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"));
    // the scan skips symlinks; a manifest that lists one anyway is refused when served
    const reviewFile = path.join(root, PROJECT_NAME, PIECE, "review", COVER_V02, "review.json");
    const r = JSON.parse(await fs.readFile(reviewFile, "utf8")) as Review;
    expect(r.subject?.kind === "image-set" && r.subject.variants.some((v) => v.id === "e")).toBe(false);
    if (r.subject?.kind === "image-set") r.subject.variants.push({ id: "e", file: "../../ia_charla_reel-1-hook_cover-9x16_e_v02.jpg", fingerprint: null });
    await fs.writeFile(reviewFile, JSON.stringify(r));
    expect((await local(s)(`/media/${rid}/asset/e`)).status).toBe(403);
  });

  it("XSS in the post text is served as inert text/plain; invalid post files report a parse error", async () => {
    const root = copyRoot();
    const s = await serve(root);
    const post = file(root, "ia_charla_reel-1-hook_post_v02.md");
    await fs.copyFile(ASSET_ATTACK_FILES.postXss, post);
    const { rid } = await register(s, post);
    const r = await local(s)(`/media/${rid}/asset/post`);
    expect(r.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(r.headers["content-security-policy"])).toMatch(/default-src 'none'; sandbox/);
    for (const [attack, code] of [[ASSET_ATTACK_FILES.postInvalidUtf8, "invalid_utf8"], [ASSET_ATTACK_FILES.postDuplicate, "duplicate_block"], [ASSET_ATTACK_FILES.postControlChars, "control_chars"]] as const) {
      const f = file(root, `ia_charla_reel-1-hook_post_v0${3 + n++ % 6}.md`);
      await fs.copyFile(attack, f);
      const opened = await register(s, f);
      const b = json<ReviewBundle>(await local(s)(`/api/reviews/${opened.rid}`));
      expect(b.asset).toMatchObject({ kind: "post", blocks: [], error: { code } });
      await fs.rm(f);
    }
    const big = file(root, "ia_charla_reel-1-hook_post_v09.md");
    await fs.writeFile(big, "## Instagram\n\n" + "a".repeat(70 * 1024));
    const opened = await register(s, big);
    expect(opened.warnings.join(" ")).toMatch(/64 KB/);
    expect((await local(s)(`/media/${opened.rid}/asset/post`)).status).toBe(413);
    expect(json<ReviewBundle>(await local(s)(`/api/reviews/${opened.rid}`)).asset).toMatchObject({ error: { code: "too_large" } });
  });
});

// ----------------------------------------------------------------- reviewer scope --

const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };

describe("BL-087 · a reviewer reaches only the asset reviews in their scope", () => {
  it("variants, choice and comments of their review; 404 for another review", async () => {
    const root = copyRoot();
    const s = await serve(root, { share: "tailscale", shareNetwork: NET });
    const cover = (await register(s, file(root, "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"))).rid;
    const post = (await register(s, file(root, "ia_charla_reel-1-hook_post_v01.md"))).rid;
    const share = json<{ links: { url: string }[] }>(await local(s)(`/api/share?rid=${cover}`));
    const key = new URL(share.links[0].url).searchParams.get("key")!;
    const land = await raw(s.port, `/?r=${cover}&key=${key}`, { Host: TS_NAME });
    expect(land.status).toBe(302);
    const cookie = String(land.headers["set-cookie"]![0]).split(";")[0];
    const as: Call = (p, o = {}) =>
      raw(s.port, p, { Host: TS_NAME, Cookie: cookie, ...(o.json !== undefined ? { "Content-Type": "application/json" } : {}) }, { method: o.method, body: o.json !== undefined ? JSON.stringify(o.json) : undefined });
    expect((await as(`/api/reviews/${cover}`)).status).toBe(200);
    const img = await as(`/media/${cover}/asset/b`);
    expect([img.status, img.headers["content-type"]]).toEqual([200, "image/jpeg"]);
    expect(json<Review>(await as(`/api/reviews/${cover}/choice`, { method: "POST", json: { variant: "a" } })).choice?.variant).toBe("a");
    expect((await as(`/api/reviews/${cover}/comments`, { method: "POST", json: comment({ target: { kind: "image", id: "cover-9x16", variant: "b" }, region: { shape: "point", x: 0.5, y: 0.5 } }) })).status).toBe(201);
    for (const [method, p, body] of [
      ["GET", `/api/reviews/${post}`],
      ["GET", `/media/${post}/asset/post`],
      ["POST", `/api/reviews/${post}/choice`, { variant: "a" }],
      ["GET", `/media/${post}/asset/a`],
    ] as const) {
      const r = await as(p, { method, json: body });
      expect([r.status, json(r)], `${method} ${p}`).toEqual([404, { error: `unknown review '${post}'` }]);
    }
    // nothing of the project tree
    expect((await as("/api/project/files?path=x")).status).toBe(403);
    expect((await as(`/media/${cover}/video`)).status).toBe(404);
  });
});

// ------------------------------------------------------------- reviewables & final --

describe("BL-086 / BL-051 · asset reviews are listed and openable; the chosen variant is approved as final", () => {
  it("one row per artifact + version, open-review accepts a cover, approve-as-final drops the letter", async () => {
    const root = copyRoot();
    const s = await serve(root);
    const detail = json(await local(s)(`/api/project?path=${encodeURIComponent(PROJECT_NAME)}`));
    const rows = Object.fromEntries((detail.reviewables as { file: string; subject?: string; review: unknown; openable: boolean }[]).map((r) => [r.file, r]));
    expect(rows[`${PIECE}/ia_charla_reel-1-hook_cover-9x16_a_v02.jpg`]).toMatchObject({ subject: "image-set", review: { state: "reviewing" }, openable: true });
    expect(rows[`${PIECE}/ia_charla_reel-1-hook_cover-9x16_b_v02.jpg`]).toBeUndefined();
    expect(rows[`${PIECE}/ia_charla_reel-1-hook_post_v01.md`]).toMatchObject({ subject: "post", review: { state: "reviewing" } });
    expect(rows[`${PIECE}/ia_charla_reel-1-hook_cover-4x5_v01.jpg`]).toMatchObject({ subject: "image-set", review: null, openable: true });
    expect(rows[`${PIECE}/anteriores/ia_charla_reel-1-hook_cover-9x16_a_v01.jpg`]).toMatchObject({ subject: "image-set", review: { state: "delivered" } });

    const opened = await local(s)("/api/project/open-review", { method: "POST", json: { path: PROJECT_NAME, file: `${PIECE}/ia_charla_reel-1-hook_cover-9x16_b_v02.jpg` } });
    expect(opened.status, opened.body.toString()).toBe(200);
    expect(json(opened).rid).toBe(COVER_V02);
    await fs.copyFile(ASSET_ATTACK_FILES.svg, file(root, "ia_charla_reel-1-hook_cover-9x16_e_v02.svg"));
    const svg = await local(s)("/api/project/open-review", { method: "POST", json: { path: PROJECT_NAME, file: `${PIECE}/ia_charla_reel-1-hook_cover-9x16_e_v02.svg` } });
    expect(svg.status).toBe(400);
    const files = json(await local(s)(`/api/project/files?path=${encodeURIComponent(PROJECT_NAME)}&dir=${encodeURIComponent(PIECE)}`));
    const entry = (files.entries as { name: string; rid?: string | null; reviewable?: boolean }[]).find((e) => e.name === "ia_charla_reel-1-hook_cover-9x16_c_v02.png");
    expect(entry).toMatchObject({ rid: COVER_V02, reviewable: true });

    expect((await local(s)(`/api/reviews/${COVER_V02}/choice`, { method: "POST", json: { variant: "b" } })).status).toBe(200);
    const fin = await local(s)("/api/project/final", { method: "POST", json: { path: PROJECT_NAME, file: `${PIECE}/ia_charla_reel-1-hook_cover-9x16_b_v02.jpg` } });
    expect(fin.status, fin.body.toString()).toBe(200);
    const final = path.join(root, PROJECT_NAME, "final", "reel-1-hook", "ia_charla_reel-1-hook_cover-9x16_final.jpg");
    expect((await fs.readFile(final)).equals(await fs.readFile(file(root, "ia_charla_reel-1-hook_cover-9x16_b_v02.jpg")))).toBe(true);
  });
});
