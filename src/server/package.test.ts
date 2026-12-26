/**
 * BL-061 / EP-004 P5 — publishing package of a piece: status per element, the zip of its finals, and the attacks on
 * it (zip slip names, traversal, symlinks, reviewer). Runs on a temp copy of the asset fixtures (BL-057).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createApp } from "./app.js";
import { startServer, type RunningServer } from "./index.js";
import { Registry } from "./registry.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";
import { crc32, crc32Portable, planZip, uniqueZipNames, writeZip, zipEntryName, ZipAbort, type ZipSink } from "./package.js";
import { ASSET_PROJECT, HOSTILE_ZIP_NAMES } from "../core/__fixtures__/assets/index.js";
import type { PackageElement, PackageResponse } from "../core/api.js";

const PROJECT = "2026-11-22_ia_charla";
const PIECE = "reel-1-hook";
const D = `entregas/${PIECE}`;
const F = `final/${PIECE}`;

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  buf: Buffer;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

function request(port: number, method: string, p: string, headers: Record<string, string> = {}, body?: string): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json: unknown = null;
        try {
          json = JSON.parse(buf.toString());
        } catch {
          /* not json */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, buf, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// ---- a minimal zip reader (central directory, zip64 aware) to check what we write, without external tools ----
interface ZipRead {
  name: string;
  data: Buffer;
  crcOk: boolean;
}
function readZip(buf: Buffer): ZipRead[] {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("no end record");
  let count = buf.readUInt16LE(eocd + 10);
  let cdOff = buf.readUInt32LE(eocd + 16);
  if (cdOff === 0xffffffff) {
    const loc = eocd - 20;
    expect(buf.readUInt32LE(loc)).toBe(0x07064b50);
    const z = Number(buf.readBigUInt64LE(loc + 8));
    expect(buf.readUInt32LE(z)).toBe(0x06064b50);
    count = Number(buf.readBigUInt64LE(z + 32));
    cdOff = Number(buf.readBigUInt64LE(z + 48));
  }
  const out: ZipRead[] = [];
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const crc = buf.readUInt32LE(p + 16);
    let size = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    let off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString("utf8");
    let x = p + 46 + nlen;
    const xend = x + xlen;
    while (x < xend) {
      const id = buf.readUInt16LE(x);
      const len = buf.readUInt16LE(x + 2);
      if (id === 1) {
        let q = x + 4;
        if (size === 0xffffffff) (size = Number(buf.readBigUInt64LE(q)), (q += 16));
        if (off === 0xffffffff) off = Number(buf.readBigUInt64LE(q));
      }
      x += 4 + len;
    }
    expect(buf.readUInt32LE(off)).toBe(0x04034b50);
    const lnlen = buf.readUInt16LE(off + 26);
    const lxlen = buf.readUInt16LE(off + 28);
    expect(buf.subarray(off + 30, off + 30 + lnlen).toString("utf8")).toBe(name);
    const start = off + 30 + lnlen + lxlen;
    const data = buf.subarray(start, start + size);
    out.push({ name, data, crcOk: crc32Portable(data) === crc });
    p = xend + clen;
  }
  return out;
}

let tmp: string;
let root: string;
let proj: string;
const closers: (() => Promise<void> | void)[] = [];
const P = (rel: string) => path.join(proj, ...rel.split("/"));
async function put(rel: string, data: string | Buffer) {
  await fs.mkdir(path.dirname(P(rel)), { recursive: true });
  await fs.writeFile(P(rel), data);
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-package-"));
  root = path.join(tmp, "root");
  proj = path.join(root, PROJECT);
  await fs.cp(ASSET_PROJECT, proj, { recursive: true });
  await put(`${D}/ia_charla_reel-1-hook_v02.srt`, "1\n00:00:00,000 --> 00:00:01,000\nhola\n");
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await fs.rm(tmp, { recursive: true, force: true });
});

async function local(): Promise<number> {
  const app = createApp({ registry: new Registry(), root });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => (server.close(() => r()), server.closeAllConnections())));
  return (server.address() as AddressInfo).port;
}

const pkgUrl = (piece?: string) => `/api/project/package?path=${encodeURIComponent(PROJECT)}${piece ? `&piece=${encodeURIComponent(piece)}` : ""}`;
const zipUrl = (piece = PIECE) => `/media/project/package?path=${encodeURIComponent(PROJECT)}&piece=${encodeURIComponent(piece)}`;
const el = (r: Res, key: string): PackageElement => (r.json as PackageResponse).pieces[0].elements.find((e) => e.key === key)!;
const approve = (port: number, file: string) =>
  request(port, "POST", "/api/project/final", { "Content-Type": "application/json" }, JSON.stringify({ path: PROJECT, file, acknowledgeOpen: true }));

