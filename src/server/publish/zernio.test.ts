/**
 * BL-133 — the Zernio adapter against a local HTTP server that imitates its documented API v2. Nothing here reaches the
 * internet: the adapter gets the address of this server, and the last test proves that the real one only takes its hosts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { connectCommand } from "../../cli/publish.js";
import { PostFile, PostMetrics, PostSamples, ProviderAccounts, ProviderResult, RecentPosts, type PublicationView } from "../../core/index.js";
import * as S from "../../core/store.js";
import { startServer } from "../index.js";
import { ConnectionStore } from "./connections.js";
import { ProviderError, ProviderUnknownError, askProvider, builtinProviders, type MediaFile, type OutgoingPublication, type ProviderContext } from "./provider.js";
import { ZernioProvider } from "./zernio.js";

const KEY = "sk_canary_0123456789abcdef";
const IDEM = "11111111-2222-4333-8444-555555555555";
const VIDEO = Buffer.alloc(3 * 1024 * 1024, "v");
const HOUR = 3_600_000;
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

interface Hit { method: string; path: string; url: URL; headers: http.IncomingHttpHeaders; body: Buffer; json: any } // eslint-disable-line @typescript-eslint/no-explicit-any
type Handler = (hit: Hit, res: http.ServerResponse) => unknown;

/** One server for the API and the storage, on different paths, with every route replaceable. */
class FakeZernio {
  hits: Hit[] = [];
  posts: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  on: Record<string, Handler> = {};
  /** answers of these routes come from `on` once and then go back to normal */
  once: Record<string, Handler> = {};
  files = new Map<string, Buffer>();
  accounts = [
    { id: "acc-ig", platform: "instagram", username: "brand.a", displayName: "Brand A" },
    { id: "acc-tt", platform: "tiktok", username: "brand.a", displayName: "Brand A" },
    { id: "acc-yt", platform: "youtube", username: "UC123", displayName: "Brand A Channel" },
  ].map((a) => ({ ...a, profileId: "pro-a", status: "connected", isActive: true, needsReconnection: false, isEnabled: true }));
  limits: Record<string, unknown> = {
    "acc-ig": { platform: "instagram", canPostMore: true, quotaUsage: 1, quotaTotal: 100, quotaDurationSeconds: 86400 },
    "acc-tt": { platform: "tiktok", canPostMore: true, creator: {}, privacyLevels: [{ value: "PUBLIC_TO_EVERYONE" }, { value: "SELF_ONLY" }], postingLimits: { maxVideoDurationSec: 600, interactionSettings: { allow_comment: { enabled: true }, allow_duet: { enabled: true }, allow_stitch: { enabled: false } } } },
  };
  verify: unknown = { apiKeyId: "key-1", key: { id: "key-1", permission: "read-write", scope: "full", profileIds: [], disabledResourceGroups: [] }, user: { email: "someone@example.com" }, access: { disabledResourceGroups: [], readOnlyResourceGroups: [], readOnly: false, restricted: false } };
  private server = http.createServer((req, res) => void this.handle(req, res));
  base = "";

  async listen() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async close() {
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }
  count = (route: string) => this.hits.filter((h) => `${h.method} ${h.path}` === route).length;
  last = (route: string) => this.hits.filter((h) => `${h.method} ${h.path}` === route).at(-1)!;

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url!, this.base);
    const route = `${req.method} ${url.pathname.replace(/^\/v2/, "")}`;
    const early = this.on[`early ${req.method} ${url.pathname.split("/")[1]}`];
    const chunks: Buffer[] = [];
    if (early) return early({ method: req.method!, path: url.pathname, url, headers: req.headers, body: Buffer.alloc(0), json: null }, res);
    try {
      for await (const c of req) chunks.push(c as Buffer);
    } catch {
      return; // the client cut it
    }
    const body = Buffer.concat(chunks);
    const json = (() => { try { return JSON.parse(body.toString()); } catch { return null; } })();
    const hit: Hit = { method: req.method!, path: route.split(" ")[1], url, headers: req.headers, body, json };
    this.hits.push(hit);
    const custom = this.once[route] ?? this.on[route];
    delete this.once[route];
    if (custom) return custom(hit, res);
    this.normal(route, hit, res);
  }

  normal(route: string, h: Hit, res: http.ServerResponse) {
    const id = h.path.split("/")[2];
    const list = (data: unknown[]) => answer(res, 200, { data, pagination: { nextCursor: null, hasMore: false } });
    if (route.startsWith("PUT /storage/")) return void (this.files.set(h.path, h.body), res.writeHead(200).end());
    if (h.headers.authorization !== `Bearer ${KEY}`) return refuse(res, 401, "invalid_credentials");
    if (route === "GET /auth/verify") return answer(res, 200, this.verify);
    if (route === "GET /api-keys/key-1") return answer(res, 200, { id: "key-1", expiresAt: null });
    if (route === "GET /profiles") return list([{ id: "pro-a", name: "Brand A" }]);
    if (route === "GET /accounts") return list(this.accounts);
    if (h.path.endsWith("/publishing-limits")) return answer(res, 200, this.limits[id]);
    if (route === "POST /media/uploads") return answer(res, 201, { id: `up-${h.json.filename}`, uploadUrl: `${this.base}/storage/${h.json.filename}?X-Amz-Signature=sig-canary`, url: `https://media.zernio.com/temp/${h.json.filename}`, expiresIn: 3600 });
    if (h.path.endsWith("/complete")) return answer(res, 200, { id: h.path.split("/")[3], url: `https://media.zernio.com/temp/${h.path.split("/")[3].slice(3)}`, status: "completed" });
    if (route === "POST /posts/validations") return answer(res, 200, { valid: true, issues: [], destinations: [] });
    if (route === "POST /posts") return this.create(h, res);
    if (route === "GET /posts") return list(this.posts.filter((p) => p.externalId === h.url.searchParams.get("externalId")));
    const post = this.posts.find((p) => p.id === id);
    if (h.path.startsWith("/posts/") && !post) return refuse(res, 404, "post_not_found");
    if (route === `GET /posts/${id}`) return answer(res, 200, post);
    if (route === `DELETE /posts/${id}`) return void (this.posts.splice(this.posts.indexOf(post), 1), answer(res, 200, { id, deleted: true }));
    if (route === `POST /posts/${id}/retries`) return void (post.platforms.forEach((l: any) => l.status === "failed" && Object.assign(l, { status: "processing", error: null })), answer(res, 202, { id: `job_post_${id}`, status: "queued" })); // eslint-disable-line @typescript-eslint/no-explicit-any
    refuse(res, 404, "endpoint_not_found");
  }

  create(h: Hit, res: http.ServerResponse | null) {
    const post = {
      id: `post-${this.posts.length + 1}`,
      status: h.json.publishNow ? "publishing" : "scheduled",
      externalId: h.json.externalId,
      scheduledFor: h.json.scheduledFor ?? new Date().toISOString(),
      platforms: h.json.platforms.map((p: { accountId: string; platform: string }) => ({ id: "leg", accountId: p.accountId, platform: p.platform, status: h.json.publishNow ? "processing" : "pending", scheduledFor: null, platformPostUrl: null, error: null })),
    };
    this.posts.push(post);
    if (res) answer(res, h.json.publishNow ? 202 : 201, post);
  }
}
const answer = (res: http.ServerResponse, status: number, body: unknown, headers = {}) => void res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
const refuse = (res: http.ServerResponse, status: number, code: string, message = `no: ${code}`, details?: unknown, headers = {}) => answer(res, status, { error: { code, type: "x", message, param: null, details, requestId: "r", retryable: false } }, headers);

