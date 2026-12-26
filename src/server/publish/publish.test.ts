/**
 * BL-132 (EP-008) — publishing an approved final: the neutral provider, the connections, the records and the routes, with
 * the fake provider only. Made-up names; no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import { Publication, type ProviderResult, type PublicationView } from "../../core/index.js";
import * as S from "../../core/store.js";
import { DEVICE_COOKIE, DeviceStore } from "../devices.js";
import { startServer, type RunningServer } from "../index.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "../share.js";
import { Publisher } from "./publisher.js";
import { ConnectionStore } from "./connections.js";
import { FakeProvider } from "./fake.js";
import { ProviderError, askProvider, builtinProviders, type OutgoingPublication, type ProviderContext, type PublishProvider } from "./provider.js";
import type { PublishTiming } from "./publisher.js";

const PROJECT = "2026-11-20_demo_calle";
const V01 = "entregas/reel/demo_calle_reel_v01.mp4";
const V02 = "entregas/reel/demo_calle_reel_v02.mp4";
const COVER = "entregas/reel/publicacion/cover-9x16/demo_calle_reel_cover-9x16_v01.jpg";
const FINAL = "final/reel/demo_calle_reel_final.mp4";
const FINAL_COVER = "final/reel/demo_calle_reel_cover-9x16_final.jpg";
const KEY = "sk_test_Zq8+/canary==91xYw";
const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };
const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");

let tmp: string;
let home: string;
let proj: string;
let s: RunningServer;
let clock: number;
const P = (rel: string) => path.join(proj, ...rel.split("/"));

type Reply = { status: number; text: string; json: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
const seen: string[] = [];
function call(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: s.port, path: p, method, headers: { Host: `127.0.0.1:${s.port}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        seen.push(JSON.stringify(res.headers) + text);
        resolve({ status: res.statusCode ?? 0, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

/** The fake provider with each operation replaceable, and a count of the calls. */
class TestProvider extends FakeProvider {
  calls: string[] = [];
  keys: string[] = [];
  received: string[] = [];
  override async listAccounts(ctx: ProviderContext) {
    this.calls.push("listAccounts");
    return super.listAccounts(ctx);
  }
  override async publish(ctx: ProviderContext, p: OutgoingPublication, key: string): Promise<ProviderResult> {
    this.calls.push("publish");
    this.keys.push(key);
    const chunks: Buffer[] = [];
    for await (const c of p.video.open()) chunks.push(c as Buffer);
    this.received.push(Buffer.concat(chunks).toString());
    return super.publish(ctx, p, key);
  }
  override async status(ctx: ProviderContext, ref: string) {
    this.calls.push("status");
    return super.status(ctx, ref);
  }
  override async find(ctx: ProviderContext, key: string) {
    this.calls.push("find");
    return super.find(ctx, key);
  }
  override async retry(ctx: ProviderContext, ref: string, account: string, key: string) {
    this.calls.push(`retry ${account}`);
    return super.retry(ctx, ref, account, key);
  }
  count = (name: string) => this.calls.filter((c) => c.startsWith(name)).length;
}
/** The same provider without some optional operations. */
function without(p: TestProvider, ...ops: ("validate" | "find" | "cancel" | "retry")[]): TestProvider {
  for (const op of ops) Object.defineProperty(p, op, { value: undefined });
  return p;
}

/** One separate account (its own publications) per key, like a real provider. */
class KeyedProvider implements PublishProvider {
  readonly id = "fake";
  readonly label = "Keyed";
  readonly byKey = new Map<string, TestProvider>();
  of = (c: ProviderContext | string) => {
    const key = typeof c === "string" ? c : c.key;
    if (!this.byKey.has(key)) this.byKey.set(key, new TestProvider());
    return this.byKey.get(key)!;
  };
  capabilities = () => new FakeProvider().capabilities();
  listAccounts = (c: ProviderContext) => this.of(c).listAccounts(c);
  publish = (c: ProviderContext, p: OutgoingPublication, key: string) => this.of(c).publish(c, p, key);
  find = (c: ProviderContext, key: string) => this.of(c).find(c, key);
  status = (c: ProviderContext, ref: string) => this.of(c).status(c, ref);
  cancel = (c: ProviderContext, ref: string) => (this.of(c).calls.push("cancel"), this.of(c).cancel(c, ref));
  retry = (c: ProviderContext, ref: string, account: string, key: string) => this.of(c).retry(c, ref, account, key);
}

let fake: TestProvider;
async function start(provider: PublishProvider | null = fake, timing: Partial<PublishTiming> = {}) {
  s = await startServer({
    port: 0, serveWeb: false, root: path.join(tmp, "root"), share: "tailscale", shareNetwork: NET, devicesHome: home,
    publish: { ...(provider ? { providers: new Map([[provider.id, provider]]) } : {}), now: () => clock, timing: { everyMs: 0, ...timing } },
  });
}
async function restart(provider: PublishProvider | null = fake, timing?: Partial<PublishTiming>) {
  await s.close();
  await start(provider, timing);
}

const q = `path=${PROJECT}`;
const settings = (extra = {}, headers = {}) => call("PUT", "/api/project/publish/settings", { path: PROJECT, connection: "brand", profile: "brand-a", accounts: [], ...extra }, headers);
const IG = { account: "a-ig", text: "hola" };
const TT = { account: "a-tt", text: "hola", options: { visibility: "public" } };
const YT = { account: "a-yt", text: "hola", title: "Demo" };
const draft = (extra = {}) => ({ path: PROJECT, piece: "reel", connection: "brand", targets: [IG], ...extra });
const request = (extra = {}) => ({ ...draft(), sha256: sha("video-v01"), requestId: randomUUID(), confirm: true, ...extra });
const publish = (extra = {}, headers = {}) => call("POST", "/api/project/publish", request(extra), headers);
const list = async (): Promise<{ publications: PublicationView[]; refreshAfter: number | null; settings: any; unreadable: string[] }> => (await call("GET", `/api/project/publish?${q}`)).json; // eslint-disable-line @typescript-eslint/no-explicit-any
const refresh = async () => (await call("POST", "/api/project/publish/refresh", { path: PROJECT })).json;
const states = (p: PublicationView) => Object.fromEntries(p.targets.map((t) => [t.account, t.state]));
async function settledPublication(id: string): Promise<PublicationView> {
  let found: PublicationView | undefined;
  await vi.waitFor(async () => {
    found = (await list()).publications.find((p) => p.id === id);
    expect(found!.targets.some((t) => t.state === "sending")).toBe(false);
  }, 5000);
  return found!;
}
const approve = async (file: string) => expect((await call("POST", "/api/project/final", { path: PROJECT, file })).status).toBe(200);

beforeEach(async () => {
  clock = Date.now();
  seen.length = 0;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-bl132-"));
  home = path.join(tmp, "home");
  proj = path.join(tmp, "root", PROJECT);
  await fs.mkdir(P("entregas/reel/publicacion/cover-9x16"), { recursive: true });
  await fs.writeFile(P("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo" }));
  await fs.writeFile(P(V01), "video-v01");
  await fs.writeFile(P(COVER), "cover-v01");
  await S.openReview(P(V01));
  await new ConnectionStore(home).add({ name: "brand", provider: "fake", key: KEY });
  fake = new TestProvider();
  await start();
  await approve(V01);
  expect((await settings()).status).toBe(200);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await s.close();
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); // a send may still be saving its result
});

describe("the happy path", () => {
  it("validates, publishes the approved bytes and follows each network to its link", async () => {
    await approve(COVER);
    const cover = { kind: "image", artifact: "cover-9x16" };
    const v = await call("POST", "/api/project/publish/validate", draft({ targets: [IG, TT, YT], cover }));
    expect(v.status).toBe(200);
    expect(v.json).toMatchObject({ ok: true, connection: "brand", publicUpload: true, video: { file: FINAL, from: V01, sha256: sha("video-v01") }, cover: { file: FINAL_COVER, sha256: sha("cover-v01") } });
    expect(v.json.accounts.map((a: { name: string }) => a.name)).toEqual(["@brand.a", "@brand.a", "Brand A"]);
    expect(v.json.problems.filter((p: { blocking: boolean }) => !p.blocking).map((p: { code: string }) => p.code)).toContain("cover_not_supported");
    expect(fake.count("publish")).toBe(0);
    expect((await list()).publications).toEqual([]);

    const r = await publish({ targets: [IG, TT, YT], cover: { ...cover, sha256: v.json.cover.sha256 } });
    expect(r.status).toBe(202);
    expect(states(r.json)).toEqual({ "a-ig": "sending", "a-tt": "sending", "a-yt": "sending" });
    const p = await settledPublication(r.json.id);
    expect(states(p)).toEqual({ "a-ig": "publishing", "a-tt": "publishing", "a-yt": "publishing" });
    expect(fake.received).toEqual(["video-v01"]);
    expect((await list()).refreshAfter).toBe(1);

    const after = await refresh();
    expect(after.publications[0]).toMatchObject({ connection: "brand", provider: "fake", by: "local", video: { from: V01, file: FINAL }, targets: [{ network: "instagram", accountName: "@brand.a", text: "hola", state: "published", url: "https://www.instagram.com/reel/fake-1/", error: null }, { state: "published" }, { title: "Demo", state: "published" }] });
    expect(after.refreshAfter).toBeNull();
    expect(after.settings).toEqual({ connection: "brand", profile: "brand-a", accounts: ["a-ig", "a-tt", "a-yt"], available: true, connectionId: expect.stringMatching(/^con-/) });
  });

  it("BL-134: a confirmation is found by its requestId, from when it is being prepared", async () => {
    let go!: () => void;
    const gate = new Promise<void>((r) => { go = r; });
    const accounts = fake.listAccounts.bind(fake);
    vi.spyOn(fake, "listAccounts").mockImplementation(async (ctx) => { await gate; return accounts(ctx); });
    const requestId = randomUUID();
    const sent = publish({ requestId });
    await vi.waitFor(async () => expect(await list()).toMatchObject({ preparing: [requestId], publications: [] }));
    expect((await call("GET", `/api/project/publish?${q}`)).json.preparing).toEqual([requestId]);
    go();
    expect((await sent).json.requestId).toBe(requestId);
    expect(await list()).toMatchObject({ preparing: [], publications: [{ requestId }] });
    expect((await publish({ sha256: sha("other") })).status).toBe(409);
    expect((await list()) as object).toMatchObject({ preparing: [] });
  });

  it("schedules, stops asking until it is due, and cancels", async () => {
    await restart(fake, { everyMs: 5000 });
    const when = new Date(clock + 3_600_000).toISOString();
    const r = await publish({ targets: [IG, TT], when });
    const p = await settledPublication(r.json.id);
    expect(p).toMatchObject({ when, canCancel: true });
    expect(states(p)).toEqual({ "a-ig": "scheduled", "a-tt": "scheduled" });
    expect((await list()).refreshAfter).toBe(600);
    await refresh();
    await refresh();
    expect(fake.count("status")).toBe(1);
    const c = await call("POST", "/api/project/publish/cancel", { path: PROJECT, id: p.id });
    expect(states(c.json)).toEqual({ "a-ig": "cancelled", "a-tt": "cancelled" });
    expect((await call("POST", "/api/project/publish/cancel", { path: PROJECT, id: p.id })).json.code).toBe("not_scheduled");
    expect((await publish()).status).toBe(202); // a cancelled one does not block
  });

  it("once the result is on disk it counts, even if the sending has not been closed yet", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const proto = Publisher.prototype as unknown as { update: (...a: unknown[]) => Promise<unknown> };
    const real = proto.update;
    const spy = vi.spyOn(proto, "update").mockImplementation(async function (this: unknown, ...a: unknown[]) {
      const r = await real.apply(this, a);
      await gate;
      return r;
    });
    try {
      await publish({ when: new Date(clock + 3_600_000).toISOString() });
      await vi.waitFor(async () => expect(states((await list()).publications[0])).toEqual({ "a-ig": "scheduled" }));
      expect((await list()).publications[0].canCancel).toBe(true);
    } finally {
      release();
      spy.mockRestore();
    }
  });
});