describe("zip names (zip slip)", () => {
  it("every hostile fixture name becomes a bare, safe file name", () => {
    for (const raw of HOSTILE_ZIP_NAMES) {
      const n = zipEntryName(raw);
      expect(n, raw).toMatch(/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/);
      expect(n).not.toContain("/");
      expect(n).not.toContain("\\");
      expect(n).not.toBe("..");
      expect(n.startsWith(".")).toBe(false);
    }
    expect(zipEntryName("../../evil.jpg")).toBe("evil.jpg");
    expect(zipEntryName("C:\\Windows\\evil.jpg")).toBe("evil.jpg");
    expect(zipEntryName("/etc/passwd")).toBe("passwd");
    expect(zipEntryName("..")).toBe("file");
    expect(zipEntryName("a\u0000b.jpg")).toBe("a_b.jpg");
    expect(zipEntryName(".hidden.jpg")).toBe("hidden.jpg");
    expect(zipEntryName("<img src=x onerror=alert(1)>.jpg")).not.toMatch(/[<>= ()]/);
    expect(zipEntryName(`${"x".repeat(300)}.jpg`)).toMatch(/^x{196}\.jpg$/);
  });
  it("names stay unique after sanitizing (case-insensitive)", () => {
    expect(uniqueZipNames(["a/b.jpg", "c\\b.jpg", "B.jpg", "b"])).toEqual(["b.jpg", "b-2.jpg", "B-3.jpg", "b"]);
  });
});

describe("zip writer", () => {
  async function build(files: { name: string; data: Buffer }[], zip64: "auto" | "always" = "auto", claim?: number) {
    const handles = [];
    for (const [i, f] of files.entries()) {
      const p = path.join(tmp, `in-${i}`);
      await fs.writeFile(p, f.data);
      handles.push(await fs.open(p, "r"));
    }
    try {
      const plan = planZip(files.map((f) => ({ name: f.name, size: claim ?? f.data.length, mtime: new Date("2026-11-22T10:00:00Z") })), { zip64 });
      const chunks: Buffer[] = [];
      const sink: ZipSink = { write: (b) => (chunks.push(b), true), drain: async () => {}, closed: () => false };
      await writeZip(plan, handles, sink, { zip64 });
      const buf = Buffer.concat(chunks);
      return { plan, buf };
    } finally {
      await Promise.all(handles.map((h) => h.close()));
    }
  }
  const files = [
    { name: "a.txt", data: Buffer.from("hello zip") },
    { name: "empty.srt", data: Buffer.alloc(0) },
    { name: "big.bin", data: Buffer.alloc(3 * 1024 * 1024 + 7, 0xab) },
  ];
  it("store archive: exact precomputed length, valid CRCs, names and bytes round-trip", async () => {
    const { plan, buf } = await build(files);
    expect(buf.length).toBe(plan.total);
    expect(plan.zip64End).toBe(false);
    const back = readZip(buf);
    expect(back.map((e) => e.name)).toEqual(files.map((f) => f.name));
    back.forEach((e, i) => (expect(e.crcOk).toBe(true), expect(e.data.equals(files[i].data)).toBe(true)));
  });
  it("forced zip64 records read back too", async () => {
    const { plan, buf } = await build(files, "always");
    expect(plan.zip64End).toBe(true);
    expect(buf.length).toBe(plan.total);
    const back = readZip(buf);
    back.forEach((e, i) => (expect(e.crcOk).toBe(true), expect(e.data.equals(files[i].data)).toBe(true)));
  });
  it("the system unzip agrees (when installed)", async () => {
    let has = true;
    try {
      execFileSync("unzip", ["-v"], { stdio: "ignore" });
    } catch {
      has = false;
    }
    if (!has) return;
    for (const mode of ["auto", "always"] as const) {
      const { buf } = await build(files, mode);
      const z = path.join(tmp, `t-${mode}.zip`);
      await fs.writeFile(z, buf);
      expect(execFileSync("unzip", ["-t", z]).toString()).toMatch(/No errors detected/);
    }
  });
  it("a file shorter than declared aborts (the length cannot be honoured)", async () => {
    await expect(build([{ name: "x", data: Buffer.from("abc") }], "auto", 10)).rejects.toBeInstanceOf(ZipAbort);
  });
  it("native and portable CRC agree", () => {
    const b = Buffer.from("The quick brown fox jumps over the lazy dog");
    expect(crc32(b)).toBe(0x414fa339);
    expect(crc32Portable(b)).toBe(0x414fa339);
    expect(crc32(b.subarray(10), crc32(b.subarray(0, 10)))).toBe(0x414fa339);
  });
});

