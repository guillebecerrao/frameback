/**
 * BL-092 — app icons: the neutral product icon from dist/web, a personal icon from `$FRAMEBACK_HOME/icon/` when present,
 * public (no key, no failed attempt) in share mode, and nothing else under FRAMEBACK_HOME ever served (devices.json).
 * Generic, made-up content only (this repository is public). Every home is a temp folder.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { Registry } from "./registry.js";
import { FailureLimiter, newShareKeys } from "./share.js";
import { ICON_ROUTES, MAX_ICON_BYTES } from "./icons.js";

const PNG = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag)]);
const SVG = (tag: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><title>${tag}</title></svg>`;
const SECRET = "device-secret-token-hash-0123456789abcdef";
const TS_NAME = "review-mac.example.ts.net";

let tmp: string;
let webDir: string;
const closers: (() => void)[] = [];

interface Raw {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}
function raw(port: number, p: string, headers: Record<string, string> = {}, method = "GET"): Promise<Raw> {
  return new Promise((resolve, reject) => {
    // a raw path: no client-side normalization of `..` or %2e
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function listen(opts: Parameters<typeof createApp>[0]): Promise<number> {
  const server = createApp(opts).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  closers.push(() => server.close());
  return (server.address() as AddressInfo).port;
}

/** A FRAMEBACK_HOME with a devices.json holding a recognizable secret, and optionally an icon/ folder. */
async function home(icons?: Record<string, Buffer | string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmp, "home-"));
  await fs.writeFile(path.join(dir, "devices.json"), JSON.stringify({ devices: [{ id: "d1", tokenHash: SECRET }] }), { mode: 0o600 });
  if (icons) {
    await fs.mkdir(path.join(dir, "icon"));
    for (const [name, body] of Object.entries(icons)) await fs.writeFile(path.join(dir, "icon", name), body);
  }
  return dir;
}

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-icons-"));
  webDir = path.join(tmp, "web");
  await fs.mkdir(webDir);
  await fs.writeFile(path.join(webDir, "index.html"), "<!doctype html><title>Frameback</title>");
  for (const route of Object.values(ICON_ROUTES)) {
    const body = route.kind === "png" ? PNG(`product:${route.product}`) : route.kind === "svg" ? SVG(`product:${route.product}`) : JSON.stringify({ name: "Frameback" });
    await fs.writeFile(path.join(webDir, route.product), body);
  }
});
afterAll(async () => {
  for (const c of closers) c();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("product icon (no personal icon)", () => {
  it("serves every icon role and the manifest from the built UI, with the right type", async () => {
    const port = await listen({ registry: new Registry(), webDir, iconHome: await home() });
    for (const [url, route] of Object.entries(ICON_ROUTES)) {
      const res = await raw(port, url);
      expect(res.status, url).toBe(200);
      expect(res.headers["x-frameback-icon"], url).toBe("product");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      if (route.kind === "png") expect(res.headers["content-type"]).toBe("image/png");
      if (route.kind === "svg") {
        expect(res.headers["content-type"]).toMatch(/^image\/svg\+xml/);
        expect(res.headers["content-security-policy"]).toContain("sandbox");
      }
      if (route.kind === "manifest") expect(res.headers["content-type"]).toMatch(/^application\/manifest\+json/);
      expect(res.body.toString()).not.toContain(SECRET);
    }
    expect((await raw(port, "/apple-touch-icon.png")).body.toString()).toContain("product:apple-touch-icon.png");
  });

  it("HEAD works and POST is not an icon route", async () => {
    const port = await listen({ registry: new Registry(), webDir, iconHome: await home() });
    const head = await raw(port, "/icon-192.png", {}, "HEAD");
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
    expect((await raw(port, "/icon-192.png", {}, "POST")).headers["x-frameback-icon"]).toBeUndefined();
  });
});

describe("personal icon from $FRAMEBACK_HOME/icon/", () => {
  it("replaces each role it provides; the others keep the product file", async () => {
    const h = await home({ "icon.svg": SVG("mine:icon.svg"), "icon-180.png": PNG("mine:180"), "icon-512.png": PNG("mine:512") });
    const port = await listen({ registry: new Registry(), webDir, iconHome: h });
    const touch = await raw(port, "/apple-touch-icon.png");
    expect(touch.headers["x-frameback-icon"]).toBe("personal");
    expect(touch.body.toString()).toContain("mine:180");
    expect((await raw(port, "/icon-512.png")).body.toString()).toContain("mine:512");
    // no favicon.svg: icon.svg stands in for it
    expect((await raw(port, "/favicon.svg")).body.toString()).toContain("mine:icon.svg");
    expect((await raw(port, "/icon.svg")).body.toString()).toContain("mine:icon.svg");
    const p192 = await raw(port, "/icon-192.png");
    expect(p192.headers["x-frameback-icon"]).toBe("product");
    expect(p192.body.toString()).toContain("product:icon-192.png");
    // the manifest is always the product's (its icon URLs are the same; their bytes are swapped)
    expect((await raw(port, "/manifest.webmanifest")).headers["x-frameback-icon"]).toBe("product");
  });

  it("a dedicated favicon.svg wins over icon.svg for the tab; picks up changes without a restart", async () => {
    const h = await home({ "icon.svg": SVG("mine:icon.svg") });
    const port = await listen({ registry: new Registry(), webDir, iconHome: h });
    expect((await raw(port, "/favicon.svg")).body.toString()).toContain("mine:icon.svg");
    await fs.writeFile(path.join(h, "icon", "favicon.svg"), SVG("mine:favicon"));
    expect((await raw(port, "/favicon.svg")).body.toString()).toContain("mine:favicon");
    await fs.rm(path.join(h, "icon"), { recursive: true });
    expect((await raw(port, "/favicon.svg")).body.toString()).toContain("product:favicon.svg");
  });

  it("works without a built UI (personal icons only; the rest falls through)", async () => {
    const port = await listen({ registry: new Registry(), iconHome: await home({ "icon-192.png": PNG("mine:192") }) });
    expect((await raw(port, "/icon-192.png")).body.toString()).toContain("mine:192");
    expect((await raw(port, "/icon-512.png")).headers["x-frameback-icon"]).toBeUndefined();
  });

  it("a script inside a personal SVG cannot run in Frameback's origin (sandboxing CSP)", async () => {
    const port = await listen({ registry: new Registry(), webDir, iconHome: await home({ "icon.svg": `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>` }) });
    const res = await raw(port, "/icon.svg");
    expect(res.headers["x-frameback-icon"]).toBe("personal");
    expect(res.headers["content-security-policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
  });
});

describe("attacks: nothing else under FRAMEBACK_HOME is ever served", () => {
  const leaks = (r: Raw) => r.body.toString().includes(SECRET);

  it("a symlink in icon/ pointing at ../devices.json falls back to the product icon", async () => {
    const h = await home({});
    await fs.symlink(path.join(h, "devices.json"), path.join(h, "icon", "icon-192.png"));
    await fs.symlink("../devices.json", path.join(h, "icon", "icon.svg"));
    const port = await listen({ registry: new Registry(), webDir, iconHome: h });
    for (const url of ["/icon-192.png", "/icon.svg", "/favicon.svg"]) {
      const res = await raw(port, url);
      expect(res.headers["x-frameback-icon"], url).toBe("product");
      expect(leaks(res), url).toBe(false);
    }
  });

  it("devices.json copied or hard-linked under an icon name is refused (bytes are not a PNG/SVG)", async () => {
    const h = await home({});
    await fs.link(path.join(h, "devices.json"), path.join(h, "icon", "icon-512.png"));
    await fs.copyFile(path.join(h, "devices.json"), path.join(h, "icon", "favicon.svg"));
    const port = await listen({ registry: new Registry(), webDir, iconHome: h });
    for (const url of ["/icon-512.png", "/favicon.svg"]) {
      const res = await raw(port, url);
      expect(res.headers["x-frameback-icon"], url).toBe("product");
      expect(leaks(res), url).toBe(false);
    }
  });

  it("icon/ itself a symlink to FRAMEBACK_HOME still only serves fixed icon names, never devices.json", async () => {
    const h = await home();
    await fs.symlink(h, path.join(h, "icon"));
    const port = await listen({ registry: new Registry(), webDir, iconHome: h });
    for (const url of Object.keys(ICON_ROUTES)) expect(leaks(await raw(port, url)), url).toBe(false);
  });

  it("traversal-shaped URLs never reach FRAMEBACK_HOME", async () => {
    const h = await home({ "icon-192.png": PNG("mine:192") });
    for (const opts of [{ webDir }, {}]) {
      const port = await listen({ registry: new Registry(), ...opts, iconHome: h });
      for (const url of [
        "/devices.json",
        "/icon/devices.json",
        "/icon/../devices.json",
        "/icon-192.png/../devices.json",
        "/icon-192.png/..%2fdevices.json",
        "/%2e%2e/devices.json",
        "/..%2f..%2fdevices.json",
        "/icon%2f..%2fdevices.json",
        "/favicon.svg%00/../devices.json",
        "/icon/icon-192.png",
        "/FAVICON.SVG",
        "/favicon.svg/",
      ]) {
        const res = await raw(port, url);
        expect(leaks(res), url).toBe(false);
        expect(res.headers["x-frameback-icon"], url).toBeUndefined();
      }
    }
  });

  it("directories, empty files and oversized files under an icon name are ignored", async () => {
    const h = await home({ "icon-180.png": Buffer.alloc(0), "icon-512.png": Buffer.concat([PNG("big"), Buffer.alloc(MAX_ICON_BYTES)]) });
    await fs.mkdir(path.join(h, "icon", "icon-192.png"));
    const port = await listen({ registry: new Registry(), webDir, iconHome: h });
    for (const url of ["/apple-touch-icon.png", "/icon-512.png", "/icon-192.png"]) expect((await raw(port, url)).headers["x-frameback-icon"], url).toBe("product");
  });
});

describe("share mode: icons are public, everything else keeps its gate", () => {
  const share = () => ({ ...newShareKeys(), hosts: [TS_NAME], listen: new Set(["127.0.0.1"]), expiresAt: Date.now() + 60_000, mode: "lan" as const });

  it("a remote peer without any key gets the icons and the manifest, but not the UI, the API or devices.json", async () => {
    const h = await home({ "icon-180.png": PNG("mine:180") });
    const port = await listen({ registry: new Registry(), webDir, iconHome: h, share: share() });
    const touch = await raw(port, "/apple-touch-icon.png", { Host: TS_NAME });
    expect(touch.status).toBe(200);
    expect(touch.body.toString()).toContain("mine:180");
    expect((await raw(port, "/manifest.webmanifest", { Host: TS_NAME })).status).toBe(200);
    expect((await raw(port, "/favicon.svg", { Host: TS_NAME })).status).toBe(200);
    expect((await raw(port, "/", { Host: TS_NAME })).status).toBe(401);
    expect((await raw(port, "/api/reviews", { Host: TS_NAME })).status).toBe(401);
    const dj = await raw(port, "/devices.json", { Host: TS_NAME });
    expect(dj.status).toBe(401);
    expect(leaks(dj)).toBe(false);
  });

  it("icon requests never count as failed key attempts", async () => {
    const limiter = new FailureLimiter(2, 60_000);
    const port = await listen({ registry: new Registry(), webDir, iconHome: await home(), share: share(), limiter });
    for (let i = 0; i < 10; i++) expect((await raw(port, "/icon-192.png", { Host: TS_NAME })).status).toBe(200);
    expect((await raw(port, "/api/reviews", { Host: TS_NAME })).status).toBe(401);
  });

  it("a foreign Host is still refused (DNS rebinding guard runs first)", async () => {
    const port = await listen({ registry: new Registry(), webDir, iconHome: await home(), share: share() });
    expect((await raw(port, "/icon-192.png", { Host: "evil.example" })).status).toBe(403);
  });

  function leaks(r: Raw): boolean {
    return r.body.toString().includes(SECRET);
  }
});
