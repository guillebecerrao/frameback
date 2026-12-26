/**
 * BL-045 / EP-006 N3 — principals in share mode (local, owner, reviewer) and attacks on them.
 * Generic, made-up names only (this repository is public).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { startServer, type RunningServer } from "./index.js";
import { Registry } from "./registry.js";
import { FailureLimiter, ownerCookieName, shareCookieName, keyMatches, newShareKey, newShareKeys, ownerLandingPage, redirectPathWithoutKey, shareWarning, type ShareNetwork } from "./share.js";
import { formatOwnerShare, formatShare } from "../cli/open.js";
import { fileURLToPath } from "node:url";
import { cpSync } from "node:fs";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../core/__fixtures__/projects/root");
const TEMPLATE = "clientes/2026-11-20_ia_entrevista-calle";

const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }, { host: "100.100.1.2", kind: "tailscale" }], accepted: [TS_NAME], listen: [] };

let tmp: string;
let video: string;
const servers: RunningServer[] = [];

interface Raw {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function raw(port: number, p: string, headers: Record<string, string>, opts: { method?: string; body?: string } = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method: opts.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function start(extra: Parameters<typeof startServer>[0] = {}): Promise<RunningServer> {
  const s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET, ...extra });
  servers.push(s);
  return s;
}

/** A remote peer (loopback socket through a local proxy, foreign Host) with the given cookie header. */
function as(s: RunningServer, cookie: string | undefined) {
  return (p: string, o: { method?: string; json?: unknown; headers?: Record<string, string> } = {}) =>
    raw(
      s.port,
      p,
      { Host: TS_NAME, ...(cookie ? { Cookie: cookie } : {}), ...(o.json !== undefined ? { "Content-Type": "application/json" } : {}), ...o.headers },
      { method: o.method, body: o.json !== undefined ? JSON.stringify(o.json) : undefined },
    );
}
const ownerCookie = (s: RunningServer) => `${ownerCookieName(s.share!)}=${s.share!.ownerKey}`;
const reviewerCookie = (s: RunningServer) => `${shareCookieName(s.share!)}=${s.share!.key}`;
const local = (s: RunningServer) => ({ Host: `127.0.0.1:${s.port}` });

/** Every project route of the EP-006 contract (src/core/api.ts), as [method, path]. */
const PROJECT_ROUTES: [string, string][] = [
  ["GET", "/api/projects"],
  ["GET", "/api/projects?q=x"],
  ["GET", "/api/project?path=a"],
  ["POST", "/api/project/open-review"],
  ["GET", "/api/project/files?path=a&dir=raw"],
  ["GET", "/media/project/file?path=a&file=raw%2Fx.mp4"],
  ["POST", "/api/project/uploads"],
  ["GET", "/api/uploads/u1"],
  ["PUT", "/api/uploads/u1"],
  ["DELETE", "/api/uploads/u1"],
  ["POST", "/api/project/final"],
  ["POST", "/api/project/final/reopen"],
  ["POST", "/api/project/final/keep"],
  ["GET", "/api/project/cleanup?path=a&piece=reel"],
  ["GET", "/api/project/archive?path=a"],
  ["GET", "/api/project/archive/release?path=a"],
  ["GET", "/api/project/archive/copies?path=a"],
  ["GET", "/api/archive/disks?path=a"],
  ["GET", "/api/archive/folders?path=a&disk=home&folder="],
  ["POST", "/api/project/adopt/plan"],
];

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-principals-"));
  video = path.join(tmp, "clip.mp4");
  await fs.writeFile(video, Buffer.alloc(5000, 3));
});
afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
  await fs.rm(tmp, { recursive: true, force: true });
});

// ------------------------------------------------------------------ AC1: two keys --

