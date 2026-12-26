/**
 * BL-049 / EP-006 N7 — resumable upload to raw/ and the attacks on it. Generic, made-up names only (public repo).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { startServer, type RunningServer } from "./index.js";
import { ProjectIndex } from "./projects.js";
import { Registry } from "./registry.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";
import {
  GIB,
  MAX_CHUNK_BYTES,
  MAX_SESSIONS_TOTAL,
  MIB,
  UploadManager,
  parseMaxUploadGb,
  sanitizeUploadName,
  suffixed,
  type UploadOptions,
} from "./uploads.js";
import { classify } from "../core/index.js";

const PROJECT = "2026-11-20_demo_calle";
const MANIFEST = JSON.stringify({ schemaVersion: 1, kind: "frameback.project" });

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

function request(port: number, method: string, p: string, headers: Record<string, string> = {}, body?: Buffer | string): Promise<Res> {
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
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

let tmp: string;
let root: string;
let proj: string;
let rawDir: string;
const closers: (() => Promise<void> | void)[] = [];

async function makeRoot(): Promise<void> {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-uploads-"));
  root = path.join(tmp, "root");
  proj = path.join(root, PROJECT);
  rawDir = path.join(proj, "raw");
  await fs.mkdir(rawDir, { recursive: true });
  await fs.writeFile(path.join(proj, "proyecto.json"), MANIFEST);
  await fs.mkdir(path.join(proj, "edit"), { recursive: true });
}

interface Local {
  port: number;
  manager: () => UploadManager;
  close(): Promise<void>;
}

/** An app with the local principal (no --share), uploads options injectable. */
async function local(uploads: UploadOptions = {}, rootDir = root): Promise<Local> {
  const app = createApp({ registry: new Registry(), root: rootDir, uploads });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const close = () =>
    new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
  closers.push(close);
  return { port, manager: () => null as unknown as UploadManager, close };
}

function api(port: number, extra: Record<string, string> = {}) {
  return {
    create: (body: Record<string, unknown>) => request(port, "POST", "/api/project/uploads", { "Content-Type": "application/json", ...extra }, JSON.stringify(body)),
    put: (id: string, offset: number | string | undefined, data: Buffer, headers: Record<string, string> = {}) =>
      request(
        port,
        "PUT",
        `/api/uploads/${id}`,
        { "Content-Type": "application/octet-stream", ...(offset !== undefined ? { "Upload-Offset": String(offset) } : {}), "Content-Length": String(data.length), ...extra, ...headers },
        data,
      ),
    get: (id: string) => request(port, "GET", `/api/uploads/${id}`, extra),
    del: (id: string) => request(port, "DELETE", `/api/uploads/${id}`, extra),
  };
}

const file = (name: string, size: number) => ({ path: PROJECT, dest: "raw", name, size, lastModified: 1_700_000_000_000 });

async function rawNames(): Promise<string[]> {
  return (await fs.readdir(rawDir)).sort();
}

beforeEach(makeRoot);
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await fs.rm(tmp, { recursive: true, force: true });
});

// ------------------------------------------------------------------- happy path --

