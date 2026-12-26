/** EP-010: `GET /api/board` over a synthetic root, with signed records and a provider that publishes nothing. Made-up names only. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { BoardResponse } from "../core/index.js";
import { onePerPost } from "./board.js";
import { startServer, type RunningServer } from "./index.js";
import { ConnectionStore } from "./publish/connections.js";
import { FakeProvider } from "./publish/fake.js";
import { RecordSigner } from "./publish/signature.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";

const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };
const VIDEO = "entregas/reel/demo_charla_reel_9x16_v01.mp4";
const sha = createHash("sha256").update("a video").digest("hex");

let tmp: string, root: string, home: string;
let s: RunningServer;
let asked: string[];
let clock: number;
let provider: Watched;

class Watched extends FakeProvider {
  override async status(...a: Parameters<FakeProvider["status"]>) { asked.push("status"); return super.status(...a); }
  override async find(...a: Parameters<FakeProvider["find"]>) { asked.push("find"); return super.find(...a); }
  override async listAccounts(...a: Parameters<FakeProvider["listAccounts"]>) { asked.push("listAccounts"); return super.listAccounts(...a); }
}

const write = async (project: string, rel: string, data: string) => {
  const file = path.join(root, project, ...rel.split("/"));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
};
async function makeProject(name: string) {
  const at = "2026-12-01T10:00:00.000Z";
  await write(name, VIDEO, "a video");
  await write(name, "entregas/reel-2-edit/demo_charla_reel-2-edit_9x16_v01.mp4", "another");
  await write(name, "final/reel/demo_charla_reel_final.mp4", "a video");
  await write(name, "proyecto.json", JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name, pieces: [{ id: "reel", platforms: ["instagram"] }, { id: "reel-2-edit" }], finals: { reel: { video: { file: "final/reel/demo_charla_reel_final.mp4", from: VIDEO, at, sha256: sha } } } }));
}
async function publishRecord(project: string, states: Record<string, string>, o: { n?: number; when?: string; connectionId?: string } = {}) {
  const at = "2026-12-02T10:00:00.000Z";
  const id = `pub-${String(o.n ?? 1).repeat(24)}`;
  const rec = {
    schemaVersion: 1, id, requestId: "r".repeat(20), createdAt: at, updatedAt: at, by: "owner", piece: "reel", connection: "demo", connectionId: o.connectionId ?? `con-${"a".repeat(24)}`, provider: "fake",
    video: { file: "final/reel/demo_charla_reel_final.mp4", sha256: sha, size: 7, from: VIDEO, approvedAt: at }, cover: null, when: o.when ?? null, idempotencyKey: "SECRET-KEY", ref: `fake-${o.n ?? 1}`, rev: 1, sender: null, missingSince: null, retryOf: null, allowDuplicates: [],
    targets: Object.entries(states).map(([network, state]) => ({ account: `x-${network}`, text: "the text", options: {}, network, accountName: "@brand", state, sends: 1, url: null, error: null, unconfirmedSince: null, closedByOwner: null })),
  };
  const real = await fs.realpath(path.join(root, project));
  await write(project, `.frameback/publications/${id}.json`, JSON.stringify(await new RecordSigner(home, root).sign(real, rec)));
}
function get(url: string, headers: Record<string, string> = {}, body?: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    http.request({ host: "127.0.0.1", port: s.port, path: url, method: body ? "POST" : "GET", headers: { Host: `127.0.0.1:${s.port}`, "Content-Type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    }).on("error", reject).end(body ? JSON.stringify(body) : undefined);
  });
}
const board = async () => JSON.parse((await get("/api/board")).text) as BoardResponse;

beforeEach(async () => {
  asked = [];
  clock = Date.now();
  provider = new Watched();
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-board-")));
  root = path.join(tmp, "root");
  home = path.join(tmp, "home");
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  for (const p of ["2026-12-01_demo_charla", "2026-12-02_demo_charla"]) await makeProject(p);
  s = await startServer({ port: 0, serveWeb: false, root, devicesHome: home, share: "tailscale", shareNetwork: NET, publish: { providers: new Map([["fake", provider]]), now: () => clock } });
});
afterEach(async () => {
  await s.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

it("the videos of every project, what is still in review counted, and no provider asked", async () => {
  await publishRecord("2026-12-01_demo_charla", { instagram: "published", tiktok: "failed" });
  const b = await board();
  expect(b.projects.map((p) => [p.path, p.inReview, p.problem])).toEqual([["2026-12-01_demo_charla", 1, null], ["2026-12-02_demo_charla", 1, null]]);
  const [one, two] = ["2026-12-01_demo_charla", "2026-12-02_demo_charla"].map((p) => b.pieces.filter((x) => x.project === p));
  expect(one).toMatchObject([{ id: "reel", platforms: ["instagram"], final: { version: 1 }, cover: "none", text: "none", thumb: { file: VIDEO }, publications: [{ version: 1, current: true, foreign: false, targets: [{ network: "instagram", state: "published" }, { network: "tiktok", state: "failed" }] }] }]);
  expect(two).toMatchObject([{ id: "reel", publications: [] }]);
  expect(asked).toEqual([]);
  expect(JSON.stringify(b)).not.toMatch(/SECRET-KEY|the text|x-instagram/);
  expect(JSON.stringify(b)).not.toContain(tmp);
});

it("a record that cannot be read is said, and the other projects still show", async () => {
  await write("2026-12-01_demo_charla", ".frameback/publications/pub-x.json", "{");
  const b = await board();
  expect(b.projects.map((p) => p.problem)).toEqual(["publications", null]);
  expect(b.pieces).toHaveLength(2);
});

it("without a connection, opening Performance reads no record and asks nobody", async () => {
  await publishRecord("2026-12-01_demo_charla", { instagram: "published" });
  const r = await get("/api/board/metrics", {}, {});
  expect([r.status, JSON.parse(r.text)]).toEqual([202, { asking: false, error: null }]);
  expect((await board()).gathering).toEqual({ asking: false, error: null });
});

it("a reviewer link gets 403; the owner sees it", async () => {
  const share = s.share!;
  const ask = (cookie: string) => get("/api/board", { Host: TS_NAME, "X-Forwarded-For": "100.64.0.20", Cookie: cookie });
  expect((await ask(`${ownerCookieName(share)}=${share.ownerKey}`)).status).toBe(200);
  await fs.writeFile(path.join(tmp, "x.mp4"), "v");
  await s.registry.register(path.join(tmp, "x.mp4")).catch(() => null);
  expect((await ask(`${shareCookieName(share)}=${share.key}`)).status).toBe(403);
  expect((await get("/api/project/tags", { Host: TS_NAME, "X-Forwarded-For": "100.64.0.20", Cookie: `${shareCookieName(share)}=${share.key}` }, { path: "2026-12-01_demo_charla", piece: "reel", tags: { topic: ["x"] } })).status).toBe(403);
});

const ONE = "2026-12-01_demo_charla";
const settle = async (tags: Record<string, string[]>, path = ONE) => { const r = await get("/api/project/tags", {}, { path, piece: "reel", tags }); return { status: r.status, json: JSON.parse(r.text) }; };
const propose = (tags: unknown, project = ONE) => write(project, "contexto/etiquetas/reel.json", typeof tags === "string" ? tags : JSON.stringify(tags));
const tagsOf = async (project = ONE) => (await board()).pieces.find((p) => p.project === project)!.tags;

it("tags: the agent proposes, the owner settles one field, and a later proposal does not change it", async () => {
  expect((await tagsOf()).topic).toEqual({ values: [], by: null });
  await propose({ topic: ["ia"], format: ["talking head"] });
  expect((await tagsOf()).topic).toEqual({ values: ["ia"], by: "agent" });
  expect((await settle({ topic: ["Editing"] })).json.tags.topic).toEqual({ values: ["Editing"], by: "owner" });
  await propose({ topic: ["something else"], format: ["street"] });
  expect(await tagsOf()).toEqual({ topic: { values: ["Editing"], by: "owner" }, format: { values: ["street"], by: "agent" }, style: { values: [], by: null } });
  // the agent's file is only read
  expect(JSON.parse(await fs.readFile(path.join(root, ONE, "contexto/etiquetas/reel.json"), "utf8")).topic).toEqual(["something else"]);
});

it("tags: one spelling in every project, offered as a suggestion", async () => {
  await propose({ topic: ["edicion"] });
  await settle({ topic: ["Edición"] }, "2026-12-02_demo_charla");
  expect((await tagsOf()).topic).toEqual({ values: ["Edición"], by: "agent" });
  expect((await board()).tagValues.topic).toEqual(["Edición"]);
});

it("tags: two pieces settled at once both stay; a proposal that is not JSON is untagged; bad values are refused", async () => {
  const both = await Promise.all(["reel", "reel-2-edit"].map((piece) => get("/api/project/tags", {}, { path: ONE, piece, tags: { style: ["fast"] } })));
  expect(both.map((r) => r.status)).toEqual([200, 200]);
  expect(Object.keys(JSON.parse(await fs.readFile(path.join(root, ONE, ".frameback/tags.json"), "utf8")).pieces).sort()).toEqual(["reel", "reel-2-edit"]);
  await propose("{ not json");
  expect((await tagsOf()).topic).toEqual({ values: [], by: null });
  expect((await settle({ topic: ["x".repeat(41)] })).status).toBe(400);
  expect((await settle({})).status).toBe(400);
});

it("tags: a damaged file of the owner is said and never written over", async () => {
  await write(ONE, ".frameback/tags.json", "{ broken");
  expect((await settle({ topic: ["x"] })).status).toBe(409);
  expect(await fs.readFile(path.join(root, ONE, ".frameback/tags.json"), "utf8")).toBe("{ broken");
  expect((await board()).projects[0].tagsUnreadable).toBe(true);
});

it("tags: a link in place of the agent's folder is not followed", async () => {
  await fs.mkdir(path.join(tmp, "outside"));
  await fs.writeFile(path.join(tmp, "outside/reel.json"), JSON.stringify({ topic: ["leak"] }));
  await fs.mkdir(path.join(root, ONE, "contexto"), { recursive: true });
  await fs.symlink(path.join(tmp, "outside"), path.join(root, ONE, "contexto/etiquetas"));
  expect((await tagsOf()).topic.values).toEqual([]);
});

it("metrics: the same post followed twice counts once, with its newest numbers; two posts of a piece are two", () => {
  const n = (views: number) => ({ views, likes: null, comments: null, shares: null, saves: null, averageWatch: null });
  const post = (publication: string, o: object) => ({ project: ONE, piece: "reel", publication, network: "instagram" as const, account: "a", accountName: "@brand", status: "ready" as const, url: "https://www.instagram.com/reel/a/", at: null, publishedAt: null, numbers: null, ...o });
  const all = onePerPost([post("pub-1", { at: "2026-12-01T00:00:00.000Z", numbers: n(5) }), post("lnk-1", { account: "new-id", at: "2026-12-02T00:00:00.000Z", numbers: n(9) }), post("lnk-2", {}), post("lnk-3", { url: "https://www.instagram.com/reel/b/", numbers: n(1) }), post("pub-4", { url: null }), post("pub-5", { url: null })]);
  expect(all.map((m) => [m.publication, m.numbers?.views])).toEqual([["lnk-1", 9], ["lnk-3", 1], ["pub-4", undefined], ["pub-5", undefined]]);
  expect(JSON.stringify(all)).not.toMatch(/@brand|new-id/);
});

describe("past its date, and nobody knows yet whether it went out", () => {
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  /** `fake-<n>` scheduled in the record and at the provider */
  async function scheduled(n: number, when: string, project = ONE) {
    const store = new ConnectionStore(home, root);
    if (!(await store.all()).length) await store.add({ name: "demo", provider: "fake", key: "demo-key-0123456789" });
    await publishRecord(project, { instagram: "scheduled" }, { n, when, connectionId: (await store.all())[0].id });
    provider.posts.push({ ref: `fake-${n}`, key: `k${n}`, when, invited: {}, targets: [{ account: "x-instagram", network: "instagram", state: "scheduled" }] });
  }
  const publications = async () => (await board()).pieces.flatMap((p) => p.publications);
  const settled = () => vi.waitFor(async () => { const all = await publications(); expect(all.some((p) => p.confirming?.asking)).toBe(false); return all; }, { timeout: 10_000, interval: 20 });

  it("the dashboard asks in the background about that one only, and shows that it went out", async () => {
    await scheduled(1, ago(180));
    await scheduled(2, ago(-600), "2026-12-02_demo_charla");
    const first = await publications();
    expect(first.map((p) => [p.targets[0].state, p.confirming?.asking])).toEqual([["scheduled", true], ["scheduled", undefined]]);
    const after = await settled();
    expect(after.map((p) => [p.targets[0].state, p.confirming])).toEqual([["published", undefined], ["scheduled", undefined]]);
    expect(asked).toEqual(["status"]);
  });

  it("without an answer it is asked again 5 minutes later, not before, whoever looks", async () => {
    await scheduled(1, ago(180));
    provider.status = async () => { asked.push("status"); throw new Error("no network"); };
    await Promise.all([board(), board(), get(`/api/project/publish?path=${ONE}`)]);
    const [p] = await settled();
    expect(p).toMatchObject({ targets: [{ state: "scheduled" }], confirming: { asking: false } });
    clock += 4 * 60_000;
    await settled();
    expect(asked).toEqual(["status"]);
    clock += 61_000;
    await board();
    const [again] = await settled();
    expect(asked).toEqual(["status", "status"]);
    expect(again.confirming!.since).toBe(p.confirming!.since);
  });

  it("the list of a project asks too; the page of a piece does it by itself", async () => {
    await scheduled(1, ago(180));
    await get(`/api/project/publish?path=${ONE}&piece=reel`);
    expect(asked).toEqual([]);
    await get(`/api/project/publish?path=${ONE}`);
    await settled();
    expect(asked).toEqual(["status"]);
  });

  it("four at a time", async () => {
    let now = 0, most = 0;
    const status = provider.status.bind(provider);
    // nobody is answered until four are asking, however slow the machine is; then a fifth would have time to show
    let four = () => {};
    const together = new Promise<void>((r) => { four = r; });
    provider.status = async (...a) => { most = Math.max(most, ++now); if (now === 4) four(); await together; await new Promise((r) => setTimeout(r, 30)); now--; return status(...a); };
    for (let n = 1; n <= 7; n++) await scheduled(n, ago(60));
    const all = await board().then(settled);
    expect(all.map((p) => p.targets[0].state)).toEqual(Array(7).fill("published"));
    expect([most, asked.length]).toEqual([4, 7]);
  });

  it("a reviewer sets off no question, neither about this nor about the numbers", async () => {
    await scheduled(1, ago(180));
    const share = s.share!;
    const headers = { Host: TS_NAME, "X-Forwarded-For": "100.64.0.20", Cookie: `${shareCookieName(share)}=${share.key}` };
    const gather = vi.spyOn(provider, "metrics");
    for (const [url, body] of [["/api/board"], [`/api/project/publish?path=${ONE}`], ["/api/board/metrics", {}], ["/api/project/publish/metrics", { path: ONE }]] as const) expect((await get(url, headers, body)).status, url).toBe(403);
    expect((await publications())[0].confirming?.asking).toBe(true); // nobody had begun
    await settled();
    expect(asked).toEqual(["status"]);
    expect(gather).not.toHaveBeenCalled();
  });

  it("freeing space waits for what may be going out, not for the questions themselves", async () => {
    const blockers = async (piece = "reel") => (JSON.parse((await get(`/api/project/cleanup?path=${ONE}&piece=${piece}`)).text) as { blockers: { code: string }[] }).blockers.map((b) => b.code);
    await scheduled(1, ago(180));
    let answer = () => {};
    const status = provider.status.bind(provider);
    provider.status = async (...a) => { await new Promise<void>((r) => { answer = r; }); return status(...a); };
    expect((await publications())[0].confirming?.asking).toBe(true);
    expect(await blockers()).toEqual(["publishing"]);
    expect(await blockers("reel-2-edit")).toEqual([]);
    answer();
    expect((await settled())[0].targets[0].state).toBe("published");
    expect(await blockers()).toEqual([]);
    const metrics = provider.metrics.bind(provider);
    provider.metrics = async (...a) => { await new Promise<void>((r) => { answer = r; }); return metrics(...a); };
    const called = vi.spyOn(provider, "metrics");
    await get("/api/board/metrics", {}, {});
    await vi.waitFor(() => expect(called).toHaveBeenCalled());
    expect((await board()).gathering.asking).toBe(true);
    expect(await blockers()).toEqual([]);
    answer();
    await vi.waitFor(async () => expect((await board()).gathering.asking).toBe(false));
  });

  it("its connection is gone: nobody can be asked, and nothing says that it is being checked", async () => {
    await publishRecord(ONE, { instagram: "scheduled" }, { when: ago(180) });
    expect((await publications())[0].confirming).toBeUndefined();
    expect(asked).toEqual([]);
  });
});
