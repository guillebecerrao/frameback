/**
 * BL-145 (EP-008) — how a published post is doing, and the posts made straight at the provider that the owner links to a
 * piece. With the fake provider only. Made-up names; no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { BoardResponse, ProjectMetrics, ProjectPublishResponse } from "../../core/index.js";
import * as S from "../../core/store.js";
import { startServer, type RunningServer } from "../index.js";
import { shareCookieName, type ShareNetwork } from "../share.js";
import { CONNECTIONS_FILE, ConnectionStore } from "./connections.js";
import { FakeProvider } from "./fake.js";
import { Publisher, type ProjectRef } from "./publisher.js";
import { PublishError } from "./approved.js";
import { METRICS_FILE, MetricsCache } from "./metrics.js";
import { ProviderError, type ProviderContext } from "./provider.js";

const PROJECT = "2026-11-20_demo_calle";
const V01 = "entregas/reel/demo_calle_reel_v01.mp4";
const KEY = "sk_test_Zq8+/canary==91xYw";
const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };
const MIN = 60_000;
const sha = (v: string) => createHash("sha256").update(v).digest("hex");

class Counting extends FakeProvider {
  asked: string[][] = [];
  lists = 0;
  reply: ((refs: string[]) => unknown) | null = null;
  override async metrics(ctx: ProviderContext, refs: string[]) {
    this.asked.push(refs);
    return (this.reply ? await this.reply(refs) : await super.metrics(ctx, refs)) as Awaited<ReturnType<FakeProvider["metrics"]>>;
  }
  override async recentPosts(ctx: ProviderContext, profile: string | null) {
    this.lists++;
    return super.recentPosts(ctx, profile);
  }
}

let tmp: string, home: string, proj: string, s: RunningServer, clock: number, fake: Counting;
const seen: string[] = [];
const P = (rel: string) => path.join(proj, ...rel.split("/"));
type Reply = { status: number; json: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
function call(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: s.port, path: p, method, headers: { Host: `127.0.0.1:${s.port}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        seen.push(text);
        resolve({ status: res.statusCode ?? 0, json: (() => { try { return JSON.parse(text); } catch { return null; } })() });
      });
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const start = async () => {
  s = await startServer({ port: 0, serveWeb: false, root: path.join(tmp, "root"), share: "tailscale", shareNetwork: NET, devicesHome: home, publish: { providers: new Map([[fake.id, fake]]), now: () => clock, timing: { everyMs: 0 } } });
};
const IG = { account: "a-ig", text: "hola" };
const YT = { account: "a-yt", text: "hola", title: "Demo" };
const request = (extra = {}) => ({ path: PROJECT, piece: "reel", connection: "brand", targets: [IG], sha256: sha("video-v01"), requestId: randomUUID(), confirm: true, ...extra });
const list = async (): Promise<ProjectPublishResponse> => (await call("GET", `/api/project/publish?path=${PROJECT}`)).json;
const metrics = async (refresh?: boolean): Promise<ProjectMetrics> => (await call("POST", "/api/project/publish/metrics", { path: PROJECT, ...(refresh ? { refresh } : {}) })).json;
const link = (ref: string, piece = "reel") => call("POST", "/api/project/publish/link", { path: PROJECT, piece, ref });
/** published, with its link */
async function published(targets: object[] = [IG, YT]) {
  const r = await call("POST", "/api/project/publish", request({ targets }));
  expect(r.status).toBe(202);
  for (let i = 0; i < 200 && (await list()).publications[0].targets.some((t) => t.state !== "published"); i++) {
    await call("POST", "/api/project/publish/refresh", { path: PROJECT });
    await new Promise((done) => setTimeout(done, 10));
  }
  const p = (await list()).publications[0];
  expect(p.targets.map((t) => [t.state, t.error])).toEqual(p.targets.map(() => ["published", null]));
  return p;
}
const linksOnDisk = async () => fs.readdir(P(".frameback/publication-links")).catch(() => []);