describe("only the approved final", () => {
  it("a piece without a final, a reopened one, and one kept again", async () => {
    expect((await publish({ piece: "yt" })).json.code).toBe("no_final");
    expect((await publish({ piece: "__proto__" })).json.code).toBe("no_final");
    await call("POST", "/api/project/final/reopen", { path: PROJECT, file: V01 });
    const r = await publish();
    expect([r.status, r.json.code]).toEqual([409, "final_reopened"]);
    expect((await call("POST", "/api/project/publish/validate", draft())).json.code).toBe("final_reopened");
    await call("POST", "/api/project/final/keep", { path: PROJECT, file: V01 });
    expect((await publish()).status).toBe(202);
  });

  it("a file of final/ changed after approving, even with the same size and date", async () => {
    const st = await fs.stat(P(FINAL));
    await fs.writeFile(P(FINAL), "video-v99");
    await fs.utimes(P(FINAL), st.atime, st.mtime);
    const r = await publish({ sha256: sha("video-v99") });
    expect([r.status, r.json.code]).toEqual([409, "final_changed"]);
    expect(fake.calls).toEqual([]);
    expect((await list()).publications).toEqual([]);
  });

  it("a final approved before fingerprints is compared with its version; without it, refused", async () => {
    const m = JSON.parse(await fs.readFile(P("proyecto.json"), "utf8"));
    expect(m.finals.reel.video.sha256).toBe(sha("video-v01"));
    delete m.finals.reel.video.sha256;
    await fs.writeFile(P("proyecto.json"), JSON.stringify(m));
    expect((await call("POST", "/api/project/publish/validate", draft())).json.ok).toBe(true);
    await fs.writeFile(P(FINAL), "video-v99");
    expect((await publish({ sha256: sha("video-v99") })).json.code).toBe("final_changed");
    await fs.rm(P(V01));
    expect((await publish()).json.code).toBe("final_unverifiable");
  });

  it("another version was approved after the confirmation was shown", async () => {
    await fs.writeFile(P(V02), "video-v02");
    await approve(V02);
    await S.openReview(P(V02));
    expect((await publish()).json.code).toBe("final_changed");
    expect(fake.count("publish")).toBe(0);
  });

  it("symlinks: the file, its folder, the records folder; and a pointer out of final/", async () => {
    await fs.writeFile(path.join(tmp, "secret.mp4"), "video-v01");
    await fs.rm(P(FINAL));
    await fs.symlink(path.join(tmp, "secret.mp4"), P(FINAL));
    expect((await publish()).status).toBe(403);
    await fs.rm(P(FINAL));
    await fs.rename(P("final/reel"), P("final/other"));
    await fs.writeFile(P("final/other/demo_calle_reel_final.mp4"), "video-v01");
    await fs.symlink(P("final/other"), P("final/reel"));
    expect((await publish()).status).toBe(403);
    await fs.rm(P("final/reel"));
    await fs.rename(P("final/other"), P("final/reel"));
    await fs.mkdir(path.join(tmp, "elsewhere"));
    await fs.symlink(path.join(tmp, "elsewhere"), P(".frameback/publications"));
    expect((await publish()).status).toBe(403);
    expect(await fs.readdir(path.join(tmp, "elsewhere"))).toEqual([]);
    await fs.rm(P(".frameback/publications"));
    const m = JSON.parse(await fs.readFile(P("proyecto.json"), "utf8"));
    m.finals.reel.video.file = V01;
    await fs.writeFile(P("proyecto.json"), JSON.stringify(m));
    expect((await publish()).json.code).toBe("no_final");
    expect(fake.count("publish")).toBe(0);
  });

  it("the file changes while it is uploaded: the copy never arrives complete; failed only if the adapter is certain", async () => {
    let got = 0;
    let certain = false;
    fake.publish = async (_c, p) => {
      await fs.writeFile(P(FINAL), certain ? "video-v77" : "video-v66");
      try {
        for await (const c of p.video.open()) got += (c as Buffer).length;
      } catch (e) {
        throw certain ? new ProviderError("rejected", "upload aborted") : e;
      }
      throw new Error("unreachable");
    };
    const p = await settledPublication((await publish()).json.id);
    expect(p.targets[0]).toMatchObject({ state: "checking", canRetry: false });
    certain = true;
    await fs.writeFile(P(FINAL), "video-v01");
    const q2 = await settledPublication((await publish({ targets: [TT] })).json.id);
    expect(q2.targets[0]).toMatchObject({ state: "failed", error: { code: "file_changed" } });
    expect(got).toBe(0);
  });

  describe("when it cannot be known whether it was reopened, it is refused", () => {
    const reopen = async () => expect((await call("POST", "/api/project/final/reopen", { path: PROJECT, file: V01 })).status).toBe(200);
    const review = (dir = "entregas/reel") => P(`${dir}/review/demo_calle_reel_v01`);
    const code = async () => {
      const r = await publish();
      expect(r.status).toBe(409);
      expect(fake.count("publish")).toBe(0);
      return r.json.code;
    };
    it("the video was moved without its review folder", async () => {
      await reopen();
      await fs.mkdir(P("entregas/reel/anteriores"), { recursive: true });
      await fs.rename(P(V01), P("entregas/reel/anteriores/demo_calle_reel_v01.mp4"));
      expect(await code()).toBe("final_reopened"); // found where it stayed
      await S.openReview(P("entregas/reel/anteriores/demo_calle_reel_v01.mp4")); // a new, clean review does not hide it
      expect(await code()).toBe("final_reopened");
      await fs.rm(review(), { recursive: true });
      await fs.rm(review("entregas/reel/anteriores"), { recursive: true });
      expect(await code()).toBe("final_unverifiable");
    });
    it("the mark is damaged, is not a file, or was deleted", async () => {
      await reopen();
      const mark = path.join(review(), ".final-reopened.json");
      await fs.writeFile(mark, "{");
      expect(await code()).toBe("final_unverifiable");
      await fs.rm(mark);
      await fs.mkdir(mark);
      expect(await code()).toBe("final_unverifiable");
      await fs.rmdir(mark);
      expect(await code()).toBe("final_reopened"); // the events of the review still say so
    });
    it("the review is damaged or a symlink", async () => {
      const json = path.join(review(), "review.json");
      const before = await fs.readFile(json);
      await fs.writeFile(json, "{");
      expect(await code()).toBe("final_unverifiable");
      await fs.writeFile(json, before);
      await fs.rename(review(), path.join(tmp, "moved"));
      await fs.symlink(path.join(tmp, "moved"), review());
      expect(await code()).toBe("final_unverifiable");
    });
  });

  it("a final without fingerprint is never compared with itself (its own path, or a hard link to it)", async () => {
    await approve(COVER);
    const body = draft({ cover: { kind: "image", artifact: "cover-9x16" } });
    const setFrom = async (from: string) => {
      const m = JSON.parse(await fs.readFile(P("proyecto.json"), "utf8"));
      delete m.finals.reel["cover-9x16"].sha256;
      m.finals.reel["cover-9x16"].from = from;
      await fs.writeFile(P("proyecto.json"), JSON.stringify(m));
      return (await call("POST", "/api/project/publish/validate", body)).json;
    };
    expect((await setFrom(COVER)).ok).toBe(true);
    await fs.writeFile(P(FINAL_COVER), "cover-v99");
    expect((await setFrom(FINAL_COVER)).code).toBe("final_unverifiable");
    await fs.rm(P(COVER));
    await fs.link(P(FINAL_COVER), P(COVER));
    expect((await setFrom(COVER)).code).toBe("final_unverifiable");
  });
});