let z: FakeZernio;
let provider: ZernioProvider;
beforeEach(async () => {
  z = new FakeZernio();
  await z.listen();
  provider = new ZernioProvider({ api: `${z.base}/v2`, uploadAllowed: (u) => u.origin === z.base });
});
afterEach(() => z.close());

const media = (name: string, content: Buffer): MediaFile => ({ name, size: content.length, sha256: sha(content), open: () => Readable.from((function* () { for (let i = 0; i < content.length; i += 65536) yield content.subarray(i, i + 65536); })(), { objectMode: false }) });
const IG = { account: "acc-ig", network: "instagram" as const, text: "hola ig", options: {} };
const TT = { account: "acc-tt", network: "tiktok" as const, text: "hola tt", options: { visibility: "public", comments: true, duet: false, stitch: false, previewConfirmed: true, consentGiven: true } };
const YT = { account: "acc-yt", network: "youtube" as const, text: "hola yt", title: "Demo", options: { visibility: "unlisted", madeForKids: false } };
const out = (o: Partial<OutgoingPublication> = {}): OutgoingPublication => ({ video: media("client_reel_final.mp4", VIDEO), duration: 30, cover: null, when: null, profile: "pro-a", targets: [IG, TT, YT], ...o });
const ask = <T>(call: (ctx: ProviderContext) => Promise<T>, ms = 20_000) => askProvider(KEY, ProviderResult.nullable(), ms, call);
const publish = (o: Partial<OutgoingPublication> = {}, ms?: number) => ask((ctx) => provider.publish(ctx, out(o), IDEM), ms);
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error("it should have failed"); }, (e) => e as ProviderError);
const states = (r: ProviderResult | null) => Object.fromEntries(r!.targets.map((t) => [t.account, t.state]));
const certain = async (p: Promise<unknown>, text: RegExp, code = "rejected") => {
  const e = await failure(p);
  expect(e).toBeInstanceOf(ProviderError);
  expect([e.code, e.message]).toEqual([code, expect.stringMatching(text)]);
};
const doubtful = async (p: Promise<unknown>) => expect(await failure(p)).toBeInstanceOf(ProviderUnknownError);

describe("publishing", () => {
  it("uploads both files as a stream with no key, checks, and creates one post with the options of each network", async () => {
    const r = await publish({ cover: { kind: "image", file: media("client_cover.jpg", Buffer.from("jpg")) }, targets: [{ ...IG, options: { comments: false, aiContent: true } }, { ...TT, options: { ...TT.options, aiContent: true, commercial: "own" } }, { ...YT, options: { ...YT.options, aiContent: true } }] });
    expect(r).toEqual({ ref: "post-1", targets: [["acc-ig", "instagram"], ["acc-tt", "tiktok"], ["acc-yt", "youtube"]].map(([account, network]) => ({ account, network, state: "publishing", url: null, error: null })) });
    expect(z.hits.map((h) => `${h.method} ${h.path}`)).toEqual([
      "POST /media/uploads", "PUT /storage/video.mp4", "POST /media/uploads/up-video.mp4/complete",
      "POST /media/uploads", "PUT /storage/cover.jpg", "POST /media/uploads/up-cover.jpg/complete",
      "POST /posts/validations", "POST /posts",
    ]);
    expect(sha(z.files.get("/storage/video.mp4")!)).toBe(sha(VIDEO));
    for (const put of z.hits.filter((h) => h.method === "PUT")) {
      expect(put.headers.authorization).toBeUndefined();
      expect(JSON.stringify(put.headers)).not.toContain(KEY);
    }
    expect(z.last("PUT /storage/video.mp4").headers).toMatchObject({ "content-type": "video/mp4", "content-length": String(VIDEO.length) });
    expect(z.hits[0].json).toEqual({ filename: "video.mp4", contentType: "video/mp4", size: VIDEO.length }); // not the real name
    const create = z.last("POST /posts");
    expect(create.headers).toMatchObject({ authorization: `Bearer ${KEY}`, "idempotency-key": IDEM });
    const thumbnailUrl = "https://media.zernio.com/temp/cover.jpg";
    expect(create.json).toEqual({
      mediaItems: [{ type: "video", url: "https://media.zernio.com/temp/video.mp4" }],
      publishNow: true,
      externalId: IDEM,
      platforms: [
        { platform: "instagram", accountId: "acc-ig", customContent: "hola ig", platformOptions: { thumbnailUrl, commentsEnabled: false, isAiGenerated: true } },
        { platform: "tiktok", accountId: "acc-tt", customContent: "hola tt", platformOptions: { thumbnailUrl, privacyLevel: "PUBLIC_TO_EVERYONE", allowComment: true, allowDuet: false, allowStitch: false, commercialContentType: "brand_organic", videoMadeWithAi: true, contentPreviewConfirmed: true, expressConsentGiven: true } },
        { platform: "youtube", accountId: "acc-yt", customContent: "hola yt", platformOptions: { title: "Demo", visibility: "unlisted", madeForKids: false, containsSyntheticMedia: true, thumbnailUrl } },
      ],
    });
    expect(z.last("POST /posts/validations").json).toEqual(create.json);
  });

  it("BL-143: collaborators and tags go as Zernio documents them, only on Instagram", async () => {
    await publish({ targets: [{ ...IG, collaborators: ["creator.one"], userTags: ["friend", "other_one"] }, TT] });
    const [ig, tt] = z.last("POST /posts").json.platforms;
    expect(ig.platformOptions).toMatchObject({ collaborators: ["creator.one"], userTags: [{ username: "friend" }, { username: "other_one" }] });
    expect(Object.keys(tt.platformOptions)).not.toEqual(expect.arrayContaining(["collaborators"]));
    expect(z.last("POST /posts/validations").json.platforms[0]).toEqual(ig);
    const people = provider.capabilities().networks.map((n) => [n.network, n.people?.map((x) => [x.id, x.max])]);
    expect(people).toEqual([["instagram", [["collaborators", 3], ["userTags", 20]]], ["tiktok", undefined], ["youtube", undefined]]);
  });

  it("BL-143: who Instagram left out is asked for and read; a strange answer does not hide that it is published", async () => {
    const seen = async (platformOptions: unknown) => {
      z.posts = [{ id: "post-1", externalId: IDEM, status: "published", platforms: [{ accountId: "acc-ig", platform: "instagram", status: "published", platformOptions }] }];
      return (await ask((ctx) => provider.status(ctx, "post-1"))).targets[0];
    };
    expect(await seen({ collaborators: ["a1", "b2"], droppedCollaborators: [{ username: "B2", reason: `not allowed\u202e ${KEY}` }, { username: "c3" }, { username: "<b>", reason: "x" }] }))
      .toMatchObject({ state: "published", droppedCollaborators: [{ username: "b2", reason: expect.stringMatching(/^not allowed .*\[key\]/) }, { username: "c3", reason: "" }] });
    expect(z.last("GET /posts/post-1").url.searchParams.get("include")).toBe("platformOptions");
    for (const odd of [undefined, null, "x", {}, { droppedCollaborators: "x" }, { droppedCollaborators: [7] }]) {
      const t = await seen(odd);
      expect([t.state, t.droppedCollaborators]).toEqual(["published", undefined]);
    }
    await ask((ctx) => provider.find(ctx, IDEM));
    expect(z.last("GET /posts").url.searchParams.get("include")).toBe("platformOptions");
    // the answer to the creation does not bring it: it is read at the next question
    z.once["POST /posts"] = (_h, res) => answer(res, 201, { id: "post-2", externalId: IDEM, status: "published", platforms: [{ accountId: "acc-ig", platform: "instagram", status: "published", platformPostUrl: "https://www.instagram.com/reel/a/" }] });
    expect((await publish({ targets: [{ ...IG, collaborators: ["a1"] }] })).targets[0].state).toBe("publishing");
  });

  it("schedules, with a frame as the cover where the network takes it", async () => {
    const when = new Date(Date.now() + HOUR).toISOString();
    const r = await publish({ when, cover: { kind: "frame", at: 1.25 } });
    expect(states(r)).toEqual({ "acc-ig": "scheduled", "acc-tt": "scheduled", "acc-yt": "scheduled" });
    const { json } = z.last("POST /posts");
    expect([json.scheduledFor, json.publishNow]).toEqual([when, undefined]);
    expect(json.platforms.map((p: { platformOptions: Record<string, unknown> }) => p.platformOptions.thumbOffset ?? p.platformOptions.videoCoverTimestampMs)).toEqual([1250, 1250, undefined]);
  });

  it("TikTok without the two confirmations of the person is never sent", async () => {
    for (const missing of ["previewConfirmed", "consentGiven"]) for (const value of [undefined, false, "true"]) {
      const options = { ...TT.options, [missing]: value } as typeof TT.options;
      await certain(publish({ targets: [{ ...TT, options }] }), /confirm the preview/);
    }
    expect(z.hits).toEqual([]);
  });

  it("a kind of file that a network does not take is refused before uploading", async () => {
    await certain(publish({ video: media("a.webm", VIDEO) }), /mp4, mov videos/);
    await certain(publish({ cover: { kind: "image", file: media("c.webp", VIDEO) } }), /covers/);
    expect(z.hits).toEqual([]);
  });

  it("what Zernio's own check finds stops it, before anything exists", async () => {
    z.on["POST /posts/validations"] = (_h, res) => answer(res, 200, { valid: false, issues: [{ severity: "error", platform: "tiktok", code: null, message: "privacy missing" }, { severity: "warning", platform: "youtube", code: null, message: "meh" }], destinations: [] });
    await certain(publish(), /tiktok: privacy missing$/);
    expect(z.count("POST /posts")).toBe(0);
  });
});