describe("AC1 · session → chunks ≤ 8 MiB with Upload-Offset → atomic rename into raw/", () => {
  it("uploads a multi-chunk file; the final file appears only when complete and matches byte for byte", async () => {
    const s = await local();
    const a = api(s.port);
    const data = randomBytes(MAX_CHUNK_BYTES * 2 + 12345);
    const c = await a.create(file("Clip 01.MOV", data.length));
    expect(c.status).toBe(201);
    expect(c.json.finalName).toBe("Clip 01.MOV");
    expect(c.json.offset).toBe(0);
    expect(c.json.uploadId).toMatch(/^[0-9a-f]{32}$/);
    const id = c.json.uploadId as string;

    let offset = 0;
    while (offset < data.length) {
      // never visible under its final name while partial
      expect(await rawNames()).not.toContain("Clip 01.MOV");
      for (const n of await rawNames()) expect(classify(`raw/${n}`).class).toBe("hidden");
      const chunk = data.subarray(offset, offset + MAX_CHUNK_BYTES);
      const r = await a.put(id, offset, chunk);
      expect(r.status).toBe(200);
      offset += chunk.length;
      expect(r.json.offset).toBe(offset);
      expect(r.headers["upload-offset"]).toBe(String(offset));
      expect(r.json.done).toBe(offset === data.length);
    }
    expect(await rawNames()).toEqual(["Clip 01.MOV"]); // .part and .part.json are gone
    expect(sha(await fs.readFile(path.join(rawDir, "Clip 01.MOV")))).toBe(sha(data));
    // a lost response can be recovered: GET still says done
    const g = await a.get(id);
    expect(g.json).toEqual({ offset: data.length, done: true, finalName: "Clip 01.MOV" });
  });

  it("wrong offset → 409 with the real offset (body and header); nothing is written", async () => {
    const a = api((await local()).port);
    const data = randomBytes(1000);
    const id = (await a.create(file("a.mp4", 1000))).json.uploadId;
    expect((await a.put(id, 0, data.subarray(0, 400))).json.offset).toBe(400);
    for (const bad of [0, 399, 401, 999, 5000]) {
      const r = await a.put(id, bad, data.subarray(400, 500));
      expect(r.status, String(bad)).toBe(409);
      expect(r.json).toMatchObject({ code: "offset_mismatch", offset: 400 });
      expect(r.headers["upload-offset"]).toBe("400");
    }
    for (const bad of ["-1", "1e3", "0x10", "400.0", "", "99999999999999999"]) {
      const r = await a.put(id, bad, data.subarray(400, 500));
      expect([400, 409], JSON.stringify(bad)).toContain(r.status);
    }
    expect((await a.put(id, undefined, data.subarray(400, 500))).status).toBe(400);
    expect((await a.get(id)).json).toEqual({ offset: 400, done: false });
    expect((await a.put(id, 400, data.subarray(400))).json).toMatchObject({ offset: 1000, done: true });
    expect(sha(await fs.readFile(path.join(rawDir, "a.mp4")))).toBe(sha(data));
  });

  it("chunks larger than 8 MiB or past the declared size → 413; the offset does not move", async () => {
    const a = api((await local()).port);
    const big = MAX_CHUNK_BYTES * 3;
    const id = (await a.create(file("big.mp4", big))).json.uploadId;
    const r = await a.put(id, 0, Buffer.alloc(MAX_CHUNK_BYTES + 1));
    expect(r.status).toBe(413);
    expect((await a.get(id)).json.offset).toBe(0);

    const id2 = (await a.create(file("small.mp4", 100))).json.uploadId;
    expect((await a.put(id2, 0, Buffer.alloc(101))).status).toBe(413);
    // a body longer than its Content-Length cannot sneak extra bytes in
    expect((await a.put(id2, 0, Buffer.alloc(150), { "Content-Length": "100" })).status).not.toBe(500);
    const after = (await a.get(id2)).json;
    expect(after.offset).toBeLessThanOrEqual(100);
  });

  it("chunked transfer (no Content-Length) that overflows the remaining size → 413 and rolled back", async () => {
    const s = await local();
    const a = api(s.port);
    const id = (await a.create(file("chunked.mp4", 1000))).json.uploadId;
    await a.put(id, 0, Buffer.alloc(200, 1));
    const res = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: s.port, path: `/api/uploads/${id}`, method: "PUT", headers: { Host: `127.0.0.1:${s.port}`, "Content-Type": "application/octet-stream", "Upload-Offset": "200", "Transfer-Encoding": "chunked" } },
        (r) => {
          r.resume();
          r.on("end", () => resolve(r.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.write(Buffer.alloc(500, 2));
      req.write(Buffer.alloc(500, 3));
      req.end();
    });
    expect(res).toBe(413);
    expect((await a.get(id)).json.offset).toBe(200);
  });

  it("re-creating the same file (name, size, lastModified) resumes the open session", async () => {
    const a = api((await local()).port);
    const c1 = await a.create(file("same.mp4", 500));
    await a.put(c1.json.uploadId, 0, Buffer.alloc(120));
    const c2 = await a.create(file("same.mp4", 500));
    expect(c2.status).toBe(200);
    expect(c2.json).toEqual({ uploadId: c1.json.uploadId, offset: 120, finalName: "same.mp4" });
    // a different lastModified is another file: a new session with a distinct final name
    const c3 = await a.create({ ...file("same.mp4", 500), lastModified: 1 });
    expect(c3.status).toBe(201);
    expect(c3.json.finalName).toBe("same-2.mp4");
  });

  it("interrupted connection: the bytes that arrived are kept, GET gives the offset and the upload resumes", async () => {
    const s = await local();
    const a = api(s.port);
    const data = randomBytes(3 * MIB);
    const id = (await a.create(file("drop.mp4", data.length))).json.uploadId;
    await new Promise<void>((resolve) => {
      const req = http.request({ host: "127.0.0.1", port: s.port, path: `/api/uploads/${id}`, method: "PUT", headers: { Host: `127.0.0.1:${s.port}`, "Content-Type": "application/octet-stream", "Upload-Offset": "0", "Content-Length": String(data.length) } });
      req.on("error", () => resolve());
      req.write(data.subarray(0, MIB), () => setTimeout(() => {
        req.destroy();
        resolve();
      }, 100));
    });
    // The server persists the bytes asynchronously after the client aborts; under load that can lag
    // well beyond any fixed sleep. Wait until the offset is > 0 and has stopped moving (stable
    // across consecutive reads) instead of guessing a delay.
    let g = await a.get(id);
    let stable = 0;
    const deadline = Date.now() + 15_000;
    while (stable < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      const next = await a.get(id);
      stable = next.json.offset > 0 && next.json.offset === g.json.offset ? stable + 1 : 0;
      g = next;
    }
    expect(g.status).toBe(200);
    const offset = g.json.offset as number;
    expect(offset).toBeGreaterThan(0);
    expect(offset).toBeLessThanOrEqual(MIB);
    expect((await a.put(id, offset, data.subarray(offset))).json).toMatchObject({ done: true });
    expect(sha(await fs.readFile(path.join(rawDir, "drop.mp4")))).toBe(sha(data));
  });
});

// ------------------------------------------------------------- names, collisions --