describe("AC1 · status per element (✓ final · ◐ in process · — missing)", () => {
  it("fixture piece: video/subtitles/covers/text in review, thumb missing; post blocks; approve targets", async () => {
    const port = await local();
    const r = await request(port, "GET", pkgUrl(PIECE));
    expect(r.status, r.buf.toString()).toBe(200);
    const body = r.json as PackageResponse;
    expect(body.pieces).toHaveLength(1);
    expect(body.pieces[0]).toMatchObject({ piece: PIECE, label: "Hook", platforms: ["instagram", "tiktok"] });
    expect(body.pieces[0].elements.map((e) => e.key)).toEqual(["video", "subtitles", "thumb-16x9", "cover-9x16", "cover-4x5", "post"]);
    expect(el(r, "video")).toMatchObject({ status: "in-review", version: 2, file: { path: `${D}/ia_charla_reel-1-hook_v02.mp4` }, approve: `${D}/ia_charla_reel-1-hook_v02.mp4` });
    expect(el(r, "subtitles")).toMatchObject({ status: "in-review", version: 2, file: { name: "ia_charla_reel-1-hook_v02.srt" } });
    expect(el(r, "thumb-16x9")).toMatchObject({ status: "missing", file: null, version: null });
    // v02 has variants a, b, c on disk (d is listed in the review but missing): none chosen → in review, no approve
    expect(el(r, "cover-9x16")).toMatchObject({ status: "in-review", version: 2, variants: ["a", "b", "c"], chosen: null, approve: null });
    expect(el(r, "cover-9x16").review).toMatchObject({ file: `${D}/ia_charla_reel-1-hook_cover-9x16_a_v02.jpg`, state: "reviewing" });
    expect(el(r, "cover-4x5")).toMatchObject({ status: "in-review", version: 1, variants: ["a"], approve: `${D}/ia_charla_reel-1-hook_cover-4x5_v01.jpg` });
    const post = el(r, "post");
    expect(post).toMatchObject({ status: "in-review", version: 1 });
    expect(post.blocks!.map((b) => b.id)).toEqual(["instagram", "tiktok", "youtube-title"]);
    expect((r.json as PackageResponse).pieces[0].zip).toMatchObject({ name: "ia_charla_reel-1-hook_package.zip", entries: [] });
    expect((r.json as PackageResponse).pieces[0].zip.disabled).toMatch(/final/i);
    expect(r.buf.toString()).not.toContain(tmp);
  });

  it("without `piece`: every piece, no post blocks", async () => {
    const port = await local();
    const r = await request(port, "GET", pkgUrl());
    expect(r.status).toBe(200);
    expect((r.json as PackageResponse).pieces.map((p) => p.piece)).toEqual([PIECE]);
    expect(el(r, "post").blocks).toBeUndefined();
  });

  it("a chosen variant (review.choice) → chosen ★, approve = that variant; approving drops the letter → final", async () => {
    const dir = P(`${D}/review/ia_charla_reel-1-hook_cover-9x16_v02/review.json`);
    const review = JSON.parse(await fs.readFile(dir, "utf8"));
    review.choice = { variant: "b", at: "2026-11-22T12:00:00.000Z" };
    await fs.writeFile(dir, JSON.stringify(review));
    const port = await local();
    let r = await request(port, "GET", pkgUrl(PIECE));
    expect(el(r, "cover-9x16")).toMatchObject({ status: "chosen", chosen: "b", file: { name: "ia_charla_reel-1-hook_cover-9x16_b_v02.jpg" }, approve: `${D}/ia_charla_reel-1-hook_cover-9x16_b_v02.jpg` });

    const a = await approve(port, el(r, "cover-9x16").approve!);
    expect(a.status, a.buf.toString()).toBe(200);
    r = await request(port, "GET", pkgUrl(PIECE));
    expect(el(r, "cover-9x16")).toMatchObject({ status: "final", approve: null, file: { path: `${F}/ia_charla_reel-1-hook_cover-9x16_final.jpg` } });
    const zip = (r.json as PackageResponse).pieces[0].zip;
    expect(zip.disabled).toBeNull();
    expect(zip.entries).toEqual([{ path: `${F}/ia_charla_reel-1-hook_cover-9x16_final.jpg`, entry: "ia_charla_reel-1-hook_cover-9x16_final.jpg", size: expect.any(Number) }]);
  });

  it("approved video brings its .srt; the final post's blocks are shown", async () => {
    const port = await local();
    expect((await approve(port, `${D}/ia_charla_reel-1-hook_v02.mp4`)).status).toBe(200);
    expect((await approve(port, `${D}/ia_charla_reel-1-hook_post_v01.md`)).status).toBe(200);
    const r = await request(port, "GET", pkgUrl(PIECE));
    expect(el(r, "video")).toMatchObject({ status: "final", file: { path: `${F}/ia_charla_reel-1-hook_final.mp4` } });
    expect(el(r, "subtitles")).toMatchObject({ status: "final", file: { path: `${F}/ia_charla_reel-1-hook_final.srt` } });
    expect(el(r, "post")).toMatchObject({ status: "final", file: { path: `${F}/ia_charla_reel-1-hook_post_final.md` } });
    expect(el(r, "post").blocks![0].text).toContain("rondas");
  });

  it("BL-134: a final says which version it is and its fingerprint; approving another one changes both", async () => {
    const port = await local();
    const sha = async (rel: string) => createHash("sha256").update(await fs.readFile(P(rel))).digest("hex");
    const v02 = `${D}/ia_charla_reel-1-hook_v02.mp4`, v03 = `${D}/ia_charla_reel-1-hook_v03.mp4`;
    expect(el(await request(port, "GET", pkgUrl(PIECE)), "video").approved).toBeUndefined();
    expect((await approve(port, v02)).status).toBe(200);
    expect(el(await request(port, "GET", pkgUrl(PIECE)), "video")).toMatchObject({ approved: { from: v02, at: expect.any(String) }, file: { sha256: await sha(v02) } });
    await put(v03, "another cut");
    expect((await approve(port, v03)).status).toBe(200);
    expect(el(await request(port, "GET", pkgUrl(PIECE)), "video")).toMatchObject({ approved: { from: v03 }, file: { sha256: await sha(v03) } });
  });
});