beforeEach(async () => {
  clock = Date.now();
  seen.length = 0;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-bl145-"));
  home = path.join(tmp, "home");
  proj = path.join(tmp, "root", PROJECT);
  await fs.mkdir(P("entregas/reel"), { recursive: true });
  await fs.writeFile(P("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo" }));
  await fs.writeFile(P(V01), "video-v01");
  await S.openReview(P(V01));
  await new ConnectionStore(home).add({ name: "brand", provider: "fake", key: KEY });
  fake = new Counting();
  await start();
  expect((await call("POST", "/api/project/final", { path: PROJECT, file: V01 })).status).toBe(200);
  expect((await call("PUT", "/api/project/publish/settings", { path: PROJECT, connection: "brand", profile: "brand-a", accounts: [] })).status).toBe(200);
});
afterEach(async () => {
  await s.close();
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

describe("the numbers of what is published", () => {
  it("per network, with their date; what a network does not give is null, not 0; nothing is written", async () => {
    expect(await metrics()).toEqual({ path: PROJECT, posts: [], checkedAt: null, error: null });
    const p = await published();
    const before = await fs.readFile(P(`.frameback/publications/${p.id}.json`), "utf8");
    const m = await metrics();
    expect(m.error).toBeNull();
    expect(m.checkedAt).toBe(new Date(clock).toISOString());
    expect(m.posts.map((x) => [x.publication, x.piece, x.account, x.network])).toEqual([[p.id, "reel", "a-ig", "instagram"], [p.id, "reel", "a-yt", "youtube"]]);
    const [ig, yt] = m.posts;
    expect(ig.numbers!.views).toBeGreaterThan(0);
    expect(ig.numbers!.averageWatch).toBeGreaterThan(0);
    expect(ig.at).toMatch(/^\d{4}-.*Z$/);
    expect(yt.numbers).toMatchObject({ views: expect.any(Number), shares: null, saves: null, averageWatch: null });
    expect(await fs.readFile(P(`.frameback/publications/${p.id}.json`), "utf8")).toBe(before);
    expect((await fs.readdir(P(".frameback"), { recursive: true })).filter((f) => /metric/i.test(f))).toEqual([]);
    expect(seen.join("\n")).not.toContain(KEY);
  });

  it("is kept for half an hour; asking again needs the button, and that at most once a minute", async () => {
    await published();
    await Promise.all([metrics(), metrics(), metrics(true)]);
    expect(fake.asked).toHaveLength(1);
    clock += 29 * MIN;
    await metrics();
    expect(fake.asked).toHaveLength(1);
    await metrics(true);
    await metrics(true);
    expect(fake.asked).toHaveLength(2);
    clock += 31 * MIN;
    await metrics();
    expect(fake.asked).toHaveLength(3);
    await list(); // reading the page or the project asks nothing
    await call("GET", "/api/projects");
    expect(fake.asked).toHaveLength(3);
  });

  it("with an error, or no connection to the internet, the last numbers stay with their date, and it is not asked at every look", async () => {
    await published();
    const good = await metrics();
    for (const [fail, text] of [[() => { throw new Error(`socket ${KEY}`); }, /clear answer/], [() => { throw new ProviderError("rejected", `no permission ${KEY}`); }, /no permission \[key\]/]] as const) {
      fake.reply = fail;
      fake.asked = [];
      clock += 31 * MIN;
      const m = await metrics();
      expect(m.posts).toEqual(good.posts);
      expect(m.checkedAt).toBe(good.checkedAt);
      expect(m.error).toMatchObject({ code: "provider_error", message: expect.stringMatching(text) });
      await metrics();
      expect(fake.asked).toHaveLength(1);
    }
    expect(seen.join("\n")).not.toContain("canary");
    fake.reply = null;
    clock += 31 * MIN;
    expect((await metrics()).error).toBeNull();
  });

  it("numbers that are not numbers count as not available, and a link of another network is dropped", async () => {
    const p = await published();
    const row = { ref: "fake-1", account: "a-ig", network: "instagram", at: new Date(clock).toISOString(), publishedAt: null, status: "ready" };
    fake.reply = () => ({ posts: [{ ...row, numbers: { views: 12, likes: null, comments: 0, shares: null, saves: null, averageWatch: null } }, { ...row, account: "someone-else", numbers: { views: 9, likes: null, comments: null, shares: null, saves: null, averageWatch: null } }] });
    expect((await metrics()).posts.map((x) => [x.publication, x.account, x.numbers])).toEqual([[p.id, "a-ig", { views: 12, likes: null, comments: 0, shares: null, saves: null, averageWatch: null }]]);
    for (const views of [-1, "12", 1e400, {}, 1.5]) {
      fake.reply = () => ({ posts: [{ ...row, numbers: { views, likes: 3, comments: null, shares: null, saves: null, averageWatch: null } }] });
      clock += 31 * MIN;
      expect((await metrics()).posts[0].numbers, String(views)).toMatchObject({ views: null, likes: 3 });
    }
  });

  it("for a view of many projects: from memory, by project, piece and network, with both dates, and asking nothing", async () => {
    const p = await published();
    expect((await link("fake-direct-1")).status).toBe(200);
    const publisher = new Publisher({ connections: new ConnectionStore(home), providers: new Map([[fake.id, fake]]), now: () => clock });
    const ref = (rel: string) => ({ abs: path.join(tmp, "root", rel), dp: { path: rel } }) as ProjectRef;
    const projects = [ref(PROJECT), ref("gone")];
    const cold = await publisher.cachedMetrics(projects);
    expect(cold.map((x) => [x.project, x.piece, x.network, x.numbers])).toEqual([[PROJECT, "reel", "instagram", null], [PROJECT, "reel", "youtube", null], [PROJECT, "reel", "instagram", null], [PROJECT, "reel", "tiktok", null]]);
    expect(cold[2].publishedAt).toMatch(/Z$/);
    expect(fake.asked).toEqual([]);
    await publisher.metrics(projects[0]);
    clock += 24 * 60 * MIN;
    const warm = await publisher.cachedMetrics(projects);
    expect(fake.asked).toHaveLength(1);
    expect(warm[0]).toMatchObject({ publication: p.id, accountName: "@brand.a", at: expect.stringMatching(/Z$/), publishedAt: expect.stringMatching(/Z$/), numbers: { views: expect.any(Number) } });
    expect(warm.every((x) => x.numbers)).toBe(true);
  });

  it("survives a restart in the user's folder: private, only numbers, dates and ids, and a damaged or huge file is dropped", async () => {
    await published();
    const { id } = (await link("fake-direct-1")).json;
    const good = await metrics();
    const file = path.join(home, METRICS_FILE);
    const text = await fs.readFile(file, "utf8");
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    for (const private_ of [KEY, "canary", "hola", "Three review", "@brand", "https://", PROJECT, id]) expect(text).not.toContain(private_);
    const restart = async () => { await s.close(); await start(); fake.asked = []; };
    const cached = () => new Publisher({ connections: new ConnectionStore(home), providers: new Map([[fake.id, fake]]), now: () => clock }).cachedMetrics([{ abs: proj, dp: { path: PROJECT } } as ProjectRef]);

    await restart();
    clock += 10 * MIN;
    expect((await cached()).map((x) => x.numbers)).toEqual(good.posts.map((x) => x.numbers));
    expect((await metrics()).posts).toEqual(good.posts);
    expect(fake.asked).toEqual([]);
    // with no answer after restarting, what was known stays; the failure is not saved
    fake.reply = () => { throw new Error("offline"); };
    clock += 31 * MIN;
    expect(await metrics()).toMatchObject({ posts: good.posts, checkedAt: good.checkedAt, error: { code: "provider_error" } });
    expect(await fs.readFile(file, "utf8")).toBe(text);
    fake.reply = null;

    for (const bad of ["{", "null", `{"version":1,"posts":[{"connectionId":"x"}]}`, `${text}${" ".repeat(3 * 1024 * 1024)}`]) {
      await fs.writeFile(file, bad);
      await restart();
      expect((await cached()).every((x) => x.numbers === null), bad.slice(0, 40)).toBe(true);
      const again = await metrics();
      expect(again.error).toBeNull();
      expect(again.posts).toHaveLength(4);
      expect(fake.asked).toHaveLength(1);
      expect(JSON.parse(await fs.readFile(file, "utf8")).posts).toHaveLength(2);
    }
  });

  it("a saved answer without a possible date is dropped, only that one, and the page still answers", async () => {
    await published();
    expect((await link("fake-direct-1")).status).toBe(200);
    await metrics();
    const file = path.join(home, METRICS_FILE);
    const good = JSON.parse(await fs.readFile(file, "utf8"));
    fake.reply = () => { throw new Error("offline"); };
    for (const bad of [-1e300, -1, 0.5, 1e300, null, "x"]) {
      await fs.writeFile(file, JSON.stringify({ ...good, posts: good.posts.map((p: { ref: string }) => (p.ref === "fake-1" ? { ...p, answeredAt: bad } : p)) }));
      await s.close();
      await start();
      const r = await call("POST", "/api/project/publish/metrics", { path: PROJECT });
      expect(r.status, String(bad)).toBe(200);
      expect(r.json.posts.map((x: { publication: string }) => x.publication.slice(0, 3)), String(bad)).toEqual(["lnk", "lnk"]);
    }
  });

  it("a date to come, left by a clock that jumped ahead, counts for nothing: neither in memory nor on disk", async () => {
    const file = path.join(home, METRICS_FILE);
    const source = (views: number | null) => ({ connectionId: `con-${"0".repeat(24)}`, refs: ["x"], ask: async () => {
      if (views === null) throw new PublishError(502, "provider_error", "offline");
      return { posts: [{ ref: "x", account: "a", network: "instagram" as const, status: "ready" as const, at: null, publishedAt: null, numbers: { views, likes: null, comments: null, shares: null, saves: null, averageWatch: null } }] };
    } });
    const right = clock;
    const cache = new MetricsCache(() => clock, file);
    clock = right + 40 * 24 * 60 * MIN;
    await cache.read(source(1), false);
    clock = right;
    const restarted = new MetricsCache(() => clock, file);
    await restarted.load();
    expect(restarted.entry(source(1).connectionId, "x")).toBeUndefined();
    expect(await cache.read(source(null), false)).toMatchObject({ message: "offline" }); // it was asked
    expect(cache.entry(source(1).connectionId, "x")).toMatchObject({ askedAt: right, answeredAt: null, rows: [{ numbers: { views: 1 } }] });
    clock += 31 * MIN;
    await cache.read(source(2), false);
    expect(cache.entry(source(1).connectionId, "x")).toMatchObject({ answeredAt: clock, rows: [{ numbers: { views: 2 } }] });
    expect(JSON.parse(await fs.readFile(file, "utf8")).posts).toMatchObject([{ answeredAt: clock }]);
  });

  it("the saved file has a limit: the oldest answers go first", async () => {
    const file = path.join(home, METRICS_FILE);
    const cache = new MetricsCache(() => clock, file);
    const numbers = { views: 1, likes: 1, comments: 1, shares: 1, saves: 1, averageWatch: 1 };
    const ask = async (refs: string[]) => ({ posts: refs.map((ref) => ({ ref, account: "a".repeat(200), network: "instagram" as const, status: "ready" as const, at: null, publishedAt: null, numbers })) });
    for (const [i, name] of ["old", "new"].entries()) {
      clock += i * MIN;
      await cache.read({ connectionId: `con-${"0".repeat(24)}`, refs: Array.from({ length: 2400 }, (_, n) => `${name}-${n}`), ask }, false);
    }
    expect((await fs.stat(file)).size).toBeLessThanOrEqual(2 * 1024 * 1024);
    const refs = JSON.parse(await fs.readFile(file, "utf8")).posts.map((p: { ref: string }) => p.ref);
    expect(refs.filter((r: string) => r.startsWith("new-"))).toHaveLength(2400);
  });

  it("asks in lots of at most a hundred", async () => {
    await published([IG]);
    const file = JSON.parse(await fs.readFile(P(`.frameback/publications/${(await list()).publications[0].id}.json`), "utf8"));
    const { RecordSigner } = await import("./signature.js");
    const signer = new RecordSigner(home);
    const { signature: _s, ...rec } = file;
    for (let i = 0; i < 149; i++) {
      const copy = { ...rec, id: `pub-${i.toString(16).padStart(24, "0")}`, ref: `many-${i}` };
      await fs.writeFile(P(`.frameback/publications/${copy.id}.json`), JSON.stringify(await signer.sign(await fs.realpath(proj), copy)));
    }
    await metrics();
    expect(fake.asked.map((x) => x.length)).toEqual([100, 50]);
  });

  it("a provider without metrics: nothing is asked nor offered; a record of another computer, neither", async () => {
    const p = await published();
    const overview = async () => (await call("GET", "/api/publish")).json.providers[0];
    expect(await overview()).toMatchObject({ metrics: true, recentPosts: true });
    const file = P(`.frameback/publications/${p.id}.json`);
    const good = await fs.readFile(file, "utf8");
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(good), signature: "0".repeat(64) }));
    expect((await metrics()).posts).toEqual([]);
    await fs.writeFile(file, good);
    for (const op of ["metrics", "recentPosts"]) Object.defineProperty(fake, op, { value: undefined });
    expect(await overview()).toMatchObject({ metrics: false, recentPosts: false });
    expect(await metrics()).toMatchObject({ posts: [], error: null });
    expect((await call("GET", `/api/project/publish/posts?path=${PROJECT}`)).json.code).toBe("not_supported");
    expect(fake.asked).toEqual([]);
  });
});