describe("AC2 · never overwrites; sanitised names; extension allowlist", () => {
  it("sanitizeUploadName", () => {
    const ok = (n: string) => {
      const r = sanitizeUploadName(n);
      if (!r.ok) throw new Error(`${n}: ${r.reason}`);
      return r.name;
    };
    expect(ok("IMG_0001.MOV")).toBe("IMG_0001.MOV");
    expect(ok("../../etc/passwd.mp4")).not.toMatch(/[/\\]|^\./);
    expect(ok("..\\..\\win.mp4")).not.toMatch(/[/\\]|^\./);
    expect(ok("a\u0000b.mp4")).toBe("a_b.mp4");
    expect(ok("a\nb\r.jpg")).toBe("a_b_.jpg");
    expect(ok(".hidden.mp4")).toBe("hidden.mp4");
    expect(ok("...mp4.mp4")).toBe("mp4.mp4");
    expect(ok("a..b.mp4")).toBe("a.b.mp4");
    expect(ok("evil\u202egpj.mp4")).toBe("evil_gpj.mp4");
    expect(ok("cafe\u0301.mp4")).toBe("caf\u00e9.mp4"); // NFD → NFC
    expect(ok("%2e%2e%2fx.mp4")).toBe("%2e%2e%2fx.mp4"); // never decoded: a literal, harmless name
    const long = ok(`${"ñ".repeat(200)}.mp4`);
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(120);
    expect(long.endsWith(".mp4")).toBe(true);
    const emoji = ok(`${"😀".repeat(60)}.mov`);
    expect(Buffer.byteLength(emoji)).toBeLessThanOrEqual(120);
    expect(emoji).not.toContain("\ufffd");
    for (const bad of ["x.exe", "x.mp4.exe", "x.html", "x.svg", "x.part", "x.part.json", "noext", "x.", "x.mp4/"]) {
      const r = sanitizeUploadName(bad);
      expect(r.ok, bad).toBe(false);
    }
    expect(sanitizeUploadName("x.exe")).toMatchObject({ status: 415 });
    expect(sanitizeUploadName("...")).toMatchObject({ ok: false, status: 400 });
    expect(sanitizeUploadName("")).toMatchObject({ ok: false, status: 400 });
    expect(suffixed("a.mp4", 2)).toBe("a-2.mp4");
    expect(Buffer.byteLength(suffixed(long, 1234))).toBeLessThanOrEqual(120);
  });

  it("over HTTP: a traversal name lands directly in raw/; a bad extension is 415; nothing leaves raw/", async () => {
    const a = api((await local()).port);
    const c = await a.create(file("../../../outside.mp4", 10));
    expect(c.status).toBe(201);
    expect(c.json.finalName).not.toMatch(/[/\\]/);
    expect((await a.put(c.json.uploadId, 0, Buffer.alloc(10))).json.done).toBe(true);
    expect(await rawNames()).toEqual([c.json.finalName]);
    await expect(fs.access(path.join(root, "outside.mp4"))).rejects.toThrow();
    await expect(fs.access(path.join(tmp, "outside.mp4"))).rejects.toThrow();
    const r = await a.create(file("payload.html", 10));
    expect(r.status).toBe(415);
    expect(r.json.code).toBe("bad_name");
    expect([400, 415]).toContain((await a.create(file("\u0000", 10))).status);
  });

  it("an existing name gets -2, -3…; existing files are never touched", async () => {
    const a = api((await local()).port);
    await fs.writeFile(path.join(rawDir, "take.mp4"), "ORIGINAL");
    await fs.writeFile(path.join(rawDir, "take-2.mp4"), "ORIGINAL-2");
    const c = await a.create(file("take.mp4", 5));
    expect(c.json.finalName).toBe("take-3.mp4");
    // two sessions for the same name get distinct final names
    const d = await a.create({ ...file("take.mp4", 6), lastModified: 2 });
    expect(d.json.finalName).toBe("take-4.mp4");
    await a.put(c.json.uploadId, 0, Buffer.from("hello"));
    await a.put(d.json.uploadId, 0, Buffer.from("world!"));
    expect(await fs.readFile(path.join(rawDir, "take.mp4"), "utf8")).toBe("ORIGINAL");
    expect(await fs.readFile(path.join(rawDir, "take-2.mp4"), "utf8")).toBe("ORIGINAL-2");
    expect(await fs.readFile(path.join(rawDir, "take-3.mp4"), "utf8")).toBe("hello");
    expect(await fs.readFile(path.join(rawDir, "take-4.mp4"), "utf8")).toBe("world!");
  });

  it("a file (or a symlink) that appears at the final name during the upload is not overwritten", async () => {
    const a = api((await local()).port);
    const c = await a.create(file("race.mp4", 4));
    expect(c.json.finalName).toBe("race.mp4");
    await fs.writeFile(path.join(rawDir, "race.mp4"), "MINE");
    const outside = path.join(tmp, "target.txt");
    await fs.writeFile(outside, "OUTSIDE");
    await fs.symlink(outside, path.join(rawDir, "race-2.mp4"));
    const r = await a.put(c.json.uploadId, 0, Buffer.from("NEW!"));
    expect(r.json).toEqual({ offset: 4, done: true, finalName: "race-3.mp4" });
    expect(await fs.readFile(path.join(rawDir, "race.mp4"), "utf8")).toBe("MINE");
    expect(await fs.readFile(outside, "utf8")).toBe("OUTSIDE");
    expect(await fs.readFile(path.join(rawDir, "race-3.mp4"), "utf8")).toBe("NEW!");
  });

  it("a dangling symlink at the requested name counts as taken", async () => {
    const a = api((await local()).port);
    await fs.symlink(path.join(tmp, "nowhere"), path.join(rawDir, "ghost.mp4"));
    expect((await a.create(file("ghost.mp4", 1))).json.finalName).toBe("ghost-2.mp4");
  });

  it("without hard links (exFAT…) the rename fallback still never overwrites", async () => {
    const eperm = async () => {
      throw Object.assign(new Error("no links"), { code: "EPERM" });
    };
    const a = api((await local({ link: eperm })).port);
    const c = await a.create(file("fat.mp4", 3));
    await fs.writeFile(path.join(rawDir, "fat.mp4"), "OLD");
    const r = await a.put(c.json.uploadId, 0, Buffer.from("new"));
    expect(r.json).toMatchObject({ done: true, finalName: "fat-2.mp4" });
    expect(await fs.readFile(path.join(rawDir, "fat.mp4"), "utf8")).toBe("OLD");
    expect(await rawNames()).toEqual(["fat-2.mp4", "fat.mp4"]);
  });
});

