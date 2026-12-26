/**
 * BL-067 / EP-005 R3 — folder picker and project creation, with the attacks on them. Made-up names only (public repo).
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
import { checkFolderName, newManifest } from "./folders.js";
import { mayCall, routeAction } from "./capabilities.js";
import { parseManifest } from "../core/index.js";

interface Res {
  status: number;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

function request(port: number, method: string, p: string, headers: Record<string, string> = {}, body?: unknown): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const h: Record<string, string> = { Host: `127.0.0.1:${port}`, ...(data ? { "Content-Type": "application/json" } : {}), ...headers };
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers: h }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json: unknown = null;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString());
        } catch {
          /* not json */
        }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

let tmp: string;
let root: string;
const closers: (() => Promise<void> | void)[] = [];

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-folders-")));
  root = path.join(tmp, "root");
  await fs.mkdir(path.join(root, "clientes", "acme"), { recursive: true });
  await fs.mkdir(path.join(root, ".oculta"), { recursive: true });
  await fs.mkdir(path.join(root, "node_modules"), { recursive: true });
  await fs.mkdir(path.join(root, "codigo", ".git"), { recursive: true });
  const proj = path.join(root, "clientes", "2026-11-01_demo_taller");
  await fs.mkdir(path.join(proj, "raw"), { recursive: true });
  await fs.writeFile(path.join(proj, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project" }));
  await fs.writeFile(path.join(root, "notas.md"), "x");
  await fs.mkdir(path.join(tmp, "fuera"), { recursive: true });
});

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await fs.rm(tmp, { recursive: true, force: true });
});

async function local(rootDir: string | null = root): Promise<number> {
  const app = createApp({ registry: new Registry(), root: rootDir ?? undefined });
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

function client(port: number, headers: Record<string, string> = {}) {
  return {
    folders: (p?: string) => request(port, "GET", `/api/folders${p === undefined ? "" : `?path=${encodeURIComponent(p)}`}`, headers),
    mkdir: (body: unknown) => request(port, "POST", "/api/folders", headers, body),
    create: (body: unknown) => request(port, "POST", "/api/projects", headers, body),
  };
}

const proj = (over: Record<string, unknown> = {}) => ({ parent: "clientes/acme", date: "2026-11-22", topic: "ia", situation: "entrevista-calle", ...over });

describe("names", () => {
  it("folder names: one readable segment, never a path", () => {
    expect(checkFolderName("  Clientes 2026 ")).toEqual({ ok: true, name: "Clientes 2026" });
    expect(checkFolderName("Año nuevo").ok).toBe(true);
    for (const bad of ["", "   ", "a/b", "a\\b", "..", ".", ".hidden", "a\u0000b", "a\nb", "node_modules", "x‮y", "a".repeat(81), 3]) {
      expect(checkFolderName(bad).ok, String(bad)).toBe(false);
    }
  });

  it("the new manifest is valid for parseManifest, with name, created and declared pieces", () => {
    const m = parseManifest(newManifest("2026-11-22_ia_charla", "2026-11-22", ["reel", "yt", "reel-2-backstage"]));
    expect(m.ok).toBe(true);
    if (m.ok) {
      expect(m.manifest.name).toBe("2026-11-22_ia_charla");
      expect(m.manifest.created).toBe("2026-11-22");
      expect(m.manifest.pieces?.map((p) => p.id)).toEqual(["reel", "yt", "reel-2-backstage"]);
    }
    const bare = parseManifest(newManifest("2026-11-22_ia_charla", "2026-11-22"));
    expect(bare.ok && bare.manifest.pieces).toBeUndefined();
  });

  it("routes map to their capability; reviewer and unmapped are denied", () => {
    expect(routeAction("GET", "/api/folders")).toBe("projects.read");
    expect(routeAction("POST", "/api/folders")).toBe("folder.create");
    expect(routeAction("POST", "/api/projects")).toBe("project.create");
    for (const [m, p] of [["GET", "/api/folders"], ["POST", "/api/folders"], ["POST", "/api/projects"]]) {
      expect(mayCall("owner", m, p)).toBe(true);
      expect(mayCall("local", m, p)).toBe(true);
      expect(mayCall("reviewer", m, p)).toBe(false);
    }
  });
});

describe("GET /api/folders", () => {
  it("lists only folders; marks projects; skips dot-dirs, node_modules, code repositories and files", async () => {
    const c = client(await local());
    const r = await c.folders("");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ path: "", truncated: false, canCreateProject: true, canCreateFolder: true });
    expect(r.json.folders).toEqual([{ name: "clientes", path: "clientes", project: false }]);
    const sub = await c.folders("clientes");
    expect(sub.json.folders).toEqual([
      { name: "2026-11-01_demo_taller", path: "clientes/2026-11-01_demo_taller", project: true },
      { name: "acme", path: "clientes/acme", project: false },
    ]);
  });

  it("never enters a project, a dot-dir or a repository; refuses traversal and symlinks", async () => {
    await fs.symlink(path.join(tmp, "fuera"), path.join(root, "escape"));
    await fs.symlink(path.join(root, "clientes"), path.join(root, "alias"));
    const c = client(await local());
    expect((await c.folders("clientes/2026-11-01_demo_taller")).status).toBe(400);
    expect((await c.folders("clientes/2026-11-01_demo_taller/raw")).status).toBe(400);
    expect((await c.folders(".oculta")).status).toBe(400);
    expect((await c.folders("node_modules")).status).toBe(400);
    expect((await c.folders("codigo")).status).toBe(400);
    expect((await c.folders("../fuera")).status).toBe(400);
    expect((await c.folders("/etc")).status).toBe(400);
    expect((await c.folders("clientes/%2e%2e/..")).status).toBe(400);
    expect((await c.folders("escape")).status).toBe(403);
    expect((await c.folders("alias")).status).toBe(403);
    expect((await c.folders("nada")).status).toBe(404);
    expect((await c.folders("notas.md")).status).toBe(400);
    // a symlinked folder is not offered in the listing either
    expect((await c.folders("")).json.folders.map((f: { name: string }) => f.name)).toEqual(["clientes"]);
  });

  it("depth: a folder 4 levels down may hold a project but no more folders; deeper is refused", async () => {
    await fs.mkdir(path.join(root, "a", "b", "c", "d", "e"), { recursive: true });
    const c = client(await local());
    expect((await c.folders("a/b/c")).json).toMatchObject({ canCreateProject: true, canCreateFolder: true });
    expect((await c.folders("a/b/c/d")).json).toMatchObject({ canCreateProject: true, canCreateFolder: false });
    expect((await c.folders("a/b/c/d/e")).status).toBe(400);
  });

  it("without a root: 404 no_root", async () => {
    const c = client(await local(null));
    const r = await c.folders("");
    expect(r.status).toBe(404);
    expect(r.json.code).toBe("no_root");
  });
});