describe("AC2 · Download package: a store zip, streamed, only final/<piece>/ files", () => {
  it("no finals → 409 no_finals", async () => {
    const port = await local();
    const r = await request(port, "GET", zipUrl());
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("no_finals");
  });

  it("holds exactly the piece's finals (sanitized names, exact Content-Length, CRCs ok); nothing from entregas/ or .previous/", async () => {
    await put(`${F}/ia_charla_reel-1-hook_final.mp4`, Buffer.alloc(2 * 1024 * 1024 + 3, 7));
    await put(`${F}/ia_charla_reel-1-hook_final.srt`, "1\n00:00:00,000 --> 00:00:01,000\nhola\n");
    await put(`${F}/ia_charla_reel-1-hook_post_final.md`, "## Instagram\n\nhola\n");
    await put(`${F}/.previous/2026-11-22T10-00-00Z/ia_charla_reel-1-hook_final.mp4`, "old");
    await put(`${F}/.ia_charla_reel-1-hook_final.mp4.0123456789abcdef.tmp`, "temp");
    await put(`${F}/notes.txt`, "not a final name");
    await put(`${F}/ia_charla_yt_final.mp4`, "another piece's final in the wrong folder");
    await put(`final/yt/ia_charla_yt_final.mp4`, "another piece");
    const port = await local();
    const r = await request(port, "GET", zipUrl());
    expect(r.status, r.buf.toString()).toBe(200);
    expect(r.headers["content-type"]).toBe("application/zip");
    expect(r.headers["content-disposition"]).toContain('attachment; filename="ia_charla_reel-1-hook_package.zip"');
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(Number(r.headers["content-length"])).toBe(r.buf.length);
    const entries = readZip(r.buf);
    expect(entries.map((e) => e.name)).toEqual(["ia_charla_reel-1-hook_final.mp4", "ia_charla_reel-1-hook_final.srt", "ia_charla_reel-1-hook_post_final.md"]);
    for (const e of entries) {
      expect(e.crcOk).toBe(true);
      expect(e.data.equals(await fs.readFile(P(`${F}/${e.name}`)))).toBe(true);
    }
    // HEAD: same headers, no body
    const h = await request(port, "HEAD", zipUrl());
    expect(h.status).toBe(200);
    expect(h.headers["content-length"]).toBe(r.headers["content-length"]);
    expect(h.buf.length).toBe(0);
  });
});

