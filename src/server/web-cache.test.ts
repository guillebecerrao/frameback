/**
 * BL-161 — after an update the browser takes the new page: index.html is revalidated every time (no-cache), the hashed
 * files under /assets are immutable, and other static files (icons, manifest) are revalidated. Temp folders only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { Registry } from "./registry.js";

let tmp: string;
let port: number;
let server: http.Server;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-webcache-"));
  const webDir = path.join(tmp, "web");
  await fs.mkdir(path.join(webDir, "assets"), { recursive: true });
  await fs.writeFile(path.join(webDir, "index.html"), '<!doctype html><script type="module" crossorigin src="/assets/index-AbC123.js"></script>');
  await fs.writeFile(path.join(webDir, "assets", "index-AbC123.js"), "console.log(1)");
  await fs.writeFile(path.join(webDir, "manifest.webmanifest"), "{}");
  server = createApp({ registry: new Registry(), webDir }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const head = (p: string) => new Promise<http.IncomingMessage>((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port, path: p, method: "GET" }, (res) => { res.resume(); res.on("end", () => resolve(res)); });
  req.on("error", reject);
  req.end();
});

describe("cache headers of the web UI", () => {
  it("index.html (any page address) is revalidated every time", async () => {
    for (const p of ["/", "/projects/x/review/y", "/index.html"]) {
      const res = await head(p);
      expect(res.statusCode, p).toBe(200);
      expect(res.headers["cache-control"], p).toBe("no-cache");
    }
  });

  it("hashed files are immutable; other files are revalidated", async () => {
    expect((await head("/assets/index-AbC123.js")).headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect((await head("/manifest.webmanifest")).headers["cache-control"]).toBe("no-cache");
  });
});