describe("POST /api/folders", () => {
  it("creates a sub-folder; an existing name is 409 with a suggestion and nothing is touched", async () => {
    const c = client(await local());
    const r = await c.mkdir({ parent: "clientes", name: "Nueva marca" });
    expect(r.status).toBe(201);
    expect(r.json).toEqual({ path: "clientes/Nueva marca" });
    expect((await fs.stat(path.join(root, "clientes", "Nueva marca"))).isDirectory()).toBe(true);
    await fs.writeFile(path.join(root, "clientes", "acme", "keep.txt"), "k");
    const again = await c.mkdir({ parent: "clientes", name: "acme" });
    expect(again.status).toBe(409);
    expect(again.json).toMatchObject({ code: "conflict", suggestion: "acme-2" });
    expect(await fs.readFile(path.join(root, "clientes", "acme", "keep.txt"), "utf8")).toBe("k");
  });

  it("attacks: separators, traversal, NUL, dot names, symlinked parent, inside a project, too deep → refused, nothing written", async () => {
    await fs.symlink(path.join(tmp, "fuera"), path.join(root, "escape"));
    await fs.mkdir(path.join(root, "a", "b", "c", "d"), { recursive: true });
    const c = client(await local());
    const bad: [unknown, number][] = [
      [{ parent: "", name: "../x" }, 400],
      [{ parent: "", name: "a/b" }, 400],
      [{ parent: "", name: "a\\b" }, 400],
      [{ parent: "", name: "x\u0000y" }, 400],
      [{ parent: "", name: ".." }, 400],
      [{ parent: "", name: ".git" }, 400],
      [{ parent: "../", name: "x" }, 400],
      [{ parent: "..", name: "x" }, 400],
      [{ parent: "/tmp", name: "x" }, 400],
      [{ parent: "clientes\u0000", name: "x" }, 400],
      [{ parent: "escape", name: "x" }, 403],
      [{ parent: "clientes/2026-11-01_demo_taller", name: "x" }, 400],
      [{ parent: "codigo", name: "x" }, 400],
      [{ parent: "a/b/c/d", name: "x" }, 400],
      [{ parent: "", name: "x", extra: 1 }, 400],
      [{ parent: 3, name: "x" }, 400],
    ];
    for (const [body, status] of bad) expect((await c.mkdir(body)).status, JSON.stringify(body)).toBe(status);
    expect(await fs.readdir(path.join(tmp, "fuera"))).toEqual([]);
    expect(await fs.readdir(tmp)).toEqual(["fuera", "root"]);
    expect((await fs.readdir(path.join(root, "clientes", "2026-11-01_demo_taller"))).sort()).toEqual(["proyecto.json", "raw"]);
  });
});