describe("AC1 · two distinct keys; the owner key never leaves the terminal", () => {
  let s: RunningServer;
  let rid: string;
  beforeAll(async () => {
    s = await start();
    rid = (await s.registry.register(video, {})).entry.rid;
  });

  it("a reviewer key and an owner key, distinct, both 192 bits", () => {
    expect(s.share!.ownerKey).not.toBe(s.share!.key);
    for (const k of [s.share!.key, s.share!.ownerKey]) expect(Buffer.from(k, "base64url").length).toBe(24);
    for (let i = 0; i < 200; i++) {
      const pair = newShareKeys();
      expect(pair.ownerKey).not.toBe(pair.key);
    }
  });

  it("/api/share (trusted local only) carries the reviewer key and never the owner key", async () => {
    const res = await raw(s.port, `/api/share?rid=${rid}`, local(s));
    expect(res.status).toBe(200);
    expect(res.body).toContain(s.share!.key);
    expect(res.body).not.toContain(s.share!.ownerKey);
  });

  it("review links never carry the owner key; owner links do", () => {
    for (const l of s.share!.links(rid)) {
      expect(l.url).toContain(`key=${s.share!.key}`);
      expect(l.url).not.toContain(s.share!.ownerKey);
    }
    for (const l of s.share!.ownerLinks(rid)) expect(l.url).toContain(`key=${s.share!.ownerKey}`);
    const review = formatShare(s.share!.links(rid)).join("\n");
    expect(review).not.toContain(s.share!.ownerKey);
    expect(review).toMatch(/REVIEWER link/);
    expect(review).toMatch(/Optional/);
    expect(review).toMatch(/SOMEONE ELSE/);
    const owner = formatOwnerShare(s.share!.ownerLinks(rid)).join("\n");
    expect(owner).toMatch(/^YOUR link/m);
    expect(owner).toMatch(/your own devices/);
    expect(owner).not.toMatch(/REVIEWER/);
    expect(owner).toContain(s.share!.ownerKey);
  });

  it("no response a remote peer or the local client can get contains the owner key", async () => {
    const reviewer = as(s, reviewerCookie(s));
    const owner = as(s, ownerCookie(s));
    const bodies = [
      (await raw(s.port, "/api/health", local(s))).body,
      (await raw(s.port, "/api/reviews", local(s))).body,
      (await reviewer("/api/reviews")).body,
      (await reviewer(`/api/reviews/${rid}`)).body,
      (await owner("/api/reviews")).body,
      (await owner(`/api/reviews/${rid}`)).body,
      (await owner("/api/share")).body,
      (await as(s, undefined)("/")).body,
    ];
    const landing = await raw(s.port, `/?r=${rid}&key=${s.share!.ownerKey}`, { Host: TS_NAME });
    expect(landing.status).toBe(200);
    bodies.push(landing.body, String(landing.headers.location ?? ""));
    for (const b of bodies) expect(b).not.toContain(s.share!.ownerKey);
  });

  it("the owner key is never written into the review folder", async () => {
    await raw(s.port, `/?key=${s.share!.ownerKey}`, { Host: TS_NAME });
    await as(s, ownerCookie(s))(`/api/reviews/${rid}/comments`, { method: "POST", json: { comment: { anchor: { time: { start: 0 } }, category: "cut", body: "owner note" } } });
    const dir = path.join(tmp, "review", rid);
    for (const f of await fs.readdir(dir, { recursive: true })) {
      const file = path.join(dir, String(f));
      if ((await fs.stat(file)).isFile()) expect(await fs.readFile(file, "utf8")).not.toContain(s.share!.ownerKey);
    }
  });
});

// --------------------------------------------------------------- AC2: reviewer --

