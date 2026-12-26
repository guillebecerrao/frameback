/**
 * BL-152 (EP-011) — the history of results: readings that the server takes by itself at 1, 3, 7 and 28 days, and what each post
 * was like. With a fake provider and a fake clock. Made-up names; no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DAY_MS, type HistoryRecord, type PieceHistory, type PostMetrics, type PostSamples } from "../../core/index.js";
import * as S from "../../core/store.js";
import { startServer, type RunningServer } from "../index.js";
import { ProjectIndex, projectRefs } from "../projects.js";
import { shareCookieName, type ShareNetwork } from "../share.js";
import { CONNECTIONS_FILE, ConnectionStore } from "./connections.js";
import { FakeProvider } from "./fake.js";
import { HISTORY_DIR } from "./history-store.js";
import { HistoryTask } from "./history.js";
import { ProviderError, type ProviderContext } from "./provider.js";
import { Publisher } from "./publisher.js";

const PROJECT = "2026-11-20_demo_calle";
const V01 = "entregas/reel/demo_calle_reel_v01.mp4";
const KEY = "sk_test_Zq8+/canary==91xYw";
const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };
const HOUR = 3_600_000;
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const iso = (ms: number) => new Date(ms).toISOString();
type Numbers = PostMetrics["posts"][number]["numbers"];
const numbers = (views: number | null, o: Partial<Numbers> = {}): Numbers => ({ views, likes: 0, comments: null, shares: null, saves: null, averageWatch: 4.2, ...o });

/** Tells the numbers by the fake clock: read `lag` ago, of what went out at `out` on each network. */
class Clocked extends FakeProvider {
  asked: string[][] = [];
  looked: string[] = [];
  lag = HOUR;
  fail: Error | null = null;
  out: Record<string, number | null> = {};
  syncs: "ready" | "pending" | "unavailable" = "ready";
  numbers: Numbers | null = null;
  kept: (account: string) => PostSamples["networks"][number]["samples"] = () => [];
  samplesFail: Error | null = null;
  override async metrics(_ctx: ProviderContext, refs: string[]): Promise<PostMetrics> {
    this.asked.push(refs);
    if (this.fail) throw this.fail;
    return { posts: refs.flatMap((ref) => Object.entries(this.out).map(([account, out]) => ({ ref, account, network: NETWORKS[account], status: this.syncs, at: this.syncs === "ready" ? iso(clock - this.lag) : null, publishedAt: out === null ? null : iso(out), numbers: this.numbers ?? numbers(out === null ? 1 : Math.floor((clock - out) / HOUR)) }))) };
  }
  override async samples(_ctx: ProviderContext, ref: string): Promise<PostSamples> {
    this.looked.push(ref);
    if (this.samplesFail) throw this.samplesFail;
    return { networks: Object.keys(this.out).map((account) => ({ account, network: NETWORKS[account], samples: this.kept(account) })) };
  }
}
const NETWORKS: Record<string, "instagram" | "tiktok" | "youtube"> = { "a-ig": "instagram", "a-tt": "tiktok", "a-yt": "youtube" };

