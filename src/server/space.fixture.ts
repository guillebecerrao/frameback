/** EP-009 tests: a made-up project (public repo), a folder in place of the Trash, and HTTP helpers. */
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createApp, type AppOptions } from "./app.js";
import { Registry } from "./registry.js";
import type { Trash } from "./trash.js";

export const PROJECT = "2026-11-20_demo_calle";

export class FolderTrash implements Trash {
  fail: Error | null = null;
  reason: string | null = null;
  constructor(readonly dir: string) {}
  async unavailable() {
    return this.reason;
  }
  async move(abs: string) {
    if (this.fail) throw this.fail;
    await fs.mkdir(this.dir, { recursive: true });
    await fs.rename(abs, path.join(this.dir, path.basename(abs)));
  }
  /** every file in the Trash, as `<item>/<path>` without the restore note */
  async files(): Promise<string[]> {
    return (await tree(this.dir)).filter((f) => !f.endsWith("frameback-restore.json")).map((f) => f.split("/").slice(1).join("/"));
  }
}

/** Every file and symlink under `dir`, sorted, relative. */
export async function tree(dir: string): Promise<string[]> {
  const out: string[] = [];
  const go = async (rel: string) => {
    for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await go(r);
      else out.push(r);
    }
  };
  await go("");
  return out.sort();
}

export interface Lab {
  tmp: string;
  root: string;
  proj: string;
  trash: FolderTrash;
  put(rel: string, data?: string | Buffer): Promise<string>;
  has(rel: string): Promise<boolean>;
  manifest(finals: Record<string, unknown>): Promise<void>;
  serve(opts?: Partial<AppOptions>): Promise<Api>;
  close(): Promise<void>;
}
export interface Answer { status: number; json: any } // eslint-disable-line @typescript-eslint/no-explicit-any
export interface Api {
  port: number;
  registry: Registry;
  get(url: string): Promise<Answer>;
  /** as the page does it, with `Origin`; `headers` replace it */
  post(url: string, body: unknown, headers?: Record<string, string>): Promise<Answer>;
}

export function call(port: number, method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: url, method, headers: { Host: `127.0.0.1:${port}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let json: unknown = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

export async function makeLab(): Promise<Lab> {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-space-")));
  const root = path.join(tmp, "root");
  const proj = path.join(root, PROJECT);
  const trash = new FolderTrash(path.join(tmp, "trash"));
  const closers: (() => Promise<void>)[] = [];
  const P = (rel: string) => path.join(proj, ...rel.split("/"));
  await fs.mkdir(proj, { recursive: true });
  const lab: Lab = {
    tmp, root, proj, trash,
    async put(rel, data = `data of ${rel}`) {
      await fs.mkdir(path.dirname(P(rel)), { recursive: true });
      await fs.writeFile(P(rel), data);
      return P(rel);
    },
    has: (rel) => fs.lstat(P(rel)).then(() => true, () => false),
    // in one step, like Frameback writes it: the walk the server does when it starts must never read it half written
    manifest: async (finals) => {
      await fs.writeFile(P(".proyecto.json.new"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo", finals }, null, 2));
      await fs.rename(P(".proyecto.json.new"), P("proyecto.json"));
    },
    async serve(opts = {}) {
      const registry = new Registry();
      const server = http.createServer(createApp({ registry, root, ...opts, space: { trash, ...opts.space } }));
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      closers.push(() => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }));
      const { port } = server.address() as AddressInfo;
      // the walk the server does when it starts is over: a test that changes the project next is not answered from it
      await call(port, "GET", "/api/projects");
      return { port, registry, get: (url) => call(port, "GET", url), post: (url, body, headers) => call(port, "POST", url, body, headers ?? { Origin: `http://127.0.0.1:${port}` }) };
    },
    async close() {
      await Promise.all(closers.map((c) => c()));
      await fs.rm(tmp, { recursive: true, force: true });
    },
  };
  return lab;
}