describe("POST /api/projects", () => {
  it("creates YYYY-MM-DD_topic_situation with raw/, contexto/ and a valid proyecto.json; nothing else", async () => {
    const c = client(await local());
    const r = await c.create(proj({ pieces: ["reel", "yt", "reel-2-backstage"] }));
    expect(r.status).toBe(201);
    expect(r.json).toEqual({ path: "clientes/acme/2026-11-22_ia_entrevista-calle", name: "2026-11-22_ia_entrevista-calle", raw: "raw", context: "contexto" });
    const dir = path.join(root, "clientes", "acme", "2026-11-22_ia_entrevista-calle");
    expect((await fs.readdir(dir)).sort()).toEqual(["contexto", "proyecto.json", "raw"]);
    const m = parseManifest(await fs.readFile(path.join(dir, "proyecto.json")));
    expect(m.ok && m.manifest).toMatchObject({ schemaVersion: 1, kind: "frameback.project", name: "2026-11-22_ia_entrevista-calle", created: "2026-11-22", pieces: [{ id: "reel" }, { id: "yt" }, { id: "reel-2-backstage" }] });
    // no temporary folder left behind
    expect((await fs.readdir(path.join(root, "clientes", "acme"))).filter((n) => n.startsWith("."))).toEqual([]);
    // the new project is discovered at once (Inicio, Files)
    const detail = await request((await local()) as number, "GET", `/api/project?path=${encodeURIComponent(r.json.path)}`);
    expect(detail.status).toBe(200);
    expect(detail.json.project.template).toBe("v1");
  });

  it("in the root itself, and 5 levels down (the deepest discovery looks)", async () => {
    await fs.mkdir(path.join(root, "a", "b", "c", "d"), { recursive: true });
    const port = await local();
    const c = client(port);
    expect((await c.create(proj({ parent: "" }))).status).toBe(201);
    const deep = await c.create(proj({ parent: "a/b/c/d" }));
    expect(deep.status).toBe(201);
    const list = await request(port, "GET", "/api/projects");
    expect(list.json.projects.map((p: { path: string }) => p.path)).toContain("a/b/c/d/2026-11-22_ia_entrevista-calle");
  });

  it("an existing folder (or file) of that name → 409 with the first free -N suggestion; never overwritten", async () => {
    const c = client(await local());
    expect((await c.create(proj())).status).toBe(201);
    const target = path.join(root, "clientes", "acme", "2026-11-22_ia_entrevista-calle");
    await fs.writeFile(path.join(target, "raw", "take.mov"), "bytes");
    const again = await c.create(proj());
    expect(again.status).toBe(409);
    expect(again.json).toEqual({ error: expect.any(String), code: "conflict", suggestion: "2026-11-22_ia_entrevista-calle-2", situation: "entrevista-calle-2" });
    expect(await fs.readFile(path.join(target, "raw", "take.mov"), "utf8")).toBe("bytes");
    await fs.mkdir(path.join(root, "clientes", "acme", "2026-11-22_ia_entrevista-calle-2"));
    expect((await c.create(proj())).json.suggestion).toBe("2026-11-22_ia_entrevista-calle-3");
    await fs.writeFile(path.join(root, "clientes", "acme", "2026-11-22_ia_otra"), "a file");
    expect((await c.create(proj({ situation: "otra" }))).status).toBe(409);
    expect(await fs.readFile(path.join(root, "clientes", "acme", "2026-11-22_ia_otra"), "utf8")).toBe("a file");
    // the suggestion is accepted as is
    expect((await c.create(proj({ situation: again.json.situation }))).status).toBe(409); // -2 now taken by the mkdir above
    expect((await c.create(proj({ situation: "entrevista-calle-3" }))).status).toBe(201);
  });

  it("concurrent creations of the same name: exactly one wins, the rest get 409", async () => {
    const c = client(await local());
    const rs = await Promise.all(Array.from({ length: 6 }, () => c.create(proj())));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(5);
    expect((await fs.readdir(path.join(root, "clientes", "acme"))).sort()).toEqual(["2026-11-22_ia_entrevista-calle"]);
  });

  it("bad parts: accents, ñ, uppercase, spaces, separators, '_', NUL, bad dates, bad pieces → 400", async () => {
    const c = client(await local());
    const bad = [
      proj({ topic: "IA" }),
      proj({ topic: "educación" }),
      proj({ situation: "niño" }),
      proj({ situation: "en la calle" }),
      proj({ situation: "a_b" }),
      proj({ situation: "a/../../x" }),
      proj({ situation: "../x" }),
      proj({ topic: "a\u0000" }),
      proj({ situation: "-x" }),
      proj({ situation: "x--y" }),
      proj({ situation: "" }),
      proj({ situation: "a".repeat(65) }),
      proj({ date: "2026-02-30" }),
      proj({ date: "22-11-2026" }),
      proj({ pieces: ["story"] }),
      proj({ pieces: ["reel", "reel"] }),
      proj({ pieces: ["reel-2"] }),
      proj({ pieces: Array.from({ length: 21 }, (_, i) => `reel-${i + 1}-x`) }),
      proj({ extra: true }),
    ];
    for (const b of bad) {
      const r = await c.create(b);
      expect(r.status, JSON.stringify(b)).toBe(400);
      expect(r.json.code).toBe("bad_name");
    }
    expect(await fs.readdir(path.join(root, "clientes", "acme"))).toEqual([]);
  });

  it("attacks on parent: traversal, absolute, encoded, NUL, backslash, symlinked parent, inside a project or repo → refused", async () => {
    await fs.symlink(path.join(tmp, "fuera"), path.join(root, "escape"));
    await fs.symlink(path.join(root, "clientes"), path.join(root, "alias"));
    await fs.mkdir(path.join(root, "a", "b", "c", "d", "e"), { recursive: true });
    const c = client(await local());
    const bad: [string, number][] = [
      ["..", 400],
      ["../fuera", 400],
      ["clientes/../..", 400],
      ["/etc", 400],
      ["~", 400],
      ["%2e%2e", 400],
      ["clientes\\acme", 400],
      ["clientes\u0000", 400],
      ["clientes//acme", 400],
      [".oculta", 400],
      ["escape", 403],
      ["alias/acme", 403],
      ["clientes/2026-11-01_demo_taller", 400],
      ["clientes/2026-11-01_demo_taller/raw", 400],
      ["codigo", 400],
      ["a/b/c/d/e", 400],
      ["nada", 404],
    ];
    for (const [parent, status] of bad) expect((await c.create(proj({ parent }))).status, parent).toBe(status);
    expect(await fs.readdir(path.join(tmp, "fuera"))).toEqual([]);
    expect(await fs.readdir(tmp)).toEqual(["fuera", "root"]);
  });
});

