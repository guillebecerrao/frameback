/**
 * BL-048 / EP-006 N6 — Files: list, safe preview, download. Headers, paging and attacks.
 * Generic, made-up names only (this repository is public).
 */
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FilesListResponse } from "../core/api.js";
import { createApp } from "./app.js";
import { contentDisposition, contentPolicy, decodeCursor, encodeCursor, FILES_PAGE, parseRange, TEXT_PREVIEW_MAX } from "./files.js";
import { startServer, type RunningServer } from "./index.js";
import { Registry } from "./registry.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../core/__fixtures__/projects/root");
const P = "clientes/2026-11-20_ia_entrevista-calle";
const OTHER = "clientes/2026-11-01_ia_taller-mixto";
const V07 = "entregas/ia_entrevista-calle_reel_v07.mp4";
const UNICODE = "Entrevista Ñuñoa – versión 2 🎬.mp4";

let tmp: string;
let root: string;
let server: RunningServer;
let bare: RunningServer;
const savedEnv = process.env.FRAMEBACK_ROOT;

const write = (rel: string, data: string | Buffer) => {
  const abs = path.join(root, P, ...rel.split("/"));
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, data);
};
const bytes = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => i % 251));

const get = (p: string, headers: Record<string, string> = {}, method = "GET") => fetch(`${server.url}${p}`, { headers, method });
const listUrl = (dir: string, extra = "") => `/api/project/files?path=${encodeURIComponent(P)}&dir=${encodeURIComponent(dir)}${extra}`;
const fileUrl = (file: string, extra = "", project = P) => `/media/project/file?path=${encodeURIComponent(project)}&file=${encodeURIComponent(file)}${extra}`;
const list = async (dir: string, extra = "") => {
  const res = await get(listUrl(dir, extra));
  expect(res.status, dir).toBe(200);
  return (await res.json()) as FilesListResponse;
};
const names = (b: FilesListResponse) => b.entries.map((e) => e.name);