// ----------------------------------------------------------------- confinement --

describe("confinement of the project path and the raw folder", () => {
  it("project path attacks → 400/403/404, nothing created", async () => {
    const a = api((await local()).port);
    const cases: [string, number[]][] = [
      ["../x", [400]],
      ["%2e%2e/x", [400]],
      ["%252e%252e/x", [400]],
      ["/etc", [400]],
      ["C:/x", [400]],
      ["a\u0000b", [400]],
      ["a\\b", [400]],
      ["a//b", [400]],
      ["./" + PROJECT, [400]],
      ["", [400]],
      ["not-a-project", [404]],
      [`${PROJECT}/raw`, [404]],
    ];
    for (const [p, statuses] of cases) {
      const r = await a.create({ ...file("x.mp4", 1), path: p });
      expect(statuses, JSON.stringify(p)).toContain(r.status);
      expect(r.body).not.toContain(tmp);
    }
    expect(await rawNames()).toEqual([]);
  });

  it("a project symlinked from outside the root is refused", async () => {
    const outsideProj = path.join(tmp, "elsewhere");
    await fs.mkdir(path.join(outsideProj, "raw"), { recursive: true });
    await fs.writeFile(path.join(outsideProj, "proyecto.json"), MANIFEST);
    await fs.symlink(outsideProj, path.join(root, "2026-11-21_link_proj"));
    const a = api((await local()).port);
    const r = await a.create({ ...file("x.mp4", 1), path: "2026-11-21_link_proj" });
    expect([403, 404]).toContain(r.status);
    expect(await fs.readdir(path.join(outsideProj, "raw"))).toEqual([]);
  });

  it("raw/ as a symlink (outside or inside the project) → 403, nothing written through it", async () => {
    const a = api((await local()).port);
    const outside = path.join(tmp, "outside-raw");
    await fs.mkdir(outside);
    await fs.rm(rawDir, { recursive: true });
    await fs.symlink(outside, rawDir);
    const r = await a.create(file("x.mp4", 1));
    expect(r.status).toBe(403);
    expect(r.body).not.toContain(tmp);
    expect(await fs.readdir(outside)).toEqual([]);
    await fs.rm(rawDir);
    await fs.symlink(path.join(proj, "edit"), rawDir);
    expect((await a.create(file("x.mp4", 1))).status).toBe(403);
    expect(await fs.readdir(path.join(proj, "edit"))).toEqual([]);
  });

  it("raw/ swapped for a symlink mid-upload → the next chunk is 403 and nothing lands outside", async () => {
    const a = api((await local()).port);
    const id = (await a.create(file("swap.mp4", 10))).json.uploadId;
    await a.put(id, 0, Buffer.alloc(5));
    const outside = path.join(tmp, "outside-raw");
    await fs.mkdir(outside);
    await fs.rename(rawDir, path.join(proj, "raw-moved"));
    await fs.symlink(outside, rawDir);
    const r = await a.put(id, 5, Buffer.alloc(5));
    expect(r.status).toBe(403);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it("a .part replaced by a symlink (or another file) is never written through", async () => {
    const a = api((await local()).port);
    const id = (await a.create(file("part.mp4", 10))).json.uploadId;
    await a.put(id, 0, Buffer.alloc(3));
    const part = path.join(rawDir, `.part.mp4.${id}.part`);
    const victim = path.join(tmp, "victim.txt");
    await fs.writeFile(victim, "VIC");
    await fs.rm(part);
    await fs.symlink(victim, part);
    const r = await a.put(id, 3, Buffer.alloc(7, 65));
    expect([409, 410]).toContain(r.status);
    expect(await fs.readFile(victim, "utf8")).toBe("VIC");
    expect(await rawNames()).not.toContain("part.mp4");
    // a different regular file at the same path (other inode) is refused too
    const id2 = (await a.create(file("part2.mp4", 10))).json.uploadId;
    const part2 = path.join(rawDir, `.part2.mp4.${id2}.part`);
    // made while the first one still exists: ext4 gives a freed inode number to the next file
    await fs.writeFile(`${part2}.new`, "");
    await fs.rename(`${part2}.new`, part2);
    expect((await a.put(id2, 0, Buffer.alloc(10))).status).toBe(409);
    expect(await rawNames()).not.toContain("part2.mp4");
  });

  it("a missing raw/ is created inside the project", async () => {
    await fs.rm(rawDir, { recursive: true });
    const a = api((await local()).port);
    const c = await a.create(file("new.mp4", 2));
    expect(c.status).toBe(201);
    expect((await fs.lstat(rawDir)).isDirectory()).toBe(true);
  });

  it("dest other than raw/context → 400; no root configured → 404 no_root", async () => {
    const a = api((await local()).port);
    for (const dest of ["../final", "final", "contexto", "RAW", "", "context/../final"]) expect((await a.create({ ...file("x.mp4", 1), dest })).status, dest).toBe(400);
    const app = createApp({ registry: new Registry() });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const n = await api((server.address() as AddressInfo).port).create(file("x.mp4", 1));
    expect(n.status).toBe(404);
    expect(n.json.code).toBe("no_root");
  });
});

// --------------------------------------------------------------------- limits --

describe("AC3 · size, disk space and session limits", () => {
  it("size above --max-upload-gb → 413; parseMaxUploadGb caps at 50", async () => {
    const a = api((await local({ maxUploadBytes: 1000 })).port);
    const r = await a.create(file("huge.mp4", 1001));
    expect(r.status).toBe(413);
    expect(r.json.code).toBe("too_large");
    expect((await a.create(file("fits.mp4", 1000))).status).toBe(201);
    // default 8 GiB
    const d = api((await local()).port);
    expect((await d.create(file("d.mp4", 8 * GIB + 1))).status).toBe(413);
    expect(parseMaxUploadGb("8")).toBe(8);
    expect(parseMaxUploadGb(50)).toBe(50);
    for (const bad of ["0", "-1", "51", "abc", "Infinity"]) expect(() => parseMaxUploadGb(bad)).toThrow();
  });

  it("free space below 2 GiB after the upload → 507 at creation and at a later chunk", async () => {
    let free = 2 * GIB + 1000;
    const a = api((await local({ freeBytes: async () => free })).port);
    expect((await a.create(file("x.mp4", 1001))).status).toBe(507);
    const c = await a.create(file("y.mp4", 1000));
    expect(c.status).toBe(201);
    await a.put(c.json.uploadId, 0, Buffer.alloc(100));
    free = 2 * GIB + 500; // something else filled the disk
    const r = await a.put(c.json.uploadId, 100, Buffer.alloc(100));
    expect(r.status).toBe(507);
    expect(r.json.code).toBe("no_space");
    expect((await a.get(c.json.uploadId)).json.offset).toBe(100);
    expect(await rawNames()).not.toContain("y.mp4");
  });

  it("BL-087 L5: the free-space check counts what other open uploads still have to write", async () => {
    // 2 GiB + 1500 free: one 1000-byte upload fits alone, a second one only after the first finished
    const free = 2 * GIB + 1500;
    const a = api((await local({ freeBytes: async () => free })).port);
    const first = await a.create(file("one.mp4", 1000));
    expect(first.status).toBe(201);
    const second = await a.create(file("two.mp4", 1000));
    expect(second.status).toBe(507);
    expect(second.json.code).toBe("no_space");
    // the session itself is not counted twice when it writes its own chunks
    expect((await a.put(first.json.uploadId, 0, Buffer.alloc(1000))).status).toBe(200);
    expect((await a.create(file("two.mp4", 1000))).status).toBe(201);
  });

  it("> 4 open sessions per principal → 429; finishing or cancelling frees a slot", async () => {
    const a = api((await local()).port);
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const c = await a.create(file(`s${i}.mp4`, 10));
      expect(c.status).toBe(201);
      ids.push(c.json.uploadId);
    }
    const r = await a.create(file("s4.mp4", 10));
    expect(r.status).toBe(429);
    expect(r.json.code).toBe("too_many_uploads");
    expect(r.headers["retry-after"]).toBeDefined();
    await a.del(ids[0]);
    expect((await a.create(file("s4.mp4", 10))).status).toBe(201);
    await a.put(ids[1], 0, Buffer.alloc(10));
    expect((await a.create(file("s5.mp4", 10))).status).toBe(201);
  });

  it("> 16 open sessions in total → 429 (manager level, several principals)", async () => {
    const index = new ProjectIndex(root);
    const m = new UploadManager(index);
    const dp = (await index.find(PROJECT))!;
    let n = 0;
    for (let p = 0; p < 5; p++)
      for (let i = 0; i < 4 && n < MAX_SESSIONS_TOTAL; i++, n++) await m.create(`p${p}` as never, dp, proj, { name: `t${n}.mp4`, size: 5, lastModified: n });
    expect(m.openCount).toBe(16);
    await expect(m.create("p9" as never, dp, proj, { name: "over.mp4", size: 5, lastModified: 0 })).rejects.toMatchObject({ status: 429, code: "too_many_uploads" });
    m.close();
  });

  it("session creation is rate limited per principal (30/min)", async () => {
    const a = api((await local()).port);
    let limited = 0;
    for (let i = 0; i < 32; i++) {
      const c = await a.create(file(`r${i}.mp4`, 10));
      if (c.status === 429) limited++;
      else await a.del(c.json.uploadId);
    }
    expect(limited).toBe(2);
  });
});

// --------------------------------------------------------------------- restart --

describe("AC4 · server restart mid-upload", () => {
  it("GET returns the stored offset after a restart and the upload finishes correctly", async () => {
    const data = randomBytes(MIB + 777);
    const s1 = await local();
    const a1 = api(s1.port);
    const id = (await a1.create(file("restart.mp4", data.length))).json.uploadId;
    await a1.put(id, 0, data.subarray(0, 600_000));
    await s1.close();

    const s2 = await local();
    const a2 = api(s2.port);
    const g = await a2.get(id);
    expect(g.status).toBe(200);
    expect(g.json).toEqual({ offset: 600_000, done: false });
    // the rebuilt session keeps its name reserved and still counts
    expect((await a2.create({ ...file("restart.mp4", 5), lastModified: 9 })).json.finalName).toBe("restart-2.mp4");
    // and re-creating the same file resumes it
    expect((await a2.create(file("restart.mp4", data.length))).json).toMatchObject({ uploadId: id, offset: 600_000 });
    const r = await a2.put(id, 600_000, data.subarray(600_000));
    expect(r.json).toMatchObject({ done: true, finalName: "restart.mp4" });
    expect(sha(await fs.readFile(path.join(rawDir, "restart.mp4")))).toBe(sha(data));
  });

  it("all bytes stored but the server died before the final link: GET after restart finishes it", async () => {
    let fail = true;
    const flaky = async (a: string, b: string) => {
      if (fail) throw Object.assign(new Error("crash"), { code: "EIO" });
      await fs.link(a, b);
    };
    const s1 = await local({ link: flaky });
    const a1 = api(s1.port);
    const id = (await a1.create(file("crash.mp4", 4))).json.uploadId;
    expect((await a1.put(id, 0, Buffer.from("data"))).status).toBe(500);
    expect(await rawNames()).not.toContain("crash.mp4");
    await s1.close();
    fail = false;
    const a2 = api((await local()).port);
    expect((await a2.get(id)).json).toEqual({ offset: 4, done: true, finalName: "crash.mp4" });
    expect(await fs.readFile(path.join(rawDir, "crash.mp4"), "utf8")).toBe("data");
  });

  it("tampered or foreign .part.json files are ignored, never trusted", async () => {
    const id = randomBytes(16).toString("hex");
    await fs.writeFile(path.join(rawDir, `.evil.mp4.${id}.part`), "x");
    await fs.writeFile(path.join(rawDir, `.evil.mp4.${id}.part.json`), JSON.stringify({ v: 1, uploadId: id, principal: "local", project: "../other", dest: "raw", finalName: "evil.mp4", originalName: "evil.mp4", size: 10, lastModified: 0, createdAt: "x" }));
    const id2 = randomBytes(16).toString("hex");
    await fs.writeFile(path.join(rawDir, `.a.mp4.${id2}.part`), "x");
    await fs.writeFile(path.join(rawDir, `.a.mp4.${id2}.part.json`), JSON.stringify({ v: 1, uploadId: id2, principal: "local", project: PROJECT, dest: "raw", finalName: "../a.mp4", originalName: "a", size: 10, lastModified: 0, createdAt: "x" }));
    const a = api((await local()).port);
    expect((await a.get(id)).status).toBe(404);
    expect((await a.get(id2)).status).toBe(404);
  });
});

// ------------------------------------------------------------ concurrency, expiry --

describe("AC5 · one PUT at a time (a new one supersedes it, BL-111); idle sessions expire", () => {
  /** A PUT that sends `sent` bytes of `declared` and then goes silent (socket open, no FIN), like a phone that lost its link. */
  function silentPut(port: number, id: string, offset: number, declared: number, sent: number) {
    let settle!: (status: number | "cut") => void;
    const outcome = new Promise<number | "cut">((r) => (settle = r));
    const req = http.request(
      { host: "127.0.0.1", port, path: `/api/uploads/${id}`, method: "PUT", headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/octet-stream", "Upload-Offset": String(offset), "Content-Length": String(declared) } },
      (r) => {
        r.resume();
        r.on("end", () => settle(r.statusCode ?? 0));
      },
    );
    req.on("error", () => settle("cut"));
    req.on("close", () => settle("cut"));
    req.write(Buffer.alloc(sent, 1));
    closers.push(() => void req.destroy());
    return { outcome, finish: (n: number) => req.end(Buffer.alloc(n, 2)) };
  }

  it("BL-111: a new PUT supersedes one in flight: the old request is cut, its bytes kept, the retry goes on at once", async () => {
    const s = await local();
    const a = api(s.port);
    const id = (await a.create(file("busy.mp4", 2000))).json.uploadId;
    const first = silentPut(s.port, id, 0, 1000, 500);
    await new Promise((r) => setTimeout(r, 150));
    const t0 = Date.now();
    // the retry still believes offset 0: told the real one (the 500 bytes that arrived are kept)
    const second = await a.put(id, 0, Buffer.alloc(100));
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(second.status).toBe(409);
    expect(second.json).toMatchObject({ code: "offset_mismatch", offset: 500 });
    expect(await first.outcome).not.toBe(200);
    const third = await a.put(id, 500, Buffer.alloc(1500, 3));
    expect(third.status).toBe(200);
    expect(third.json).toMatchObject({ offset: 2000, done: true, finalName: "busy.mp4" });
    const bytes = await fs.readFile(path.join(rawDir, "busy.mp4"));
    expect(bytes.subarray(0, 500).every((b) => b === 1)).toBe(true);
    expect(bytes.subarray(500).every((b) => b === 3)).toBe(true);
  });

  it("BL-111: DELETE supersedes a PUT in flight too (cancel works on a stalled upload)", async () => {
    const s = await local();
    const a = api(s.port);
    const id = (await a.create(file("cancel.mp4", 2000))).json.uploadId;
    const first = silentPut(s.port, id, 0, 1000, 500);
    await new Promise((r) => setTimeout(r, 150));
    expect((await a.del(id)).status).toBe(200);
    expect(await first.outcome).not.toBe(200);
    expect((await a.get(id)).status).toBe(404);
    expect(await rawNames()).toEqual([]);
  });

  it("BL-111: a PUT whose body goes silent is cut after the idle limit; the bytes stay and the upload resumes", async () => {
    const s = await local({ bodyIdleMs: 3000 }); // client and server share this process: a stall longer than this would cut it before its first byte
    const a = api(s.port);
    const id = (await a.create(file("silent.mp4", 1000))).json.uploadId;
    const first = silentPut(s.port, id, 0, 1000, 300);
    expect(await first.outcome).not.toBe(200);
    // the client sees the cut a moment before the server has noted how many bytes stayed
    await expect.poll(async () => (await a.get(id)).json.offset, { timeout: 5000 }).toBe(300);
    const r = await a.put(id, 300, Buffer.alloc(700, 4));
    expect(r.json).toMatchObject({ offset: 1000, done: true });
  });

  it("BL-111: a body that keeps flowing is not cut, however slow the whole chunk", async () => {
    const s2 = await local({ bodyIdleMs: 1000 });
    const a2 = api(s2.port);
    const id2 = (await a2.create(file("slow2.mp4", 1000))).json.uploadId;
    const req = http.request({ host: "127.0.0.1", port: s2.port, path: `/api/uploads/${id2}`, method: "PUT", headers: { Host: `127.0.0.1:${s2.port}`, "Content-Type": "application/octet-stream", "Upload-Offset": "0", "Content-Length": "1000" } });
    const status = new Promise<number>((r) => req.on("response", (res) => (res.resume(), r(res.statusCode ?? 0))));
    for (let i = 0; i < 10; i++) {
      req.write(Buffer.alloc(100, 5));
      await new Promise((r) => setTimeout(r, 150)); // 1.5 s in total, never 1 s silent
    }
    req.end();
    expect(await status).toBe(200);
  });

  it("BL-111: one log line per finished upload with size, time and rate, never the name", async () => {
    const lines: string[] = [];
    const s = await local({ log: (l) => lines.push(l) });
    const a = api(s.port);
    const id = (await a.create(file("secret-name.mp4", 3 * MIB))).json.uploadId;
    await a.put(id, 0, Buffer.alloc(2 * MIB));
    await a.put(id, 2 * MIB, Buffer.alloc(MIB));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^frameback: upload received 3\.0 MiB in \d+\.\d s \(\d+\.\d MiB\/s; 2 request\(s\), 0 interrupted\)$/);
    expect(lines[0]).not.toContain("secret");
  });

  it("BL-111: a slow upload logs its rate in KiB/s, never 0.0 MiB/s", async () => {
    const lines: string[] = [];
    let now = 1_000_000;
    const s = await local({ log: (l) => lines.push(l), now: () => now });
    const a = api(s.port);
    const id = (await a.create(file("slow-phone.mp4", MIB))).json.uploadId;
    await a.put(id, 0, Buffer.alloc(MIB / 2));
    now += 20_000; // 1 MiB in 20 s = 51 KiB/s
    await a.put(id, MIB / 2, Buffer.alloc(MIB / 2));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^frameback: upload received 1\.0 MiB in 20\.0 s \(51 KiB\/s; 2 request\(s\), 0 interrupted\)$/);
  });

  it("a session idle 24 h is discarded (only its .part and .part.json)", async () => {
    let now = Date.now();
    const s = await local({ now: () => now });
    const a = api(s.port);
    await fs.writeFile(path.join(rawDir, "keep.mp4"), "KEEP");
    const id = (await a.create(file("idle.mp4", 100))).json.uploadId;
    await a.put(id, 0, Buffer.alloc(10));
    const id2 = (await a.create(file("active.mp4", 100))).json.uploadId;
    now += 23 * 3_600_000;
    await a.put(id2, 0, Buffer.alloc(10)); // activity
    now += 2 * 3_600_000;
    // the sweep runs on create (and hourly)
    await a.create(file("trigger.mp4", 10));
    expect((await a.get(id)).status).toBe(404);
    expect((await a.get(id2)).status).toBe(200);
    const names = await rawNames();
    expect(names.some((n) => n.includes(id))).toBe(false);
    expect(names.some((n) => n.includes(id2))).toBe(true);
    expect(names).toContain("keep.mp4");
  });

  it("after a restart, a session whose .part is older than 24 h is discarded", async () => {
    const s1 = await local();
    const id = (await api(s1.port).create(file("old.mp4", 100))).json.uploadId;
    await s1.close();
    const old = new Date(Date.now() - 25 * 3_600_000);
    for (const n of await rawNames()) await fs.utimes(path.join(rawDir, n), old, old);
    const a2 = api((await local()).port);
    expect((await a2.get(id)).status).toBe(404);
    expect(await rawNames()).toEqual([]);
  });

  it("DELETE removes only the session's .part; DELETE after completion is 409 and keeps the file", async () => {
    const a = api((await local()).port);
    await fs.writeFile(path.join(rawDir, "other.mp4"), "OTHER");
    const id = (await a.create(file("gone.mp4", 10))).json.uploadId;
    await a.put(id, 0, Buffer.alloc(3));
    const d = await a.del(id);
    expect(d.status).toBe(200);
    expect(await rawNames()).toEqual(["other.mp4"]);
    expect((await a.get(id)).status).toBe(404);
    const id2 = (await a.create(file("kept.mp4", 2))).json.uploadId;
    await a.put(id2, 0, Buffer.from("ok"));
    expect((await a.del(id2)).status).toBe(409);
    expect(await fs.readFile(path.join(rawDir, "kept.mp4"), "utf8")).toBe("ok");
  });
});

