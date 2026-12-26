/**
 * BL-065 / EP-005 R1 — paired devices: one-time pairing link, `frameback_device` cookie (owner), a global registry that
 * survives restarts and is shared by every server, revocation on the next request, > 20 devices → 409.
 * Generic, made-up names only (this repository is public). Every store lives in a temp FRAMEBACK_HOME.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startServer, type RunningServer } from "./index.js";
import { DEVICE_COOKIE, DeviceLimitError, DeviceStore, MAX_DEVICES, PAIRING_TTL_MS, cleanDeviceName, deviceNameFrom, framebackHome, parseDeviceTtlDays } from "./devices.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";
import { devicesNotice, formatDevices, pairCommand } from "../cli/devices.js";

const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }, { host: "100.100.1.2", kind: "tailscale" }], accepted: [TS_NAME, "100.100.1.2"], listen: [] };
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";

let tmp: string;
let video: string;
const servers: RunningServer[] = [];

interface Raw {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function raw(port: number, p: string, headers: Record<string, string>, method = "GET"): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** A remote peer (loopback socket through a local proxy, foreign Host), as in principals.test.ts. */
const remote = (s: RunningServer, p: string, cookie?: string, method = "GET") =>
  raw(s.port, p, { Host: TS_NAME, "User-Agent": IPHONE, ...(cookie ? { Cookie: cookie } : {}) }, method);

async function start(home: string, extra: Parameters<typeof startServer>[0] = {}): Promise<RunningServer> {
  const s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET, devicesHome: home, ...extra });
  servers.push(s);
  return s;
}

const codeOf = (url: string) => new URL(url).searchParams.get("code")!;
const deviceCookieOf = (r: Raw) => {
  const set = ([] as string[]).concat(r.headers["set-cookie"] ?? []).find((c) => c.startsWith(`${DEVICE_COOKIE}=`));
  return set;
};

/** A pairing code, as `devices pair` would print it (captured from stderr). */
async function pairCode(store: DeviceStore, port = 4747): Promise<{ code: string; stdout: string[]; stderr: string[] }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  await pairCommand({ days: 7, port }, { store, detect: async () => NET, err: (l) => stderr.push(l), out: (l) => stdout.push(l) });
  const url = stderr.find((l) => l.includes("/pair?code="))!.trim();
  return { code: codeOf(url), stdout, stderr };
}

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-devices-"));
  video = path.join(tmp, "clip.mp4");
  await fs.writeFile(video, Buffer.alloc(5000, 3));
});
afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
  await fs.rm(tmp, { recursive: true, force: true });
});

const freshHome = () => fs.mkdtemp(path.join(tmp, "home-"));

// --------------------------------------------------------------------- store --