let tmp: string, home: string, proj: string, s: RunningServer, clock: number, start: number, fake: Clocked, log: string[];
const P = (rel: string) => path.join(proj, ...rel.split("/"));
type Reply = { status: number; headers: http.IncomingHttpHeaders; text: string; json: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
function call(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: s.port, path: p, method, headers: { Host: `127.0.0.1:${s.port}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() });
      });
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const options = () => ({ providers: new Map([[fake.id, fake]]), now: () => clock, timing: { everyMs: 0 } });
/** one more server on the same folder, without HTTP */
function server(): HistoryTask {
  const publisher = new Publisher({ connections: new ConnectionStore(home), ...options() });
  return new HistoryTask(publisher, () => projectRefs(new ProjectIndex(path.join(tmp, "root"))), () => clock);
}
const IG = { account: "a-ig", text: "hola #uno #dos" };
const YT = { account: "a-yt", text: "hola", title: "Demo" };
const request = (extra = {}) => ({ path: PROJECT, piece: "reel", connection: "brand", targets: [IG], sha256: sha("video-v01"), requestId: randomUUID(), confirm: true, ...extra });
const publish = async (extra = {}): Promise<string> => {
  const r = await call("POST", "/api/project/publish", request(extra));
  expect(r.status, r.text).toBe(202);
  return r.json.id;
};
/** published, with its link in the record */
async function published(extra = {}): Promise<string> {
  const id = await publish(extra);
  await vi.waitFor(async () => {
    const r = await call("POST", "/api/project/publish/refresh", { path: PROJECT });
    expect(r.json.publications.find((p: { id: string }) => p.id === id).targets.every((t: { state: string }) => t.state === "published")).toBe(true);
  }, { timeout: 10_000, interval: 20 });
  await noted(id);
  return id;
}
const file = (id: string) => path.join(home, HISTORY_DIR, `${id}.json`);
const saved = async (id: string): Promise<HistoryRecord> => JSON.parse(await fs.readFile(file(id), "utf8"));
const noted = (id: string) => vi.waitFor(() => saved(id), { timeout: 10_000, interval: 10 });
const ages = async (id: string, account = "a-ig") => {
  const t = (await saved(id)).targets.find((x) => x.account === account)!;
  return t.readings.map((r) => Math.round(((Date.parse(r.at) - Date.parse(t.publishedAt!)) / DAY_MS) * 100) / 100);
};
const view = async (piece = "reel"): Promise<PieceHistory> => (await call("GET", `/api/project/publish/history?path=${PROJECT}&piece=${piece}`)).json;
const marks = async () => (await view()).posts[0].targets[0].marks.map((m) => m.state);

beforeEach(async () => {
  start = clock = Math.floor(Date.now() / 1000) * 1000;
  log = [];
  vi.spyOn(process.stderr, "write").mockImplementation((t) => (log.push(String(t)), true));
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-bl152-"));
  home = path.join(tmp, "home");
  proj = path.join(tmp, "root", PROJECT);
  await fs.mkdir(P("entregas/reel"), { recursive: true });
  await fs.writeFile(P("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo" }));
  await fs.writeFile(P(V01), "video-v01");
  await S.openReview(P(V01));
  await new ConnectionStore(home).add({ name: "brand", provider: "fake", key: KEY });
  fake = new Clocked();
  fake.out = { "a-ig": start };
  s = await startServer({ port: 0, serveWeb: false, root: path.join(tmp, "root"), share: "tailscale", shareNetwork: NET, devicesHome: home, publish: options() });
  expect((await call("POST", "/api/project/final", { path: PROJECT, file: V01 })).status).toBe(200);
  expect((await call("PUT", "/api/project/publish/settings", { path: PROJECT, connection: "brand", profile: "brand-a", accounts: [] })).status).toBe(200);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await s.close();
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

describe("the readings", () => {
  it("are taken by themselves, one per day at most, with their real dates; nothing before the first day nor after 28; private files", async () => {
    const id = await published();
    const before = await fs.readFile(P(`.frameback/publications/${id}.json`), "utf8");
    const task = server();
    for (let h = 0; h <= 35 * 24; h += 4) {
      clock = start + h * HOUR;
      await task.run();
      if (h === 20) expect((await saved(id)).targets[0].readings).toEqual([]);
    }
    const got = await ages(id);
    expect(got.map(Math.floor)).toEqual(Array.from({ length: 28 }, (_, i) => i + 1));
    const { targets: [t] } = await saved(id);
    expect(t.readings.every((r) => r.source === "live" && Date.parse(r.askedAt) - Date.parse(r.at) === HOUR)).toBe(true);
    expect((await view()).posts[0].targets[0]).toMatchObject({ publishedAt: iso(start), marks: [1, 3, 7, 28].map((day) => ({ day, state: "taken" })) });
    expect((await view()).posts[0].targets[0].readings.some((r) => r.late)).toBe(false);
    const asked = fake.asked.length;
    clock += 90 * DAY_MS;
    await task.run();
    expect(fake.asked).toHaveLength(asked);
    expect(await fs.readFile(P(`.frameback/publications/${id}.json`), "utf8")).toBe(before);
    expect((await fs.stat(path.join(home, HISTORY_DIR))).mode & 0o777).toBe(0o700);
    for (const name of await fs.readdir(path.join(home, HISTORY_DIR))) expect((await fs.stat(path.join(home, HISTORY_DIR, name))).mode & 0o777, name).toBe(0o600);
    expect(await fs.readFile(file(id), "utf8")).not.toMatch(/canary|hola|https:/);
  });

  it("after a long sleep one reading stands for the latest mark, late; the others are missed, not made up", async () => {
    const id = await published();
    const task = server();
    clock = start + 25 * HOUR + HOUR;
    await task.run();
    clock = start + 10 * DAY_MS;
    await task.run();
    expect(await ages(id)).toEqual([1.04, 9.96]);
    expect(await marks()).toEqual(["taken", "missed", "taken", "upcoming"]);
    expect((await view()).posts[0].targets[0].readings.map((r) => [r.mark, r.late, r.recovered])).toEqual([[1, false, false], [7, true, false]]);
  });

  it("numbers of before the mark do not reach it: it is asked again, less and less often", async () => {
    const id = await published();
    fake.lag = 30 * HOUR;
    const task = server();
    const asked = () => fake.asked.length;
    clock = start + DAY_MS;
    for (let m = 0; m < 6 * 60; m += 10, clock += 10 * 60_000) await task.run();
    expect((await saved(id)).targets[0].readings).toEqual([]);
    expect(asked()).toBe(4); // at 0, 0:30, 1:30 and 3:30
    fake.lag = HOUR;
    clock = start + 40 * HOUR;
    await task.run();
    expect(await ages(id)).toEqual([1.63]);
    expect(await marks()).toEqual(["taken", "upcoming", "upcoming", "upcoming"]);
  });

  it("a failure, 'pending', 'unavailable' or numbers that are all unknown are no reading; null stays null and 0 stays 0", async () => {
    const id = await published();
    const task = server();
    clock = start + 26 * HOUR;
    fake.fail = new Error(`offline ${KEY}`);
    await task.run();
    const step = async () => { clock += 3 * HOUR; await task.run(); };
    fake.fail = null;
    for (const status of ["pending", "unavailable"] as const) { fake.syncs = status; await step(); }
    fake.syncs = "ready";
    fake.numbers = { views: null, likes: null, comments: null, shares: null, saves: null, averageWatch: null };
    await step();
    expect((await saved(id)).targets[0].readings).toEqual([]);
    fake.numbers = numbers(0);
    clock += DAY_MS;
    await task.run();
    expect((await saved(id)).targets[0].readings.map((r) => r.numbers)).toEqual([{ views: 0, likes: 0, comments: null, shares: null, saves: null, averageWatch: 4.2 }]);
    expect(log.join("")).not.toContain("canary");
  });

  it("each network counts from its own date, and one without a date claims no mark", async () => {
    fake.out = { "a-ig": start, "a-yt": start + 5 * DAY_MS };
    const id = await published({ targets: [IG, YT] });
    const task = server();
    clock = start + 5.5 * DAY_MS;
    await task.run();
    expect([await ages(id), await ages(id, "a-yt")]).toEqual([[5.46], []]);
    clock = start + 7 * DAY_MS + 2 * HOUR;
    await task.run();
    expect([await ages(id), await ages(id, "a-yt")]).toEqual([[5.46, 7.04], [2.04]]);
    fake.out = { "a-ig": null };
    const other = await published({ allowDuplicates: [{ account: "a-ig", publication: id }] });
    clock += 3 * DAY_MS;
    await task.run();
    const t = (await view()).posts.find((p) => p.publication === other)!.targets[0];
    expect(t).toMatchObject({ publishedAt: null, marks: [], readings: [{ age: null, mark: null }] });
  });

  it("what was scheduled and nobody looked at since is followed too, without touching its record", async () => {
    const when = start + DAY_MS;
    const id = await publish({ when: iso(when) });
    await vi.waitFor(async () => expect((await call("GET", `/api/project/publish?path=${PROJECT}&piece=reel`)).json.publications[0].targets[0].state).toBe("scheduled"), { timeout: 10_000 });
    await noted(id);
    const before = await fs.readFile(P(`.frameback/publications/${id}.json`), "utf8");
    const task = server();
    fake.out = { "a-ig": null }; // without a date of the provider it is not known to be out
    clock = when + 26 * HOUR;
    await task.run();
    expect((await saved(id)).targets[0].readings).toEqual([]);
    fake.out = { "a-ig": when + 5 * 60_000 };
    clock += 2 * HOUR;
    await task.run();
    expect((await saved(id)).targets[0]).toMatchObject({ publishedAt: iso(when + 5 * 60_000), readings: [{ source: "live" }] });
    expect((await saved(id)).features.scheduledFor).toBe(iso(when));
    expect(await fs.readFile(P(`.frameback/publications/${id}.json`), "utf8")).toBe(before);
  });

  it("an old one gets one reading and is left alone; one that never has newer numbers is left alone as well", async () => {
    const id = await published();
    const task = server();
    fake.out = { "a-ig": start - 60 * DAY_MS };
    clock = start + 2 * DAY_MS;
    await task.run();
    expect(await ages(id)).toEqual([61.96]);
    expect((await view()).posts[0].targets[0].readings[0]).toMatchObject({ mark: 28, late: true });
    for (let i = 0; i < 5; i++) { clock += DAY_MS; await task.run(); }
    expect(fake.asked).toHaveLength(1);

    fake.out = { "a-ig": clock };
    const stuck = await published({ allowDuplicates: [{ account: "a-ig", publication: id }] });
    const out = clock;
    fake.asked = [];
    for (clock = out + 30 * DAY_MS; clock < out + 70 * DAY_MS; clock += HOUR) { fake.lag = clock - out - 20 * DAY_MS; await task.run(); }
    expect(await ages(stuck)).toEqual([20]);
    expect(fake.asked).toHaveLength(9); // the one that brought it, and eight more
    expect((await view()).posts.find((p) => p.publication === stuck)!.targets[0].marks.at(-1)).toEqual({ day: 28, state: "missed" });
  });
});

describe("what the provider kept", () => {
  const sample = (days: number, views: number | null) => ({ at: iso(start + days * DAY_MS), numbers: numbers(views) });

  it("fills the marks that were missed, on their real date and marked; one a day; asked once, and again only if another is missed", async () => {
    const id = await published();
    const task = server();
    fake.kept = () => [sample(0.5, 5), sample(1.02, 10), sample(1.3, 11), sample(7.01, 70), sample(8, null), sample(99, 1)].map((x) => (x.numbers.views === null ? { ...x, numbers: { ...x.numbers, likes: null, averageWatch: null } } : x));
    clock = start + 10 * DAY_MS;
    await task.run();
    expect((await saved(id)).targets[0].readings.map((r) => [r.source, r.numbers.views])).toEqual([["live", 240], ["recovered", 10], ["recovered", 70]]);
    expect((await view()).posts[0].targets[0].readings.map((r) => [r.mark, r.late, r.recovered])).toEqual([[1, false, true], [7, false, true], [null, false, false]]);
    expect(await marks()).toEqual(["taken", "missed", "taken", "upcoming"]);
    for (let h = 0; h < 19 * 24; h += 4, clock += 4 * HOUR) await task.run();
    expect(fake.looked).toHaveLength(1);
    expect(await marks()).toEqual(["taken", "missed", "taken", "taken"]);
  });

  it("is asked again when a later mark is missed", async () => {
    await published();
    const task = server();
    clock = start + 5 * DAY_MS;
    await task.run();
    clock = start + 9 * DAY_MS;
    await task.run();
    await task.run();
    expect(fake.looked).toHaveLength(2);
  });

  it("a refusal is not insisted on, and it takes nothing away", async () => {
    const id = await published();
    await published({ allowDuplicates: [{ account: "a-ig", publication: id }] });
    fake.samplesFail = new ProviderError("rejected", "too many", "connection");
    const task = server();
    clock = start + 5 * DAY_MS;
    for (let m = 0; m < 24 * 60; m += 10, clock += 10 * 60_000) await task.run();
    expect(fake.looked.length).toBeLessThanOrEqual(6); // at 0, 0:30, 1:30, 3:30, 7:30 and 15:30: one question each time
    expect((await ages(id)).map(Math.floor)).toEqual([4, 5]);
    fake.samplesFail = null;
    fake.kept = () => [sample(1, 10)];
    clock += DAY_MS;
    await task.run();
    expect(await ages(id)).toContain(1);
  });

  it("a provider without it still gives readings", async () => {
    Object.defineProperty(fake, "samples", { value: undefined });
    const id = await published();
    clock = start + 5 * DAY_MS;
    await server().run();
    expect(await ages(id)).toEqual([4.96]);
  });
});

/** `n` publications of that piece in all, signed, with ids and refs in a known order */
async function many(id: string, n: number): Promise<string[]> {
  const { signature: _s, ...rec } = JSON.parse(await fs.readFile(P(`.frameback/publications/${id}.json`), "utf8"));
  const { RecordSigner } = await import("./signature.js");
  const signer = new RecordSigner(home);
  const ids = Array.from({ length: n }, (_, i) => `pub-${i.toString(16).padStart(24, "0")}`);
  for (const [i, x] of ids.entries()) await fs.writeFile(P(`.frameback/publications/${x}.json`), JSON.stringify(await signer.sign(await fs.realpath(proj), { ...rec, id: x, ref: `many-${i}` })));
  return ids;
}

describe("one post that fails does not stop the others", () => {
  const kept = () => [{ at: iso(start + 1.01 * DAY_MS), numbers: numbers(10) }];
  const recovered = async (ids: string[]) => (await Promise.all(ids.map(async (x) => (await saved(x)).targets[0].readings.some((r) => r.source === "recovered")))).filter(Boolean).length;

  it.each([["refuses it", () => new ProviderError("rejected", "no such post")], ["gives no clear answer", () => new Error("500")]])("in what the provider kept, when it %s", async (_, error) => {
    const ids = await many(await published(), 15);
    const real = fake.samples.bind(fake);
    fake.samples = async (ctx, ref) => {
      if (ref !== "many-7") return real(ctx, ref);
      fake.looked.push(ref);
      throw error();
    };
    fake.kept = kept;
    const task = server();
    clock = start + 2.5 * DAY_MS;
    for (let m = 0; m < 24 * 60; m += 10, clock += 10 * 60_000) await task.run();
    expect(await recovered(ids)).toBe(14);
    expect(fake.looked.filter((r) => r === "many-7").length).toBeLessThanOrEqual(6); // it waits longer each time
  });

  it("in the numbers of now: its lot is divided until it is alone, with few questions", async () => {
    const ids = await many(await published(), 350);
    const real = fake.metrics.bind(fake);
    fake.metrics = async (ctx, refs) => {
      const answer = await real(ctx, refs);
      if (refs.includes("many-123")) throw new ProviderError("rejected", "no such post");
      return answer;
    };
    const task = server();
    clock = start + 26 * HOUR;
    await task.run();
    const with1 = async () => (await Promise.all(ids.map(async (x) => (await saved(x)).targets[0].readings.length))).filter((n) => n === 1).length;
    expect(await with1()).toBe(349);
    expect(fake.asked.length).toBeLessThanOrEqual(4 + 14);
    const before = fake.asked.length;
    clock += DAY_MS;
    await task.run();
    expect(fake.asked.slice(before).filter((l) => l.includes("many-123"))).toEqual([["many-123"]]); // known: asked alone
    expect(fake.asked.length - before).toBeLessThanOrEqual(5);
  }, 60_000);

  it.each([[2, [0]], [15, [0]], [15, [3, 11]]])("with few posts due at once (%i) and an unclear failure that is always of the same (%j), the others get every reading", async (n, bad) => {
    Object.defineProperty(fake, "samples", { value: undefined });
    const ids = await many(await published(), n);
    const real = fake.metrics.bind(fake);
    fake.metrics = async (ctx, refs) => {
      const answer = await real(ctx, refs);
      if (refs.some((r) => bad.includes(Number(/^many-(\d+)$/.exec(r)?.[1])))) throw new Error("500");
      return answer;
    };
    const task = server();
    for (clock = start + 3 * DAY_MS; clock < start + 14 * DAY_MS; clock += HOUR / 2) await task.run();
    for (const [i, x] of ids.entries()) expect((await saved(x)).targets[0].readings.length, `post ${i}`)[bad.includes(i) ? "toBe" : "toBeGreaterThanOrEqual"](bad.includes(i) ? 0 : 10);
    expect(fake.asked.length).toBeLessThan(11 * 24 * 2); // less than one question per round
  }, 60_000);

  it.each([["many", 15], ["one", 1]])("three days refusing everything (%s): it is the connection, and the readings are back within hours", async (_, n) => {
    const ids = await many(await published(), n);
    const task = server();
    fake.kept = kept;
    for (clock = start; clock < start + 2.5 * DAY_MS; clock += HOUR / 2) await task.run();
    fake.fail = fake.samplesFail = new ProviderError("rejected", "no");
    for (const end = clock + 3 * DAY_MS; clock < end; clock += 10 * 60_000) await task.run();
    fake.fail = fake.samplesFail = null;
    const back = clock;
    const live = async () => (await Promise.all(ids.map(async (x) => (await saved(x)).targets[0].readings.some((r) => Date.parse(r.askedAt) >= back)))).every(Boolean);
    while (!(await live()) && clock < back + DAY_MS) { clock += 10 * 60_000; await task.run(); }
    expect((clock - back) / HOUR).toBeLessThanOrEqual(3);
  }, 60_000);

  it.each([["many", 15], ["one", 1]])("the same for what the provider kept (%s)", async (_, n) => {
    const ids = await many(await published(), n);
    const task = server();
    fake.kept = kept;
    fake.samplesFail = fake.fail = null;
    clock = start + 2.5 * DAY_MS;
    await server().run(); // one reading of now: what is looked for has a date
    fake.fail = fake.samplesFail = new ProviderError("rejected", "no");
    for (const end = clock + 3 * DAY_MS; clock < end; clock += 10 * 60_000) await task.run();
    fake.fail = fake.samplesFail = null;
    const back = clock;
    while ((await recovered(ids)) < n && clock < back + DAY_MS) { clock += 10 * 60_000; await task.run(); }
    expect((clock - back) / HOUR).toBeLessThanOrEqual(3);
  }, 60_000);

  it("a limit, a key that is not accepted or no internet is of the connection: nothing else is asked", async () => {
    await many(await published(), 150);
    for (const [error, most] of [[new ProviderError("rejected", "too many", "connection"), 1], [new Error("offline"), 3]] as const) { // an outage: two lots without a post in common
      fake.fail = fake.samplesFail = error;
      fake.asked = [];
      fake.looked = [];
      clock += 5 * DAY_MS;
      await server().run();
      expect([fake.asked.length, fake.looked.length]).toEqual([most, 0]); // without a reading of now there is no date to look from
    }
    fake.fail = null;
    clock += DAY_MS;
    await server().run();
    expect(fake.looked).toHaveLength(1);
  }, 60_000);
});

describe("a clock that jumps ahead and is set right", () => {
  it("the readings go on without a restart, and what the provider kept is looked for again", async () => {
    const id = await published();
    const task = server();
    const real = fake.metrics.bind(fake);
    let right = start + 2.5 * DAY_MS; // the provider's clock was never wrong
    fake.metrics = async (ctx, refs) => { const { posts } = await real(ctx, refs); return { posts: posts.map((p) => ({ ...p, at: iso(right - HOUR) })) }; };
    clock = right + 40 * DAY_MS;
    await task.run();
    expect(fake.looked).toHaveLength(1);
    fake.kept = () => [{ at: iso(start + 1.01 * DAY_MS), numbers: numbers(10) }];
    for (const days of [3.5, 4.5, 5.5]) {
      clock = right = start + days * DAY_MS;
      await task.run();
    }
    expect((await ages(id)).map(Math.floor).sort()).toEqual([1, 2, 3, 4, 5]);
  });
});

it("answers without numbers before the last mark do not use up the tries", async () => {
  const id = await published();
  const task = server();
  fake.syncs = "pending";
  for (clock = start + DAY_MS; clock < start + 28.5 * DAY_MS; clock += 2 * HOUR) await task.run();
  fake.syncs = "ready";
  clock = start + 30 * DAY_MS;
  await task.run();
  expect((await ages(id)).map(Math.floor)).toEqual([29]);
  expect((await marks()).at(-1)).toBe("taken");
});

it("claims.json is only read if it is a plain file", async () => {
  const id = await published();
  await promisify(execFile)("mkfifo", [path.join(home, HISTORY_DIR, "claims.json")]);
  clock = start + 26 * HOUR;
  const done = server().run().then(() => "done");
  expect(await Promise.race([done, new Promise((r) => setTimeout(r, 4000, "stuck"))])).toBe("done");
  expect(await ages(id)).toHaveLength(1);
});

it("'Update numbers' goes before what is asked in the background", async () => {
  await many(await published(), 8);
  const order: string[] = [];
  const publisher = new Publisher({ connections: new ConnectionStore(home), ...options() });
  const task = new HistoryTask(publisher, () => projectRefs(new ProjectIndex(path.join(tmp, "root"))), () => clock);
  clock = start + 5 * DAY_MS;
  await task.run();
  const [project] = await projectRefs(new ProjectIndex(path.join(tmp, "root")));
  const { connectionId } = await saved("pub-" + "0".repeat(24));
  fake.metrics = async () => { order.push("numbers"); return { posts: [] }; };
  fake.samples = async (_c, ref) => { order.push(ref); await new Promise((r) => setTimeout(r, 20)); return { networks: [] }; };
  clock += HOUR;
  const between = { from: new Date(start), to: new Date(clock) };
  const background = Array.from({ length: 6 }, (_, i) => publisher.samples(connectionId, `b-${i}`, between));
  await vi.waitFor(() => expect(order).toHaveLength(1), { interval: 2 });
  await Promise.all([publisher.metrics(project, true), ...background]);
  expect(order.indexOf("numbers")).toBeLessThanOrEqual(2);
  expect(order).toHaveLength(7);
});

describe("several servers, and files that go wrong", () => {
  it("two servers: one question and one reading", async () => {
    const id = await published();
    const [a, b] = [server(), server()];
    clock = start + 26 * HOUR;
    await Promise.all([a.run(), b.run()]);
    await Promise.all([b.run(), a.run()]);
    expect(fake.asked).toHaveLength(1);
    expect(await ages(id)).toHaveLength(1);
  });

  it("one that dies while asking does not block the others for long", async () => {
    const id = await published();
    const dying = server();
    clock = start + 26 * HOUR;
    const died = new Promise(() => {});
    const real = fake.metrics.bind(fake);
    fake.metrics = async (_ctx, refs) => { fake.asked.push(refs); return died as never; };
    void dying.run();
    await vi.waitFor(() => expect(fake.asked).toHaveLength(1), { timeout: 10_000 });
    fake.metrics = real;
    const other = server();
    clock += 10 * 60_000;
    await other.run();
    expect(fake.asked).toHaveLength(1);
    clock += 25 * 60_000;
    await other.run();
    expect(await ages(id)).toHaveLength(1);
  });

  it("a damaged file is left as it is, said in the log and on the page, and the others go on", async () => {
    const id = await published();
    const other = await published({ allowDuplicates: [{ account: "a-ig", publication: id }] });
    const good = await fs.readFile(file(id), "utf8");
    const task = server();
    clock = start + 26 * HOUR;
    for (const bad of ["{", "", good.replace(`"version": 1`, `"version": 2`), good.replace(`"readings": []`, `"readings": [{"at": "x"}]`)]) {
      await fs.writeFile(file(id), bad);
      await task.run();
      clock += DAY_MS;
      expect(await fs.readFile(file(id), "utf8")).toBe(bad);
      expect(await view()).toMatchObject({ unreadable: [id], posts: [{ publication: other }] });
    }
    expect(await ages(other)).toHaveLength(4);
    expect(log.filter((l) => l.includes(`${id}.json cannot be read`)).length).toBeGreaterThan(0);
    expect((await call("GET", "/api/publish/history.csv")).text).toContain(`${id},`);
    await fs.writeFile(path.join(home, HISTORY_DIR, "claims.json"), "{"); // this one is not history
    await task.run();
    expect(await ages(other)).toHaveLength(5);
  });

  it("what a later version added to a file stays in it", async () => {
    const id = await published();
    const rec = await saved(id);
    await fs.writeFile(file(id), JSON.stringify({ ...rec, extra: 1, targets: rec.targets.map((t) => ({ ...t, more: [2] })) }));
    clock = start + 26 * HOUR;
    await server().run();
    expect(await saved(id)).toMatchObject({ extra: 1, targets: [{ more: [2], readings: [{}] }] });
  });

  it("without a connection nothing is asked nor written, and what there was is still shown and exported", async () => {
    const id = await published();
    clock = start + 26 * HOUR;
    await server().run();
    await fs.rm(path.join(home, CONNECTIONS_FILE));
    const before = await fs.readFile(file(id), "utf8");
    fake.asked = [];
    clock += 9 * DAY_MS;
    await server().run();
    expect(fake.asked).toEqual([]);
    expect(await fs.readFile(file(id), "utf8")).toBe(before);
    expect((await view()).posts[0].targets[0].readings).toHaveLength(1);
    expect((await call("GET", "/api/publish/history.csv")).text).toContain(`${id},published by Frameback`);
  });
});

describe("what each post was like", () => {
  it("is noted as it goes out, with who said each tag, and never changes; people only as a number", async () => {
    await fs.mkdir(P("contexto/etiquetas"), { recursive: true });
    await fs.writeFile(P("contexto/etiquetas/reel.json"), JSON.stringify({ topic: ["ai agents"], format: ["talking head"] }));
    expect((await call("POST", "/api/project/tags", { path: PROJECT, piece: "reel", tags: { format: ["interview"] } })).status).toBe(200);
    const id = await published({ targets: [{ ...IG, collaborators: ["one.person", "dropped.person"] }], cover: { kind: "frame", at: 1.5 } });
    const rec = await saved(id);
    expect(rec).toMatchObject({
      kind: "published", project: PROJECT, piece: "reel", connection: "brand", connectionId: expect.stringMatching(/^con-/),
      features: { noted: "publishing", sha256: sha("video-v01"), cover: { kind: "frame", at: 1.5 }, scheduledFor: null, timeZone: expect.any(String), tags: { topic: { values: ["ai agents"], by: "agent" }, format: { values: ["interview"], by: "owner" }, style: { values: [], by: null } } },
      targets: [{ account: "a-ig", network: "instagram", publishedAt: null, collaborators: { sent: 2, dropped: null } }],
    });
    await call("POST", "/api/project/tags", { path: PROJECT, piece: "reel", tags: { topic: ["other"] } });
    clock = start + 26 * HOUR;
    await server().run();
    const after = await saved(id);
    expect(after.features).toEqual(rec.features);
    expect(after.targets[0]).toMatchObject({ publishedAt: iso(start), collaborators: { sent: 2, dropped: 1 } });
    expect(JSON.stringify(after)).not.toMatch(/person|hola|#uno/);
    const csv = (await call("GET", "/api/publish/history.csv")).text;
    expect(csv).toContain("#uno #dos"); // from the signed record
    expect(csv).not.toMatch(/person|hola/);
  });

  it("of what was already out or was linked, only what is certain, and the tags as noted later", async () => {
    const id = await published();
    await fs.rm(path.join(home, HISTORY_DIR), { recursive: true });
    await fs.mkdir(P("contexto/etiquetas"), { recursive: true });
    await fs.writeFile(P("contexto/etiquetas/reel.json"), JSON.stringify({ topic: ["today"] }));
    const link = (await call("POST", "/api/project/publish/link", { path: PROJECT, piece: "reel", ref: "fake-direct-1" })).json;
    fake.out = { "a-ig": start, "a-tt": start - 2 * DAY_MS };
    clock = start + 26 * HOUR;
    await server().run();
    expect((await saved(id)).features).toMatchObject({ noted: "later", notedAt: iso(clock), duration: null, sha256: sha("video-v01"), tags: { topic: { values: ["today"], by: "agent" } } });
    expect(await saved(link.id)).toMatchObject({
      kind: "linked", features: { noted: "later", duration: null, sha256: null, cover: null, scheduledFor: null },
      targets: [{ account: "a-ig", collaborators: { sent: null, dropped: null }, readings: [{}] }, { account: "a-tt", publishedAt: iso(start - 2 * DAY_MS), readings: [{}] }],
    });
    expect((await view()).posts.map((p) => p.publication).sort()).toEqual([link.id, id].sort());
    // unlinked: nobody asks any more, and what was read stays in the export
    await call("POST", "/api/project/publish/unlink", { path: PROJECT, id: link.id });
    expect((await view()).posts).toHaveLength(1);
    expect((await call("GET", "/api/publish/history.csv")).text).toContain(`${link.id},linked by hand`);
  });

  it("a record of another computer is not followed", async () => {
    const id = await published();
    const rec = P(`.frameback/publications/${id}.json`);
    await fs.writeFile(rec, JSON.stringify({ ...JSON.parse(await fs.readFile(rec, "utf8")), signature: "0".repeat(64) }));
    clock = start + 26 * HOUR;
    await server().run();
    expect(fake.asked).toEqual([]);
    expect((await view()).posts).toEqual([]);
  });

  it("if it cannot be saved, publishing goes on just the same and the log says so", async () => {
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(path.join(home, HISTORY_DIR), "in the way");
    const id = await publish();
    await vi.waitFor(async () => {
      const r = await call("POST", "/api/project/publish/refresh", { path: PROJECT });
      expect(r.json.publications[0].targets[0].state).toBe("published");
    }, { timeout: 10_000, interval: 20 });
    expect(fake.posts).toHaveLength(1);
    await vi.waitFor(() => expect(log.join("")).toContain(`what publication ${id} is like could not be noted`), { timeout: 10_000 });
    clock = start + 26 * HOUR;
    await server().run(); // nor does the round break
    expect(fake.asked).toEqual([]); // what could not be saved is not asked
  });
});

describe("a post linked to the wrong piece (BL-157)", () => {
  const B = "reel-2-edit";
  const link = (piece: string, extra = {}) => call("POST", "/api/project/publish/link", { path: PROJECT, piece, ref: "fake-direct-1", ...extra });
  const unlink = (id: string) => call("POST", "/api/project/publish/unlink", { path: PROJECT, id });
  const files = async () => (await fs.readdir(path.join(home, HISTORY_DIR))).filter((n) => n.startsWith("lnk-"));
  const card = async (piece: string) => (await call("GET", "/api/board")).json.pieces.find((p: { id: string }) => p.id === piece);

  it("is warned about when linked again, and its history goes with it to the right piece, once", async () => {
    const v = `entregas/${B}/demo_calle_${B}_v01.mp4`;
    await fs.mkdir(path.dirname(P(v)), { recursive: true });
    await fs.writeFile(P(v), "the edit");
    const final = (await call("POST", "/api/project/final", { path: PROJECT, file: v })).json.final.file as string;
    await fs.mkdir(P("contexto/etiquetas"), { recursive: true });
    for (const [piece, topic] of [["reel", "wrong"], [B, "right"]]) await fs.writeFile(P(`contexto/etiquetas/${piece}.json`), JSON.stringify({ topic: [topic] }));
    fake.out = { "a-ig": start - 2 * DAY_MS, "a-tt": start - 2 * DAY_MS };

    // linked before there was a warning: to the piece it is not
    const first = (await link("reel")).json;
    await server().run();
    clock += DAY_MS;
    await server().run();
    const before = await saved(first.id);
    expect(before).toMatchObject({ piece: "reel", features: { tags: { topic: { values: ["wrong"] } } } });
    expect(before.targets[0].readings.length).toBeGreaterThan(1);
    expect((await card(B)).publications).toEqual([]); // still "ready": it could be published twice

    expect((await unlink(first.id)).status).toBe(200);
    expect((await view()).posts).toEqual([]);
    fake.postFile = async () => ({ name: path.basename(final), size: "the edit".length });
    expect(await link("reel")).toMatchObject({ status: 409, json: { code: "other_piece", pieces: [B] } });
    const again = await link(B);
    expect(again.status, again.text).toBe(200);

    expect((await view()).posts).toEqual([]);
    expect((await view(B)).posts).toMatchObject([{ publication: again.json.id }]);
    expect((await view(B)).posts[0].targets[0].readings.length).toBe(before.targets[0].readings.length);
    const after = await saved(again.json.id);
    expect(after).toMatchObject({ piece: B, features: { noted: "later", tags: { topic: { values: ["right"] } } } });
    expect(after.targets).toEqual(before.targets);
    expect(await files()).toEqual([`${first.id}.json`]);
    clock += DAY_MS;
    await server().run();
    expect((await saved(again.json.id)).targets[0].readings.length).toBe(before.targets[0].readings.length + 1);
    expect(await files()).toHaveLength(1);
    const csv = (await call("GET", "/api/publish/history.csv")).text;
    expect(csv).toContain(`,${B},`);
    expect(csv).not.toContain(",reel,");
    expect((await card(B)).publications).toMatchObject([{ linked: true, current: true }]);
    expect((await card("reel")).publications).toEqual([]);
  });

  it("the round puts right a history that stayed in the other piece; one that cannot be read does not stop the link", async () => {
    fake.out = { "a-ig": start - 2 * DAY_MS, "a-tt": start - 2 * DAY_MS };
    const { id } = (await link("reel")).json;
    await server().run();
    const rec = await saved(id);
    await fs.writeFile(file(id), JSON.stringify({ ...rec, piece: "reel-9-old" }));
    await server().run();
    expect(await saved(id)).toEqual({ ...rec, features: { ...rec.features, notedAt: expect.any(String) } });

    await unlink(id);
    await fs.writeFile(file(id), "{ cut");
    const r = await link("reel");
    expect(r.status).toBe(200);
    expect(r.json.id).not.toBe(id);
    expect(await fs.readFile(file(id), "utf8")).toBe("{ cut");
  });
});

describe("who and when", () => {
  it("starting a server asks nothing, unless it keeps the history, and then not once closed", async () => {
    await published();
    clock = start + 26 * HOUR;
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
    try {
      const run = vi.spyOn(HistoryTask.prototype, "run").mockResolvedValue();
      const open = (history?: boolean) => startServer({ port: 0, serveWeb: false, root: path.join(tmp, "root"), devicesHome: home, publish: options(), history });
      const plain = await open();
      vi.advanceTimersByTime(HOUR);
      expect(run).not.toHaveBeenCalled();
      const keeps = await open(true);
      vi.advanceTimersByTime(19_000);
      expect(run).not.toHaveBeenCalled();
      vi.advanceTimersByTime(HOUR);
      expect(run).toHaveBeenCalledTimes(7);
      void keeps.close();
      vi.advanceTimersByTime(HOUR);
      expect(run).toHaveBeenCalledTimes(7);
      void plain.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the owner and this computer only", async () => {
    const id = await published();
    const Cookie = `${shareCookieName(s.share!)}=${s.share!.key}`;
    for (const p of [`/api/project/publish/history?path=${PROJECT}&piece=reel`, "/api/publish/history.csv"]) {
      expect((await call("GET", p, undefined, { Host: TS_NAME, Cookie })).status, p).toBe(403);
      expect((await call("GET", p, undefined, { Host: TS_NAME })).status, p).toBe(401);
    }
    const csv = await call("GET", "/api/publish/history.csv");
    expect(csv.headers).toMatchObject({ "content-type": expect.stringContaining("text/csv"), "content-disposition": expect.stringContaining("attachment"), "cache-control": "no-store" });
    expect(csv.text).toContain(id);
    expect((await call("GET", `/api/project/publish/history?path=${PROJECT}`)).status).toBe(400);
  });
});