describe("never twice", () => {
  it("double click: the same confirmation, in parallel and later, is one publication", async () => {
    const body = request();
    const rs = await Promise.all(Array.from({ length: 6 }, () => call("POST", "/api/project/publish", body)));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 202]);
    expect(new Set(rs.map((r) => r.json.id)).size).toBe(1);
    await settledPublication(rs[0].json.id);
    expect((await call("POST", "/api/project/publish", body)).status).toBe(200);
    expect((await call("POST", "/api/project/publish", { ...body, targets: [{ ...IG, text: "other" }] })).json.code).toBe("request_reused");
    expect((await call("POST", "/api/project/publish", { ...body, cover: { kind: "frame", at: 3 } })).json.code).toBe("request_reused");
    expect(fake.count("publish")).toBe(1);
  });

  it("two confirmations at once (two devices) for the same account: one goes out", async () => {
    const rs = await Promise.all([publish(), publish(), publish({ targets: [TT, IG] })]);
    expect(rs.filter((r) => r.status === 202)).toHaveLength(1);
    expect(rs.filter((r) => r.json.code === "already_published")).toHaveLength(2);
    await settledPublication(rs.find((r) => r.status === 202)!.json.id);
    expect(fake.count("publish")).toBe(1);
    expect((await publish({ targets: [IG] })).json.code).toBe("already_published");
  });

  it("the intent and its key are on disk before the provider is called", async () => {
    let onDisk: any; // eslint-disable-line @typescript-eslint/no-explicit-any
    const real = fake.publish.bind(fake);
    fake.publish = async (c, p, key) => {
      const [name] = await fs.readdir(P(".frameback/publications"));
      onDisk = { ...JSON.parse(await fs.readFile(P(`.frameback/publications/${name}`), "utf8")), key };
      return real(c, p, key);
    };
    await settledPublication((await publish()).json.id);
    expect(onDisk.idempotencyKey).toBe(onDisk.key);
    expect(onDisk.targets[0].state).toBe("checking");
  });

  it("the answer is lost after the provider took it: checking, then found by its key, never sent again", async () => {
    const real = fake.publish.bind(fake);
    fake.publish = async (c, p, key) => {
      await real(c, p, key);
      throw new Error(`socket hang up ${KEY}`);
    };
    const id = (await publish()).json.id;
    expect(states(await settledPublication(id))).toEqual({ "a-ig": "checking" });
    expect((await publish()).json.code).toBe("already_published");
    expect((await call("POST", "/api/project/publish/retry", { path: PROJECT, id, account: "a-ig" })).json.code).toBe("not_failed");
    await restart();
    expect(states((await refresh()).publications[0])).toEqual({ "a-ig": "published" });
    expect(fake.count("publish")).toBe(1);
  });

  it("the provider never got it: believed the second time, a minute later; then it can be sent again", async () => {
    const real = fake.publish.bind(fake);
    fake.publish = async () => { throw new Error("ECONNRESET"); };
    const id = (await publish()).json.id;
    await settledPublication(id);
    expect(states((await refresh()).publications[0])).toEqual({ "a-ig": "checking" });
    clock += 59_000;
    expect(states((await refresh()).publications[0])).toEqual({ "a-ig": "checking" });
    clock += 2_000;
    expect((await refresh()).publications[0].targets[0]).toMatchObject({ state: "failed", error: { code: "not_sent" }, canRetry: true });
    fake.publish = real;
    const r = await call("POST", "/api/project/publish/retry", { path: PROJECT, id, account: "a-ig" });
    expect(r.json).toMatchObject({ retryOf: id });
    await settledPublication(r.json.id);
    expect(fake.count("publish")).toBe(1);
    expect(fake.count("retry")).toBe(0);
  });

  it("a provider that hangs past the deadline, or answers nonsense, is checking", async () => {
    await restart(fake, { sendMs: 30 });
    fake.publish = () => new Promise(() => undefined);
    expect(states(await settledPublication((await publish()).json.id))).toEqual({ "a-ig": "checking" });
    fake.publish = async () => ({ ref: "../../x", targets: [] });
    expect(states(await settledPublication((await publish({ targets: [TT] })).json.id))).toEqual({ "a-tt": "checking" });
  });

  it("a provider that cannot be asked by key: stays checking, says so, and nothing is sent again", async () => {
    await restart(without(fake, "find"));
    fake.publish = async () => { throw new Error("cut"); };
    const p = await settledPublication((await publish()).json.id);
    expect(p).toMatchObject({ unverifiable: true });
    clock += 86_400_000;
    const after = await refresh();
    expect(after.refreshAfter).toBeNull();
    expect(after.publications[0].targets[0]).toMatchObject({ state: "checking", canRetry: false });
    expect((await publish()).json.code).toBe("already_published");
  });

  it("the process is killed between saving the intent and the answer", async () => {
    await s.close();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const script = path.join(tmp, "child.mts");
    await fs.writeFile(script, `
      import { startServer } from ${JSON.stringify(path.join(here, "..", "index.ts"))};
      import { FakeProvider } from ${JSON.stringify(path.join(here, "fake.ts"))};
      class Hang extends FakeProvider { publish() { return new Promise<never>(() => undefined); } }
      const s = await startServer({ port: 0, serveWeb: false, root: ${JSON.stringify(path.join(tmp, "root"))}, devicesHome: ${JSON.stringify(home)}, publish: { providers: new Map([["fake", new Hang()]]) } });
      const r = await fetch(s.url + "/api/project/publish", { method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(JSON.stringify(request()))} });
      console.log("STATUS " + r.status);
    `);
    const child = spawn(process.execPath, ["--import", "tsx", script], { cwd: path.resolve(here, "../../.."), stdio: ["ignore", "pipe", "pipe"] });
    const closed = new Promise((r) => child.on("close", r));
    try {
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      await vi.waitFor(() => expect(out).toContain("STATUS 202"), 25_000);
      await start(); // another server on the same project, while the first one is alive
      expect(states((await refresh()).publications[0])).toEqual({ "a-ig": "checking" });
    } finally {
      child.kill("SIGKILL");
      await closed;
    }
    const p = (await refresh()).publications[0];
    expect(p.targets[0]).toMatchObject({ state: "checking", canRetry: false });
    expect(new Set(fake.calls)).toEqual(new Set(["find"]));
    expect((await publish()).json.code).toBe("already_published");
    expect(fake.count("publish")).toBe(0);
  }, 40_000);

  it("two servers with the same PID (containers) on one folder: nothing is concluded while the other may be uploading", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const real = fake.publish.bind(fake);
    fake.publish = async (c, p, key) => { await gate; return real(c, p, key); };
    const first = s;
    const id = (await publish()).json.id;
    await start(); // a second server; `call` talks to it from here
    try {
      for (let i = 0; i < 4; i++) {
        expect((await refresh()).publications[0].targets[0]).toMatchObject({ state: "checking", canRetry: false });
        clock += 10 * 60_000;
      }
      expect((await call("POST", "/api/project/publish/retry", { path: PROJECT, id, account: "a-ig" })).json.code).toBe("not_failed");
      expect((await publish()).json.code).toBe("already_published");
      release();
      await vi.waitFor(async () => expect(states((await list()).publications[0])).toEqual({ "a-ig": "publishing" }));
      expect(fake.count("publish")).toBe(1);
    } finally {
      await first.close();
    }
  });

  it("a sender that never came back: not_sent only after its deadline, and then asked twice", async () => {
    fake.publish = () => new Promise(() => undefined);
    await publish();
    await restart();
    const target = async () => (await refresh()).publications[0].targets[0];
    clock += 60 * 60_000;
    expect(await target()).toMatchObject({ state: "checking" });
    clock += 61_000;
    expect(await target()).toMatchObject({ state: "checking" });
    clock += 61_000;
    expect(await target()).toMatchObject({ state: "failed", error: { code: "not_sent" } });
  });

  it("the deadline counts the time the computer slept", async () => {
    const real = Date.now();
    const asked = askProvider(KEY, z.any(), 3_600_000, () => new Promise(() => undefined));
    vi.spyOn(Date, "now").mockReturnValue(real + 3_700_000);
    await expect(asked).rejects.toThrow(/clear answer/);
  });

  it("an unreadable record stops new publications (it could be the same video)", async () => {
    await fs.mkdir(P(".frameback/publications"), { recursive: true });
    await fs.writeFile(P(".frameback/publications/pub-000000000000000000000000.json"), "{");
    expect((await publish()).json.code).toBe("unreadable_record");
    expect((await list()).unreadable).toEqual(["pub-000000000000000000000000.json"]);
  });
});

describe("the provider says it failed, but cannot be sure (BL-133)", () => {
  const reason = { code: "unconfirmed" as const, message: "timeout waiting" };
  const act = (op: string, id: string, extra = {}) => call("POST", `/api/project/publish/${op}`, { path: PROJECT, id, account: "a-tt", ...extra });
  const target = async () => (await refresh()).publications[0].targets[0];
  async function unsure() {
    fake.publish = async () => ({ ref: "r1", targets: [{ account: "a-tt", state: "publishing" }] });
    fake.status = async () => ({ ref: "r1", targets: [{ account: "a-tt", state: "checking", error: reason }] });
    const id = (await publish({ targets: [TT] })).json.id as string;
    await settledPublication(id);
    expect(await target()).toMatchObject({ state: "checking", error: reason, canRetry: false, canClose: true });
    return id;
  }

  it("stays in doubt, counts as a duplicate, and becomes published when it does", async () => {
    await unsure();
    expect((await call("POST", "/api/project/publish/validate", draft({ targets: [TT] }))).json.duplicates).toMatchObject([{ state: "checking" }]);
    expect((await publish({ targets: [TT] })).json.code).toBe("already_published");
    fake.status = async () => ({ ref: "r1", targets: [{ account: "a-tt", state: "published", url: "https://www.tiktok.com/@x/video/1" }] });
    expect(await target()).toMatchObject({ state: "published", error: null });
  });

  it("the owner closes it with the reason in view, retries, and if it went out after all it is known", async () => {
    const id = await unsure();
    const c = await act("close", id, { confirm: true });
    expect(c.json.targets[0]).toMatchObject({ state: "failed", canRetry: true, error: { code: "closed_by_owner", message: expect.stringContaining("timeout waiting") } });
    expect(await target()).toMatchObject({ state: "failed", error: { code: "closed_by_owner" } }); // the same doubt does not undo it
    fake.retry = async () => ({ ref: "r1", targets: [{ account: "a-tt", state: "publishing" }] });
    expect((await act("retry", id)).json.targets[0].state).toBe("publishing");
    fake.status = async () => ({ ref: "r1", targets: [{ account: "a-tt", state: "published" }] });
    expect((await target()).state).toBe("published");
  });

  it("is not asked about for ever, and can still be closed afterwards", async () => {
    const id = await unsure();
    expect((await list()).refreshAfter).not.toBeNull();
    clock += 73 * 3_600_000;
    expect((await list()).refreshAfter).toBeNull();
    const before = fake.calls.length;
    await refresh();
    expect(fake.calls.length).toBe(before);
    expect((await act("close", id, { confirm: true })).json.targets[0]).toMatchObject({ state: "failed", canRetry: true });
    expect((await list()).refreshAfter).not.toBeNull();
    clock += 73 * 3_600_000;
    expect((await list()).refreshAfter).toBeNull();
  });

  it("a failure that arrives right after a retry may be the old one: no second Retry until it holds", async () => {
    const failed = { account: "a-tt", state: "failed" as const };
    fake.publish = async () => ({ ref: "r1", targets: [failed] });
    fake.status = async () => ({ ref: "r1", targets: [failed] });
    fake.retry = async () => ({ ref: "r1", targets: [{ account: "a-tt", state: "publishing" }] });
    const id = (await publish({ targets: [TT] })).json.id;
    await settledPublication(id);
    expect((await act("retry", id)).json.targets[0].state).toBe("publishing");
    expect(await target()).toMatchObject({ state: "publishing", canRetry: false });
    clock += 61_000;
    expect(await target()).toMatchObject({ state: "failed", canRetry: true });
  });

  it("a result of another network with the same account id is not this one's; an account id in two networks is refused", async () => {
    fake.publish = async () => ({ ref: "r1", targets: [{ account: "a-tt", network: "instagram", state: "published" }, { account: "a-tt", network: "tiktok", state: "publishing" }] });
    const id = (await publish({ targets: [TT] })).json.id;
    expect(states(await settledPublication(id))).toEqual({ "a-tt": "publishing" });
    const real = await new FakeProvider().listAccounts({} as ProviderContext);
    fake.listAccounts = async () => ({ ...real, accounts: [...real.accounts, { ...real.accounts[1], network: "instagram" }] });
    expect((await call("POST", "/api/project/publish/validate", draft({ targets: [TT] }))).json.problems).toContainEqual(expect.objectContaining({ code: "ambiguous_account", blocking: true }));
  });
});