beforeAll(async () => {
  delete process.env.FRAMEBACK_ROOT;
  tmp = mkdtempSync(path.join(os.tmpdir(), "fb-files-"));
  root = path.join(tmp, "root");
  cpSync(FIXTURE, root, { recursive: true });
  write(V07, bytes(2000));
  write("contexto/diagram.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  write("contexto/page.html", "<script>alert(1)</script>");
  write("contexto/page.htm", "<script>alert(1)</script>");
  write("contexto/data.xml", "<a/>");
  write("contexto/tool.js", "alert(1)");
  write("contexto/brief.pdf", "%PDF-1.4");
  write("contexto/big.txt", Buffer.alloc(TEXT_PREVIEW_MAX + 1, 97));
  write("contexto/foto.png", bytes(64));
  write(`raw/${UNICODE}`, bytes(300));
  mkdirSync(path.join(tmp, "outside"));
  writeFileSync(path.join(tmp, "outside", "secret_v01.mp4"), Buffer.alloc(2000, 9));
  writeFileSync(path.join(tmp, "outside", "notes.txt"), "secret");
  // symlinks: a file out of the root, a dir out of the root, a file in another project (inside the root)
  symlinkSync(path.join(tmp, "outside", "secret_v01.mp4"), path.join(root, P, "entregas", "ia_entrevista-calle_reel_v09.mp4"));
  symlinkSync(path.join(tmp, "outside"), path.join(root, P, "raw", "escape"));
  symlinkSync(path.join(root, OTHER, "guion.md"), path.join(root, P, "contexto", "other-project.md"));
  // > 2000 entries
  mkdirSync(path.join(root, P, "raw", "many"));
  for (let i = 0; i < FILES_PAGE + 50; i++) {
    const f = path.join(root, P, "raw", "many", `clip-${String(i).padStart(4, "0")}.mov`);
    writeFileSync(f, "");
    const t = 1_700_000_000 + (i * 7919) % 5000; // dates not in name order
    utimesSync(f, t, t);
  }
  server = await startServer({ port: 0, serveWeb: false, root });
  bare = await startServer({ port: 0, serveWeb: false });
});

afterAll(async () => {
  await server.close();
  await bare.close();
  rmSync(tmp, { recursive: true, force: true });
  if (savedEnv === undefined) delete process.env.FRAMEBACK_ROOT;
  else process.env.FRAMEBACK_ROOT = savedEnv;
});

// ------------------------------------------------------------------ pure ----

describe("content policy", () => {
  it("previews video, audio, images and small text inline; text over 1 MB downloads", () => {
    expect(contentPolicy("a.mp4", 10)).toEqual({ type: "video/mp4", disposition: "inline" });
    expect(contentPolicy("a.MOV", 10)).toEqual({ type: "video/quicktime", disposition: "inline" });
    expect(contentPolicy("a.jpg", 10).disposition).toBe("inline");
    expect(contentPolicy("a.webp", 10).disposition).toBe("inline");
    expect(contentPolicy("a.m4a", 10).disposition).toBe("inline");
    for (const n of ["a.md", "a.txt", "a.srt", "a.vtt"]) expect(contentPolicy(n, TEXT_PREVIEW_MAX)).toEqual({ type: "text/plain; charset=utf-8", disposition: "inline" });
    expect(contentPolicy("a.md", TEXT_PREVIEW_MAX + 1).disposition).toBe("attachment");
  });

  it("svg, html, htm, xml, js (any case) are never inline and never get a renderable type", () => {
    for (const n of ["a.svg", "a.SVG", "a.html", "a.htm", "a.xhtml", "a.xml", "a.js", "a.mjs", "a.css"]) {
      expect(contentPolicy(n, 10), n).toEqual({ type: "application/octet-stream", disposition: "attachment" });
    }
  });

  it("heic, pdf and unknown types download; download=1 forces attachment but keeps the media type", () => {
    expect(contentPolicy("a.HEIC", 10)).toEqual({ type: "image/heic", disposition: "attachment" });
    expect(contentPolicy("a.pdf", 10).disposition).toBe("attachment");
    expect(contentPolicy("a.json", 10)).toEqual({ type: "application/octet-stream", disposition: "attachment" });
    expect(contentPolicy("noext", 10).disposition).toBe("attachment");
    expect(contentPolicy("a.mp4", 10, true)).toEqual({ type: "video/mp4", disposition: "attachment" });
  });

  it("Content-Disposition carries an ASCII fallback and the exact UTF-8 name", () => {
    expect(contentDisposition("attachment", "a.mp4")).toBe(`attachment; filename="a.mp4"; filename*=UTF-8''a.mp4`);
    const cd = contentDisposition("attachment", "Canción ñ 'x' (1)*.mp4");
    expect(cd).toBe(`attachment; filename="Canci_n _ 'x' (1)*.mp4"; filename*=UTF-8''Canci%C3%B3n%20%C3%B1%20%27x%27%20%281%29%2A.mp4`);
    // NFD on disk is sent as NFC; quotes, backslashes and CR/LF never reach the header
    expect(contentDisposition("inline", "versio\u0301n.md")).toContain("filename*=UTF-8''versi%C3%B3n.md");
    expect(contentDisposition("attachment", 'a"b\\c\r\n.txt')).toBe(`attachment; filename="a_b_c__.txt"; filename*=UTF-8''a%22b%5Cc%0D%0A.txt`);
  });

  it("parses one byte range; ignores several or malformed; 416 past the end", () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=90-500", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-1,5-6", 100)).toBeNull();
    expect(parseRange("items=0-1", 100)).toBeNull();
    expect(parseRange("bytes=9-3", 100)).toBeNull();
    expect(parseRange("bytes=-", 100)).toBeNull();
    expect(parseRange("bytes=99999999999999999999-", 100)).toBeNull();
  });

  it("cursors round-trip and are bound to their sort", () => {
    const c = encodeCursor("date", [1, 123, "x.mov"]);
    expect(decodeCursor(c, "date")).toEqual([1, 123, "x.mov"]);
    expect(decodeCursor(c, "name")).toBeNull();
    for (const bad of ["", "!!", "eyJ9", Buffer.from('{"s":"name","k":[2,0,"a"]}').toString("base64url"), "a".repeat(5000)]) expect(decodeCursor(bad, "name")).toBeNull();
  });
});

// ----------------------------------------------------------------- listing ----