// ------------------------------------------------------------ principals, CSRF --

describe("principals: owner and local only; sessions are not shared; CSRF", () => {
  const TS_NAME = "review-mac.example.ts.net";
  const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };
  const servers: RunningServer[] = [];
  afterAll(async () => {
    await Promise.all(servers.map((s) => s.close()));
  });
  async function share(): Promise<RunningServer> {
    const s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET, root });
    servers.push(s);
    closers.push(() => s.close());
    return s;
  }

  it("owner uploads over the network; local and reviewer cannot see or touch the owner's session", async () => {
    const s = await share();
    const owner = api(s.port, { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=${s.share!.ownerKey}` });
    const reviewer = api(s.port, { Host: TS_NAME, Cookie: `${shareCookieName(s.share!)}=${s.share!.key}` });
    const nobody = api(s.port, { Host: TS_NAME });
    const loc = api(s.port);

    const c = await owner.create(file("phone.mov", 6));
    expect(c.status).toBe(201);
    const id = c.json.uploadId as string;

    // reviewer: 403 on every upload route, with or without a valid id
    expect((await reviewer.create(file("r.mov", 6))).status).toBe(403);
    expect((await reviewer.get(id)).status).toBe(403);
    expect((await reviewer.put(id, 0, Buffer.from("hacked"))).status).toBe(403);
    expect((await reviewer.del(id)).status).toBe(403);
    // no key: 401
    expect((await nobody.put(id, 0, Buffer.from("hacked"))).status).toBe(401);
    // another principal with the id: 404, like an unknown id
    expect((await loc.get(id)).status).toBe(404);
    expect((await loc.put(id, 0, Buffer.from("hacked"))).status).toBe(404);
    expect((await loc.del(id)).status).toBe(404);
    // guessed ids
    expect((await owner.get(randomBytes(16).toString("hex"))).status).toBe(404);
    expect([403, 404]).toContain((await owner.get("../../etc")).status); // normalised by the client: not an upload route
    expect((await owner.get("%2e%2e%2f%2e%2e%2fetc")).status).toBe(404);
    expect((await owner.get("u1")).status).toBe(404);

    const r = await owner.put(id, 0, Buffer.from("abcdef"));
    expect(r.json).toEqual({ offset: 6, done: true, finalName: "phone.mov" });
    expect(r.body).not.toContain(tmp);
    expect(await fs.readFile(path.join(rawDir, "phone.mov"), "utf8")).toBe("abcdef");
  });

  it("the 4-session limit is per principal: owner's sessions do not block local", async () => {
    const s = await share();
    const owner = api(s.port, { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=${s.share!.ownerKey}` });
    for (let i = 0; i < 4; i++) expect((await owner.create(file(`o${i}.mp4`, 5))).status).toBe(201);
    expect((await owner.create(file("o4.mp4", 5))).status).toBe(429);
    expect((await api(s.port).create(file("l0.mp4", 5))).status).toBe(201);
  });

  it("foreign Origin → 403 on create and PUT; PUT needs application/octet-stream (no simple-request CSRF)", async () => {
    const s = await local();
    const a = api(s.port);
    const evil = api(s.port, { Origin: "http://evil.example" });
    expect((await evil.create(file("x.mp4", 5))).status).toBe(403);
    const id = (await a.create(file("x.mp4", 5))).json.uploadId;
    expect((await evil.put(id, 0, Buffer.alloc(5))).status).toBe(403);
    expect((await a.put(id, 0, Buffer.alloc(5), { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await a.put(id, 0, Buffer.alloc(5), { "Content-Type": "application/x-www-form-urlencoded" })).status).toBe(415);
    // a form-encoded create is not parsed as JSON
    const form = await request(s.port, "POST", "/api/project/uploads", { "Content-Type": "text/plain" }, JSON.stringify(file("x.mp4", 5)));
    expect(form.status).toBe(400);
    expect((await a.get(id)).json.offset).toBe(0);
  });

  it("foreign Host (DNS rebinding) → 403", async () => {
    const s = await local();
    const r = await request(s.port, "POST", "/api/project/uploads", { Host: "evil.example", "Content-Type": "application/json" }, JSON.stringify(file("x.mp4", 5)));
    expect(r.status).toBe(403);
  });
});