describe("partial success and retry", () => {
  const partial = { targets: [IG, { ...TT, text: "x #fail" }] };
  const retry = (id: string, account: string) => call("POST", "/api/project/publish/retry", { path: PROJECT, id, account });

  it("retries in place only the network that failed, once for two clicks", async () => {
    const id = (await publish(partial)).json.id;
    const p = await settledPublication(id);
    expect(p.targets.map((t) => [t.state, t.canRetry])).toEqual([["publishing", false], ["failed", true]]);
    expect((await retry(id, "a-ig")).json.code).toBe("not_failed");
    const rs = await Promise.all([retry(id, "a-tt"), retry(id, "a-tt")]);
    expect(rs.some((r) => r.status === 200)).toBe(true);
    expect(fake.calls.filter((c) => c.startsWith("retry"))).toEqual(["retry a-tt"]);
    expect(fake.count("publish")).toBe(1);
    expect(states((await refresh()).publications[0])).toEqual({ "a-ig": "published", "a-tt": "published" });
  });

  it("a retry and a new publication of the same network at once: one goes out", async () => {
    const id = (await publish(partial)).json.id;
    await settledPublication(id);
    const rs = await Promise.all([retry(id, "a-tt"), publish({ targets: [TT] })]);
    await vi.waitFor(async () => expect((await list()).publications.flatMap((p) => p.targets).some((t) => t.state === "sending")).toBe(false));
    expect(rs.filter((r) => r.status < 300)).toHaveLength(1);
    expect(fake.count("retry") + fake.count("publish")).toBe(2); // the first one, and only one of these
  });

  it("refusing the retry of one network says nothing about another one that is in doubt", async () => {
    fake.publish = async () => ({ ref: "r1", targets: [{ account: "a-tt", state: "failed" }] }); // nothing about a-ig
    const failed = { account: "a-tt", state: "failed" as const };
    fake.status = async () => ({ ref: "r1", targets: [failed] });
    const id = (await publish(partial)).json.id;
    expect(states(await settledPublication(id))).toEqual({ "a-ig": "checking", "a-tt": "failed" });
    fake.retry = async () => { throw new ProviderError("rejected", "no"); };
    expect((await retry(id, "a-tt")).json.targets).toMatchObject([{ state: "checking", canRetry: false }, { state: "failed", error: { message: "no" } }]);
    // an answer that still carries the old failures is not believed at once either
    fake.retry = async () => ({ ref: "r1", targets: [{ account: "a-ig", state: "failed" }, failed] });
    expect(states((await retry(id, "a-tt")).json)).toEqual({ "a-ig": "checking", "a-tt": "checking" });
  });

  it("cancelling does not turn a network in doubt into a failed or cancelled one", async () => {
    fake.publish = async () => ({ ref: "r1", targets: [{ account: "a-ig", state: "scheduled" }] });
    const id = (await publish({ targets: [IG, TT], when: new Date(clock + 3_600_000).toISOString() })).json.id;
    await settledPublication(id);
    for (const state of ["failed", "cancelled"] as const) {
      fake.cancel = async () => ({ ref: "r1", targets: [{ account: "a-tt", state }] });
      expect(states((await call("POST", "/api/project/publish/cancel", { path: PROJECT, id })).json)).toEqual({ "a-ig": "scheduled", "a-tt": "checking" });
    }
  });

  for (const inPlace of [true, false])
    it(`a scheduled one whose date has passed is not sent without saying when (${inPlace ? "retry in place" : "new publication"})`, async () => {
      if (!inPlace) await restart(without(fake, "retry"));
      const sent: (string | null)[] = [];
      const real = fake.publish.bind(fake);
      fake.publish = (c, p, key) => { sent.push(p.when); return real(c, p, key); };
      const when = new Date(clock + 3_600_000).toISOString();
      const again = (id: string, extra = {}) => call("POST", "/api/project/publish/retry", { path: PROJECT, id, account: "a-tt", ...extra });
      const id = (await publish({ ...partial, when })).json.id;
      await settledPublication(id);
      clock += 3_700_000;
      const r = await again(id);
      expect([r.status, r.json.code]).toEqual([409, "choose_date"]);
      expect(sent).toEqual([when]);
      expect(fake.count("retry")).toBe(0);
      if (inPlace) {
        expect((await again(id, { when: null })).status).toBe(200);
        expect(fake.count("retry")).toBe(1);
      } else {
        const later = new Date(clock + 7_200_000).toISOString();
        const n = await again(id, { when: later });
        expect(n.json).toMatchObject({ retryOf: id, when: later });
        await settledPublication(n.json.id);
        expect(sent).toEqual([when, later]);
      }
    });

  it("without retry in the provider: a new publication with that network only", async () => {
    await restart(without(fake, "retry"));
    const id = (await publish(partial)).json.id;
    await settledPublication(id);
    const real = fake.publish.bind(fake);
    const sent: string[][] = [];
    fake.publish = (c, p, key) => { sent.push(p.targets.map((t) => t.account)); return real(c, p, key); };
    const r = await retry(id, "a-tt");
    expect(r.json).toMatchObject({ retryOf: id, targets: [{ account: "a-tt", text: "x #fail" }] });
    await settledPublication(r.json.id);
    expect(sent).toEqual([["a-tt"]]);
    expect(new Set(fake.keys).size).toBe(2);
  });

  it("no answer to the retry: checking; and a final reopened meanwhile is not sent again", async () => {
    const id = (await publish(partial)).json.id;
    await settledPublication(id);
    await call("POST", "/api/project/final/reopen", { path: PROJECT, file: V01 });
    expect((await retry(id, "a-tt")).json.code).toBe("final_reopened");
    await call("POST", "/api/project/final/keep", { path: PROJECT, file: V01 });
    fake.retry = async () => { throw new Error("cut"); };
    expect(states((await retry(id, "a-tt")).json)).toMatchObject({ "a-tt": "checking" });
    await refresh();
    expect((await retry(id, "a-tt")).json.code).toBe("not_failed"); // the old failure is not believed yet
    clock += 61_000;
    expect(states((await refresh()).publications[0])).toEqual({ "a-ig": "published", "a-tt": "failed" });
  });

  it("the provider refuses: failed with its reason, and a lost session asks to reconnect", async () => {
    fake.publish = async () => { throw new ProviderError("reconnect", "sign in again"); };
    const p = await settledPublication((await publish()).json.id);
    expect(p.targets[0]).toMatchObject({ state: "failed", error: { code: "reconnect", message: "sign in again" } });
  });
});

describe("checks before sending", () => {
  const codes = async (extra: object) => (await call("POST", "/api/project/publish/validate", draft(extra))).json.problems.filter((p: { blocking: boolean }) => p.blocking).map((p: { code: string }) => p.code);
  it("says each problem, and publishing with one is refused", async () => {
    expect(await codes({ targets: [{ account: "a-ig", text: "x".repeat(2201) }] })).toEqual(["text_too_long"]);
    expect(await codes({ targets: [{ account: "a-tt", text: "x" }] })).toEqual(["option_required"]);
    expect(await codes({ targets: [{ account: "a-tt", text: "x", options: { visibility: "unlisted", foo: true, duet: "yes" } }] })).toEqual(["invalid_option", "unknown_option", "invalid_option"]);
    expect(await codes({ targets: [{ account: "a-yt", text: "x" }] })).toEqual(["title_required"]);
    expect(await codes({ targets: [{ account: "b-tt", text: "x", options: { visibility: "public" } }] })).toEqual(["other_profile", "reconnect"]);
    expect(await codes({ targets: [{ account: "nope", text: "x" }, IG, IG] })).toEqual(["unknown_account", "repeated_account"]);
    expect(await codes({ when: new Date(clock - 1000).toISOString() })).toEqual(["past_date"]);
    expect(await codes({ targets: [{ account: "a-ig", text: "#refuse" }] })).toEqual(["provider_rule"]);
    const r = await publish({ targets: [{ account: "a-ig", text: "#refuse" }] });
    expect([r.status, r.json.code]).toEqual([422, "problems"]);
    expect(r.json.problems.map((p: { code: string }) => p.code)).toContain("provider_rule");
    expect((await publish({ confirm: false })).status).toBe(400);
    expect(fake.count("publish")).toBe(0);
  });

  it("a provider without validation or cancellation: only Frameback's rules, and cancelling says it cannot", async () => {
    await restart(without(fake, "validate", "cancel"));
    expect((await call("GET", "/api/publish")).json.providers[0]).toMatchObject({ validate: false, cancel: false, retry: true, find: true });
    expect(await codes({ targets: [{ account: "a-ig", text: "#refuse" }] })).toEqual([]);
    const p = await settledPublication((await publish({ when: new Date(clock + 3_600_000).toISOString() })).json.id);
    expect(p.canCancel).toBe(false);
    expect((await call("POST", "/api/project/publish/cancel", { path: PROJECT, id: p.id })).json.code).toBe("not_supported");
  });

  it("warns when an earlier version is already published there", async () => {
    await settledPublication((await publish()).json.id);
    await refresh();
    await fs.writeFile(P(V02), "video-v02");
    await approve(V02);
    await S.openReview(P(V02));
    const v = (await call("POST", "/api/project/publish/validate", draft())).json;
    expect(v).toMatchObject({ ok: true });
    expect(v.problems.map((p: { code: string }) => p.code)).toContain("earlier_version");
  });

  it("warns when another version is scheduled, on its way or in doubt there", async () => {
    await settledPublication((await publish({ when: new Date(clock + 3_600_000).toISOString() })).json.id);
    fake.publish = async () => { throw new Error("cut"); };
    await settledPublication((await publish({ targets: [TT] })).json.id);
    await fs.writeFile(P(V02), "video-v02");
    await approve(V02);
    await S.openReview(P(V02));
    const v = (await call("POST", "/api/project/publish/validate", draft({ targets: [IG, TT, YT] }))).json;
    expect(v.problems.filter((p: { code: string }) => p.code === "other_version_in_progress").map((p: { account: string; blocking: boolean }) => [p.account, p.blocking])).toEqual([["a-ig", false], ["a-tt", false]]);
  });
});

describe("connections of a project", () => {
  it("nothing is assumed: no choice, no publication; another connection or profile is confirmed", async () => {
    await new ConnectionStore(home).add({ name: "company", provider: "fake", key: "another-key-123" });
    await fs.rm(P(".frameback/publish.json"));
    expect((await list()).settings).toBeNull();
    expect((await publish()).json).toMatchObject({ code: "no_connection", connection: null });
    await settings();
    expect((await settings({ connection: "company" })).json).toMatchObject({ code: "confirm_change", connection: "brand" });
    expect((await settings({ profile: "brand-b" })).json.code).toBe("confirm_change");
    expect((await settings({ connection: "company", confirmChange: true })).status).toBe(200);
    expect((await publish()).json).toMatchObject({ code: "no_connection", connection: "company" }); // a page left open
    expect((await settings({ connection: "nope", confirmChange: true })).json.code).toBe("no_connection");
    expect((await call("GET", "/api/publish")).json.connections).toEqual([
      { name: "brand", provider: "fake", source: "file", available: true },
      { name: "company", provider: "fake", source: "file", available: true },
    ]);
  });

  for (const how of ["disconnect and connect", "--replace"])
    it(`the same name with another key (${how}) is another connection: nothing is asked, sent or cancelled with it`, async () => {
      const OTHER = "other-key-0123456789";
      const keyed = new KeyedProvider();
      await restart(keyed as PublishProvider);
      const mine = keyed.of(KEY);
      const real = mine.publish.bind(mine);
      const scheduled = await settledPublication((await publish({ targets: [YT], when: new Date(clock + 3_600_000).toISOString() })).json.id);
      clock += 1000; // the list is ordered by date
      const partial = await settledPublication((await publish({ targets: [{ ...TT, text: "#fail" }] })).json.id);
      clock += 1000;
      mine.publish = async (c, p, key) => { await real(c, p, key); throw new Error("cut"); };
      const lost = await settledPublication((await publish()).json.id);

      const store = new ConnectionStore(home);
      if (how === "--replace") await store.add({ name: "brand", provider: "fake", key: OTHER }, { replace: true });
      else {
        await store.remove("brand");
        await store.add({ name: "brand", provider: "fake", key: OTHER });
      }
      mine.calls.length = 0;
      for (let i = 0; i < 3; i++) {
        const l = await refresh();
        expect(l.settings).toMatchObject({ connection: "brand", available: false });
        expect(l.refreshAfter).toBeNull();
        expect(l.publications.map((p: PublicationView) => [p.connectionMissing, p.canCancel, p.targets[0].state, p.targets[0].canRetry])).toEqual([[true, false, "checking", false], [true, false, "failed", false], [true, false, "scheduled", false]]);
        clock += 61_000;
      }
      const act = (a: string, body: object) => call("POST", `/api/project/publish/${a}`, { path: PROJECT, ...body });
      expect((await act("retry", { id: lost.id, account: "a-ig" })).json.code).toBe("not_failed");
      expect((await act("retry", { id: partial.id, account: "a-tt" })).json.code).toBe("no_connection");
      expect((await act("cancel", { id: scheduled.id })).json.code).toBe("no_connection");
      expect((await publish()).json.code).toBe("no_connection");
      expect((await settings()).json.code).toBe("confirm_change");
      expect([...mine.calls, ...keyed.of(OTHER).calls]).toEqual([]);
      expect((await settings({ confirmChange: true })).json.settings.available).toBe(true);
      expect((await publish()).json.code).toBe("already_published"); // the one in doubt still counts
      expect(keyed.of(OTHER).count("publish")).toBe(0);
    });

  it("a removed connection: the history stays, what is in progress cannot be asked", async () => {
    const id = (await publish()).json.id;
    await settledPublication(id);
    await new ConnectionStore(home).remove("brand");
    const l = await refresh();
    expect(l.settings.available).toBe(false);
    expect(l.publications[0]).toMatchObject({ connectionMissing: true, canCancel: false });
    expect(l.refreshAfter).toBeNull();
  });

  it("without connections nothing is asked to any provider and nothing leaves", async () => {
    await new ConnectionStore(home).remove("brand");
    const out = vi.spyOn(globalThis, "fetch");
    expect((await call("GET", "/api/publish")).json).toEqual({ connections: [], providers: [] });
    expect((await call("GET", "/api/publish/accounts?connection=brand")).json.code).toBe("no_connection");
    await list();
    await refresh();
    expect((await publish()).json.code).toBe("no_connection");
    expect(fake.calls).toEqual([]);
    expect(out).not.toHaveBeenCalled();
  });

  it("the fake provider needs FRAMEBACK_FAKE_PROVIDER=1; its saved connection is useless without it", async () => {
    for (const env of [{}, { FRAMEBACK_FAKE_PROVIDER: "" }, { FRAMEBACK_FAKE_PROVIDER: "true" }, { FRAMEBACK_FAKE_PROVIDER: "0" }]) expect([...builtinProviders(env).keys()]).toEqual(["zernio"]);
    expect([...builtinProviders({ FRAMEBACK_FAKE_PROVIDER: "1" }).keys()]).toEqual(["zernio", "fake"]);
    vi.stubEnv("FRAMEBACK_FAKE_PROVIDER", ""); // also when whoever runs the tests has it on
    await restart(null);
    expect((await call("GET", "/api/publish")).json).toEqual({ connections: [{ name: "brand", provider: "fake", source: "file", available: false }], providers: [] });
    expect((await publish()).json.code).toBe("provider_unavailable");
  });
});