describe("AC2 · reviewer key: every project route is 403", () => {
  let s: RunningServer;
  let rid: string;
  beforeAll(async () => {
    s = await start();
    rid = (await s.registry.register(video, {})).entry.rid;
  });

  for (const [method, p] of [...PROJECT_ROUTES, ["POST", "/api/project/adopt/apply"], ["POST", "/api/project/adopt/undo"]] as [string, string][]) {
    it(`${method} ${p} → 403`, async () => {
      const res = await as(s, reviewerCookie(s))(p, { method, json: method === "GET" || method === "DELETE" ? undefined : { path: "a" } });
      expect(res.status).toBe(403);
    });
  }

  it("case and slash variants of admin/project routes do not slip through as a UI GET", async () => {
    const reviewer = as(s, reviewerCookie(s));
    for (const p of ["/API/PROJECTS", "/Api/Projects", "/api/PROJECTS", "/API/HEALTH", "/API/SHARE", "/MEDIA/project/file", "/api/projects/", "/api/health/"]) {
      expect((await reviewer(p)).status, p).toBe(403);
    }
  });

  it("the review allowlist is unchanged for the reviewer", async () => {
    const reviewer = as(s, reviewerCookie(s));
    expect((await reviewer(`/api/reviews/${rid}`)).status).toBe(200);
    expect((await reviewer(`/media/${rid}/video`, { headers: { Range: "bytes=0-9" } })).status).toBe(206);
    expect((await reviewer(`/api/reviews/${rid}/submit`, { method: "POST" })).status).toBe(200);
    expect((await reviewer(`/api/reviews/${rid}/reopen`, { method: "POST" })).status).toBe(200);
    expect((await reviewer("/api/reviews", { method: "POST", json: { video } })).status).toBe(403);
    expect((await reviewer(`/api/reviews/${rid}/video-info`, { method: "POST", json: { duration: 1 } })).status).toBe(403);
    expect((await reviewer("/api/share")).status).toBe(403);
    expect((await reviewer("/api/health")).status).toBe(403);
  });

  it("the timeline a reviewer gets does not say which live version it renders, nor its options (H4)", async () => {
    const other = path.join(tmp, "h4.mp4");
    await fs.copyFile(video, other);
    await fs.writeFile(path.join(tmp, "h4.timeline.json"), JSON.stringify({ schemaVersion: 1, video: "h4.mp4", duration: 2, tracks: [], renderOf: "secret_v01.round", options: { "secret-option": true } }));
    const id = (await s.registry.register(other, {})).entry.rid;
    // the reviewer link of that review, as the local client asks for it
    const link = JSON.stringify(JSON.parse((await raw(s.port, `/api/share?rid=${id}`, local(s))).body));
    const key = /[?&]key=([^"&]+)/.exec(link)![1]!;
    const login = await raw(s.port, `/?r=${id}&key=${key}`, { Host: TS_NAME });
    const reviewer = as(s, String(login.headers["set-cookie"]).split(";")[0]!);
    const owner = as(s, ownerCookie(s));
    for (const url of [`/api/reviews/${id}`, `/api/reviews/${id}/timeline`]) {
      const theirs = await reviewer(url);
      expect(theirs.status, url).toBe(200);
      expect(theirs.body, url).not.toMatch(/renderOf|secret/);
      expect((await owner(url)).body, url).toMatch(/secret_v01\.round[\s\S]*secret-option|secret-option[\s\S]*secret_v01\.round/);
    }
  });

  it("the reviewer link still answers 302 + Lax cookie (live links keep working)", async () => {
    const res = await raw(s.port, `/?r=${rid}&key=${s.share!.key}`, { Host: TS_NAME });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/?r=${rid}`);
    expect(String(res.headers["set-cookie"])).toMatch(new RegExp(`^${shareCookieName(s.share!)}=.*HttpOnly; SameSite=Lax`));
  });
});

// ------------------------------------------------------------------ AC3: owner --

describe("AC3 · owner key: owner actions pass, local-only actions are 403", () => {
  let s: RunningServer;
  let rid: string;
  let owner: ReturnType<typeof as>;
  beforeAll(async () => {
    s = await start();
    rid = (await s.registry.register(video, {})).entry.rid;
    owner = as(s, ownerCookie(s));
  });

  it("reviews like the reviewer: bundle, video, comment, submit, reopen", async () => {
    expect((await owner(`/api/reviews/${rid}`)).status).toBe(200);
    expect((await owner(`/media/${rid}/video`, { headers: { Range: "bytes=0-9" } })).status).toBe(206);
    const created = await owner(`/api/reviews/${rid}/comments`, { method: "POST", json: { comment: { anchor: { time: { start: 0 } }, category: "cut", body: "x" } } });
    expect(created.status).toBe(201);
    expect((await owner(`/api/reviews/${rid}/submit`, { method: "POST" })).status).toBe(200);
    expect((await owner(`/api/reviews/${rid}/reopen`, { method: "POST" })).status).toBe(200);
    expect((await owner("/")).status).toBe(200); // the UI
  });

  for (const [method, p] of PROJECT_ROUTES) {
    it(`${method} ${p} passes the capability check (not 401/403)`, async () => {
      const res = await owner(p, { method, json: method === "GET" || method === "DELETE" ? undefined : { path: "a" } });
      // the routes themselves land in N2/N6/N7/N9/N10: until then they answer 404 from the API fallback
      expect([401, 403]).not.toContain(res.status);
    });
  }

  it("adopt/apply, adopt/undo, video-info, /api/share, health, register → 403", async () => {
    expect((await owner("/api/project/adopt/apply", { method: "POST", json: { path: "a", planHash: "x" } })).status).toBe(403);
    expect((await owner("/api/project/adopt/undo", { method: "POST", json: { path: "a" } })).status).toBe(403);
    expect((await owner(`/api/reviews/${rid}/video-info`, { method: "POST", json: { duration: 3 } })).status).toBe(403);
    expect((await owner("/api/share")).status).toBe(403);
    expect((await owner(`/api/share?rid=${rid}`)).status).toBe(403);
    expect((await owner("/api/health")).status).toBe(403);
    expect((await owner("/api/reviews", { method: "POST", json: { video } })).status).toBe(403);
  });

  it("unknown routes and case variants are denied (default deny)", async () => {
    for (const [m, p] of [["GET", "/api/anything-new"], ["POST", "/api/project/delete"], ["DELETE", "/api/project"], ["POST", "/api/exec"], ["GET", "/API/PROJECT/ADOPT/APPLY"], ["POST", "/api/project/adopt/APPLY"], ["GET", "/API/HEALTH"]]) {
      expect((await owner(p, { method: m, json: m === "POST" ? {} : undefined })).status, `${m} ${p}`).toBe(403);
    }
  });

  it("owner is still remote: no absolute paths, no-store", async () => {
    const list = await owner("/api/reviews");
    expect(list.headers["cache-control"]).toBe("no-store");
    expect(list.body).not.toContain(tmp);
    expect(JSON.parse(list.body)[0]).not.toHaveProperty("reviewDir");
  });

  it("an owner behind a local proxy (loopback socket + forwarding headers) is the owner, never the local client", async () => {
    const res = await raw(s.port, "/api/health", { ...local(s), "X-Forwarded-For": "203.0.113.7", Cookie: ownerCookie(s) });
    expect(res.status).toBe(403);
  });

  it("without the owner key in the config there is no owner principal", async () => {
    const app = createApp({ registry: new Registry(), share: { key: newShareKey(), hosts: [TS_NAME], listen: new Set(["127.0.0.1"]), expiresAt: Date.now() + 60_000, mode: "lan" } });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      const port = (server.address() as AddressInfo).port;
      expect((await raw(port, "/api/reviews", { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=` })).status).toBe(401);
      expect((await raw(port, "/api/reviews", { Host: TS_NAME, Cookie: `${ownerCookieName(s.share!)}=undefined` })).status).toBe(401);
      expect((await raw(port, "/?key=", { Host: TS_NAME })).status).toBe(401);
    } finally {
      server.close();
    }
  });
});