describe("what went wrong, and whether it is certain", () => {
  it("a cut, a refusal or a changed file during the upload: nothing was published", async () => {
    z.on["early PUT storage"] = (_h, res) => res.socket!.destroy();
    await certain(publish(), /did not finish; nothing was published/);
    z.on["early PUT storage"] = (_h, res) => void res.writeHead(403, { Connection: "close" }).end("<Error>sig-canary</Error>");
    const e = await failure(publish());
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.message).not.toMatch(/canary|127\.0/);
    delete z.on["early PUT storage"];
    const changed = { ...media("v.mp4", VIDEO), open: () => Readable.from((async function* () { yield VIDEO.subarray(0, 65536); throw new Error("not the approved one"); })(), { objectMode: false }) };
    await certain(publish({ video: changed }), /nothing was published/);
    expect(z.files.size).toBe(0);
    z.on["early PUT storage"] = (_h, res) => void res.writeHead(200).end(); // "done" before receiving it all
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r)); // the end of the file waits, so the answer is early for sure
    const slow = { ...media("v.mp4", VIDEO), open: () => Readable.from((async function* () { yield VIDEO.subarray(0, 65536); await gate; yield VIDEO.subarray(65536); })(), { objectMode: false }) };
    await certain(publish({ video: slow }), /nothing was published/);
    release();
    expect(z.count("POST /posts")).toBe(0);
  });

  it("an answer lost after creating it, a 5xx, a redirect or something unreadable stay in doubt; `find` settles them", async () => {
    z.once["POST /posts"] = (h, res) => (z.create(h, null), res.socket!.destroy());
    await doubtful(publish());
    expect(await ask((ctx) => provider.find(ctx, IDEM))).toMatchObject({ ref: "post-1", targets: [{ state: "publishing" }, {}, {}] });
    expect(await ask((ctx) => provider.find(ctx, randomUUID()))).toBeNull();
    const odd: Handler[] = [
      (_h, res) => refuse(res, 500, "internal_error"),
      (_h, res) => refuse(res, 503, "temporarily_unavailable"),
      (_h, res) => refuse(res, 409, "idempotency_conflict"),
      (_h, res) => refuse(res, 422, "idempotency_key_reused"),
      (_h, res) => refuse(res, 400, "platform_api_error"),
      (_h, res) => refuse(res, 429, "rate_limited"), // of the network: it may come halfway
      (_h, res) => answer(res, 400, { nothing: "known" }),
      (_h, res) => void res.writeHead(200).end("<html>"),
      (_h, res) => answer(res, 201, { id: "../../x", status: "ok", platforms: [] }),
      (_h, res) => answer(res, 201, { id: "post-9" }),
      (_h, res) => void res.writeHead(201, { "Content-Length": "500" }).write("{", () => res.socket!.destroy()),
      (_h, res) => void res.writeHead(307, { Location: `${z.base}/storage/stolen` }).end(),
    ];
    for (const h of odd) {
      z.once["POST /posts"] = h;
      await doubtful(publish());
    }
    expect(z.hits.some((h) => h.path.includes("stolen"))).toBe(false);
  }, 30_000);

  it("a clear refusal is certain and says why", async () => {
    for (const [status, code, text, kind] of [
      [400, "invalid_field_value", /no: invalid_field_value/, "rejected"],
      [401, "invalid_credentials", /does not accept the key/, "rejected"],
      [402, "payment_required", /payment_required/, "rejected"],
      [403, "insufficient_permissions", /insufficient/, "rejected"],
      [409, "account_disconnected", /account_disconnected/, "reconnect"],
      [409, "duplicate_content", /already has this same content/, "rejected"],
      [422, "account_restricted", /account_restricted/, "rejected"],
    ] as const) {
      z.once["POST /posts"] = (_h, res) => refuse(res, status, code);
      await certain(publish(), text, kind);
    }
    expect(z.posts).toEqual([]);
  }, 30_000);

  it("a limit of Zernio is waited for when it is short, and told when it is long", async () => {
    z.once["POST /posts"] = (_h, res) => refuse(res, 429, "rate_limited", "slow down", { scope: "account" }, { "Retry-After": "1" });
    expect((await publish())!.ref).toBe("post-1");
    const [a, b] = z.hits.filter((h) => h.path === "/posts");
    expect([a.headers["idempotency-key"], a.json]).toEqual([b.headers["idempotency-key"], b.json]);
    z.on["POST /media/uploads"] = (_h, res) => refuse(res, 429, "rate_limited", "slow down", { scope: "account" }, { "Retry-After": "900" });
    await certain(publish(), /Try again in 900 s/);
  });

  it("stops at the deadline: nothing is sent afterwards", async () => {
    let held: http.ServerResponse;
    z.on["POST /posts/validations"] = (_h, res) => void (held = res);
    await doubtful(publish({}, 400));
    answer(held!, 200, { valid: true, issues: [] });
    await new Promise((r) => setTimeout(r, 100));
    expect(z.count("POST /posts")).toBe(0);
  });

  it("upload ids in base64 and base64url are taken, as one segment", async () => {
    for (const id of ["dXAtMQ==", "a+b/c=", "a-b_c"]) {
      z.once["POST /media/uploads"] = (_h, res) => answer(res, 201, { id, uploadUrl: `${z.base}/storage/video.mp4` });
      z.on[`POST /media/uploads/${encodeURIComponent(id)}/complete`] = (_h, res) => answer(res, 200, { id, url: "https://media.zernio.com/v.mp4", status: "completed" });
      expect((await publish())!.ref).toMatch(/^post-/);
    }
  });

  it("the date passes during the upload, or while waiting for a limit: not created", async () => {
    z.once["POST /posts/validations"] = (_h, res) => setTimeout(() => answer(res, 200, { valid: true, issues: [] }), 400);
    await certain(publish({ when: new Date(Date.now() + 300).toISOString() }), /date passed/, "choose_date");
    expect(z.count("POST /posts")).toBe(0);
    z.once["POST /posts"] = (_h, res) => refuse(res, 429, "rate_limited", "slow", { scope: "account" }, { "Retry-After": "2" });
    await certain(publish({ when: new Date(Date.now() + 1500).toISOString() }), /date passed/, "choose_date");
    expect([z.count("POST /posts"), z.posts.length]).toEqual([1, 0]);
  });

  it("an upload address elsewhere gets nothing, and a redirect is not followed", async () => {
    const other = http.createServer((_q, res) => void (reached++, res.end()));
    let reached = 0;
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    const elsewhere = `http://127.0.0.1:${(other.address() as AddressInfo).port}/x`;
    try {
      z.once["POST /media/uploads"] = (_h, res) => answer(res, 201, { id: "u", uploadUrl: elsewhere, url: "https://media.zernio.com/x" });
      await certain(publish(), /does not accept \(127\.0\.0\.1\)/);
      z.on["PUT /storage/video.mp4"] = (_h, res) => void res.writeHead(307, { Location: elsewhere }).end();
      await certain(publish(), /refused the file \(307\)/);
      for (const path of ["GET /accounts", "GET /profiles"]) z.on[path] = (_h, res) => void res.writeHead(302, { Location: elsewhere }).end();
      await expect(askProvider(KEY, ProviderAccounts, 5000, (ctx) => provider.listAccounts(ctx))).rejects.toThrow();
      expect(reached).toBe(0);
    } finally {
      other.close();
    }
  });
});