describe("the same file again (BL-138)", () => {
  const OTHER = "other-key-0123456789";
  const validate = async (extra = {}) => (await call("POST", "/api/project/publish/validate", draft(extra))).json;
  /** `brand` made again with a key that gives the same accounts, with other ids and the names `rename` says. */
  async function reconnected(rename = (n: string) => n) {
    const keyed = new KeyedProvider();
    const other = keyed.of(OTHER);
    other.listAccounts = async () => {
      const l = await new FakeProvider().listAccounts({ key: OTHER } as ProviderContext);
      return { ...l, accounts: l.accounts.map((a) => ({ ...a, id: `n-${a.id}`, name: rename(a.name) })) };
    };
    await restart(keyed as PublishProvider);
    const replace = async () => {
      await new ConnectionStore(home).add({ name: "brand", provider: "fake", key: OTHER }, { replace: true });
      expect((await settings({ confirmChange: true })).status).toBe(200);
    };
    return { mine: keyed.of(KEY), other, replace };
  }

  it("another connection with another id for the account: warned, and sent only if that duplicate is accepted", async () => {
    const { mine, other, replace } = await reconnected((n) => n.toUpperCase());
    const real = mine.publish.bind(mine);
    mine.publish = async (c, p, key) => { await real(c, p, key); throw new Error("cut"); };
    const lost = await settledPublication((await publish()).json.id);
    await replace();
    const targets = [{ ...IG, account: "n-a-ig" }];
    const v = await validate({ targets });
    expect(v).toMatchObject({ ok: true, duplicates: [{ account: "n-a-ig", publication: lost.id, accountName: "@brand.a", connection: "brand", state: "checking", certain: false }] });
    expect(v.problems).toContainEqual(expect.objectContaining({ account: "n-a-ig", code: "duplicate", blocking: false }));
    const r = await publish({ targets });
    expect([r.status, r.json.code, r.json.duplicates]).toEqual([409, "already_published", v.duplicates]);
    expect(other.count("publish")).toBe(0);
    expect((await publish({ targets, allowDuplicates: [{ account: "n-a-ig", publication: lost.id }] })).status).toBe(202);
  });

  it("the visible name changed: the same network under another connection still asks; another network does not", async () => {
    const { replace } = await reconnected(() => "@renamed");
    const first = await settledPublication((await publish()).json.id);
    await replace();
    expect((await validate({ targets: [{ ...IG, account: "n-a-ig" }] })).duplicates).toMatchObject([{ publication: first.id }]);
    expect((await validate({ targets: [{ ...TT, account: "n-a-tt" }] })).duplicates).toEqual([]);
    expect((await publish({ targets: [{ ...TT, account: "n-a-tt" }] })).status).toBe(202);
  });

  it("another account of the same connection is not a duplicate", async () => {
    await settledPublication((await publish()).json.id);
    expect((await settings({ profile: "brand-b", confirmChange: true })).status).toBe(200);
    expect((await validate({ targets: [{ ...IG, account: "b-ig" }] })).duplicates).toEqual([]);
  });

  it("on the same account: only naming the publication it repeats, and never twice by a second click", async () => {
    const first = await settledPublication((await publish({ targets: [IG, TT] })).json.id);
    await refresh();
    const allow = (account: string, publication = first.id) => ({ account, publication });
    for (const allowDuplicates of [undefined, [], [allow("a-tt")], [allow("a-ig", "pub-000000000000000000000000")]]) {
      const r = await publish({ allowDuplicates });
      expect(r.json).toMatchObject({ code: "already_published", duplicates: [{ account: "a-ig", publication: first.id, state: "published", certain: true, url: expect.stringMatching(/^https/) }] });
    }
    expect((await publish({ allowDuplicates: true })).status).toBe(400);
    const body = request({ allowDuplicates: [allow("a-ig")] });
    const rs = await Promise.all([body, body, { ...body, requestId: randomUUID() }].map((b) => call("POST", "/api/project/publish", b)));
    const out = rs.filter((r) => r.status < 300);
    expect(new Set(out.map((r) => r.json.id)).size).toBe(1);
    await settledPublication(out[0]!.json.id);
    expect(fake.count("publish")).toBe(2);
    expect((await publish({ allowDuplicates: [allow("a-ig")] })).json.duplicates).toMatchObject([{ publication: out[0]!.json.id }]);
  });

  it("a confirmation already used without the duplicate is not taken for the second one", async () => {
    const body = request();
    const first = (await call("POST", "/api/project/publish", body)).json;
    expect((await call("POST", "/api/project/publish", { ...body, allowDuplicates: [{ account: "a-ig", publication: first.id }] })).json.code).toBe("request_reused");
  });

  for (const inPlace of [true, false])
    it(`the second one failed: its retry keeps what was accepted, nothing more (${inPlace ? "in place" : "new publication"})`, async () => {
      if (!inPlace) await restart(without(fake, "retry"));
      const first = await settledPublication((await publish()).json.id);
      const second = await settledPublication((await publish({ targets: [{ ...IG, text: "#fail" }], allowDuplicates: [{ account: "a-ig", publication: first.id }] })).json.id);
      const third = await settledPublication((await publish({ allowDuplicates: [{ account: "a-ig", publication: first.id }] })).json.id);
      const retry = (extra = {}) => call("POST", "/api/project/publish/retry", { path: PROJECT, id: second.id, account: "a-ig", ...extra });
      expect((await retry()).json).toMatchObject({ code: "already_published", duplicates: [{ publication: third.id }] });
      expect((await retry({ allowDuplicates: [{ account: "a-ig", publication: third.id }] })).status).toBe(200);
    });
});

describe("'I looked, it did not go out' (BL-138)", () => {
  const act = (a: string, id: string, extra = {}, headers = {}) => call("POST", `/api/project/publish/${a}`, { path: PROJECT, id, account: "a-ig", ...extra }, headers);
  const close = (id: string, headers = {}) => act("close", id, { confirm: true }, headers);
  /** IG in doubt, with a provider that cannot say whether it arrived. */
  async function inDoubt() {
    await restart(without(fake, "find"));
    const real = fake.publish.bind(fake);
    fake.publish = async () => { throw new Error("cut"); };
    const p = await settledPublication((await publish()).json.id);
    fake.publish = real;
    expect(p.targets[0]).toMatchObject({ state: "checking", canClose: true, canRetry: false, closedByOwner: null });
    return p.id;
  }

  it("closes that network as the owner's decision, with who and when; then it may be sent again", async () => {
    const id = await inDoubt();
    expect((await act("close", id)).status).toBe(400); // without confirm
    const r = await close(id);
    expect(r.status).toBe(200);
    expect(r.json.targets[0]).toMatchObject({ state: "failed", error: { code: "closed_by_owner" }, closedByOwner: { at: new Date(clock).toISOString(), by: "local" }, canClose: false, canRetry: true });
    expect((await close(id)).json.code).toBe("not_in_doubt");
    const again = await act("retry", id);
    expect(again.json).toMatchObject({ retryOf: id });
    expect((await act("retry", id)).json.code).toBe("already_published");
  });

  it("only that network, and only the ones in doubt", async () => {
    fake.publish = async () => ({ ref: "r1", targets: [{ account: "a-yt", state: "published" }] });
    const id = (await publish({ targets: [IG, TT, YT] })).json.id;
    await settledPublication(id);
    fake.status = async () => { throw new Error("down"); }; // the provider does not answer: the owner still may
    expect(states((await close(id)).json)).toEqual({ "a-ig": "failed", "a-tt": "checking", "a-yt": "published" });
    expect((await act("close", id, { account: "a-yt", confirm: true })).json.code).toBe("not_in_doubt");
  });

  it("the provider is asked first: if it did go out, there is nothing to close", async () => {
    const real = fake.publish.bind(fake);
    fake.publish = async (c, p, key) => { await real(c, p, key); throw new Error("cut"); };
    const id = (await publish()).json.id;
    await settledPublication(id);
    expect((await close(id)).json.targets[0]).toMatchObject({ state: "published", closedByOwner: null });
  });

  it("the provider says later that it did go out: the record shows it and nothing more can be sent", async () => {
    const answer = { found: null as ProviderResult | null };
    fake.publish = async () => { throw new Error("cut"); };
    fake.find = async () => answer.found;
    const id = (await publish()).json.id;
    await settledPublication(id);
    expect((await close(id)).json.targets[0].state).toBe("failed");
    expect((await list()).refreshAfter).toBe(600); // still asked about, without hurry
    answer.found = { ref: "r9", targets: [{ account: "a-ig", state: "published", url: "https://www.instagram.com/p/9/" }] };
    clock += 601_000;
    expect((await refresh()).publications[0].targets[0]).toMatchObject({ state: "published", url: "https://www.instagram.com/p/9/", error: null, canRetry: false, closedByOwner: { by: "local" } });
    expect((await act("retry", id)).json.code).toBe("not_failed");
    expect((await publish()).json.code).toBe("already_published");
  });

  it("the provider confirms that it is not there: certain, and no longer asked", async () => {
    fake.publish = async () => { throw new Error("cut"); };
    const id = (await publish()).json.id;
    await settledPublication(id);
    await close(id);
    clock += 61_000;
    const l = await refresh();
    expect(l.publications[0].targets[0]).toMatchObject({ state: "failed", error: { code: "not_sent" }, closedByOwner: { by: "local" } });
    expect(l.refreshAfter).toBeNull();
  });

  it("not while some server may still be sending it", async () => {
    fake.publish = () => new Promise(() => undefined);
    const id = (await publish()).json.id;
    expect((await close(id)).json.code).toBe("still_sending");
    await restart();
    expect((await list()).publications[0]!.targets[0]).toMatchObject({ state: "checking", canClose: false });
    expect((await close(id)).json).toMatchObject({ code: "still_sending", retryAfter: expect.any(Number) });
    clock += 62 * 60_000;
    expect((await close(id)).json.targets[0].state).toBe("failed");
  });
});