// ------------------------------------------------------- AC4: cookie + rate limit --

describe("AC4 · owner cookie HttpOnly + SameSite=Strict; key attacks", () => {
  it("owner link: 200 landing with a Strict HttpOnly cookie as long as the key, key removed from the next URL", async () => {
    const s = await start();
    const res = await raw(s.port, `/p/a%20b/files?x=1&key=${s.share!.ownerKey}`, { Host: TS_NAME, "Sec-Fetch-Site": "cross-site" });
    expect(res.status).toBe(200);
    const cookie = String(res.headers["set-cookie"]);
    expect(cookie.startsWith(`${ownerCookieName(s.share!)}=${s.share!.ownerKey};`)).toBe(true);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).not.toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\//);
    const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)?.[1]);
    expect(maxAge).toBeGreaterThan(12 * 3600 - 10);
    expect(maxAge).toBeLessThanOrEqual(12 * 3600);
    expect(res.body).toContain('http-equiv="refresh" content="0;url=/p/a%20b/files?x=1"');
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["content-security-policy"]).toMatch(/default-src 'none'/);
    // the follow-up navigation, started by the page (same-site), carries the Strict cookie
    expect((await as(s, cookie.split(";")[0])("/p/a%20b/files?x=1")).status).toBe(200);
  });

  it("an owner link upgrades a browser that already holds a reviewer cookie", async () => {
    const s = await start();
    const res = await raw(s.port, `/?key=${s.share!.ownerKey}`, { Host: TS_NAME, Cookie: reviewerCookie(s) });
    expect(res.status).toBe(200);
    expect(String(res.headers["set-cookie"])).toMatch(new RegExp(`^${ownerCookieName(s.share!)}=`));
    // both cookies: the owner wins
    expect((await as(s, `${reviewerCookie(s)}; ${ownerCookie(s)}`)("/api/projects")).status).toBe(200);
  });

  it("keys are not interchangeable between cookies", async () => {
    const s = await start();
    expect((await as(s, `${shareCookieName(s.share!)}=${s.share!.ownerKey}`)("/api/reviews")).status).toBe(401);
    expect((await as(s, `${ownerCookieName(s.share!)}=${s.share!.key}`)("/api/reviews")).status).toBe(401);
    expect((await as(s, `${ownerCookieName(s.share!)}=${s.share!.key}`)("/api/projects")).status).toBe(401);
  });

  it("a reviewer forging an owner cookie stays a reviewer, the attempt counts and the bad cookie is cleared", async () => {
    const limiter = new FailureLimiter(3, 60_000);
    const s = await start();
    // a separate app with a small limiter, same config
    const app = createApp({ registry: s.registry, share: { key: s.share!.key, ownerKey: s.share!.ownerKey, cookieId: s.share!.cookieId, hosts: [TS_NAME], listen: new Set(["127.0.0.1"]), expiresAt: s.share!.expiresAt, mode: "tailscale" }, limiter });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      const port = (server.address() as AddressInfo).port;
      const forged = `${reviewerCookie(s)}; ${ownerCookieName(s.share!)}=${"A".repeat(32)}`;
      const first = await raw(port, "/api/projects", { Host: TS_NAME, Cookie: forged });
      expect(first.status).toBe(403); // reviewer, not owner
      expect(String(first.headers["set-cookie"])).toMatch(new RegExp(`${ownerCookieName(s.share!)}=; .*Max-Age=0`));
      expect((await raw(port, "/api/reviews", { Host: TS_NAME, Cookie: forged })).status).toBe(200);
      expect((await raw(port, "/api/reviews", { Host: TS_NAME, Cookie: forged })).status).toBe(200);
      // third failure reached: the whole peer is limited, the valid reviewer and owner keys too
      expect((await raw(port, "/api/reviews", { Host: TS_NAME, Cookie: forged })).status).toBe(429);
      expect((await raw(port, "/api/reviews", { Host: TS_NAME, Cookie: ownerCookie(s) })).status).toBe(429);
      expect((await raw(port, `/?key=${s.share!.ownerKey}`, { Host: TS_NAME })).status).toBe(429);
    } finally {
      server.close();
    }
  });

  it("rate limit applies to the owner key: 20 wrong owner cookies → 429, even for the right owner key", async () => {
    const s = await start();
    for (let i = 0; i < 20; i++) expect((await as(s, `${ownerCookieName(s.share!)}=wrong${i}`)("/api/projects")).status).toBe(401);
    expect((await as(s, `${ownerCookieName(s.share!)}=wrong`)("/api/projects")).status).toBe(429);
    expect((await as(s, ownerCookie(s))("/api/projects")).status).toBe(429);
    expect((await raw(s.port, `/?key=${s.share!.ownerKey}`, { Host: TS_NAME })).status).toBe(429);
    expect((await raw(s.port, "/api/health", local(s))).status).toBe(200); // the trusted local client is never limited
  });

  it("a wrong owner cookie and no other credential counts once per request", async () => {
    const limiter = new FailureLimiter(2, 60_000);
    const cfg = { ...newShareKeys(), hosts: [TS_NAME], listen: new Set(["127.0.0.1"]), expiresAt: Date.now() + 60_000, mode: "lan" as const };
    const app = createApp({ registry: new Registry(), share: cfg, limiter });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      const port = (server.address() as AddressInfo).port;
      expect((await raw(port, "/api/reviews", { Host: TS_NAME, Cookie: `${ownerCookieName(cfg)}=bad` })).status).toBe(401);
      expect((await raw(port, "/api/reviews", { Host: TS_NAME, Cookie: `${ownerCookieName(cfg)}=bad` })).status).toBe(401);
      expect((await raw(port, "/api/reviews", { Host: TS_NAME, Cookie: `${ownerCookieName(cfg)}=bad` })).status).toBe(429);
    } finally {
      server.close();
    }
  });

  it("the owner key is only accepted on a GET link; never on writes, never as an array", async () => {
    const s = await start();
    expect((await raw(s.port, `/api/project/final?key=${s.share!.ownerKey}`, { Host: TS_NAME }, { method: "POST" })).status).toBe(401);
    expect((await raw(s.port, `/?key=${s.share!.ownerKey}&key=${s.share!.ownerKey}`, { Host: TS_NAME })).status).toBe(401);
    expect((await raw(s.port, `/?key=${s.share!.ownerKey.slice(0, -1)}`, { Host: TS_NAME })).status).toBe(401);
    expect((await raw(s.port, `/?key=${s.share!.ownerKey}x`, { Host: TS_NAME })).status).toBe(401);
  });

  it("CSRF: owner cookie with a foreign Origin is 403 on writes; foreign Host is 403", async () => {
    const s = await start();
    const rid = (await s.registry.register(video, {})).entry.rid;
    const owner = as(s, ownerCookie(s));
    expect((await owner(`/api/reviews/${rid}/submit`, { method: "POST", headers: { Origin: "http://evil.example.com" } })).status).toBe(403);
    expect((await owner("/api/project/final", { method: "POST", json: { path: "a", file: "b" }, headers: { Origin: "http://evil.example.com" } })).status).toBe(403);
    expect((await owner("/api/project/uploads", { method: "POST", json: {}, headers: { Origin: "null" } })).status).toBe(403);
    expect((await owner(`/api/reviews/${rid}/submit`, { method: "POST", headers: { Origin: `http://${TS_NAME}` } })).status).toBe(200);
    expect((await raw(s.port, "/api/projects", { Host: "evil.example.com", Cookie: ownerCookie(s) })).status).toBe(403);
  });
});