describe("a post made straight at the provider", () => {
  it("BL-157: whose file is the approved video of another piece is not linked without the owner's word; unknown claims nothing", async () => {
    const approve = async (piece: string, data: string) => {
      const file = `entregas/${piece}/demo_calle_${piece}_v01.mp4`;
      await fs.mkdir(path.dirname(P(file)), { recursive: true });
      await fs.writeFile(P(file), data);
      return (await call("POST", "/api/project/final", { path: PROJECT, file })).json.final.file as string;
    };
    const name = path.basename(await approve("reel-2-edit", "another video"));
    await approve("reel-3-hook", "a third video");
    const size = "another video".length; // the third one has the same size and another name
    const asked: string[] = [];
    let file: unknown;
    fake.postFile = async (_ctx, ref) => { asked.push(ref); if (file instanceof Error) throw file; return file as never; };
    const said = async (f: unknown, piece = "reel", extra = {}) => { file = f; return call("POST", "/api/project/publish/link", { path: PROJECT, piece, ref: "fake-direct-1", ...extra }); };
    const undo = async (r: Reply) => { expect(r.status).toBe(200); await call("POST", "/api/project/publish/unlink", { path: PROJECT, id: r.json.id }); };

    await call("GET", `/api/project/publish/posts?path=${PROJECT}`);
    expect(asked).toEqual([]); // only the chosen post is looked at
    expect(await said({ name, size })).toMatchObject({ status: 409, json: { code: "other_piece", pieces: ["reel-2-edit"] } });
    expect(asked).toEqual(["fake-direct-1"]);
    expect(await said({ name: "demo_calle_reel-2-edit_v01.mp4", size })).toMatchObject({ status: 409 }); // the version it is a copy of
    expect(await linksOnDisk()).toEqual([]);
    await undo(await said({ name, size }, "reel-2-edit")); // the right piece asks nothing
    await undo(await said({ name, size }, "reel", { acknowledgeOtherPiece: true }));
    for (const unknown of [null, { name, size: size + 1 }, { name: "video.mp4", size }, { name }, { size }, "x", new Error("offline"), new ProviderError("rejected", "no such post")]) await undo(await said(unknown));
  });


  it("is chosen from the list of the project's profile, followed in its piece, and unlinked", async () => {
    const found = await call("GET", `/api/project/publish/posts?path=${PROJECT}`);
    expect(found.status).toBe(200);
    expect(found.json.posts[0]).toMatchObject({ ref: "fake-direct-1", targets: [{ account: "a-ig", accountName: "@brand.a", network: "instagram", url: expect.stringMatching(/^https:\/\/www\.instagram\.com\//) }, { network: "tiktok" }] });
    expect(JSON.stringify(found.json)).not.toContain("b-ig"); // another profile

    const r = await link("fake-direct-1");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ id: expect.stringMatching(/^lnk-[0-9a-f]{24}$/), piece: "reel", connection: "brand", by: "local", foreign: false });
    expect((await list()).linked).toEqual([r.json]);
    expect((await list()).publications).toEqual([]);
    const m = await metrics();
    expect(m.posts.map((x) => [x.publication, x.network])).toEqual([[r.json.id, "instagram"], [r.json.id, "tiktok"]]);
    expect(m.posts[0].numbers!.views).toBeGreaterThan(0);

    // twice, on this piece or on another
    expect((await link("fake-direct-1")).json.code).toBe("already_linked");
    expect((await link("fake-direct-1", "yt")).json.code).toBe("already_linked");
    expect((await call("GET", `/api/project/publish/posts?path=${PROJECT}`)).json.posts.map((p: { ref: string }) => p.ref)).not.toContain("fake-direct-1");

    expect((await call("POST", "/api/project/publish/unlink", { path: PROJECT, id: r.json.id })).status).toBe(200);
    expect((await list()).linked).toEqual([]);
    expect(await linksOnDisk()).toEqual([]);
    expect((await metrics()).posts).toEqual([]);
  });

  it("only what the provider lists for this profile can be linked, and not what Frameback published", async () => {
    expect((await link("made-up")).json.code).toBe("post_not_found");
    expect((await link("../x")).status).toBe(400);
    await published([IG]);
    expect((await link("fake-1")).json.code).toBe("already_linked");
    expect(await linksOnDisk()).toEqual([]);
  });

  it("a provider that lists more than a hundred does not break the list: the first hundred are shown", async () => {
    fake.recentPosts = async () => ({ posts: Array.from({ length: 130 }, (_, i) => ({ ref: `many-${i}`, publishedAt: null, text: "", targets: [{ account: "a-ig", network: "instagram" as const, url: null }] })) });
    const r = await call("GET", `/api/project/publish/posts?path=${PROJECT}`);
    expect([r.status, r.json.posts.length, r.json.posts[99].ref]).toEqual([200, 100, "many-99"]);
  });

  it("serves to look only: nothing can be retried, cancelled or closed with it", async () => {
    const { id } = (await link("fake-direct-1")).json;
    for (const [op, body] of [["cancel", {}], ["retry", { account: "a-ig" }], ["close", { account: "a-ig", confirm: true }]] as const)
      expect((await call("POST", `/api/project/publish/${op}`, { path: PROJECT, id, ...body })).status, op).toBe(400);
    // nor by putting its signed file among the publications
    const file = (await linksOnDisk())[0];
    const content = JSON.parse(await fs.readFile(P(`.frameback/publication-links/${file}`), "utf8"));
    const { RecordSigner } = await import("./signature.js");
    const real = await fs.realpath(proj);
    expect((await new RecordSigner(home).verifier(real, "frameback.linked-post"))(content)).toBe(true);
    expect((await new RecordSigner(home).verifier(real))(content)).toBe(false);
  });

  it("counts as a possible duplicate when its piece is published on that account, and only there", async () => {
    const { id } = (await link("fake-direct-1")).json;
    const v = await call("POST", "/api/project/publish/validate", { path: PROJECT, piece: "reel", connection: "brand", targets: [IG, YT] });
    expect(v.json).toMatchObject({ ok: true, duplicates: [{ account: "a-ig", publication: id, state: "published", certain: false, foreign: false, linked: true }] });
    const no = await call("POST", "/api/project/publish", request());
    expect([no.status, no.json.code]).toEqual([409, "already_published"]);
    expect((await call("POST", "/api/project/publish", request({ allowDuplicates: [{ account: "a-ig", publication: id }] }))).status).toBe(202);
    expect((await call("POST", "/api/project/publish", request({ targets: [YT] }))).status).toBe(202);
  });

  it("a forged, copied or unreadable one is not followed: it has no link, it still warns, and the owner can remove it", async () => {
    const { id } = (await link("fake-direct-1")).json;
    const file = P(`.frameback/publication-links/${id}.json`);
    const rec = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, JSON.stringify({ ...rec, ref: "fake-direct-2" }));
    const [l] = (await list()).linked;
    expect(l).toMatchObject({ id, foreign: true });
    expect(l.targets.every((t) => t.url === null)).toBe(true);
    expect((await metrics()).posts).toEqual([]);
    expect((await call("POST", "/api/project/publish", request())).json).toMatchObject({ code: "already_published", duplicates: [{ publication: id, foreign: true, url: null }] });
    await fs.writeFile(file, "{");
    expect((await list()).unreadable).toEqual([`${id}.json`]);
    expect((await call("POST", "/api/project/publish", request())).json.code).toBe("unreadable_record");
    await fs.writeFile(file, JSON.stringify({ ...rec, piece: "yt" }));
    expect((await call("POST", "/api/project/publish/unlink", { path: PROJECT, id })).status).toBe(200);
    expect(await linksOnDisk()).toEqual([]);
  });

  it("needs the connection of the project", async () => {
    await fs.rm(P(".frameback/publish.json"));
    expect((await call("GET", `/api/project/publish/posts?path=${PROJECT}`)).json.code).toBe("no_connection");
    expect((await link("fake-direct-1")).json.code).toBe("no_connection");
    expect(fake.lists).toBe(0);
  });
});

describe("in the dashboard (EP-010)", () => {
  const board = async (): Promise<BoardResponse> => (await call("GET", "/api/board")).json;
  const gathered = () => vi.waitFor(async () => { const b = await board(); expect(b.gathering.asking).toBe(false); return b; }, { timeout: 10_000, interval: 10 });
  const views = (b: BoardResponse) => b.metrics!.map((m) => [m.publication.slice(0, 3), m.network, typeof m.numbers?.views]);

  it("opening it asks nothing; Performance asks for what is missing or older than half an hour, once for all who look", async () => {
    await published();
    expect(views(await board())).toEqual([["pub", "instagram", "undefined"], ["pub", "youtube", "undefined"]]);
    expect(fake.asked).toEqual([]);
    const answers = await Promise.all([call("POST", "/api/board/metrics", {}), call("POST", "/api/board/metrics", {})]);
    expect(answers.map((r) => r.status)).toEqual([202, 202]);
    expect(views(await gathered())).toEqual([["pub", "instagram", "number"], ["pub", "youtube", "number"]]);
    clock += 29 * MIN;
    await call("POST", "/api/board/metrics", {});
    await gathered();
    expect(fake.asked).toEqual([["fake-1"]]);
    clock += 2 * MIN;
    fake.reply = () => { throw new Error("offline"); };
    await call("POST", "/api/board/metrics", {});
    const b = await gathered();
    expect(fake.asked).toHaveLength(2);
    expect(b.gathering.error).toMatch(/clear answer/);
    expect(views(b)).toEqual([["pub", "instagram", "number"], ["pub", "youtube", "number"]]);
  });

  it("a linked post is published, with its numbers; a piece also published from here is still one; a restart keeps them", async () => {
    clock = Date.now() + MIN; // after its final was approved
    await link("fake-direct-1");
    expect((await board()).pieces).toMatchObject([{ id: "reel", publications: [{ linked: true, current: true, targets: [{ network: "instagram", state: "published" }, { network: "tiktok", state: "published" }] }] }]);
    const [{ id }] = (await list()).linked;
    expect((await call("POST", "/api/project/publish", request({ allowDuplicates: [{ account: "a-ig", publication: id }] }))).status).toBe(202);
    await vi.waitFor(async () => { await call("POST", "/api/project/publish/refresh", { path: PROJECT }); expect((await list()).publications[0].targets[0].state).toBe("published"); }, { timeout: 10_000 });
    await call("POST", "/api/board/metrics", {});
    const before = await gathered();
    expect(before.pieces).toHaveLength(1);
    expect(views(before).sort()).toEqual([["lnk", "instagram", "number"], ["lnk", "tiktok", "number"], ["pub", "instagram", "number"]]);
    expect(fake.asked).toHaveLength(1); // both in one question
    await s.close();
    await start();
    fake.asked = [];
    expect((await board()).metrics).toEqual(before.metrics);
    expect(fake.asked).toEqual([]);
  });

  it("without a connection that tells, it says that there are no metrics", async () => {
    await published();
    await fs.rm(path.join(home, CONNECTIONS_FILE));
    await s.close();
    await start();
    expect((await board()).metrics).toBeNull();
  });
});

it("a reviewer link gets nothing of this", async () => {
  await published([IG]);
  const Cookie = `${shareCookieName(s.share!)}=${s.share!.key}`;
  for (const [method, p, body] of [["POST", "metrics", {}], ["GET", `posts?path=${PROJECT}`, undefined], ["POST", "link", { piece: "reel", ref: "fake-direct-1" }], ["POST", "unlink", { id: `lnk-${"0".repeat(24)}` }]] as const) {
    const send = (headers: Record<string, string>) => call(method, `/api/project/publish/${p}`, body && { path: PROJECT, ...body }, { Host: TS_NAME, ...headers });
    expect((await send({ Cookie })).status, p).toBe(403);
    expect((await send({})).status, p).toBe(401);
  }
  expect((await call("POST", "/api/board/metrics", {}, { Host: TS_NAME, Cookie })).status).toBe(403);
  expect(fake.asked).toEqual([]);
  expect(fake.lists).toBe(0);
});