describe("what changes while something slow is awaited (BL-138)", () => {
  type Op = "status" | "listAccounts" | "publish" | "retry" | "cancel";
  /** The next call to `op` stops, before or after the provider did it, until `release`. */
  function pause(op: Op, after = false) {
    let release = () => {};
    let reached = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const at = new Promise<void>((r) => (reached = r));
    const target = fake as unknown as Record<Op, (...a: unknown[]) => Promise<unknown>>;
    const real = target[op].bind(fake);
    target[op] = async (...a) => {
      target[op] = real;
      const early = after ? await real(...a) : null;
      reached();
      await gate;
      return after ? early : real(...a);
    };
    return { release, at };
  }
  const hour = (n: number) => new Date(clock + n * 3_600_000).toISOString();
  const act = (a: string, id: string, extra = {}) => call("POST", `/api/project/publish/${a}`, { path: PROJECT, id, account: "a-ig", ...extra });
  async function failedIG(others: object[] = []) {
    const { id } = await settledPublication((await publish({ targets: [{ ...IG, text: "#fail" }, ...others], when: hour(5) })).json.id);
    const real = fake.publish.bind(fake);
    fake.publish = (c, p, key) => real(c, { ...p, targets: p.targets.map((t) => ({ ...t, text: "ok" })) }, key); // it fails only once
    return id;
  }

  const kinds = { "in place": () => ({}), "new date": () => ({ when: hour(9) }), now: () => ({ when: null }) };
  for (const [first, a] of Object.entries(kinds))
    for (const [second, b] of Object.entries(kinds))
      for (const op of ["status", "listAccounts", "publish", "retry"] as const) {
        if (op === (first === "in place" ? "publish" : "retry") || (op === "listAccounts" && first === "in place")) continue; // it never calls it
        it(`two retries of one network: '${first}' stopped in ${op}, then '${second}' → one goes out`, async () => {
          const id = await failedIG();
          const sent = () => fake.count("publish") - 1 + fake.count("retry");
          const p = pause(op);
          const one = act("retry", id, a());
          await p.at;
          const two = await act("retry", id, b());
          p.release();
          // (a retry that finds it already went out answers its state, 200, and sends nothing)
          const codes = [(await one).status, two.status].sort();
          expect(op === "status" ? codes[0] : codes).toEqual(op === "status" ? 200 : [200, 409]);
          for (const r of (await list()).publications) await settledPublication(r.id);
          expect(sent()).toBe(1);
        });
      }

  it("closed by the owner, retried, and meanwhile the provider says it did go out: not sent", async () => {
    let found: ProviderResult | null = null;
    const real = fake.publish.bind(fake);
    fake.publish = async () => { throw new Error("cut"); };
    fake.find = async () => found;
    const id = (await settledPublication((await publish()).json.id)).id;
    expect((await act("close", id, { confirm: true })).status).toBe(200);
    fake.publish = real;
    const p = pause("listAccounts");
    const retry = act("retry", id);
    await p.at;
    found = { ref: "r9", targets: [{ account: "a-ig", state: "published" }] };
    clock += 601_000;
    expect(states((await refresh()).publications[0])).toEqual({ "a-ig": "published" });
    p.release();
    expect((await retry).json.code).toBe("not_failed");
    expect(fake.count("publish")).toBe(0);
  });

  it("the date passes, or the connection is replaced, while the accounts are read: not sent", async () => {
    let p = pause("listAccounts");
    const late = publish({ when: hour(1) });
    await p.at;
    clock += 2 * 3_600_000;
    p.release();
    expect((await late).json).toMatchObject({ code: "problems", problems: expect.arrayContaining([expect.objectContaining({ code: "past_date" })]) });

    // after the first check of the date, with the connection
    p = pause("listAccounts");
    const other = publish();
    await p.at;
    await new ConnectionStore(home).add({ name: "brand", provider: "fake", key: "other-key-0123456789" }, { replace: true });
    p.release();
    expect((await other).json.code).toBe("no_connection");
    expect(fake.count("publish")).toBe(0);
  });

  it("the date passes between the checks and the lock: not sent", async () => {
    const real = fake.validate.bind(fake);
    fake.validate = async (c, o) => { clock += 2 * 3_600_000; return real(c, o); };
    expect((await publish({ when: hour(1) })).json).toMatchObject({ code: "problems", problems: [{ code: "past_date" }] });
    expect(fake.count("publish")).toBe(0);
  });

  for (const [what, change, code] of [
    ["the final is reopened", () => call("POST", "/api/project/final/reopen", { path: PROJECT, file: V01 }), "final_reopened"],
    ["its date passes", async () => void (clock += 6 * 3_600_000), "choose_date"],
    ["a record becomes unreadable", () => fs.writeFile(P(".frameback/publications/pub-bad.json"), "{"), "unreadable_record"],
    ["the connection goes", () => new ConnectionStore(home).remove("brand"), "no_connection"],
  ] as const)
    it(`a retry in place, and ${what} just before it is committed: not sent`, async () => {
      const id = await failedIG();
      const proto = Publisher.prototype as unknown as { update: (...a: unknown[]) => Promise<unknown> };
      const real = proto.update;
      let n = 0;
      vi.spyOn(proto, "update").mockImplementation(async function (this: unknown, ...a: unknown[]) {
        if (++n === 2) await change(); // 1: what the provider said; 2: the retry
        return real.apply(this, a);
      });
      expect((await act("retry", id)).json.code).toBe(code);
      expect(fake.count("retry")).toBe(0);
    });

  /** IG in doubt and TT on its way, in one publication; `say` is what the provider answers from now on. */
  async function doubt() {
    const sent: string[] = [];
    const say = (...t: [string, ProviderResult["targets"][number]["state"]][]) => {
      fake.status = async () => ({ ref: "r1", targets: t.map(([account, state]) => ({ account, state })) });
    };
    fake.publish = async () => (sent.push("publish"), { ref: "r1", targets: [{ account: "a-tt", state: "publishing" }] });
    fake.retry = async () => (sent.push("retry"), { ref: "r1", targets: [{ account: "a-ig", state: "publishing" }] });
    const { id } = await settledPublication((await publish({ targets: [IG, TT] })).json.id);
    sent.length = 0;
    const close = () => act("close", id, { confirm: true });
    return { id, sent, say, close };
  }
  /** Asks the provider now with `fn` and holds its answer until `release`, which waits for `fn` to end. */
  async function held(fn: () => Promise<Reply>) {
    const p = pause("status", true);
    const r = fn();
    await p.at;
    return () => (p.release(), r);
  }
  const ask = () => call("POST", "/api/project/publish/refresh", { path: PROJECT });
  const ig = async (id: string) => (await list()).publications.find((p) => p.id === id)!.targets[0]!;

  for (const servers of [1, 2])
    for (const [kind, extra] of [["in place", () => ({})], ["new date", () => ({ when: hour(9) })]] as const)
      for (const [what, stale] of [["says it is not there", [["a-ig", "failed"], ["a-tt", "publishing"]]], ["only knows about another network", [["a-tt", "published"]]]] as const)
        it(`a retry (${kind}) that is told it went out believes it, though a refresh that ${what} was saved first (${servers} server)`, async () => {
          const { id, sent, say, close } = await doubt();
          say(["a-ig", "failed"]);
          expect((await close()).json.targets[0].state).toBe("failed");
          clock += 61_000;
          const first = s;
          say(...(stale as unknown as Parameters<typeof say>));
          const refreshed = await held(ask);
          if (servers === 2) await start();
          try {
            say(["a-ig", "published"], ["a-tt", "published"]);
            const retried = await held(() => act("retry", id, extra()));
            await refreshed();
            expect((await ig(id)).state).toBe("failed");
            const r = await retried();
            expect([r.status, r.json.targets[0].state, r.json.targets[0].canRetry]).toEqual([200, "published", false]);
            expect(sent).toEqual([]);
          } finally {
            if (servers === 2) await first.close();
          }
        });

  it("closing one that went out shows it, though another network changed meanwhile", async () => {
    const { id, say, close } = await doubt();
    say(["a-ig", "published"], ["a-tt", "publishing"]);
    const closed = await held(close);
    say(["a-tt", "published"]);
    await ask();
    expect((await closed()).json.targets).toMatchObject([{ state: "published", closedByOwner: null }, { state: "published" }]);
  });

  it("an old 'failed', 'not there' or 'on its way' does not undo what was learnt later", async () => {
    const { id, say } = await doubt();
    say(["a-ig", "failed"]);
    await ask();
    clock += 61_000;
    const no = await held(ask);
    say(["a-ig", "publishing"]);
    const going = await held(ask);
    say(["a-ig", "published"]);
    await ask();
    await no();
    await going();
    expect((await ig(id)).state).toBe("published");
  });

  for (const old of ["published", "failed"] as const)
    it(`an answer about the previous send ('${old}') is not taken for the new one, and a retry based on it is refused`, async () => {
      const { id, sent, say } = await doubt();
      say(["a-ig", "failed"]);
      await ask();
      clock += 61_000;
      await ask();
      expect((await ig(id)).state).toBe("failed");
      say(["a-ig", old]);
      const stale = await held(ask);
      const staleRetry = await held(() => act("retry", id));
      say(["a-ig", "failed"]);
      fake.retry = async () => { sent.push("retry"); throw new Error("cut"); };
      expect((await act("retry", id)).json.targets[0].state).toBe("checking");
      await stale();
      expect((await ig(id)).state).toBe("checking");
      await ask();
      clock += 61_000;
      await ask();
      expect((await ig(id)).state).toBe("failed"); // the second send, for certain
      expect((await staleRetry()).json.code).toBe("not_failed");
      expect(sent).toEqual(["retry"]);
    });

  it("an answer to a cancel older than a retry does not bring the old failure back", async () => {
    const id = await failedIG([YT]);
    const p = pause("cancel", true);
    const cancel = call("POST", "/api/project/publish/cancel", { path: PROJECT, id });
    await p.at;
    expect((await act("retry", id)).status).toBe(200);
    p.release();
    const r = (await cancel).json;
    expect(r.targets[0].state).not.toBe("failed");
    expect(r.targets[1].state).toBe("cancelled");
  });
});