describe("DeviceStore", () => {
  it("FRAMEBACK_HOME overrides ~/.frameback (tests run in a temp one)", () => {
    expect(framebackHome({ FRAMEBACK_HOME: "/x/y" })).toBe("/x/y");
    expect(framebackHome({})).toBe(path.join(os.homedir(), ".frameback"));
    expect(process.env.FRAMEBACK_HOME).toBeTruthy();
    expect(process.env.FRAMEBACK_HOME).not.toBe(path.join(os.homedir(), ".frameback"));
  });

  it("pair → redeem → verify; on disk only hashes, file 0600, dir 0700", async () => {
    const home = await freshHome();
    const store = new DeviceStore(home);
    const { code } = await store.createPairing({ name: "phone" });
    expect(Buffer.from(code, "base64url").length).toBe(32);
    const r = await store.redeem(code, IPHONE);
    if (!r.ok) throw new Error("redeem failed");
    expect(Buffer.from(r.token, "base64url").length).toBe(32); // 256 bits
    expect(r.device.name).toBe("phone");
    expect(r.maxAgeSeconds).toBe(7 * 86_400);
    expect((await store.verify(r.token)).ok).toBe(true);
    const text = await fs.readFile(path.join(home, "devices.json"), "utf8");
    expect(text).not.toContain(r.token);
    expect(text).not.toContain(code);
    expect(Object.keys(JSON.parse(text).devices[0]).sort()).toEqual(["created", "expires", "id", "lastSeen", "name", "tokenHash"]);
    expect((await fs.stat(path.join(home, "devices.json"))).mode & 0o777).toBe(0o600);
    expect((await fs.stat(home)).mode & 0o777).toBe(0o700);
  });

  it("a pairing code works once; unknown and expired codes are invalid", async () => {
    let t = Date.now();
    const store = new DeviceStore(await freshHome(), () => t);
    const { code } = await store.createPairing();
    expect((await store.redeem(code)).ok).toBe(true);
    expect(await store.redeem(code)).toEqual({ ok: false, reason: "invalid" });
    expect(await store.redeem("nope")).toEqual({ ok: false, reason: "invalid" });
    expect(await store.redeem(undefined)).toEqual({ ok: false, reason: "invalid" });
    const late = await store.createPairing();
    t += PAIRING_TTL_MS + 1;
    expect(await store.redeem(late.code)).toEqual({ ok: false, reason: "invalid" });
  });

  it("a device expires after its lifetime (7 days default, configurable)", async () => {
    let t = Date.now();
    const store = new DeviceStore(await freshHome(), () => t);
    const r = await store.redeem((await store.createPairing({ ttlDays: 2 })).code);
    if (!r.ok) throw new Error();
    expect(r.maxAgeSeconds).toBe(2 * 86_400);
    t += 2 * 86_400_000 - 1000;
    expect((await store.verify(r.token)).ok).toBe(true);
    t += 2000;
    expect(await store.verify(r.token)).toEqual({ ok: false, reason: "expired" });
    expect(await store.list()).toEqual([]);
    expect(parseDeviceTtlDays(undefined)).toBe(7);
    expect(parseDeviceTtlDays("30")).toBe(30);
    expect(() => parseDeviceTtlDays("0")).toThrow();
    expect(() => parseDeviceTtlDays("91")).toThrow();
    await expect(store.createPairing({ ttlDays: 100 })).rejects.toThrow();
  });

  it("revoke and revoke --all take effect on the next verify, also from another process's store", async () => {
    const home = await freshHome();
    const server = new DeviceStore(home);
    const cli = new DeviceStore(home);
    const a = await server.redeem((await cli.createPairing()).code);
    const b = await server.redeem((await cli.createPairing()).code);
    if (!a.ok || !b.ok) throw new Error();
    expect((await server.verify(a.token)).ok).toBe(true); // cached
    expect(await cli.revoke(a.device.id)).toBe(true);
    expect(await cli.revoke(a.device.id)).toBe(false);
    expect(await server.verify(a.token)).toEqual({ ok: false, reason: "unknown" });
    expect((await server.verify(b.token)).ok).toBe(true);
    const pending = await cli.createPairing();
    expect(await cli.revokeAll()).toBe(1);
    expect((await server.verify(b.token)).ok).toBe(false);
    expect((await server.redeem(pending.code)).ok).toBe(false);
  });

  it(`more than ${MAX_DEVICES} devices: redeem answers too_many and pair refuses`, async () => {
    const store = new DeviceStore(await freshHome());
    for (let i = 0; i < MAX_DEVICES; i++) expect((await store.redeem((await store.createPairing()).code)).ok).toBe(true);
    expect((await store.list()).length).toBe(MAX_DEVICES);
    await expect(store.createPairing()).rejects.toBeInstanceOf(DeviceLimitError);
  });

  it("a malformed file means nobody is paired (fail closed); concurrent redeems use a code once", async () => {
    const home = await freshHome();
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(path.join(home, "devices.json"), "{not json");
    const store = new DeviceStore(home);
    expect(await store.list()).toEqual([]);
    expect((await store.verify("x")).ok).toBe(false);
    const { code } = await store.createPairing();
    const other = new DeviceStore(home);
    const results = await Promise.all([store.redeem(code), other.redeem(code), new DeviceStore(home).redeem(code)]);
    expect(results.filter((r) => r.ok).length).toBe(1);
  });

  it("names: from the User-Agent, cleaned", () => {
    expect(deviceNameFrom(IPHONE)).toBe("iPhone");
    expect(deviceNameFrom("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("Mac");
    expect(deviceNameFrom(undefined)).toBe("device");
    expect(cleanDeviceName("<b>\u0007my phone</b>")).toBe("bmy phone/b");
    expect(cleanDeviceName("   ")).toBe("device");
  });
});

// ------------------------------------------------------------------- CLI --

describe("frameback devices pair (CLI)", () => {
  it("prints the pairing link on stderr only; stdout carries no secret", async () => {
    const store = new DeviceStore(await freshHome());
    const { code, stdout, stderr } = await pairCode(store, 4748);
    expect(stdout.join("\n")).not.toContain(code);
    expect(stdout.join("\n")).not.toContain("/pair?");
    const err = stderr.join("\n");
    expect(err).toContain(`http://100.100.1.2:4748/pair?code=${code}`); // recommended (Tailscale IP) first
    expect(err).toContain(`http://${TS_NAME}:4748/pair?code=${code}`);
    expect(err).toMatch(/10 minutes/);
    expect(err).toMatch(/7 days/);
  });

  it("list / notice", async () => {
    const store = new DeviceStore(await freshHome());
    expect(formatDevices(await store.list())[0]).toMatch(/No paired devices/);
    expect(await devicesNotice(store)).toMatch(/devices pair/);
    await store.redeem((await store.createPairing({ name: "laptop" })).code);
    const lines = formatDevices(await store.list());
    expect(lines[0]).toMatch(/1 paired device/);
    expect(lines[1]).toMatch(/^ {2}d-[0-9a-f]{8} {2}laptop/);
    expect(await devicesNotice(store)).toMatch(/1 paired device/);
  });
});

// ---------------------------------------------------------------- server --

describe("server: pairing link, device cookie = owner, across servers and restarts", () => {
  let home: string;
  let store: DeviceStore;
  let a: RunningServer;
  let device: string;
  let rid: string;

  beforeAll(async () => {
    home = await freshHome();
    store = new DeviceStore(home);
    a = await start(home);
    rid = (await a.registry.register(video, {})).entry.rid;
  });

  it("opening the link once sets frameback_device (HttpOnly, SameSite=Strict, Path=/, 7 days) and lands on a page", async () => {
    const { code } = await pairCode(store, a.port);
    const r = await remote(a, `/pair?code=${encodeURIComponent(code)}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatch(/is paired/);
    expect(r.body).toMatch(/iPhone/);
    expect(r.body).toContain('http-equiv="refresh"');
    expect(r.headers["content-security-policy"]).toContain("default-src 'none'");
    const set = deviceCookieOf(r)!;
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/SameSite=Strict/);
    expect(set).toMatch(/Path=\//);
    expect(set).toMatch(/Max-Age=604800\b/);
    expect(set).not.toMatch(/Secure/); // plain http over Tailscale (SECURITY.md)
    device = set.split(";")[0];
    expect(r.body).not.toContain(device.split("=")[1]);
  });

  it("the device is the owner: /api/me, projects routes; never the trusted local client", async () => {
    const me = await remote(a, "/api/me", device);
    expect(me.status).toBe(200);
    expect(JSON.parse(me.body).principal).toBe("owner");
    expect((await remote(a, `/api/reviews/${rid}`, device)).status).toBe(200);
    expect((await remote(a, "/api/projects", device)).status).toBe(200);
    // local-only server functions stay local
    expect((await remote(a, "/api/reviews", device, "POST")).status).toBe(403);
    expect((await remote(a, "/api/share", device)).status).toBe(403);
  });

  it("reusing the pairing link answers a clear page (410), no cookie", async () => {
    const { code } = await pairCode(store, a.port);
    expect((await remote(a, `/pair?code=${code}`)).status).toBe(200);
    const again = await remote(a, `/pair?code=${code}`);
    expect(again.status).toBe(410);
    expect(again.body).toMatch(/already used or has expired/);
    expect(deviceCookieOf(again)).toBeUndefined();
    const bad = await remote(a, "/pair?code=forged");
    expect(bad.status).toBe(410);
  });

  it("another server (new keys, other port) and a restarted one let the device in without a link", async () => {
    const b = await start(home);
    expect(b.share!.ownerKey).not.toBe(a.share!.ownerKey);
    expect(b.share!.cookieId).not.toBe(a.share!.cookieId);
    expect(JSON.parse((await remote(b, "/api/me", device)).body).principal).toBe("owner");
    await a.close();
    a = await start(home); // "restart"
    expect(JSON.parse((await remote(a, "/api/me", device)).body).principal).toBe("owner");
  });

  it("the device keeps working after the per-run share links expired", async () => {
    const s = await start(home, { shareTtlHours: 0.0001 });
    await new Promise((r) => setTimeout(r, 450));
    expect((await remote(s, "/api/me")).status).toBe(401);
    expect((await remote(s, `/api/me`, `${ownerCookieName(s.share!)}=${s.share!.ownerKey}`)).status).toBe(401);
    expect(JSON.parse((await remote(s, "/api/me", device)).body).principal).toBe("owner");
  });

  it("owner link and reviewer links are unchanged (BL-084 names, BL-087 scope)", async () => {
    const s = await start(home);
    const r1 = (await s.registry.register(video, {})).entry.rid;
    const ownerLanding = await remote(s, `/?key=${s.share!.ownerKey}`);
    expect(ownerLanding.status).toBe(200);
    expect(String(ownerLanding.headers["set-cookie"])).toContain(`${ownerCookieName(s.share!)}=`);
    expect(JSON.parse((await remote(s, "/api/me", `${ownerCookieName(s.share!)}=${s.share!.ownerKey}`)).body).principal).toBe("owner");
    const reviewer = `${shareCookieName(s.share!)}=${s.share!.key}`;
    expect((await remote(s, `/api/reviews/${r1}`, reviewer)).status).toBe(200);
    expect((await remote(s, "/api/me", reviewer)).status).toBe(403);
    expect((await remote(s, "/api/projects", reviewer)).status).toBe(403);
    // a device cookie next to other servers' cookies: still the owner here
    expect(JSON.parse((await remote(s, "/api/me", `frameback_owner_zzz=old; ${device}; frameback_key_zzz=old`)).body).principal).toBe("owner");
  });

  it("revoke: the next request is 401 with 'pair again', and the cookie is cleared", async () => {
    const id = (await store.list())[0].id;
    const other = (await store.list()).slice(1);
    expect(await new DeviceStore(home).revoke(id)).toBe(true);
    const r = await remote(a, "/api/me", device);
    expect(r.status).toBe(401);
    expect(r.body).toMatch(/This device was removed/);
    expect(r.body).toMatch(/pair again/);
    expect(deviceCookieOf(r)).toMatch(/Max-Age=0/);
    expect((await store.list()).map((d) => d.id)).toEqual(other.map((d) => d.id));
  });

  it("a forged device cookie counts as a failed attempt (rate limit → 429)", async () => {
    const s = await start(home);
    let last = 0;
    for (let i = 0; i < 22; i++) last = (await remote(s, "/api/me", `${DEVICE_COOKIE}=forged-${i}`)).status;
    expect(last).toBe(429);
  });

  it("too many devices → 409 page", async () => {
    const h = await freshHome();
    const st = new DeviceStore(h);
    const s = await start(h);
    for (let i = 0; i < MAX_DEVICES - 1; i++) await st.redeem((await st.createPairing()).code);
    const late = await st.createPairing(); // issued with 19 devices
    await st.redeem((await st.createPairing()).code); // the 20th
    const r = await remote(s, `/pair?code=${late.code}`);
    expect(r.status).toBe(409);
    expect(r.body).toMatch(/20 paired devices/);
  });
});