describe("GET /api/project/files", () => {
  it("lists the project root with the fixed accesses; never .frameback/ or dot-files", async () => {
    const b = await list("");
    expect(b).toMatchObject({ path: P, dir: "", cursor: null, sort: "name" });
    expect(names(b)).toEqual(["contexto", "edit", "entregas", "final", "raw", "subproyecto-anidado", "brief.md", "guion.md", "proyecto.json"]);
    expect(b.shortcuts).toEqual([
      { key: "final", dir: "final", exists: true, pieces: [] },
      { key: "deliveries", dir: "entregas", exists: true, pieces: [] },
      { key: "raw", dir: "raw", exists: true },
      { key: "context", dir: "contexto", exists: true },
      { key: "workshop", dir: "edit", exists: true },
    ]);
    expect(JSON.stringify(b)).not.toContain(tmp);
  });

  it("in review (entregas/): classified versions, unclassified names, srt shown; review/, sidecars and symlinks hidden", async () => {
    const b = await list("entregas");
    expect(names(b)).not.toContain("review");
    expect(names(b)).not.toContain("ia_entrevista-calle_reel_v07.timeline.json");
    expect(names(b)).not.toContain("ia_entrevista-calle_reel_v07.script.json");
    expect(names(b)).not.toContain("ia_entrevista-calle_reel_v09.mp4"); // symlink out of the root
    expect(names(b)).toContain("ia_entrevista-calle_reel_v07.srt");
    const v07 = b.entries.find((e) => e.path === V07)!;
    expect(v07).toMatchObject({ type: "file", size: 2000, class: "current", media: "video", rid: null, asset: { version: 7, piece: "reel" } });
    const odd = b.entries.find((e) => e.name === "Video Final.mp4")!;
    expect(odd.class).toBe("unclassified");
    expect(odd.reason).toBeTruthy();
    expect(b.entries[0]).toMatchObject({ name: "anteriores", type: "dir", size: null });
  });

  it("raw/ hides *.part uploads; final/ hides .previous/", async () => {
    const raw = await list("raw");
    expect(names(raw)).toEqual(["many", "clip-0001.mov", UNICODE, "IMG_0042.HEIC"]);
    expect(raw.entries.find((e) => e.name === "IMG_0042.HEIC")?.media).toBe("image");
    expect(names(await list("final"))).toEqual(["ia_entrevista-calle_reel_final.mp4"]);
  });

  it("hidden directories cannot be listed (404)", async () => {
    for (const d of [".frameback", "final/.previous", "entregas/review", "entregas/review/ia_entrevista-calle_reel_v07"]) {
      const res = await get(listUrl(d));
      expect(res.status, d).toBe(404);
    }
  });

  it("sort=date puts folders first, then newest first", async () => {
    const b = await list("raw/many", "&sort=date");
    const times = b.entries.map((e) => Date.parse(e.mtime!));
    expect([...times].sort((x, y) => y - x)).toEqual(times);
    expect((await get(listUrl("raw", "&sort=size"))).status).toBe(400);
  });

  it("a directory with > 2000 entries is paged by cursor, by name and by date, without gaps or repeats", async () => {
    for (const sort of ["name", "date"]) {
      const first = await list("raw/many", `&sort=${sort}`);
      expect(first.entries).toHaveLength(FILES_PAGE);
      expect(first.total).toBe(FILES_PAGE + 50);
      expect(first.cursor).toBeTruthy();
      const second = await list("raw/many", `&sort=${sort}&cursor=${encodeURIComponent(first.cursor!)}`);
      expect(second.entries).toHaveLength(50);
      expect(second.cursor).toBeNull();
      const all = [...names(first), ...names(second)];
      expect(new Set(all).size).toBe(FILES_PAGE + 50);
    }
    const first = await list("raw/many");
    expect((await get(listUrl("raw/many", `&sort=date&cursor=${first.cursor}`))).status).toBe(400); // cursor of another sort
    expect((await get(listUrl("raw/many", "&cursor=not-a-cursor"))).status).toBe(400);
  });

  it("a file as dir → 400; a missing dir → 404; a non-project path → 404; no path → 400", async () => {
    expect((await get(listUrl("brief.md"))).status).toBe(400);
    expect((await get(listUrl("nope"))).status).toBe(404);
    for (const p of ["clientes", "notas", "a/b/c"]) {
      const res = await get(`/api/project/files?path=${encodeURIComponent(p)}&dir=`);
      expect(res.status, p).toBe(404);
      expect(await res.json()).toMatchObject({ code: "not_found" });
    }
    expect((await get("/api/project/files")).status).toBe(400);
    expect((await get(`/api/project/files?path=${encodeURIComponent(P)}&dir=a&dir=b`)).status).toBe(400);
  });

  it("without a root → 404 no_root", async () => {
    const res = await fetch(`${bare.url}/api/project/files?path=x`);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "no_root" });
    expect((await fetch(`${bare.url}/media/project/file?path=x&file=y`)).status).toBe(404);
  });
});