describe("following it", () => {
  const leg = (platform: string, status: string, extra = {}) => ({ accountId: `acc-${platform.slice(0, 2)}`, platform, status, ...extra });
  const seen = async (post: object) => {
    z.posts = [{ id: "post-1", externalId: IDEM, ...post }];
    return (await ask((ctx) => provider.status(ctx, "post-1")))!;
  };

  it("a partial result, each network with its link or its reason", async () => {
    const r = await seen({ status: "partial", platforms: [
      leg("instagram", "published", { platformPostUrl: "https://www.instagram.com/reel/abc/" }),
      leg("tiktok", "failed", { error: { message: "timeout waiting", category: "platform_error", source: "platform" } }),
      leg("youtube", "failed", { error: { message: "login expired", category: "auth_expired", source: "user" } }),
      leg("facebook", "published"),
    ] });
    expect(r.targets).toEqual([
      { account: "acc-in", network: "instagram", state: "published", url: "https://www.instagram.com/reel/abc/", error: null },
      { account: "acc-ti", network: "tiktok", state: "checking", url: null, error: { code: "unconfirmed", message: "timeout waiting" } },
      { account: "acc-yo", network: "youtube", state: "failed", url: null, error: { code: "reconnect", message: "login expired" } },
    ]);
  });

  it("only a closed list of reasons proves that it did not go out", async () => {
    const state = async (category: unknown, message = "x") => (await seen({ status: "failed", platforms: [leg("tiktok", "failed", { error: { message, category } })] })).targets[0].state;
    for (const c of ["auth_expired", "user_content", "account_issue", "platform_rejected", "quota_exhausted"]) expect(await state(c), c).toBe("failed");
    for (const c of ["platform_error", "system_error", "unknown", "user_abuse", "platform_rate_limit", "something_new", null]) expect(await state(c), String(c)).toBe("checking");
    expect((await seen({ status: "failed", platforms: [leg("tiktok", "failed")] })).targets[0].state).toBe("checking");
  });

  for (const message of [
    "timeout waiting for platform response", "Request timed out", "time-out", "The upload took too long", "It is taking longer than expected", "context deadline exceeded", "The video is still processing", "Media is still being processed", "Processing has not finished", "No response from the platform",
    "Duplicate content detected.", "This video was already posted", "The video has already been published", "Identical content published recently",
  ])
    it(`"${message}" is no proof, whatever the category`, async () => {
      for (const category of ["user_content", "platform_rejected"])
        expect((await seen({ status: "failed", platforms: [leg("tiktok", "failed", { error: { message, category } })] })).targets[0]).toMatchObject({ state: "checking", error: { code: "unconfirmed", message } });
    });
  it("a plain refusal is still proof", async () => {
    for (const message of ["Media processing failed: video too short for Reels", "The caption is too long", "Unsupported video format"])
      expect((await seen({ status: "failed", platforms: [leg("tiktok", "failed", { error: { message, category: "user_content" } })] })).targets[0].state, message).toBe("failed");
  });

  it("a post deleted at Zernio: retry says that the way out is to publish again", async () => {
    z.posts = [];
    await certain(ask((ctx) => provider.status(ctx, "post-1")), /no longer has.*Retry cannot.*publish the piece again/); // what a retry asks first
    await certain(ask((ctx) => provider.retry(ctx, "post-1", "acc-tt", IDEM)), /publish the piece again/);
  });

  it("the key, whole or in part, is not left by any cut of a text", async () => {
    const long = `sk_canary_${"aB3xY9kQ7z".repeat(5)}_end0123`;
    const parts = (text: string) => { for (let i = 0; i + 8 <= long.length; i++) expect(text.toLowerCase()).not.toContain(long.slice(i, i + 8).toLowerCase()); };
    z.on["GET /profiles"] = (_h, res) => answer(res, 200, { data: [{ id: "pro-a", name: `${"n".repeat(160)}${long}` }], pagination: { hasMore: false } });
    z.on["GET /accounts"] = (_h, res) => answer(res, 200, { data: [{ ...z.accounts[0], username: `${"u".repeat(160)}${long}` }], pagination: { hasMore: false } });
    parts(JSON.stringify(await askProvider(long, ProviderAccounts, 5000, (ctx) => provider.listAccounts(ctx))));
    for (const pad of [0, 270, 300, 320, 330, 400, 440, 470, 495, 505]) for (const text of [long, long.slice(5, 60), encodeURIComponent(long), Buffer.from(long).toString("base64")]) {
      z.on["GET /posts/post-1"] = (_h, res) => answer(res, 200, { id: "post-1", status: "failed", platforms: [leg("tiktok", "failed", { error: { message: "p".repeat(pad) + text, category: "user_content" } })] });
      parts(JSON.stringify(await askProvider(long, ProviderResult, 5000, (ctx) => provider.status(ctx, "post-1"))));
      z.on["GET /posts/post-1"] = (_h, res) => refuse(res, 400, "invalid_field_value", "p".repeat(pad) + text);
      parts((await failure(askProvider(long, ProviderResult, 5000, (ctx) => provider.status(ctx, "post-1")))).message);
    }
    z.on["POST /media/uploads"] = (_h, res) => answer(res, 201, { id: "u", uploadUrl: `https://${"h".repeat(40)}.${long.slice(0, 60)}.example/x` });
    const e = await failure(askProvider(long, ProviderResult, 5000, (ctx) => provider.publish(ctx, out(), IDEM)));
    expect(e.message).toMatch(/does not accept/);
    parts(e.message);
  });

  it("an id cannot change the path that is asked", async () => {
    for (const ref of [".", "..", "", "..."]) {
      await expect(ask((ctx) => provider.status(ctx, ref))).rejects.toThrow();
      await expect(ask((ctx) => provider.cancel(ctx, ref, IDEM))).rejects.toThrow();
    }
    z.on["GET /posts/post-1"] = (_h, res) => answer(res, 200, { id: "..", status: "scheduled", platforms: [] });
    await doubtful(ask((ctx) => provider.status(ctx, "post-1")));
    expect(z.hits.map((h) => h.url.pathname)).toEqual(["/v2/posts/post-1"]);
  });

  it("the same account id in two networks: each result goes with its network, and a retry does not guess", async () => {
    const two = [{ accountId: "same", platform: "instagram", status: "published" }, { accountId: "same", platform: "tiktok", status: "failed", error: { category: "user_content" } }];
    expect((await seen({ status: "partial", platforms: two })).targets.map((t) => [t.network, t.state])).toEqual([["instagram", "published"], ["tiktok", "failed"]]);
    await certain(ask((ctx) => provider.retry(ctx, "post-1", "same", IDEM)), /more than one network/);
    expect(z.count("POST /posts/post-1/retries")).toBe(0);
  });

  it("states that are easy to take for another", async () => {
    const later = new Date(Date.now() + HOUR).toISOString();
    const past = new Date(Date.now() - HOUR).toISOString();
    // YouTube is uploaded early and reads "published" before its time
    expect(states(await seen({ status: "published", scheduledFor: later, platforms: [leg("youtube", "published")] }))).toEqual({ "acc-yo": "publishing" });
    // TikTok held by a daily limit: its own date
    expect(states(await seen({ status: "scheduled", scheduledFor: past, platforms: [leg("tiktok", "pending", { scheduledFor: later }), leg("instagram", "pending")] }))).toEqual({ "acc-ti": "scheduled", "acc-in": "publishing" });
    expect(states(await seen({ status: "draft", scheduledFor: later, platforms: [leg("tiktok", "pending")] }))).toEqual({});
    expect(states(await seen({ status: "cancelled", scheduledFor: later, platforms: [leg("tiktok", "cancelled"), leg("instagram", "something_new")] }))).toEqual({ "acc-ti": "cancelled" });
  });

  it("a hostile answer: links of other places, control characters and the key itself", async () => {
    for (const platformPostUrl of ["javascript:alert(1)", "http://www.tiktok.com/x", "https://tiktok.com.evil.example/x", "https://user:pw@www.tiktok.com/", "https://eviltiktok.com/", "x".repeat(5000), "nope"])
      expect((await seen({ status: "published", platforms: [leg("tiktok", "published", { platformPostUrl })] })).targets[0]).toMatchObject({ state: "published", url: null });
    const r = await seen({ status: "failed", platforms: [leg("tiktok", "failed", { error: { message: `a\u001b[31m\u202e${KEY}${"y".repeat(5000)}`, category: "user_content" } })] });
    expect(r.targets[0].error!.message).not.toMatch(/canary|\u001b|\u202e/);
    expect(r.targets[0].error!.message.length).toBeLessThanOrEqual(500);
    z.on["GET /posts/post-1"] = (_h, res) => void (res.writeHead(200), res.on("error", () => undefined), Readable.from((function* () { for (let i = 0; i < 100; i++) yield "x".repeat(1024 * 1024); })()).pipe(res));
    await doubtful(ask((ctx) => provider.status(ctx, "post-1")));
  });

  it("find goes through empty pages, and a list without end is not a 'no'", async () => {
    z.posts = [{ id: "post-7", externalId: IDEM, status: "publishing", platforms: [] }];
    z.once["GET /posts"] = (_h, res) => answer(res, 200, { data: [], pagination: { nextCursor: "c2", hasMore: true } });
    expect((await ask((ctx) => provider.find(ctx, IDEM)))!.ref).toBe("post-7");
    expect(z.last("GET /posts").url.searchParams.get("cursor")).toBe("c2");
    z.on["GET /posts"] = (_h, res) => answer(res, 200, { data: [{ id: "other", externalId: "other", status: "published", platforms: [] }], pagination: { nextCursor: "again", hasMore: true } });
    await doubtful(ask((ctx) => provider.find(ctx, IDEM)));
  });

  it("cancels what is scheduled, only with time to be sure", async () => {
    const cancel = () => ask((ctx) => provider.cancel(ctx, "post-1", IDEM));
    const at = (minutes: number, ...platforms: object[]) => ((z.posts = [{ id: "post-1", externalId: IDEM, status: "scheduled", scheduledFor: new Date(Date.now() + minutes * 60_000).toISOString(), platforms }]), undefined);
    at(60, leg("instagram", "pending"), leg("youtube", "pending"), leg("tiktok", "failed", { error: { category: "user_content" } }));
    expect(states(await cancel())).toEqual({ "acc-in": "cancelled", "acc-yo": "cancelled", "acc-ti": "failed" });
    expect(z.posts).toEqual([]);
    at(10, leg("youtube", "pending"));
    await certain(cancel(), /too close.*15 minutes/);
    at(1, leg("instagram", "pending"));
    await certain(cancel(), /too close/);
    at(60, leg("instagram", "processing"), leg("tiktok", "pending"));
    await certain(cancel(), /already going out/);
    expect(z.count("DELETE /posts/post-1")).toBe(1);
    // the answer is lost: what is no longer there was deleted; what still is, stays in doubt
    at(60, leg("instagram", "pending"));
    z.once["DELETE /posts/post-1"] = (_h, res) => ((z.posts = []), res.socket!.destroy());
    expect(states(await cancel())).toEqual({ "acc-in": "cancelled" });
    at(60, leg("instagram", "pending"));
    z.once["DELETE /posts/post-1"] = (_h, res) => res.socket!.destroy();
    await doubtful(cancel());
  });

  it("repeats only the network that failed, once the others ended", async () => {
    const retry = () => ask((ctx) => provider.retry(ctx, "post-1", "acc-ti", IDEM));
    const post = (status: string, other: string, mine = "failed") => (z.posts = [{ id: "post-1", externalId: IDEM, status, platforms: [leg("instagram", other), leg("tiktok", mine)] }]);
    post("partial", "published");
    expect(await retry()).toEqual({ ref: "post-1", targets: [{ account: "acc-ti", network: "tiktok", state: "publishing" }] });
    expect(z.last("POST /posts/post-1/retries").json).toEqual({ platforms: [{ platform: "tiktok", accountId: "acc-ti" }] });
    post("publishing", "processing");
    await certain(retry(), /when the others have ended/);
    post("published", "published", "published");
    expect(states(await retry())).toMatchObject({ "acc-ti": "published" });
    expect(z.count("POST /posts/post-1/retries")).toBe(1);
    post("partial", "published");
    z.once["POST /posts/post-1/retries"] = (_h, res) => res.socket!.destroy();
    await doubtful(retry());
  });

  it("BL-135: deletes and repeats only a post that Zernio says is ours", async () => {
    for (const externalId of ["of-another-post", null, undefined, ""]) {
      z.posts = [{ id: "post-1", externalId, status: "scheduled", scheduledFor: new Date(Date.now() + HOUR).toISOString(), platforms: [leg("instagram", "pending")] }];
      await certain(ask((ctx) => provider.cancel(ctx, "post-1", IDEM)), /does not say that this post is the one Frameback made.*nothing was changed/);
      z.posts = [{ id: "post-1", externalId, status: "failed", platforms: [leg("tiktok", "failed")] }];
      await certain(ask((ctx) => provider.retry(ctx, "post-1", "acc-ti", IDEM)), /does not say that this post is the one Frameback made.*nothing was changed/);
    }
    expect([z.count("DELETE /posts/post-1"), z.count("POST /posts/post-1/retries")]).toEqual([0, 0]);
  });
});