describe("what is scheduled (BL-138)", () => {
  it("a server that died while retrying one network blocks cancelling another for a moment, not an hour, and says why", async () => {
    const when = new Date(clock + 24 * 3_600_000).toISOString();
    const id = (await publish({ targets: [{ ...IG, text: "#fail" }, YT], when })).json.id;
    await settledPublication(id);
    fake.retry = () => new Promise(() => undefined);
    void call("POST", "/api/project/publish/retry", { path: PROJECT, id, account: "a-ig" }).catch(() => undefined);
    await vi.waitFor(async () => expect(states((await list()).publications[0]!)["a-ig"]).toBe("sending"));
    await restart();
    const cancel = () => call("POST", "/api/project/publish/cancel", { path: PROJECT, id });
    const r = await cancel();
    expect(r.json).toMatchObject({ code: "still_sending", retryAfter: 90 });
    clock += 91_000;
    expect(states((await cancel()).json)).toEqual({ "a-ig": "checking", "a-yt": "cancelled" });
  });

  it("reopening a final says what that piece has scheduled, and cancels nothing", async () => {
    const reopen = async () => (await call("POST", "/api/project/final/reopen", { path: PROJECT, file: V01 })).json;
    const keep = () => call("POST", "/api/project/final/keep", { path: PROJECT, file: V01 });
    expect(await reopen()).toMatchObject({ changed: true, scheduled: { publications: [], complete: true } });
    expect((await keep()).json.scheduled).toBeUndefined();
    await settledPublication((await publish({ targets: [TT] })).json.id); // not scheduled
    const when = new Date(clock + 3_600_000).toISOString();
    const id = (await publish({ when })).json.id;
    await settledPublication(id);
    for (const changed of [true, false])
      expect(await reopen()).toMatchObject({ changed, scheduled: { complete: true, publications: [{ id, when, canCancel: true, targets: [{ account: "a-ig", state: "scheduled" }] }] } });
    expect(states((await list()).publications.find((p) => p.id === id)!)).toEqual({ "a-ig": "scheduled" });
    await keep();
    await fs.writeFile(P(".frameback/publications/pub-bad.json"), "{");
    expect((await reopen())).toMatchObject({ changed: true, scheduled: { complete: false, publications: [{ id }] } });
    await fs.rm(P(".frameback/publications/pub-bad.json"));
    await fs.writeFile(path.join(home, "publish.json"), "{");
    expect(await reopen()).toMatchObject({ changed: false, scheduled: { complete: true, publications: [{ id, when, canCancel: false, targets: [{ state: "scheduled" }] }] } });
  });

  it("reopening does not wait for a busy connections folder", async () => {
    const id = (await settledPublication((await publish({ when: new Date(clock + 3_600_000).toISOString() })).json.id)).id;
    vi.stubEnv("FRAMEBACK_PUBLISH_CONNECTION_NEW", "fake:new-key-0123456");
    try {
      const lock = path.join(home, "publish-env.json.lock");
      await fs.writeFile(lock, "");
      const t = performance.now();
      const r = await call("POST", "/api/project/final/reopen", { path: PROJECT, file: V01 });
      expect(performance.now() - t).toBeLessThan(2500); // waiting for that lock takes 3 s
      expect(r.json.scheduled).toMatchObject({ complete: true, publications: [{ id, canCancel: true }] });
      await fs.rm(lock);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("who may publish", () => {
  const ROUTES: [string, string, unknown?][] = [
    ["GET", "/api/publish"],
    ["GET", "/api/publish/accounts?connection=brand"],
    ["GET", `/api/project/publish?${q}`],
    ["PUT", "/api/project/publish/settings", {}],
    ["POST", "/api/project/publish", {}],
    ["GET", `/api/project/publish/posts?${q}`],
    ...["validate", "refresh", "cancel", "retry", "close", "metrics", "link", "unlink"].map((a): [string, string, unknown] => ["POST", `/api/project/publish/${a}`, {}]),
  ];

  it("a reviewer gets 403 everywhere and learns nothing", async () => {
    await settledPublication((await publish()).json.id);
    const Cookie = `${shareCookieName(s.share!)}=${s.share!.key}`;
    for (const [m, p, body] of ROUTES) {
      for (const route of [p, p.replace("/api", "/API")]) {
        const r = await call(m, route, body, { Host: TS_NAME, Cookie });
        expect(r.status, `${m} ${route}`).toBe(403);
        expect(r.text).not.toMatch(/brand|fake|pub-/);
      }
      expect((await call(m, p, body, { Host: TS_NAME })).status).toBe(401);
    }
    expect((await call("GET", "/api/reviews", undefined, { Host: TS_NAME, Cookie })).text).not.toMatch(/brand|publish/);
  });

  it("the owner from another device may: owner link and paired device; a foreign page may not", async () => {
    const store = new DeviceStore(home);
    const paired = await store.redeem((await store.createPairing()).code);
    const cookies = [`${ownerCookieName(s.share!)}=${s.share!.ownerKey}`, `${DEVICE_COOKIE}=${(paired as { token: string }).token}`];
    const targets = [[IG], [TT]];
    for (const [i, Cookie] of cookies.entries()) {
      const r = await publish({ targets: targets[i] }, { Host: TS_NAME, Cookie });
      expect(r.status).toBe(202);
      expect(r.json.by).toBe("owner");
      await settledPublication(r.json.id);
    }
    expect((await publish({ targets: [YT] }, { Origin: "https://evil.example" })).status).toBe(403);
  });
});

describe("the key", () => {
  it("is in no answer, log, event, error or project file, whatever the provider does with it", async () => {
    const log: string[] = [];
    for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((c) => (log.push(String(c)), true));
    for (const m of ["log", "error", "warn"] as const) vi.spyOn(console, m).mockImplementation((...a) => void log.push(a.join(" ")));
    const leaks = [KEY, encodeURIComponent(KEY), Buffer.from(KEY).toString("base64"), Buffer.from(KEY).toString("base64url")];

    for (const leak of leaks) {
      const clone = new TestProvider();
      await restart(clone);
      const accounts = await clone.listAccounts({ key: KEY, signal: new AbortController().signal });
      clone.listAccounts = async () => ({ ...accounts, accounts: accounts.accounts.map((a) => ({ ...a, name: `${a.name} ${leak}` })) });
      clone.validate = async () => [{ account: null, code: "note", message: `Bearer ${leak}`, blocking: false }];
      clone.publish = async () => { throw new ProviderError("rejected", `401 for ${leak} at /Users/someone/x/file.mp4`); };
      await call("GET", "/api/publish/accounts?connection=brand");
      await call("POST", "/api/project/publish/validate", draft());
      const failed = await settledPublication((await publish()).json.id);
      expect(failed.targets[0].error!.message).toBe("401 for [key] at <path>");
      clone.publish = async () => ({ ref: "r1", targets: [{ account: "a-ig", state: "failed", url: `https://example.com/?k=${leak}`, error: { code: "rejected", message: leak } }] });
      const second = await settledPublication((await publish()).json.id);
      clone.status = async () => { throw Object.assign(new Error(leak), { cause: leak }); };
      expect((await call("POST", "/api/project/publish/retry", { path: PROJECT, id: second.id, account: "a-ig" })).status).toBe(502);
      clone.listAccounts = async () => { throw new Error(leak); };
      expect((await publish()).status).toBe(502);
      clone.listAccounts = async () => { throw new ProviderError("reconnect", leak); };
      expect((await publish()).json).toEqual({ error: "[key]", code: "reconnect" });
    }
    // a damaged file: the parser's own message would quote it
    await fs.writeFile(path.join(home, "publish.json"), `{"connections":[{"key":"${KEY}" oops`);
    for (const p of ["/api/publish", `/api/project/publish?${q}`]) expect((await call("GET", p)).json.code).toBe("no_connection");

    const files: string[] = [];
    const walk = async (d: string) => {
      for (const e of await fs.readdir(d, { withFileTypes: true })) await (e.isDirectory() ? walk(path.join(d, e.name)) : fs.readFile(path.join(d, e.name), "utf8").then((t) => files.push(t)));
    };
    await walk(path.join(tmp, "root"));
    expect(files.some((f) => f.includes("idempotencyKey"))).toBe(true); // the records were read
    expect(files.some((f) => f.includes("review.opened"))).toBe(true); // and the events
    for (const text of [...seen, ...log, ...files]) for (const leak of leaks) expect(text).not.toContain(leak);
  }, 20_000);
});

describe("BL-135: a record acts only if this Frameback signed it for this project", () => {
  const dir = () => P(".frameback/publications");
  const file = (id: string) => path.join(dir(), `${id}.json`);
  const read = async (id: string) => JSON.parse(await fs.readFile(file(id), "utf8"));
  const act = (op: string, body: object) => call("POST", `/api/project/publish/${op}`, { path: PROJECT, ...body });
  const one = async (id: string) => (await list()).publications.find((p) => p.id === id)!;
  const scheduled = async () => (await settledPublication((await publish({ when: new Date(clock + 3_600_000).toISOString() })).json.id)).id;
  /** every action refused, nothing asked to the provider, and it still counts as a possible duplicate */
  async function inert(id: string) {
    const calls = fake.calls.length;
    for (const [op, body] of [["retry", { id, account: "a-ig" }], ["cancel", { id }], ["close", { id, account: "a-ig", confirm: true }]] as const) {
      const r = await act(op, body);
      expect([op, r.status, r.json.code]).toEqual([op, 409, "foreign_record"]);
      expect(r.json.error).toContain("not made by this Frameback");
    }
    const before = await fs.readFile(file(id), "utf8");
    await refresh();
    expect(fake.calls.slice(calls)).toEqual([]);
    expect(await fs.readFile(file(id), "utf8")).toBe(before);
    const p = await one(id);
    expect(p).toMatchObject({ foreign: true, canCancel: false });
    for (const t of p.targets) expect(t).toMatchObject({ canRetry: false, canClose: false, url: null, error: null });
  }

  it("a forged failed record never sends its text", async () => {
    const cancel = vi.spyOn(fake, "cancel");
    const id = (await publish({ targets: [IG, { ...TT, text: "x #fail" }] })).json.id;
    await settledPublication(id);
    await refresh(); // nothing left to ask about it
    const rec = await read(id);
    const forged = `pub-${"a".repeat(24)}`;
    for (const extra of [{}, { signature: undefined }, { signature: "0".repeat(64) }, { signature: 7 }]) {
      await fs.writeFile(file(forged), JSON.stringify({ ...rec, id: forged, ref: null, ...extra, targets: [{ ...rec.targets[0], state: "failed", text: "not yours", url: null, error: { code: "rejected", message: "call this number" } }] }));
      await inert(forged);
    }
    expect((await one(id)).foreign).toBe(false);
    expect(fake.count("publish")).toBe(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("any change of a signed one, and a copy under another id or in another project, stop it", async () => {
    const id = await scheduled();
    const rec = await read(id);
    const text = await fs.readFile(file(id), "utf8");
    expect(await one(id)).toMatchObject({ foreign: false, canCancel: true });
    for (const change of [{ ref: "fake-9" }, { connectionId: `con-${"0".repeat(24)}` }, { when: null }, { idempotencyKey: "other" }, { video: { ...rec.video, sha256: sha("x") } }, { targets: [{ ...rec.targets[0], text: "other" }] }, { targets: [{ ...rec.targets[0], options: { aiContent: true } }] }, { somethingNew: 1 }]) {
      await fs.writeFile(file(id), JSON.stringify({ ...rec, ...change }));
      await inert(id);
    }
    const copy = `pub-${"b".repeat(24)}`;
    await fs.writeFile(file(copy), JSON.stringify({ ...rec, id: copy }));
    await inert(copy);
    await fs.rm(file(copy));
    await fs.writeFile(file(id), text);
    expect(await one(id)).toMatchObject({ foreign: false, canCancel: true });

    const other = "2026-11-21_demo_plaza";
    await fs.cp(proj, path.join(tmp, "root", other), { recursive: true });
    const r = await call("POST", "/api/project/publish/cancel", { path: other, id });
    expect([r.status, r.json.code]).toEqual([409, "foreign_record"]);
    expect((await act("cancel", { id })).status).toBe(200);
  });

  it("it still counts as a possible duplicate, without its link, and cannot pass for a confirmation or a retry", async () => {
    const id = (await publish()).json.id;
    await settledPublication(id);
    await refresh();
    const { signature: _s, ...rec } = await read(id);
    const requestId = randomUUID();
    await fs.writeFile(file(id), JSON.stringify({ ...rec, requestId, retryOf: `pub-${"c".repeat(24)}` }));
    expect(await one(id)).toMatchObject({ foreign: true, requestId: "", retryOf: null });
    const r = await publish({ requestId });
    expect(r.json).toMatchObject({ code: "already_published", duplicates: [{ publication: id, certain: false, foreign: true, url: null }] });
    rec.targets[0].state = "failed"; // not believed
    await fs.writeFile(file(id), JSON.stringify(rec));
    expect((await publish()).json).toMatchObject({ code: "already_published", duplicates: [{ publication: id, state: "checking" }] });
    expect((await publish({ allowDuplicates: [{ account: "a-ig", publication: id }] })).status).toBe(202);
  });

  it("another Mac with the same project only reads it, and says what may be scheduled when the final is reopened", async () => {
    const id = await scheduled();
    const text = await fs.readFile(file(id), "utf8");
    const own = home;
    home = path.join(tmp, "home-2");
    await new ConnectionStore(home).add({ name: "brand", provider: "fake", key: KEY });
    await restart();
    await inert(id);
    const reopened = await call("POST", "/api/project/final/reopen", { path: PROJECT, file: V01 });
    expect(reopened.json.scheduled).toMatchObject({ complete: true, publications: [{ id, foreign: true, canCancel: false }] });
    expect(await fs.readFile(file(id), "utf8")).toBe(text);
    home = own;
    await restart();
    expect((await act("cancel", { id })).status).toBe(200);
  });

  it("an older signed version of the same record: the provider is asked before sending, and nothing goes out twice", async () => {
    const id = (await publish({ targets: [IG, { ...TT, text: "x #fail" }] })).json.id;
    await settledPublication(id);
    const old = await fs.readFile(file(id), "utf8"); // signed, a-tt failed
    await act("retry", { id, account: "a-tt" });
    expect(states((await refresh()).publications[0])).toEqual({ "a-ig": "published", "a-tt": "published" });
    await fs.writeFile(file(id), old);
    const r = await act("retry", { id, account: "a-tt" });
    expect(r.json.targets.find((t: { account: string }) => t.account === "a-tt").state).toBe("published");
    expect([fake.count("retry"), fake.count("publish")]).toEqual([1, 1]);
  });

  it("the secret: made on first use, 0600, out of the project and of every answer; damaged or not writable, nothing is sent", async () => {
    const secretFile = path.join(home, "publish-signature.json");
    await expect(fs.stat(secretFile)).rejects.toThrow();
    const id = await scheduled();
    expect((await fs.stat(secretFile)).mode & 0o777).toBe(0o600);
    const { secret } = JSON.parse(await fs.readFile(secretFile, "utf8"));
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    const { signature } = await read(id);
    expect(seen.join()).not.toContain(secret);
    expect(seen.join()).not.toContain(signature);
    for (const f of await fs.readdir(proj, { recursive: true, withFileTypes: true })) if (f.isFile()) {
      const text = await fs.readFile(path.join(f.parentPath, f.name), "utf8").catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return ""; throw e; }); // a lock or a temp file may be gone by now
      expect(text).not.toContain(secret);
    }
    expect((await act("cancel", { id })).status).toBe(200);

    await fs.writeFile(secretFile, "{");
    const before = await fs.readdir(dir());
    const r = await publish({ allowDuplicates: [{ account: "a-ig", publication: id }] }); // it is foreign now
    expect([r.status, r.json.code]).toEqual([409, "signature_unavailable"]);
    expect(await fs.readdir(dir())).toEqual(before);
    expect(fake.count("publish")).toBe(1);
    expect(await fs.readFile(secretFile, "utf8")).toBe("{");
    expect((await one(id)).foreign).toBe(true);
  });

  it("links of another place are dropped when the provider answers and when a record is read", async () => {
    const id = (await publish()).json.id;
    await settledPublication(id);
    fake.status = async (_c, ref) => ({ ref, targets: [{ account: "a-ig", state: "published", url: "https://instagram.com.evil.example/x" }] });
    expect((await refresh()).publications[0].targets[0]).toMatchObject({ state: "published", url: null });
    expect((await read(id)).targets[0].url).toBeNull();
    fake.status = async (_c, ref) => ({ ref, targets: [{ account: "a-ig", state: "published", url: "https://www.instagram.com/reel/a/" }] });
    clock += 600_000;
    expect((await refresh()).publications[0].targets[0].url).toBe("https://www.instagram.com/reel/a/");
    const { signature: _s, ...rec } = await read(id);
    rec.targets[0].url = "https://www.tiktok.com/@x/video/1"; // of another network
    expect(Publication.parse(rec).targets[0].url).toBeNull();
  });

  it("a record with a date that is not one cannot be read; the dates Frameback writes can", async () => {
    const id = await scheduled();
    const { signature: _s, ...rec } = await read(id);
    const t = rec.targets[0];
    const bad = [{ when: "x" }, { when: "" }, { createdAt: "y" }, { createdAt: "x 1" }, { updatedAt: "y" }, { missingSince: "y" }, { sender: { id: "s", at: "y", until: rec.createdAt } }, { sender: { id: "s", at: rec.createdAt, until: "y" } }, { targets: [{ ...t, unconfirmedSince: "y" }] }, { targets: [{ ...t, closedByOwner: { at: "y", by: "owner" } }] }];
    for (const change of bad) {
      await fs.writeFile(file(id), JSON.stringify({ ...rec, ...change }));
      expect(await list(), JSON.stringify(change)).toMatchObject({ publications: [], unreadable: [`${id}.json`] });
    }
    for (const when of [null, new Date(0).toISOString(), new Date("9999-12-31T23:59:00-12:00").toISOString()]) expect(Publication.parse({ ...rec, when, sender: { id: "s", at: rec.createdAt, until: rec.createdAt }, missingSince: rec.createdAt, targets: [{ ...t, unconfirmedSince: rec.createdAt, closedByOwner: { at: rec.createdAt, by: "owner" } }] }).when).toBe(when);
  });

  it("refresh asks about four publications at a time, for all who look", async () => {
    let now = 0;
    let most = 0;
    for (let i = 0; i < 9; i++) {
      const known = (await list()).publications.map((p) => ({ account: "a-ig", publication: p.id }));
      await settledPublication((await publish({ allowDuplicates: known })).json.id);
    }
    const status = fake.status.bind(fake);
    fake.status = async (c, ref) => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 15));
      now--;
      return status(c, ref);
    };
    const [a] = await Promise.all([refresh(), refresh()]);
    expect(most).toBe(4);
    expect(a.publications.map((p: PublicationView) => p.targets[0].state)).toEqual(Array(9).fill("published"));
  });
});

describe("BL-143: collaborators and tagged people", () => {
  const people = { collaborators: ["creator.one", "brand_two"], userTags: ["friend"] };
  const file = (id: string) => P(`.frameback/publications/${id}.json`);
  const validate = (t: object) => call("POST", "/api/project/publish/validate", draft({ targets: [t] }));
  const codes = async (t: object) => (await validate(t)).json.problems.filter((p: { blocking: boolean }) => p.blocking).map((p: { code: string }) => p.code);

  it("the provider says where and how many; anything else is refused before sending", async () => {
    const caps = (await call("GET", "/api/publish")).json.providers[0].networks as { network: string; people?: { id: string; max: number }[] }[];
    expect(caps.map((n) => [n.network, n.people?.map((x) => [x.id, x.max])])).toEqual([["instagram", [["collaborators", 3], ["userTags", 20]]], ["tiktok", undefined], ["youtube", undefined]]);
    expect(await codes({ ...IG, ...people })).toEqual([]);
    expect(await codes({ ...TT, ...people })).toEqual(["people_not_supported", "people_not_supported"]);
    expect(await codes({ ...IG, collaborators: ["a1", "a2", "a3", "a4"] })).toEqual(["too_many_people"]);
    expect(await codes({ ...IG, userTags: ["a1", "a1"] })).toEqual(["repeated_person"]);
    for (const bad of ["@creator", "Creator", "a b", "a..b", ".a", "a.", "", "x".repeat(31), "https://www.instagram.com/a/", "<b>"]) expect((await validate({ ...IG, collaborators: [bad] })).status, bad).toBe(400);
  });

  it("they are sent as they were confirmed, kept in the signed record and in a retry; the same confirmation with others is another one", async () => {
    const sent: OutgoingPublication["targets"][] = [];
    const real = fake.publish.bind(fake);
    fake.publish = async (c, p, k) => (sent.push(p.targets), real(c, p, k));
    without(fake, "retry"); // a retry is a new publication
    const requestId = randomUUID();
    const body = { requestId, targets: [{ ...IG, ...people, text: "x #fail" }] };
    const id = (await publish(body)).json.id;
    expect((await settledPublication(id)).targets[0]).toMatchObject({ state: "failed", ...people });
    expect((await publish({ ...body, targets: [{ ...body.targets[0], collaborators: ["other"] }] })).json.code).toBe("request_reused");
    const again = await call("POST", "/api/project/publish/retry", { path: PROJECT, id, account: "a-ig" });
    expect(again.json).toMatchObject({ retryOf: id, targets: [people] });
    await settledPublication(again.json.id);
    expect(sent).toMatchObject([[people], [people]]);
    const rec = JSON.parse(await fs.readFile(file(again.json.id), "utf8"));
    rec.targets[0].collaborators = ["somebody.else"];
    await fs.writeFile(file(again.json.id), JSON.stringify(rec));
    expect((await list()).publications.find((p) => p.id === again.json.id)!.foreign).toBe(true);
  });

  it("who the network left out is told by name, and a forger cannot tell it", async () => {
    const id = (await publish({ targets: [{ ...IG, collaborators: ["creator.one", "dropped.person"] }] })).json.id;
    expect((await settledPublication(id)).targets[0]!.droppedCollaborators).toBeUndefined();
    const dropped = [{ username: "dropped.person", reason: "the fake network does not let this account collaborate" }];
    expect((await refresh()).publications[0].targets[0]).toMatchObject({ state: "published", droppedCollaborators: dropped });
    await restart();
    expect((await list()).publications[0]!.targets[0]).toMatchObject({ droppedCollaborators: dropped });
    const { signature: _s, ...rec } = JSON.parse(await fs.readFile(file(id), "utf8"));
    await fs.writeFile(file(id), JSON.stringify(rec));
    expect((await list()).publications[0]!.targets[0]!.droppedCollaborators).toBeUndefined();
  });

  it("a name left out twice in the answer is kept once", async () => {
    const real = fake.status.bind(fake);
    fake.status = async (c, ref) => { const r = await real(c, ref); r.targets[0]!.droppedCollaborators = [{ username: "left.out", reason: "one" }, { username: "other", reason: "" }, { username: "left.out", reason: "two" }]; return r; };
    const id = (await publish({ targets: [{ ...IG, collaborators: ["left.out", "other"] }] })).json.id;
    await settledPublication(id);
    expect((await refresh()).publications[0].targets[0].droppedCollaborators).toEqual([{ username: "left.out", reason: "one" }, { username: "other", reason: "" }]);
  });

  it("a record signed before this existed still acts: it is followed, signed again and cancelled", async () => {
    // the file as that version wrote it, signed here with its formula
    const when = new Date(clock + 3_600_000).toISOString();
    const first = (await publish({ when })).json.id;
    await settledPublication(first);
    const now = JSON.parse(await fs.readFile(file(first), "utf8"));
    const at = new Date(clock).toISOString();
    const old = {
      schemaVersion: 1, id: `pub-${"e".repeat(24)}`, requestId: "an-older-confirmation", createdAt: at, updatedAt: at, by: "owner", piece: "reel", connection: "brand", connectionId: now.connectionId, provider: "fake",
      video: { file: FINAL, sha256: sha("video-v01"), size: 9, from: V01, approvedAt: now.video.approvedAt }, cover: null, when, idempotencyKey: now.idempotencyKey, ref: now.ref, rev: 2, sender: null, missingSince: null, retryOf: null, allowDuplicates: [],
      targets: [{ account: "a-ig", text: "hola", options: { comments: true }, network: "instagram", accountName: "@brand.a", state: "scheduled", sends: 1, url: null, error: null, unconfirmedSince: null, closedByOwner: null }],
    };
    const { secret } = JSON.parse(await fs.readFile(path.join(home, "publish-signature.json"), "utf8"));
    const signature = createHmac("sha256", Buffer.from(secret, "hex")).update(JSON.stringify(["frameback.publication", await fs.realpath(proj), old])).digest("hex");
    await fs.rm(file(first));
    await fs.writeFile(file(old.id), `${JSON.stringify({ ...old, signature }, null, 2)}\n`);
    expect(await list()).toMatchObject({ unreadable: [], publications: [{ id: old.id, foreign: false, canCancel: true }] });
    expect((await refresh()).publications[0]).toMatchObject({ foreign: false, targets: [{ state: "scheduled" }] });
    expect(JSON.parse(await fs.readFile(file(old.id), "utf8"))).toEqual({ ...old, signature }); // nothing to change, nothing written
    const c = await call("POST", "/api/project/publish/cancel", { path: PROJECT, id: old.id });
    expect(c.json).toMatchObject({ foreign: false, targets: [{ state: "cancelled" }] });
    expect((await list()).publications[0]!.foreign).toBe(false);
  });
});