// ----------------------------------------------------------------- expiry --

describe("BL-084 · two servers on one host do not overwrite each other's cookies", () => {
  /** What a browser does: keep the `name=value` of every Set-Cookie (cookies ignore ports) and send them all back. */
  const jar = new Map<string, string>();
  const keep = (res: Raw) => {
    for (const c of ([] as string[]).concat((res.headers["set-cookie"] as string[] | string | undefined) ?? [])) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      if (/Max-Age=0/.test(c)) jar.delete(pair.slice(0, i));
      else jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
  };
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

  it("owner link of A, then owner link of B: both keep answering 200 with the shared jar", async () => {
    const a = await start();
    const b = await start();
    expect(ownerCookieName(a.share!)).not.toBe(ownerCookieName(b.share!));
    expect(shareCookieName(a.share!)).not.toBe(shareCookieName(b.share!));
    keep(await raw(a.port, `/?key=${a.share!.ownerKey}`, { Host: TS_NAME }));
    keep(await raw(b.port, `/?key=${b.share!.ownerKey}`, { Host: TS_NAME }));
    for (const s of [a, b, a, b]) {
      expect((await raw(s.port, "/api/projects", { Host: TS_NAME, Cookie: cookieHeader() })).status).toBe(200);
    }
    // the same for the reviewer link
    jar.clear();
    keep(await raw(a.port, `/?key=${a.share!.key}`, { Host: TS_NAME }));
    keep(await raw(b.port, `/?key=${b.share!.key}`, { Host: TS_NAME }));
    for (const s of [a, b, a, b]) {
      expect((await raw(s.port, "/api/reviews", { Host: TS_NAME, Cookie: cookieHeader() })).status).toBe(200);
    }
    jar.clear();
  });

  it("a cookie of another server is ignored: it is not cleared and does not count as a failed attempt", async () => {
    const a = await start();
    const b = await start();
    const foreign = `${ownerCookieName(b.share!)}=${b.share!.ownerKey}; ${shareCookieName(b.share!)}=${b.share!.key}`;
    const own = `${shareCookieName(a.share!)}=${a.share!.key}`;
    for (let i = 0; i < 25; i++) {
      // A's reviewer cookie plus B's cookies: B's are ignored, so no failed attempt is counted (limit 20) and none is cleared
      const res = await raw(a.port, "/api/reviews", { Host: TS_NAME, Cookie: `${foreign}; ${own}` });
      expect(res.status).toBe(200);
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
    // B's cookies alone give no access to A
    expect((await raw(a.port, "/api/reviews", { Host: TS_NAME, Cookie: foreign })).status).toBe(401);
    expect((await raw(a.port, "/api/projects", { Host: TS_NAME, Cookie: `${foreign}; ${ownerCookieName(a.share!)}=${a.share!.ownerKey}` })).status).toBe(200);
  });
});

describe("owner key expiry and reuse", () => {
  it("after the TTL the owner cookie and the owner link get 401; localhost keeps working", async () => {
    const s = await start({ shareTtlHours: 0.3 / 3600 });
    expect((await raw(s.port, `/?key=${s.share!.ownerKey}`, { Host: TS_NAME })).status).toBe(200);
    expect((await as(s, ownerCookie(s))("/api/projects")).status).toBe(200);
    await new Promise((r) => setTimeout(r, 400));
    const res = await as(s, ownerCookie(s))("/api/projects");
    expect(res.status).toBe(401);
    expect(res.body).toContain("expired");
    expect((await raw(s.port, `/?key=${s.share!.ownerKey}`, { Host: TS_NAME })).status).toBe(401);
    expect((await raw(s.port, "/api/health", local(s))).status).toBe(200);
  });

  it("a key from another (earlier) process is worthless on a new one", async () => {
    const a = await start();
    const b = await start();
    expect((await as(b, ownerCookie(a))("/api/projects")).status).toBe(401);
    expect((await raw(b.port, `/?key=${a.share!.ownerKey}`, { Host: TS_NAME })).status).toBe(401);
    expect((await as(b, reviewerCookie(a))("/api/reviews")).status).toBe(401);
  });
});

// ------------------------------------------------- with a real projects root (BL-044) --

describe("real project routes (BL-044) under the share principals", () => {
  let s: RunningServer;
  beforeAll(async () => {
    const root = path.join(tmp, "root");
    cpSync(FIXTURE, root, { recursive: true });
    s = await start({ root });
  });

  it("owner lists projects and reads a project; nothing absolute leaks", async () => {
    const owner = as(s, ownerCookie(s));
    const list = await owner("/api/projects");
    expect(list.status).toBe(200);
    const body = JSON.parse(list.body) as { root: { configured: boolean }; projects: { path: string }[] };
    expect(body.root.configured).toBe(true);
    expect(body.projects.map((p) => p.path)).toContain(TEMPLATE);
    expect(list.body).not.toContain(tmp);
    const detail = await owner(`/api/project?path=${encodeURIComponent(TEMPLATE)}`);
    expect(detail.status).toBe(200);
    expect(detail.body).not.toContain(tmp);
  });

  it("reviewer: 403 on /api/projects, /api/project and /api/project/open-review, with no project data", async () => {
    const reviewer = as(s, reviewerCookie(s));
    for (const [m, p] of [["GET", "/api/projects"], ["GET", `/api/project?path=${encodeURIComponent(TEMPLATE)}`], ["POST", "/api/project/open-review"]]) {
      const res = await reviewer(p, { method: m, json: m === "POST" ? { path: TEMPLATE, file: "x.mp4" } : undefined });
      expect(res.status, p).toBe(403);
      expect(res.body).not.toContain("entrevista");
    }
  });

  it("no key at all: 401; local client: 200", async () => {
    expect((await as(s, undefined)("/api/projects")).status).toBe(401);
    expect((await raw(s.port, "/api/projects", local(s))).status).toBe(200);
  });
});

// ---------------------------------------------------------------- helpers --

describe("helpers", () => {
  it("keyMatches: constant-time over sha256, rejects empty, missing, wrong length, non-strings", () => {
    const k = newShareKey();
    expect(keyMatches(k, k)).toBe(true);
    expect(keyMatches(k, `${k}x`)).toBe(false);
    expect(keyMatches(k, k.slice(1))).toBe(false);
    expect(keyMatches(k, "")).toBe(false);
    expect(keyMatches(k, undefined)).toBe(false);
    expect(keyMatches(k, [k])).toBe(false);
    expect(keyMatches(k, "x".repeat(5000))).toBe(false);
    expect(keyMatches(undefined, k)).toBe(false);
    expect(keyMatches("", "")).toBe(false);
  });

  it("redirectPathWithoutKey never yields a protocol-relative (open redirect) path", () => {
    expect(redirectPathWithoutKey("/?r=x&key=abc")).toBe("/?r=x");
    expect(redirectPathWithoutKey("/x/..//evil.example.com/?key=abc")).toBe("/evil.example.com/");
    expect(redirectPathWithoutKey("//evil.example.com/?key=abc").startsWith("//")).toBe(false);
    expect(redirectPathWithoutKey("/\\evil.example.com?key=abc").startsWith("//")).toBe(false);
  });

  it("the reviewer 302 is never protocol-relative either", async () => {
    const s = await start();
    const res = await raw(s.port, `/x/..//evil.example.com/?key=${s.share!.key}`, { Host: TS_NAME });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/evil.example.com/");
  });

  it("the owner landing page escapes its target", () => {
    const html = ownerLandingPage(`/"><script>alert(1)</script>`);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&#34;&#62;&#60;script&#62;");
  });

  it("the --share warning tells the reviewer link from the owner link", () => {
    const text = shareWarning(12).join("\n");
    expect(text).toMatch(/REVIEWER link/);
    expect(text).toMatch(/YOUR link/);
    expect(text).toMatch(/Do not send it to anyone/);
    expect(text).toMatch(/both links expire in 12 h/);
  });
});