describe("accounts and checks", () => {
  const accounts = () => askProvider(KEY, ProviderAccounts, 5000, (ctx) => provider.listAccounts(ctx));
  const problems = async (o: Partial<OutgoingPublication> = {}) => (await provider.validate({ key: KEY, signal: new AbortController().signal }, out(o))).map((p) => [p.account, p.code, p.blocking]);

  it("lists profiles and accounts, in pages, and tells which ones to connect again", async () => {
    const [ig, tt, yt] = z.accounts;
    z.on["GET /accounts"] = (h, res) =>
      h.url.searchParams.get("cursor")
        ? answer(res, 200, { data: [{ ...tt, id: "x1", status: "disconnected" }, { ...tt, id: "x2", isActive: false }, { ...tt, id: "x3", status: "parked" }, { ...ig, id: "ads", isEnabled: false }, { ...ig, id: "fb", platform: "facebook" }], pagination: { nextCursor: null, hasMore: false } })
        : answer(res, 200, { data: [ig, { ...tt, needsReconnection: true }, yt], pagination: { nextCursor: "p2", hasMore: true } });
    const r = await accounts();
    expect(r.profiles).toEqual([{ id: "pro-a", name: "Brand A" }]);
    expect(r.accounts.map((a) => [a.id, a.name, a.status])).toEqual([["acc-ig", "@brand.a", "connected"], ["acc-tt", "@brand.a", "reconnect"], ["acc-yt", "Brand A Channel", "connected"], ["x1", "@brand.a", "reconnect"], ["x2", "@brand.a", "reconnect"], ["x3", "@brand.a", "reconnect"]]);
    expect(z.last("GET /accounts").url.searchParams.get("platform")).toBe("instagram,tiktok,youtube");
  });

  it("a wrong key is said; an unreadable answer is not an empty list", async () => {
    z.on["GET /accounts"] = (_h, res) => refuse(res, 401, "invalid_credentials");
    await expect(accounts()).rejects.toThrow(/does not accept the key/);
    z.on["GET /accounts"] = (_h, res) => answer(res, 200, { data: [{ id: 1 }], pagination: { hasMore: false } });
    await expect(accounts()).rejects.toThrow(ProviderUnknownError);
  });

  it("TikTok: only what the account offers now", async () => {
    expect(await problems()).toEqual([]);
    const tt = (options: object) => ({ targets: [{ ...TT, options: { ...TT.options, ...options } }] });
    expect(await problems(tt({ visibility: "friends" }))).toEqual([["acc-tt", "visibility_not_allowed", true]]);
    expect(await problems(tt({ visibility: "private", commercial: "third-party" }))).toEqual([["acc-tt", "visibility_not_allowed", true]]);
    expect(await problems(tt({ stitch: true }))).toEqual([["acc-tt", "option_not_allowed", true]]);
    expect(await problems({ ...tt({}), duration: 601 })).toEqual([["acc-tt", "too_long", true]]);
    z.on["GET /accounts/acc-tt/publishing-limits"] = (_h, res) => refuse(res, 429, "rate_limited");
    expect(await problems(tt({}))).toEqual([["acc-tt", "network_limit", true]]);
    expect(await problems({ ...tt({}), when: new Date(Date.now() + HOUR).toISOString() })).toEqual([["acc-tt", "network_limit", false]]);
    z.on["GET /accounts/acc-ig/publishing-limits"] = (_h, res) => refuse(res, 401, "reconnect_required");
    expect(await problems({ targets: [IG] })).toEqual([["acc-ig", "reconnect", true]]);
    z.on["GET /accounts/acc-ig/publishing-limits"] = (_h, res) => refuse(res, 503, "temporarily_unavailable");
    await expect(problems({ targets: [IG] })).rejects.toThrow();
  });
});