describe("attacks: traversal, symlinks, hostile names", () => {
  it("piece / path traversal and junk → 400/404, never a file", async () => {
    const port = await local();
    for (const piece of ["../entregas", "reel-1-hook/../../x", "..", "%2e%2e", "REEL", "reel-1-hook\u0000", "x".repeat(600)]) {
      const r = await request(port, "GET", zipUrl(piece));
      expect([400, 404], piece).toContain(r.status);
      expect((await request(port, "GET", pkgUrl(piece))).status).not.toBe(200);
    }
    expect((await request(port, "GET", "/media/project/package?path=..%2F..&piece=reel")).status).toBe(400);
    expect((await request(port, "GET", `/media/project/package?path=${PROJECT}`)).status).toBe(400);
    expect((await request(port, "GET", `/media/project/package?path=${PROJECT}&piece=yt`)).status).toBe(404);
    expect((await request(port, "GET", `/media/project/package?path=${PROJECT}&piece=a&piece=b`)).status).toBe(400);
  });

  it("a symlinked final (to a file outside or inside the project) is never zipped", async () => {
    const secret = path.join(tmp, "secret.txt");
    await fs.writeFile(secret, "TOP SECRET");
    await put(`${F}/ia_charla_reel-1-hook_post_final.md`, "## Instagram\n\nok\n");
    await fs.symlink(secret, P(`${F}/ia_charla_reel-1-hook_final.mp4`));
    await fs.symlink(P(`${D}/ia_charla_reel-1-hook_v02.srt`), P(`${F}/ia_charla_reel-1-hook_final.srt`));
    const port = await local();
    const r = await request(port, "GET", zipUrl());
    expect(r.status).toBe(200);
    expect(readZip(r.buf).map((e) => e.name)).toEqual(["ia_charla_reel-1-hook_post_final.md"]);
    expect(r.buf.toString("latin1")).not.toContain("TOP SECRET");
    const s = await request(port, "GET", pkgUrl(PIECE));
    expect(el(s, "video").status).not.toBe("final");
  });

  it("final/<piece> (or final/) as a symlink out of the project → no finals, 409; nothing leaks", async () => {
    const outside = path.join(tmp, "outside");
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "ia_charla_reel-1-hook_final.mp4"), "TOP SECRET");
    await fs.mkdir(P("final"), { recursive: true });
    await fs.symlink(outside, P(F));
    const port = await local();
    const r = await request(port, "GET", zipUrl());
    expect(r.status).toBe(409);
    expect(r.buf.toString()).not.toContain("TOP SECRET");
    await fs.rm(P("final"), { recursive: true });
    await fs.symlink(outside, P("final"));
    expect((await request(port, "GET", zipUrl())).status).toBe(409);
  });

  it("hostile file names in final/<piece>/ are not finals of the piece (never zipped); names in the zip are safe", async () => {
    await put(`${F}/ia_charla_reel-1-hook_final.mp4`, "v");
    for (const n of ["<img src=x onerror=alert(1)>.jpg", ".hidden.jpg", "evil..jpg", "a b_final.jpg"]) await put(`${F}/${n}`, "x");
    const port = await local();
    const r = await request(port, "GET", zipUrl());
    expect(r.status).toBe(200);
    const names = readZip(r.buf).map((e) => e.name);
    expect(names).toEqual(["ia_charla_reel-1-hook_final.mp4"]);
    for (const n of names) expect(n).toMatch(/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/);
  });
});

describe("AC3 · principals: owner and local; reviewer 403", () => {
  const TS_NAME = "review-mac.example.ts.net";
  const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };
  const servers: RunningServer[] = [];
  afterAll(async () => {
    await Promise.all(servers.map((s) => s.close()));
  });

  it("owner (paired device) → 200 for both; reviewer → 403; no key → 401", async () => {
    await put(`${F}/ia_charla_reel-1-hook_final.mp4`, "v");
    const s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET, root });
    servers.push(s);
    const owner = { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=${s.share!.ownerKey}` };
    const reviewer = { Host: TS_NAME, Cookie: `${shareCookieName(s.share!)}=${s.share!.key}` };
    for (const u of [pkgUrl(PIECE), pkgUrl(), zipUrl()]) {
      expect((await request(s.port, "GET", u, reviewer)).status, u).toBe(403);
      expect((await request(s.port, "GET", u, { Host: TS_NAME })).status, u).toBe(401);
      expect((await request(s.port, "GET", u, owner)).status, u).toBe(200);
    }
  });
});