describe("principals and CSRF (share mode)", () => {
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

  it("owner creates over the network; reviewer and nobody get 403/401 and nothing is written", async () => {
    const s = await share();
    const owner = client(s.port, { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=${s.share!.ownerKey}` });
    const reviewer = client(s.port, { Host: TS_NAME, Cookie: `${shareCookieName(s.share!)}=${s.share!.key}` });
    const nobody = client(s.port, { Host: TS_NAME });
    expect((await reviewer.folders("")).status).toBe(403);
    expect((await reviewer.mkdir({ parent: "", name: "x" })).status).toBe(403);
    expect((await reviewer.create(proj())).status).toBe(403);
    expect((await nobody.create(proj())).status).toBe(401);
    expect(await fs.readdir(path.join(root, "clientes", "acme"))).toEqual([]);
    expect((await owner.folders("clientes")).status).toBe(200);
    expect((await owner.mkdir({ parent: "clientes", name: "nueva" })).status).toBe(201);
    expect((await owner.create(proj({ parent: "clientes/nueva" }))).status).toBe(201);
  });

  it("a foreign Origin or Host never reaches the routes", async () => {
    const port = await local();
    const evil = client(port, { Origin: "http://evil.example" });
    expect((await evil.mkdir({ parent: "", name: "x" })).status).toBe(403);
    expect((await evil.create(proj())).status).toBe(403);
    const rebinding = client(port, { Host: "evil.example" });
    expect((await rebinding.create(proj())).status).toBe(403);
    expect((await fs.readdir(root)).sort()).toEqual([".oculta", "clientes", "codigo", "node_modules", "notas.md"]);
  });
});
