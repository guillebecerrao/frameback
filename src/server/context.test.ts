/**
 * BL-068 / EP-005 R4 — context for the agent: notes and links into contexto/, uploads with dest "context", and the
 * attacks on both. Generic, made-up names only (public repo).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { startServer, type RunningServer } from "./index.js";
import { Registry } from "./registry.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";
import { checkContextUrl, contextFileName, contextStamp, MAX_CONTEXT_BYTES, renderContext, writeNew } from "./context.js";
import { DEST_EXTENSIONS, sanitizeUploadName, UploadManager, type UploadOptions } from "./uploads.js";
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

let tmp: string;
let root: string;
let proj: string;
let ctxDir: string;
const closers: (() => Promise<void> | void)[] = [];

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-context-"));
  root = path.join(tmp, "root");
  proj = path.join(root, PROJECT);
  ctxDir = path.join(proj, "contexto");
  await fs.mkdir(path.join(proj, "raw"), { recursive: true });
  await fs.writeFile(path.join(proj, "proyecto.json"), MANIFEST);
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await fs.rm(tmp, { recursive: true, force: true });
});

async function local(uploads: UploadOptions = {}): Promise<number> {
  const app = createApp({ registry: new Registry(), root, uploads });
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

function api(port: number, extra: Record<string, string> = {}) {
  const j = { "Content-Type": "application/json", ...extra };
  return {
    note: (body: Record<string, unknown>) => request(port, "POST", "/api/project/context", j, JSON.stringify(body)),
    create: (body: Record<string, unknown>) => request(port, "POST", "/api/project/uploads", j, JSON.stringify(body)),
    put: (id: string, offset: number, data: Buffer) =>
      request(port, "PUT", `/api/uploads/${id}`, { "Content-Type": "application/octet-stream", "Upload-Offset": String(offset), "Content-Length": String(data.length), ...extra }, data),
    list: (dir: string) => request(port, "GET", `/api/project/files?path=${encodeURIComponent(PROJECT)}&dir=${encodeURIComponent(dir)}`, extra),
  };
}

const ctxNames = async () => (await fs.readdir(ctxDir)).sort();
const upload = (name: string, size: number, dest = "context") => ({ path: PROJECT, dest, name, size, lastModified: 1_700_000_000_000 });

// ----------------------------------------------------------------- pure parts --

describe("names, URLs and rendering (pure)", () => {
  it("name is <YYYY-MM-DD_HHMMSS>_nota.md / _link.md in local time", () => {
    const d = new Date(2026, 10, 22, 9, 5, 7);
    expect(contextStamp(d)).toBe("2026-11-22_090507");
    expect(contextFileName("note", d)).toBe("2026-11-22_090507_nota.md");
    expect(contextFileName("link", d)).toBe("2026-11-22_090507_link.md");
  });

  it("accepts only absolute http(s) URLs; normalises; refuses credentials, spaces and control characters", () => {
    expect(checkContextUrl("https://example.com/a?b=1#c")).toEqual({ ok: true, href: "https://example.com/a?b=1#c" });
    expect(checkContextUrl("  HTTP://Example.COM  ")).toEqual({ ok: true, href: "http://example.com/" });
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>",
      "file:///etc/passwd",
      "ftp://example.com/x",
      "//example.com",
      "example.com",
      "https://",
      "https://user:pw@example.com/",
      "https://exa mple.com/",
      "https://example.com/\u0000",
      "https://example.com/\u202e",
      "https://example.com/\nhttps://evil.example",
      `https://example.com/${"a".repeat(2100)}`,
      "",
      42,
    ]) {
      expect(checkContextUrl(bad).ok, String(bad).slice(0, 40)).toBe(false);
    }
  });

  it("a link cannot break out of its <…> autolink: < > \" and backticks are percent-encoded", () => {
    const r = renderContext({ path: PROJECT, kind: "link", urls: ["https://example.com/a>b<c\"d`e?q=<x>#<y>"] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const line = r.content.split("\n").find((l) => l.startsWith("- "))!;
    expect(line.slice(3, -1)).not.toMatch(/[<>\s]/);
    expect(line.startsWith("- <https://example.com/") && line.endsWith(">")).toBe(true);
  });

  it("note: kept as sent, newline at the end; empty / NUL / > 64 KB refused", () => {
    expect(renderContext({ path: PROJECT, kind: "note", text: "Hola\r\nmundo" })).toEqual({ ok: true, content: "Hola\r\nmundo\n" });
    expect(renderContext({ path: PROJECT, kind: "note", text: "   \n" })).toMatchObject({ ok: false, status: 400 });
    expect(renderContext({ path: PROJECT, kind: "note", text: "a\u0000b" })).toMatchObject({ ok: false, status: 400 });
    expect(renderContext({ path: PROJECT, kind: "note", text: "x".repeat(MAX_CONTEXT_BYTES - 1) }).ok).toBe(true);
    expect(renderContext({ path: PROJECT, kind: "note", text: "x".repeat(MAX_CONTEXT_BYTES) })).toMatchObject({ ok: false, status: 413 });
    // the limit counts UTF-8 bytes, not characters
    expect(renderContext({ path: PROJECT, kind: "note", text: "ñ".repeat(MAX_CONTEXT_BYTES / 2) })).toMatchObject({ ok: false, status: 413 });
  });

  it("context uploads have their own allowlist entry (same list as raw, EP-005 §5)", () => {
    expect(DEST_EXTENSIONS.context).toEqual(DEST_EXTENSIONS.raw);
    for (const ok of ["voz.m4a", "memo.webm", "brief.pdf", "captura.png", "voz.ogg", "notas.md"]) expect(sanitizeUploadName(ok, "context").ok, ok).toBe(true);
    for (const bad of ["page.html", "x.svg", "run.sh", "a.exe", "tool.js", "noext", "x.pdf.html"]) expect(sanitizeUploadName(bad, "context").ok, bad).toBe(false);
  });
});

// ------------------------------------------------------------------ notes/links --

describe("POST /api/project/context", () => {
  it("writes a note and a link list into contexto/ (created when missing) and lists them", async () => {
    const port = await local();
    const a = api(port);
    const n = await a.note({ path: PROJECT, kind: "note", text: "Usar la toma 3 como gancho.\nMúsica tranquila." });
    expect(n.status).toBe(201);
    expect(n.json.file).toMatch(/^contexto\/\d{4}-\d{2}-\d{2}_\d{6}_nota\.md$/);
    expect(n.json.path).toBe(PROJECT);
    expect(await fs.readFile(path.join(proj, n.json.file), "utf8")).toBe("Usar la toma 3 como gancho.\nMúsica tranquila.\n");
    expect(n.body).not.toContain(tmp);

    const l = await a.note({ path: PROJECT, kind: "link", urls: ["https://example.com/ref", "https://example.org/b", "https://example.com/ref"], text: "referencias de ritmo" });
    expect(l.status).toBe(201);
    expect(l.json.file).toMatch(/_link\.md$/);
    expect(await fs.readFile(path.join(proj, l.json.file), "utf8")).toBe("# Links\n\n- <https://example.com/ref>\n- <https://example.org/b>\n\nreferencias de ritmo\n");
    for (const f of [n.json.file, l.json.file]) expect(classify(f).class).toBe("context");

    const ls = await a.list("contexto");
    expect(ls.status).toBe(200);
    expect(ls.json.entries.map((e: { name: string }) => e.name).sort()).toEqual([n.json.name, l.json.name].sort());
    expect(await ctxNames()).toEqual([n.json.name, l.json.name].sort()); // no temp files left
  });

  it("never overwrites: the same second gives -2, -3; an existing file keeps its bytes", async () => {
    const fixed = new Date(2026, 10, 22, 14, 30, 5);
    // an app with a frozen clock: every note gets the same second
    const { mountContextRoutes } = await import("./context.js");
    const { ProjectIndex } = await import("./projects.js");
    const express = (await import("express")).default;
    const e = express();
    e.use((_req, res, next) => ((res.locals.principal = "local"), next()));
    mountContextRoutes(e, { index: new ProjectIndex(root), now: () => fixed });
    const server = http.createServer(e);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const a = api((server.address() as AddressInfo).port);
    await fs.mkdir(ctxDir);
    await fs.writeFile(path.join(ctxDir, "2026-11-22_143005_nota.md"), "ORIGINAL");
    const r1 = await a.note({ path: PROJECT, kind: "note", text: "uno" });
    const r2 = await a.note({ path: PROJECT, kind: "note", text: "dos" });
    expect([r1.json.name, r2.json.name]).toEqual(["2026-11-22_143005_nota-2.md", "2026-11-22_143005_nota-3.md"]);
    expect(await fs.readFile(path.join(ctxDir, "2026-11-22_143005_nota.md"), "utf8")).toBe("ORIGINAL");
    // a dangling symlink under the name counts as taken and is never followed
    await fs.symlink(path.join(tmp, "outside.md"), path.join(ctxDir, "2026-11-22_143005_link.md"));
    const r3 = await a.note({ path: PROJECT, kind: "link", urls: ["https://example.com"] });
    expect(r3.json.name).toBe("2026-11-22_143005_link-2.md");
    await expect(fs.access(path.join(tmp, "outside.md"))).rejects.toThrow();
  });

  it("works without hard links (exFAT): O_EXCL on the final name, still never overwriting", async () => {
    await fs.mkdir(ctxDir);
    await fs.writeFile(path.join(ctxDir, "a.md"), "keep");
    const noLink = async () => {
      throw Object.assign(new Error("no links"), { code: "EPERM" });
    };
    const name = await writeNew(await fs.realpath(proj), await fs.realpath(ctxDir), "a.md", "new\n", noLink);
    expect(name).toBe("a-2.md");
    expect(await fs.readFile(path.join(ctxDir, "a.md"), "utf8")).toBe("keep");
    expect(await ctxNames()).toEqual(["a-2.md", "a.md"]);
  });

  it("refuses bad bodies: kind, empty, NUL, oversize, extra fields, form posts", async () => {
    const port = await local();
    const a = api(port);
    const cases: [Record<string, unknown>, number][] = [
      [{ path: PROJECT, kind: "pedido", text: "x" }, 400],
      [{ path: PROJECT, kind: "note", text: "" }, 400],
      [{ path: PROJECT, kind: "note", text: "a\u0000b" }, 400],
      [{ path: PROJECT, kind: "note", text: "x".repeat(MAX_CONTEXT_BYTES + 10) }, 413],
      [{ path: PROJECT, kind: "note" }, 400],
      [{ path: PROJECT, kind: "note", text: "x", name: "../../evil.md" }, 400],
      [{ path: PROJECT, kind: "note", text: "x", file: "/etc/passwd" }, 400],
      [{ path: PROJECT, kind: "link", urls: [] }, 400],
      [{ path: PROJECT, kind: "link", urls: ["javascript:alert(1)"] }, 400],
      [{ path: PROJECT, kind: "link", urls: ["file:///etc/passwd"] }, 400],
      [{ path: PROJECT, kind: "link", urls: Array.from({ length: 51 }, (_, i) => `https://example.com/${i}`) }, 400],
    ];
    for (const [body, status] of cases) expect((await a.note(body)).status, JSON.stringify(body).slice(0, 80)).toBe(status);
    const form = await request(port, "POST", "/api/project/context", { "Content-Type": "text/plain" }, JSON.stringify({ path: PROJECT, kind: "note", text: "x" }));
    expect(form.status).toBe(400);
    const urlenc = await request(port, "POST", "/api/project/context", { "Content-Type": "application/x-www-form-urlencoded" }, "path=x&kind=note&text=x");
    expect(urlenc.status).toBe(400);
    await expect(fs.access(ctxDir)).rejects.toThrow(); // nothing was created
  });

  it("traversal in path, non-projects and a symlinked contexto/ are refused", async () => {
    const port = await local();
    const a = api(port);
    for (const p of ["..", "../..", `${PROJECT}/../..`, "/etc", `${PROJECT}/raw`, "nope", "%2e%2e", `${PROJECT}\\..\\..`, ""]) {
      const r = await a.note({ path: p, kind: "note", text: "x" });
      expect([400, 403, 404], p).toContain(r.status);
    }
    const outside = path.join(tmp, "outside");
    await fs.mkdir(outside);
    await fs.symlink(outside, ctxDir);
    const r = await a.note({ path: PROJECT, kind: "note", text: "x" });
    expect(r.status).toBe(403);
    expect(await fs.readdir(outside)).toEqual([]);
    // the same for uploads with dest context
    expect((await a.create(upload("voz.m4a", 4))).status).toBe(403);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it("a manifest layout that points context outside the project never writes outside it", async () => {
    await fs.writeFile(path.join(proj, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", layout: { context: "../fuera" } }));
    const a = api(await local());
    const r = await a.note({ path: PROJECT, kind: "note", text: "x" });
    // the manifest's layout is invalid: refused, or the default contexto/ is used — never ../fuera
    if (r.status === 201) expect(r.json.file.startsWith("contexto/")).toBe(true);
    else expect(r.status).toBeLessThan(500);
    await expect(fs.access(path.join(root, "fuera"))).rejects.toThrow();
  });

  it("rate limit: 60 per minute per principal → 429", async () => {
    const a = api(await local());
    let last = 0;
    for (let i = 0; i < 61; i++) last = (await a.note({ path: PROJECT, kind: "note", text: `n${i}` })).status;
    expect(last).toBe(429);
    expect((await ctxNames()).length).toBe(60);
  });

  it("foreign Origin / Host → 403 (CSRF, DNS rebinding)", async () => {
    const port = await local();
    expect((await api(port, { Origin: "http://evil.example" }).note({ path: PROJECT, kind: "note", text: "x" })).status).toBe(403);
    expect((await request(port, "POST", "/api/project/context", { Host: "evil.example", "Content-Type": "application/json" }, JSON.stringify({ path: PROJECT, kind: "note", text: "x" }))).status).toBe(403);
  });
});

// ------------------------------------------------------------- uploads, context --

describe("uploads with dest: context", () => {
  it("a voice note and a PDF land in contexto/ by the resumable protocol; raw/ is untouched", async () => {
    const a = api(await local());
    const audio = Buffer.from("....ftypM4A fake voice note");
    const c = await a.create(upload("2026-11-22_101500_voz.m4a", audio.length));
    expect(c.status).toBe(201);
    for (const n of await ctxNames()) expect(classify(`contexto/${n}`).class).toBe("hidden");
    const r = await a.put(c.json.uploadId, 0, audio);
    expect(r.json).toMatchObject({ done: true, finalName: "2026-11-22_101500_voz.m4a" });
    const pdf = Buffer.from("%PDF-1.4 tiny");
    const p = await a.create(upload("Brief cliente.pdf", pdf.length));
    expect((await a.put(p.json.uploadId, 0, pdf)).json.done).toBe(true);
    expect(await ctxNames()).toEqual(["2026-11-22_101500_voz.m4a", "Brief cliente.pdf"]);
    expect(await fs.readdir(path.join(proj, "raw"))).toEqual([]);
    // the same file to raw is a different session (not resumed into contexto/)
    const again = await a.create(upload("Brief cliente.pdf", pdf.length, "raw"));
    expect(again.status).toBe(201);
  });

  it("same allowlist and limits as raw: 415 for other extensions, 413 above --max-upload-gb, traversal names sanitised", async () => {
    const a = api(await local({ maxUploadBytes: 1000 }));
    for (const n of ["page.html", "x.svg", "evil.sh", "a.exe", "noext"]) expect((await a.create(upload(n, 10))).status, n).toBe(415);
    expect((await a.create(upload("big.m4a", 1001))).status).toBe(413);
    const t = await a.create(upload("../../../etc/voz.m4a", 3));
    expect(t.status).toBe(201);
    expect(t.json.finalName).toBe("_.._.._etc_voz.m4a".replace(/\.\./g, "."));
    expect((await a.put(t.json.uploadId, 0, Buffer.from("abc"))).json.done).toBe(true);
    expect(await ctxNames()).toEqual([t.json.finalName]);
    expect((await a.create(upload("big.m4a", 10))).status).toBe(201);
  });

  it("a restarted server rebuilds a context session from its .part files", async () => {
    const port = await local();
    const a = api(port);
    const c = await a.create(upload("memo.webm", 6));
    await a.put(c.json.uploadId, 0, Buffer.from("abc"));
    const { ProjectIndex } = await import("./projects.js");
    const m = new UploadManager(new ProjectIndex(root));
    closers.push(() => m.close());
    await m.init();
    expect(m.openCount).toBe(1);
    expect(await m.status("local", c.json.uploadId)).toEqual({ offset: 3, done: false });
  });
});

// ----------------------------------------------------------------- principals --

describe("principals: owner writes context; reviewer 403 everywhere", () => {
  const TS_NAME = "review-mac.example.ts.net";
  const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };
  const servers: RunningServer[] = [];
  afterAll(async () => {
    await Promise.all(servers.map((s) => s.close()));
  });

  it("owner over the network: note + voice upload; reviewer and nobody refused; nothing written for them", async () => {
    const s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET, root });
    servers.push(s);
    closers.push(() => s.close());
    const owner = api(s.port, { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=${s.share!.ownerKey}` });
    const reviewer = api(s.port, { Host: TS_NAME, Cookie: `${shareCookieName(s.share!)}=${s.share!.key}` });
    const nobody = api(s.port, { Host: TS_NAME });

    expect((await reviewer.note({ path: PROJECT, kind: "note", text: "x" })).status).toBe(403);
    expect((await reviewer.note({ path: PROJECT, kind: "link", urls: ["https://example.com"] })).status).toBe(403);
    expect((await reviewer.create(upload("voz.m4a", 3))).status).toBe(403);
    expect([401, 403]).toContain((await nobody.note({ path: PROJECT, kind: "note", text: "x" })).status);
    await expect(fs.access(ctxDir)).rejects.toThrow();

    const n = await owner.note({ path: PROJECT, kind: "note", text: "desde la calle" });
    expect(n.status).toBe(201);
    expect(n.body).not.toContain(tmp);
    const c = await owner.create(upload("voz.m4a", 3));
    expect(c.status).toBe(201);
    expect((await owner.put(c.json.uploadId, 0, Buffer.from("abc"))).json.done).toBe(true);
    expect(await ctxNames()).toEqual([n.json.name, "voz.m4a"].sort());
  });
});