describe("frameback publish connect zernio", () => {
  let home: string;
  beforeEach(async () => void (home = await fs.mkdtemp(path.join(os.tmpdir(), "fb-zernio-"))));
  afterEach(() => fs.rm(home, { recursive: true, force: true }));
  async function connect(key: string) {
    const lines: string[] = [];
    const input = new PassThrough();
    input.end(`${key}\n`);
    const store = new ConnectionStore(home, {});
    const error = await connectCommand(["zernio"], { name: "brand" }, { store, providers: new Map([["zernio", provider]]), input: input as unknown as NodeJS.ReadStream, err: (t) => void lines.push(t), out: (t) => void lines.push(t) }).then(() => null, (e: Error) => e.message);
    const text = lines.join("\n") + (error ?? "");
    expect(text).not.toContain(key);
    expect(z.hits.every((h) => h.method === "GET")).toBe(true);
    return { text, saved: await store.all() };
  }

  it("checks the key by listing the accounts, shows which to connect again, and recommends a limited key", async () => {
    z.accounts[1].needsReconnection = true;
    const { text, saved } = await connect(KEY);
    expect(saved).toMatchObject([{ name: "brand", provider: "zernio" }]);
    expect(text).toContain("instagram  @brand.a  (Brand A)");
    expect(text).toContain("tiktok  @brand.a  (Brand A)  -> connect it again at Zernio");
    expect(text).toMatch(/reaches every profile/);
    expect(text).toMatch(/can do more than needed \(engagement.*only needs publishing, accounts and, to show how your posts do, analytics/);
    expect(text).not.toContain("analytics, ads");
    expect(text).toMatch(/never expires/);
    expect(text).not.toContain("someone@example.com");
  });

  it("a limited key gets no reproach except that its expiry cannot be seen; a read-only one is told", async () => {
    const others = ["engagement", "messages", "contacts", "analytics", "ads", "telephony", "billing", "webhooks", "commerce", "calendar", "files", "creator_campaigns", "money"];
    z.verify = { apiKeyId: "key-1", key: { permission: "read", scope: "profiles" }, access: { disabledResourceGroups: others, readOnlyResourceGroups: [], readOnly: true } };
    z.on["GET /api-keys/key-1"] = (_h, res) => refuse(res, 403, "insufficient_permissions");
    const { text } = await connect(KEY);
    expect(text.match(/Note: .*/g)).toEqual([expect.stringContaining("cannot publish"), expect.stringContaining("cannot read analytics"), expect.stringContaining("cannot see whether this key expires")]);
  });

  it("a key that Zernio does not accept, or that cannot be checked, is not saved", async () => {
    expect(await connect("sk_wrong_canary_123456")).toEqual({ text: expect.stringMatching(/does not accept the key.*Nothing was saved/), saved: [] });
    z.on["GET /accounts"] = (_h, res) => res.socket!.destroy();
    expect(await connect(KEY)).toEqual({ text: expect.stringMatching(/could not be checked.*Nothing was saved/), saved: [] });
  });
});

it("BL-157: the file of a post, only when Zernio tells the name and the size of its one video", async () => {
  const file = async (body: object) => {
    z.on["GET /posts/post-9"] = (_h, res) => answer(res, 200, { id: "post-9", ...body });
    return askProvider(KEY, PostFile, 5000, (ctx) => provider.postFile(ctx, "post-9"));
  };
  const video = { type: "video", url: "https://media.example.com/a", filename: "demo_reel_final.mp4", size: 1234 };
  expect(await file({ mediaItems: [video, { type: "image", filename: "cover.jpg", size: 5 }] })).toEqual({ name: "demo_reel_final.mp4", size: 1234 });
  for (const mediaItems of [[], [null], [{ ...video, filename: null }], [{ ...video, size: null }], [{ type: "video" }], [{ ...video, size: "1234" }], [video, video]]) expect(await file({ mediaItems })).toBeNull();
  expect(z.hits.every((h) => h.method === "GET")).toBe(true);
  z.on["GET /posts/post-9"] = (_h, res) => refuse(res, 404, "post_not_found");
  await expect(askProvider(KEY, PostFile, 5000, (ctx) => provider.postFile(ctx, "post-9"))).rejects.toThrow();
});

describe("how the posts do (BL-145)", () => {
  const AT = "2026-12-01T10:00:00.000Z";
  const numbers = { views: 1200, reach: 900, impressions: 1500, likes: 30, comments: 0, shares: 4, saves: null, engagementRate: 2.5, averageWatchTime: 10023, totalWatchTime: 99, skipRate: null, completionRate: null, follows: null };
  const row = (o: object = {}) => ({ postId: "post-1", externalPostId: "ext-1", accountId: "acc-ig", profileId: "pro-a", platform: "instagram", platformPostId: "1", platformPostUrl: "https://www.instagram.com/reel/a/", publishedAt: "2026-11-30T10:00:00Z", lastSyncedAt: AT, syncStatus: "synced", syncError: null, isOwner: true, isAd: false, metrics: numbers, ...o });
  const reply = (data: unknown[], meta = {}) => { z.on["GET /metrics/posts"] = (_h, res) => answer(res, 200, { data, pagination: { nextCursor: null, hasMore: false }, meta: { missingIds: [], stale: false, staleSince: null, ...meta } }); };
  const read = (refs = ["post-1"]) => askProvider(KEY, PostMetrics, 5000, (ctx) => provider.metrics(ctx, refs));
  const recent = () => askProvider(KEY, RecentPosts, 5000, (ctx) => provider.recentPosts(ctx, "pro-a"));

  it("one question for all the ids; milliseconds become seconds and null stays null", async () => {
    reply([row(), row({ accountId: "acc-yt", platform: "youtube", metrics: { ...numbers, shares: null, averageWatchTime: null } }), row({ postId: null, externalPostId: "ext-2", accountId: "acc-tt", platform: "tiktok", syncStatus: "pending", lastSyncedAt: null, metrics: {} })], { missingIds: ["gone"], stale: true, staleSince: AT });
    expect((await read(["post-1", "ext-2", "gone"])).posts).toEqual([
      { ref: "post-1", account: "acc-ig", network: "instagram", status: "ready", at: AT, publishedAt: "2026-11-30T10:00:00.000Z", numbers: { views: 1200, likes: 30, comments: 0, shares: 4, saves: null, averageWatch: 10.023 } },
      { ref: "post-1", account: "acc-yt", network: "youtube", status: "ready", at: AT, publishedAt: "2026-11-30T10:00:00.000Z", numbers: { views: 1200, likes: 30, comments: 0, shares: null, saves: null, averageWatch: null } },
      { ref: "ext-2", account: "acc-tt", network: "tiktok", status: "pending", at: null, publishedAt: "2026-11-30T10:00:00.000Z", numbers: { views: null, likes: null, comments: null, shares: null, saves: null, averageWatch: null } },
    ]);
    expect(z.hits).toHaveLength(1);
    expect(z.hits[0].method).toBe("GET");
    expect(z.hits[0].url.searchParams.get("postId")).toBe("post-1,ext-2,gone");
  });

  it("what is not a number, a date or an id of ours is left out, without losing the rest", async () => {
    reply([row({ metrics: { views: -5, likes: "7", comments: 1.5, shares: { a: 1 }, saves: 3, averageWatchTime: -1 }, lastSyncedAt: "yesterday" }), null, "x", row({ postId: "other", externalPostId: "another" }), row({ platform: "facebook" }), row({ accountId: "../.." }), row({ accountId: "acc-tt", platform: "tiktok", metrics: null, syncStatus: "odd" })]);
    expect((await read()).posts).toEqual([
      { ref: "post-1", account: "acc-ig", network: "instagram", status: "ready", at: null, publishedAt: "2026-11-30T10:00:00.000Z", numbers: { views: null, likes: null, comments: null, shares: null, saves: 3, averageWatch: null } },
      { ref: "post-1", account: "acc-tt", network: "tiktok", status: "unavailable", at: AT, publishedAt: "2026-11-30T10:00:00.000Z", numbers: { views: null, likes: null, comments: null, shares: null, saves: null, averageWatch: null } },
    ]);
  });

  it("tells what is of the connection (a limit, the key), what is not clear, and what is of these posts", async () => {
    const about = async (status: number, code: string) => {
      z.on["GET /metrics/posts"] = (_h, res) => refuse(res, status, code, "no");
      return (await failure(read()) as ProviderError).about;
    };
    for (const [status, code] of [[429, "rate_limited"], [401, "invalid_credentials"], [403, "insufficient_permissions"]] as const) expect(await about(status, code), code).toBe("connection");
    for (const [status, code] of [[500, "internal_error"], [503, "temporarily_unavailable"]] as const) expect(await about(status, code), code).toBe("unclear");
    for (const [status, code] of [[404, "post_not_found"], [400, "invalid_request"], [403, "account_scope_missing"]] as const) expect(await about(status, code), code).toBe("request");
  });

  it("a refusal tells its reason without the key; a cut answer does not", async () => {
    z.on["GET /metrics/posts"] = (_h, res) => refuse(res, 403, "insufficient_permissions", `no analytics for ${KEY}`);
    await certain(read(), /no analytics for \[key\]/);
    z.on["GET /metrics/posts"] = (_h, res) => refuse(res, 429, "rate_limited", "slow down", { scope: "team_budget" }, { "Retry-After": "30" });
    await certain(read(), /slow down Try again in 30 s/);
    z.on["GET /metrics/posts"] = (_h, res) => res.socket!.destroy();
    await doubtful(read());
  });

  describe("its past readings (BL-152; shape of the public specification, invented ids)", () => {
    const sample = (syncedAt: string, o: object = {}) => ({ syncedAt, views: 100, likes: 0, comments: 2, shares: null, saves: 1, watchSeconds: 10, completionRate: 0.5, ...o });
    const past = () => askProvider(KEY, PostSamples, 5000, (ctx) => provider.samples(ctx, "post-1", { from: new Date("2026-11-30T10:00:00Z"), to: new Date("2026-12-05T10:00:00Z") }));

    it("one post per question, with its dates; a figure the network does not give is null and not the 0 of the sample", async () => {
      reply([row({ samples: [sample("2026-12-01T08:30:00Z"), sample(AT, { views: 1200 }), "x", null] }), row({ accountId: "acc-yt", platform: "youtube", metrics: { views: 5, likes: 1, comments: null, averageWatchTime: null }, samples: [sample(AT, { comments: 0 })] }), row({ postId: "other", externalPostId: "x", samples: [sample(AT)] })]);
      expect((await past()).networks).toEqual([
        { account: "acc-ig", network: "instagram", samples: [
          { at: "2026-12-01T08:30:00.000Z", numbers: { views: 100, likes: 0, comments: 2, shares: null, saves: null, averageWatch: 10 } },
          { at: AT, numbers: { views: 1200, likes: 0, comments: 2, shares: null, saves: null, averageWatch: 10 } },
        ] },
        { account: "acc-yt", network: "youtube", samples: [{ at: AT, numbers: { views: 100, likes: 0, comments: null, shares: null, saves: null, averageWatch: null } }] },
      ]);
      expect(z.hits).toHaveLength(1);
      expect([z.hits[0].method, Object.fromEntries(z.hits[0].url.searchParams)]).toEqual(["GET", { postId: "post-1", include: "samples", samplesLimit: "2000", fromDate: "2026-11-30", toDate: "2026-12-05" }]);
    });

    it("the watch time is not guessed: without a sample of the same moment, or if they disagree, it is not available", async () => {
      for (const samples of [[sample("2026-12-01T08:30:00Z")], [sample(AT, { watchSeconds: 10023 })], [sample(AT, { watchSeconds: null })]]) {
        reply([row({ samples })]);
        expect((await past()).networks[0].samples.map((s) => s.numbers.averageWatch)).toEqual([null]);
      }
    });

    it("a provider that answers no samples, or refuses", async () => {
      reply([row()]);
      expect((await past()).networks[0].samples).toEqual([]);
      z.on["GET /metrics/posts"] = (_h, res) => refuse(res, 429, "rate_limited", "slow down", { scope: "team_budget" });
      await certain(past(), /slow down/);
      expect(z.hits).toHaveLength(2);
    });
  });

  it("the recent posts of one profile, grouped by post, with the start of their text and links only of their network", async () => {
    reply([row({ post: { content: `My post\n${"x".repeat(400)}`, mediaItems: [] } }), row({ accountId: "acc-tt", platform: "tiktok", platformPostUrl: "https://evil.example/1" }), row({ postId: null, externalPostId: "ext-9", publishedAt: null, post: 4 }), row({ postId: null, externalPostId: null }), row({ profileId: "pro-b", postId: "post-b" })]);
    const { posts } = await recent();
    expect(posts).toEqual([
      { ref: "post-1", publishedAt: "2026-11-30T10:00:00.000Z", text: expect.stringMatching(/^My post x+…$/), targets: [{ account: "acc-ig", network: "instagram", url: "https://www.instagram.com/reel/a/" }, { account: "acc-tt", network: "tiktok", url: null }] },
      { ref: "ext-9", publishedAt: null, text: "", targets: [{ account: "acc-ig", network: "instagram", url: "https://www.instagram.com/reel/a/" }] },
    ]);
    expect(posts[0].text.length).toBeLessThan(160);
    expect(Object.fromEntries(z.hits[0].url.searchParams)).toEqual({ profileId: "pro-a", platform: "instagram,tiktok,youtube", include: "post", limit: "100" });
  });
});

describe("with the real server", () => {
  const PROJECT = "2026-11-20_demo_calle";
  it("publishes an approved final; the TikTok link comes later; the key and the upload address are nowhere", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-bl133-"));
    const [home, proj] = [path.join(tmp, "home"), path.join(tmp, "root", PROJECT)];
    const written: string[] = [];
    const spies = [vi.spyOn(process.stderr, "write"), vi.spyOn(process.stdout, "write")].map((s) => s.mockImplementation((t) => (written.push(String(t)), true)));
    await fs.mkdir(path.join(proj, "entregas/reel"), { recursive: true });
    await fs.writeFile(path.join(proj, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo" }));
    const v01 = "entregas/reel/demo_calle_reel_v01.mp4";
    await fs.writeFile(path.join(proj, v01), VIDEO);
    await S.openReview(path.join(proj, v01));
    await new ConnectionStore(home).add({ name: "brand", provider: "zernio", key: KEY });
    let clock = Date.now();
    const s = await startServer({ port: 0, serveWeb: false, root: path.join(tmp, "root"), devicesHome: home, publish: { providers: new Map([["zernio", provider]]), timing: { everyMs: 0 }, now: () => clock } });
    const call = async (method: string, p: string, body?: object) => {
      const r = await fetch(`http://127.0.0.1:${s.port}${p}`, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify({ path: PROJECT, ...body }) });
      const text = await r.text();
      written.push(text);
      return { status: r.status, json: JSON.parse(text) };
    };
    try {
      expect((await call("POST", "/api/project/final", { file: v01 })).status).toBe(200);
      expect((await call("PUT", "/api/project/publish/settings", { connection: "brand", profile: "pro-a", accounts: [] })).status).toBe(200);
      const target = (t: typeof IG | typeof TT) => ({ account: t.account, text: t.text, options: t.options });
      const draft = { piece: "reel", connection: "brand", targets: [target(IG), target(TT)] };

      const no = await call("POST", "/api/project/publish/validate", { ...draft, targets: [{ ...target(TT), options: { ...TT.options, consentGiven: false } }] });
      expect(no.json).toMatchObject({ ok: false, publicUpload: true, problems: expect.arrayContaining([expect.objectContaining({ code: "confirmation_required" })]) });
      expect((await call("POST", "/api/project/publish/validate", draft)).json.ok).toBe(true);
      expect(z.hits.every((h) => h.method === "GET")).toBe(true);

      const request = { ...draft, sha256: sha(VIDEO), confirm: true };
      z.once["POST /posts"] = (_h, res) => refuse(res, 400, "invalid_field_value", `bad ${KEY} ${encodeURIComponent(z.base)}`);
      const bad = await call("POST", "/api/project/publish", { ...request, requestId: randomUUID() });
      const settled = async (id: string) => {
        let found: PublicationView | undefined;
        await vi.waitFor(async () => {
          found = (await call("GET", `/api/project/publish?path=${PROJECT}`)).json.publications.find((p: PublicationView) => p.id === id);
          expect(found!.targets.some((t) => t.state === "sending")).toBe(false);
        }, 10_000);
        return found!;
      };
      expect((await settled(bad.json.id)).targets[0]).toMatchObject({ state: "failed", error: { code: "rejected", message: expect.stringContaining("bad [key]") } });

      clock += 1000;
      const ok = await call("POST", "/api/project/publish", { ...request, requestId: randomUUID() });
      expect(ok.status).toBe(202);
      expect((await settled(ok.json.id)).targets.map((t) => t.state)).toEqual(["publishing", "publishing"]);
      Object.assign(z.posts[0].platforms[0], { status: "published", platformPostUrl: "https://www.instagram.com/reel/a/" });
      Object.assign(z.posts[0].platforms[1], { status: "published" });
      const first = await call("POST", "/api/project/publish/refresh", {});
      expect(first.json.publications[0].targets.map((t: { url: string | null }) => t.url)).toEqual(["https://www.instagram.com/reel/a/", null]);
      expect(first.json.refreshAfter).toBe(600); // still worth asking, for the link
      z.posts[0].platforms[1].platformPostUrl = "https://www.tiktok.com/@brand.a/video/1";
      clock += 600_000;
      const then = await call("POST", "/api/project/publish/refresh", {});
      expect(then.json.publications[0].targets[1]).toMatchObject({ state: "published", url: "https://www.tiktok.com/@brand.a/video/1" });
      expect(then.json.refreshAfter).toBeNull();

      const files = (await fs.readdir(proj, { recursive: true, withFileTypes: true })).filter((f) => f.isFile() && !f.name.endsWith(".mp4"));
      for (const f of files) written.push(await fs.readFile(path.join(f.parentPath, f.name), "utf8"));
      expect(files.length).toBeGreaterThan(3);
      const all = written.join("\n");
      for (const secret of [KEY, encodeURIComponent(KEY), Buffer.from(KEY).toString("base64"), "sig-canary", "/storage/"]) expect(all).not.toContain(secret);
    } finally {
      for (const spy of spies) spy.mockRestore();
      await s.close();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    }
  }, 30_000);

  it("the adapter of the package only knows the fixed hosts, over https, whatever the environment says", () => {
    const real = builtinProviders({ FRAMEBACK_ZERNIO_API: "http://127.0.0.1" }).get("zernio") as unknown as { opts: { api: string; uploadAllowed: (u: URL) => boolean } };
    expect(real.opts.api).toBe("https://api.zernio.com/v2");
    const allowed = (u: string) => real.opts.uploadAllowed(new URL(u));
    expect(allowed("https://bucket.r2.cloudflarestorage.com/temp/a.mp4?X-Amz-Signature=x")).toBe(true);
    for (const u of ["http://bucket.r2.cloudflarestorage.com/a", "https://r2.cloudflarestorage.com.evil.example/a", "https://bucket.r2.cloudflarestorage.com:8443/a", "https://u:p@bucket.r2.cloudflarestorage.com/a", "https://evilr2.cloudflarestorage.com/a", "https://127.0.0.1/a", "https://api.zernio.com/v2"]) expect(allowed(u), u).toBe(false);
  });
});