// ------------------------------------------------------------------- media ----

describe("GET /media/project/file", () => {
  it("video: inline, Range (206), suffix range, 416 past the end, HEAD", async () => {
    const full = await get(fileUrl(V07));
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("video/mp4");
    expect(full.headers.get("content-disposition")).toBe(`inline; filename="ia_entrevista-calle_reel_v07.mp4"; filename*=UTF-8''ia_entrevista-calle_reel_v07.mp4`);
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.headers.get("x-content-type-options")).toBe("nosniff");
    expect(full.headers.get("content-length")).toBe("2000");
    expect(Buffer.from(await full.arrayBuffer()).equals(bytes(2000))).toBe(true);

    const part = await get(fileUrl(V07), { Range: "bytes=100-199" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 100-199/2000");
    expect(part.headers.get("content-length")).toBe("100");
    expect(Buffer.from(await part.arrayBuffer()).equals(bytes(2000).subarray(100, 200))).toBe(true);

    const tail = await get(fileUrl(V07), { Range: "bytes=-10" });
    expect(tail.status).toBe(206);
    expect(tail.headers.get("content-range")).toBe("bytes 1990-1999/2000");

    const past = await get(fileUrl(V07), { Range: "bytes=5000-" });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */2000");

    const stale = await get(fileUrl(V07), { Range: "bytes=0-9", "If-Range": 'W/"other"' });
    expect(stale.status).toBe(200);

    const head = await get(fileUrl(V07), {}, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("2000");
  });

  it("download=1: Content-Disposition attachment with filename*=UTF-8'' and a Unicode name", async () => {
    const res = await get(fileUrl(`raw/${UNICODE}`, "&download=1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(res.headers.get("content-disposition")).toBe(
      `attachment; filename="Entrevista _u_oa _ versi_n 2 _.mp4"; filename*=UTF-8''Entrevista%20%C3%91u%C3%B1oa%20%E2%80%93%20versi%C3%B3n%202%20%F0%9F%8E%AC.mp4`,
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await res.arrayBuffer()).byteLength).toBe(300);
  });

  it("svg, html, htm, xml and js are always attachment + octet-stream + nosniff + sandbox, even without download=1", async () => {
    for (const f of ["contexto/diagram.svg", "contexto/page.html", "contexto/page.htm", "contexto/data.xml", "contexto/tool.js"]) {
      const res = await get(fileUrl(f));
      expect(res.status, f).toBe(200);
      expect(res.headers.get("content-type"), f).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition"), f).toMatch(/^attachment; /);
      expect(res.headers.get("x-content-type-options"), f).toBe("nosniff");
      expect(res.headers.get("content-security-policy"), f).toContain("sandbox");
      await res.arrayBuffer();
    }
  });

  it("text ≤ 1 MB is inline text/plain; bigger, pdf and heic are attachments; images inline", async () => {
    const md = await get(fileUrl("contexto/2026-11-20_101500_nota.md"));
    expect(md.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(md.headers.get("content-disposition")).toMatch(/^inline; /);
    expect(md.headers.get("content-security-policy")).toContain("sandbox");
    const srt = await get(fileUrl("entregas/ia_entrevista-calle_reel_v07.srt"));
    expect(srt.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect((await get(fileUrl("contexto/big.txt"), {}, "HEAD")).headers.get("content-disposition")).toMatch(/^attachment; /);
    expect((await get(fileUrl("contexto/brief.pdf"))).headers.get("content-disposition")).toMatch(/^attachment; /);
    const heic = await get(fileUrl("raw/IMG_0042.HEIC"));
    expect(heic.headers.get("content-disposition")).toMatch(/^attachment; /);
    const png = await get(fileUrl("contexto/foto.png"));
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(png.headers.get("content-disposition")).toMatch(/^inline; /);
  });

  it("hidden files are never served (404): .frameback/, *.part, sidecars, review/", async () => {
    for (const f of [
      ".frameback/project.log.ndjson",
      "raw/.clip-0003.mov.u-1a2b.part",
      "entregas/ia_entrevista-calle_reel_v07.timeline.json",
      "entregas/ia_entrevista-calle_reel_v07.script.json",
      "entregas/review/ia_entrevista-calle_reel_v07/review.json",
      "final/.previous/2026-11-21T18-00-00Z/ia_entrevista-calle_reel_final.mp4",
    ]) {
      const res = await get(fileUrl(f));
      expect(res.status, f).toBe(404);
    }
  });

  it("a directory, a missing file or no file → 400/404", async () => {
    expect((await get(fileUrl("entregas"))).status).toBe(400);
    expect((await get(fileUrl("entregas/nope.mp4"))).status).toBe(404);
    expect((await get(`/media/project/file?path=${encodeURIComponent(P)}`)).status).toBe(400);
  });
});

// ----------------------------------------------------------------- attacks ----

describe("BL-090 · piece folders", () => {
  it("the Final / In review accesses list the piece folders; a piece folder lists its versions, its anteriores/ and hides its review/", async () => {
    write("entregas/reel-1-hook/ia_entrevista-calle_reel-1-hook_v02.mp4", "x");
    write("entregas/reel-1-hook/anteriores/ia_entrevista-calle_reel-1-hook_v01.mp4", "x");
    write("entregas/reel-1-hook/review/ia_entrevista-calle_reel-1-hook_v02/review.json", "{}");
    write("entregas/yt/ia_entrevista-calle_yt_v03.mp4", "x");
    write("entregas/muestras/01.mp4", "x");
    write("final/reel-1-hook/ia_entrevista-calle_reel-1-hook_final.mp4", "x");
    const b = await list("");
    expect(b.shortcuts?.find((s) => s.key === "deliveries")?.pieces).toEqual([
      { id: "reel-1-hook", dir: "entregas/reel-1-hook" },
      { id: "yt", dir: "entregas/yt" },
    ]);
    expect(b.shortcuts?.find((s) => s.key === "final")?.pieces).toEqual([{ id: "reel-1-hook", dir: "final/reel-1-hook" }]);
    const e = await list("entregas");
    expect(e.entries.find((x) => x.name === "reel-1-hook")).toMatchObject({ type: "dir", class: "other" });
    expect(e.entries.find((x) => x.name === "muestras")).toMatchObject({ type: "dir", class: "unclassified" });
    const piece = await list("entregas/reel-1-hook");
    expect(names(piece)).toEqual(["anteriores", "ia_entrevista-calle_reel-1-hook_v02.mp4"]);
    expect(piece.entries.find((x) => x.name.endsWith("_v02.mp4"))).toMatchObject({ class: "current", reviewable: true, asset: { piece: "reel-1-hook" } });
    const prev = await list("entregas/reel-1-hook/anteriores");
    expect(prev.entries[0]).toMatchObject({ class: "previous", reviewable: true });
    expect((await list("final/reel-1-hook")).entries[0]).toMatchObject({ class: "final" });
    expect((await get(listUrl("entregas/reel-1-hook/review"))).status).toBe(404);
  });
});

describe("attacks (every path goes through safeResolve, inside the project)", () => {
  const evil = [
    "../outside",
    "../../outside/notes.txt",
    "..",
    "%2e%2e/outside",
    "%2e%2e%2f%2e%2e%2foutside",
    "%252e%252e%252foutside",
    "raw/%2e%2e/%2e%2e/%2e%2e/outside/notes.txt",
    "/etc/passwd",
    "C:/Windows/win.ini",
    "~/x",
    "raw\\..\\..\\outside",
    "raw//clip-0001.mov",
    "./raw/clip-0001.mov",
    "raw/./clip-0001.mov",
    "raw/clip-0001.mov\u0000.txt",
    "raw/\u0007",
  ];

  it("traversal, absolute, encoded, backslash, NUL as file, dir and project path → 400 without absolute paths", async () => {
    for (const p of evil) {
      for (const url of [fileUrl(p), listUrl(p), `/media/project/file?path=${encodeURIComponent(p)}&file=brief.md`]) {
        const res = await get(url);
        const text = await res.text();
        expect(res.status, `${url}`).toBe(400);
        expect(text).not.toContain(tmp);
        expect(text).not.toContain(os.homedir());
        expect(JSON.parse(text)).toMatchObject({ code: "invalid_path" });
      }
      // glued to the project path: never a project (400 when lexically unsafe, else 404), never a leak
      const res = await get(`/api/project/files?path=${encodeURIComponent(`${P}/${p}`)}`);
      expect([400, 404], p).toContain(res.status);
      expect(await res.text()).not.toContain(tmp);
    }
  });

  it("symlink out of the root → 403 outside_root (file and dir), with no absolute path", async () => {
    for (const url of [fileUrl("entregas/ia_entrevista-calle_reel_v09.mp4"), fileUrl("raw/escape/notes.txt"), listUrl("raw/escape")]) {
      const res = await get(url);
      const text = await res.text();
      expect(res.status, url).toBe(403);
      expect(JSON.parse(text)).toMatchObject({ code: "outside_root" });
      expect(text).not.toContain(tmp);
    }
  });

  it("symlink to another project inside the root → 403 (confined to the project, not just the root)", async () => {
    const res = await get(fileUrl("contexto/other-project.md"));
    expect(res.status).toBe(403);
    expect(names(await list("contexto"))).not.toContain("other-project.md");
  });

  it("a file of another project cannot be reached through this project's path", async () => {
    expect((await get(fileUrl(`../2026-11-01_ia_taller-mixto/guion.md`))).status).toBe(400);
    // but through its own project path it is fine
    expect((await get(fileUrl("guion.md", "", OTHER))).status).toBe(200);
  });

  it("foreign Origin / Host never reach the routes", async () => {
    expect((await get(fileUrl(V07), { Origin: "http://evil.example" })).status).toBe(403);
  });
});

// ------------------------------------------------------------ capabilities ----

async function withPrincipal(principal: string, fn: (base: string) => Promise<void>): Promise<void> {
  const outer = express();
  outer.use((_req, res, next) => {
    res.locals.principal = principal;
    next();
  });
  outer.use(createApp({ registry: new Registry(), root }));
  const srv = http.createServer(outer);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
}

describe("capabilities", () => {
  it("the reviewer gets 403 on list, preview and download", async () => {
    await withPrincipal("reviewer", async (base) => {
      for (const u of [listUrl(""), fileUrl(V07), fileUrl(V07, "&download=1")]) {
        const res = await fetch(base + u);
        expect(res.status, u).toBe(403);
        expect(await res.json()).toMatchObject({ code: "forbidden" });
      }
      expect((await fetch(base + fileUrl(V07), { method: "HEAD" })).status).toBe(403);
    });
  });

  it("the owner may list, preview and download", async () => {
    await withPrincipal("owner", async (base) => {
      expect((await fetch(base + listUrl("entregas"))).status).toBe(200);
      const res = await fetch(base + fileUrl(V07), { headers: { Range: "bytes=0-0" } });
      expect(res.status).toBe(206);
    });
  });
});

describe("aborted downloads (found while verifying BL-051)", () => {
  it("clients that hang up before the stream starts leave no open file handle (a leaked one kills Node ≥ 24 on GC)", async () => {
    const net = await import("node:net");
    const { readdirSync } = await import("node:fs");
    const fds = () => readdirSync("/dev/fd").length;
    const { port } = new URL(server.url);
    const req = `GET ${fileUrl(V07)} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nRange: bytes=0-\r\n\r\n`;
    const storm = () =>
      Promise.all(
        Array.from({ length: 60 }, () => new Promise<void>((resolve) => {
          const s = net.connect(Number(port), "127.0.0.1", () => {
            s.write(req);
            setImmediate(() => { s.destroy(); resolve(); });
          });
          s.on("error", () => resolve());
        })),
      );
    await storm(); // warm up
    await new Promise((r) => setTimeout(r, 300));
    const before = fds();
    await storm();
    await new Promise((r) => setTimeout(r, 500));
    expect(fds() - before).toBeLessThan(10);
  });
});
