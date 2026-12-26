/**
 * BL-087 — security fixes of the batch review (backlog/revisiones/2026-11-22-seguridad-lote-navegacion.md):
 * M1 reviewer keys scoped to reviews, L1 reviewer `next` only along the stored link, L2 case-insensitive hidden rules,
 * L3 no absolute paths in warnings, L4 post-open check of file previews, I1 `/api/me` and `previous` for the owner,
 * I2 presence without re-reading the whole log. Generic, made-up names only (this repository is public).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cpSync, promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, type RunningServer } from "./index.js";
import { openedInside } from "./files.js";
import { redactWarnings } from "./redact.js";
import { grantCookieName, ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";
import { classify, readPresence, resolveScript } from "../core/index.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../core/__fixtures__/projects/root");
const CALLE = "clientes/2026-11-20_ia_entrevista-calle";
const TALLER = "clientes/2026-11-01_ia_taller-mixto";
const V07 = "ia_entrevista-calle_reel_v07";
const V06 = "ia_entrevista-calle_reel_v06";
const V05 = "ia_entrevista-calle_reel_v05";
const FEED = "ia_taller-mixto_feed_v01";
const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };

let tmp: string;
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

/** A remote peer (through a local proxy: loopback socket, foreign Host) with the given Cookie header. */
const as = (s: RunningServer, cookie?: string) => (p: string, o: { method?: string; json?: unknown; headers?: Record<string, string> } = {}) =>
  raw(
    s.port,
    p,
    { Host: TS_NAME, ...(cookie ? { Cookie: cookie } : {}), ...(o.json !== undefined ? { "Content-Type": "application/json" } : {}), ...o.headers },
    { method: o.method, body: o.json !== undefined ? JSON.stringify(o.json) : undefined },
  );
const local = (s: RunningServer) => (p: string, o: { method?: string; json?: unknown } = {}) =>
  raw(s.port, p, { Host: `127.0.0.1:${s.port}`, ...(o.json !== undefined ? { "Content-Type": "application/json" } : {}) }, { method: o.method, body: o.json !== undefined ? JSON.stringify(o.json) : undefined });

/** `open --share` attaching: the local client asks `/api/share?rid=` for the reviewer link. */
async function linkKey(s: RunningServer, rid: string): Promise<string> {
  const res = await local(s)(`/api/share?rid=${encodeURIComponent(rid)}`);
  expect(res.status).toBe(200);
  const body = JSON.parse(res.body) as { links: { url: string }[] };
  return new URL(body.links[0].url).searchParams.get("key")!;
}

/** Open a reviewer link like a browser: returns the `name=value` cookie it sets. */
async function landing(s: RunningServer, rid: string, key: string, cookie?: string): Promise<string> {
  const res = await as(s, cookie)(`/?r=${encodeURIComponent(rid)}&key=${encodeURIComponent(key)}`);
  expect(res.status).toBe(302);
  expect(res.headers.location).toBe(`/?r=${encodeURIComponent(rid)}`);
  return String(res.headers["set-cookie"]![0]).split(";")[0];
}

const ownerOf = (s: RunningServer) => as(s, `${ownerCookieName(s.share!)}=${s.share!.ownerKey}`);

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-scope-"));
});
afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
  await fs.rm(tmp, { recursive: true, force: true });
});

async function serveRoot(name: string): Promise<{ s: RunningServer; root: string }> {
  const root = path.join(tmp, name);
  cpSync(FIXTURE, root, { recursive: true });
  // the fixture's placeholder review of v07 is not a valid review.json: start from a clean one
  await fs.rm(path.join(root, CALLE, "entregas", "review"), { recursive: true, force: true });
  const s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET, root });
  servers.push(s);
  return { s, root };
}

async function openReview(s: RunningServer, project: string, file: string): Promise<string> {
  const res = await ownerOf(s)("/api/project/open-review", { method: "POST", json: { path: project, file } });
  expect(res.status, res.body).toBe(200);
  return (JSON.parse(res.body) as { rid: string }).rid;
}

// ----------------------------------------------------------------------- M1 --

describe("M1 · a reviewer link reaches only the review(s) it was issued for", () => {
  let s: RunningServer;
  let keyV07: string;
  let keyFeed: string;
  let cookieV07: string;
  let cookieFeed: string;
  beforeAll(async () => {
    ({ s } = await serveRoot("m1"));
    // the report's reproduction: the owner browses two projects of two clients and opens a review in each
    expect(await openReview(s, CALLE, `entregas/${V07}.mp4`)).toBe(V07);
    expect(await openReview(s, TALLER, `deliveries/${FEED}.mp4`)).toBe(FEED);
    // then `frameback open --share <v07>` attaches: register (idempotent) + /api/share?rid=
    const reg = await local(s)("/api/reviews", { method: "POST", json: { video: path.join(tmp, "m1", CALLE, "entregas", `${V07}.mp4`) } });
    expect(reg.status).toBe(200);
    keyV07 = await linkKey(s, V07);
    cookieV07 = await landing(s, V07, keyV07);
    keyFeed = await linkKey(s, FEED);
    cookieFeed = await landing(s, FEED, keyFeed);
  });

  it("each review has its own key, distinct from the owner key; asking again returns the same link", async () => {
    expect(keyV07).not.toBe(keyFeed);
    for (const k of [keyV07, keyFeed]) expect(k).not.toBe(s.share!.ownerKey);
    expect(await linkKey(s, FEED)).toBe(keyFeed);
    expect(s.share!.links(FEED)[0].url).toContain(`key=${keyFeed}`);
    // the primary key belongs to the first review registered (here the one the owner opened first)
    expect(keyV07).toBe(s.share!.key);
    expect(cookieV07.startsWith(`${shareCookieName(s.share!)}=`)).toBe(true);
    expect(cookieFeed.startsWith(`${shareCookieName(s.share!)}.`)).toBe(true);
  });

  it("GET /api/reviews lists only the review of the link", async () => {
    const list = JSON.parse((await as(s, cookieV07)("/api/reviews")).body) as { rid: string }[];
    expect(list.map((r) => r.rid)).toEqual([V07]);
    const other = JSON.parse((await as(s, cookieFeed)("/api/reviews")).body) as { rid: string }[];
    expect(other.map((r) => r.rid)).toEqual([FEED]);
  });

  it("every allowlisted route of another review answers 404 (not 200, not an oracle)", async () => {
    const reviewer = as(s, cookieV07);
    const comment = { comment: { anchor: { time: { start: 0 } }, category: "cut", body: "x" } };
    const routes: [string, string, unknown?][] = [
      ["GET", `/api/reviews/${FEED}`],
      ["GET", `/api/reviews/${FEED}/video-status`],
      ["GET", `/api/reviews/${FEED}/timeline`],
      ["GET", `/api/reviews/${FEED}/waveform`],
      ["GET", `/api/reviews/${FEED}/events`],
      ["GET", `/api/reviews/${FEED}/comments`],
      ["GET", `/api/reviews/${FEED}/comments/c-0001`],
      ["GET", `/api/reviews/${FEED}/script-versions`],
      ["GET", `/api/reviews/${FEED}/script-versions/original`],
      ["GET", `/api/reviews/${FEED}/presence`],
      ["POST", `/api/reviews/${FEED}/comments`, comment],
      ["PATCH", `/api/reviews/${FEED}/comments/c-0001`, { body: "y" }],
      ["DELETE", `/api/reviews/${FEED}/comments/c-0001`],
      ["POST", `/api/reviews/${FEED}/comments/c-0001/status`, { status: "verified" }],
      ["POST", `/api/reviews/${FEED}/comments/c-0001/thread`, { text: "x" }],
      ["POST", `/api/reviews/${FEED}/comments/c-0001/accept-proposal`, { revision: 1 }],
      ["POST", `/api/reviews/${FEED}/submit`],
      ["POST", `/api/reviews/${FEED}/reopen`],
      ["GET", `/media/${FEED}/video`],
      ["GET", `/media/${FEED}/next`],
      ["GET", `/media/${FEED}/snapshots/c-0001.jpg`],
      ["GET", `/api/reviews/${encodeURIComponent(FEED).replace("_", "%5F")}`],
    ];
    for (const [method, p, json] of routes) {
      const res = await reviewer(p, { method, json });
      expect(res.status, `${method} ${p}`).toBe(404);
      // the same answer as a review that does not exist (it only echoes the id the caller sent)
      expect(JSON.parse(res.body)).toEqual({ error: `unknown review '${FEED}'` });
    }
    // and the comment was not written
    expect(JSON.parse((await ownerOf(s)(`/api/reviews/${FEED}/comments`)).body)).toEqual([]);
  });

  it("the review of the link works: bundle, video bytes, comment", async () => {
    const reviewer = as(s, cookieFeed);
    expect((await reviewer(`/api/reviews/${FEED}`)).status).toBe(200);
    expect((await reviewer(`/media/${FEED}/video`)).status).toBe(200);
    expect((await reviewer(`/api/reviews/${V07}`)).status).toBe(404);
    expect((await reviewer(`/media/${V07}/video`)).status).toBe(404);
  });

  it("a browser holding both links reaches both, and only those", async () => {
    const both = as(s, `${cookieV07}; ${cookieFeed}`);
    const list = JSON.parse((await both("/api/reviews")).body) as { rid: string }[];
    expect(list.map((r) => r.rid).sort()).toEqual([V07, FEED].sort());
    // opening the second link while holding the first adds a cookie, it does not replace it
    const added = await landing(s, FEED, keyFeed, cookieV07);
    expect(added).toBe(cookieFeed);
  });

  it("a key works only in its own cookie; forged grant ids and wrong values are ignored (401)", async () => {
    const base = shareCookieName(s.share!);
    expect((await as(s, `${cookieFeed.split("=")[0]}=${keyV07}`)("/api/reviews")).status).toBe(401);
    expect((await as(s, `${base}=${keyFeed}`)("/api/reviews")).status).toBe(401);
    expect((await as(s, `${base}.nope=${keyFeed}`)("/api/reviews")).status).toBe(401);
    expect((await as(s, `${base}.=${keyV07}`)("/api/reviews")).status).toBe(401);
  });

  it("the owner is not scoped; the local client neither", async () => {
    const list = JSON.parse((await ownerOf(s)("/api/reviews")).body) as { rid: string }[];
    expect(list.map((r) => r.rid).sort()).toEqual([V07, FEED].sort());
    expect((await ownerOf(s)(`/api/reviews/${FEED}`)).status).toBe(200);
    expect((await local(s)(`/api/reviews/${FEED}`)).status).toBe(200);
  });

  it("/api/share: no link without a registered review; never the owner key", async () => {
    const none = JSON.parse((await local(s)("/api/share")).body) as { links: unknown[]; mode: string };
    expect(none.links).toEqual([]);
    expect(none.mode).toBe("tailscale");
    expect((await local(s)("/api/share?rid=not-registered")).status).toBe(404);
    expect((await local(s)(`/api/share?rid=${FEED}`)).body).not.toContain(s.share!.ownerKey);
  });

  it("a review the owner opens later is not reachable with an earlier link", async () => {
    const later = await openReview(s, CALLE, `entregas/anteriores/${V06}.mp4`);
    for (const c of [cookieV07, cookieFeed]) {
      expect((await as(s, c)(`/api/reviews/${later}`)).status).toBe(404);
      expect(((JSON.parse((await as(s, c)("/api/reviews")).body) as { rid: string }[]).map((r) => r.rid))).not.toContain(later);
    }
  });

  it("grant cookie names keep the per-server id (BL-084)", () => {
    expect(grantCookieName(s.share!, { id: "" })).toBe(shareCookieName(s.share!));
    expect(grantCookieName(s.share!, { id: "abc" })).toBe(`${shareCookieName(s.share!)}.abc`);
  });
});

// ----------------------------------------------------------------------- L1 --

describe("L1 · a reviewer follows only the next version the agent stored", () => {
  let s: RunningServer;
  let root: string;
  let cookieV06: string;
  let cookieFeed: string;
  beforeAll(async () => {
    ({ s, root } = await serveRoot("l1"));
    expect(await openReview(s, CALLE, `entregas/anteriores/${V06}.mp4`)).toBe(V06);
    expect(await openReview(s, CALLE, `entregas/anteriores/${V05}.mp4`)).toBe(V05);
    expect(await openReview(s, TALLER, `deliveries/${FEED}.mp4`)).toBe(FEED);
    cookieV06 = await landing(s, V06, await linkKey(s, V06));
    cookieFeed = await landing(s, FEED, await linkKey(s, FEED));
  });

  it("no stored nextVideo: the reviewer gets 404 and nothing is registered or written; the bundle shows no next", async () => {
    const reviewJson = path.join(root, CALLE, "entregas", "anteriores", "review", V06, "review.json");
    const before = await fs.readFile(reviewJson, "utf8");
    const reviewer = as(s, cookieV06);
    expect((await reviewer(`/media/${V06}/next`)).status).toBe(404);
    expect(s.registry.get(V07)).toBeUndefined();
    expect(await fs.readFile(reviewJson, "utf8")).toBe(before);
    const bundle = JSON.parse((await reviewer(`/api/reviews/${V06}`)).body) as { next: unknown; previous: unknown; versions: { name: string; rid: string | null }[] };
    expect(bundle.next).toBeNull();
    expect(bundle.previous).toBeNull();
    // v05 is registered (by the owner) but not in this reviewer's scope: not even its name is told
    expect(bundle.versions.find((v) => v.name === `${V05}.mp4`)).toBeUndefined();
    expect((await reviewer(`/media/${V06}/previous`)).status).toBe(403);
  });

  it("the owner still walks by name (and that stores the link); then the reviewer follows it, and only their key gains it", async () => {
    const owner = ownerOf(s);
    const res = await owner(`/media/${V06}/next`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/?r=${V07}`);
    // the reviewer of v06 now follows the stored link; v07 joins their scope
    const reviewer = as(s, cookieV06);
    const followed = await reviewer(`/media/${V06}/next`);
    expect(followed.status).toBe(302);
    expect(followed.headers.location).toBe(`/?r=${V07}`);
    expect((await reviewer(`/api/reviews/${V07}`)).status).toBe(200);
    expect(((JSON.parse((await reviewer("/api/reviews")).body) as { rid: string }[]).map((r) => r.rid)).sort()).toEqual([V06, V07].sort());
    // another reviewer of the same server did not gain it
    expect((await as(s, cookieFeed)(`/api/reviews/${V07}`)).status).toBe(404);
    expect((await as(s, cookieFeed)(`/media/${V06}/next`)).status).toBe(404);
  });
});

// ----------------------------------------------------------------------- I1 --

describe("I1 · /api/me and /media/:rid/previous for the owner", () => {
  let s: RunningServer;
  beforeAll(async () => {
    ({ s } = await serveRoot("i1"));
    await openReview(s, CALLE, `entregas/${V07}.mp4`);
  });
  it("/api/me: owner and local answer who they are; the reviewer allowlist is unchanged (403)", async () => {
    const owner = JSON.parse((await ownerOf(s)("/api/me")).body) as { principal: string; capabilities: string[]; root: boolean };
    expect(owner.principal).toBe("owner");
    expect(owner.capabilities).toContain("projects.read");
    expect(owner.capabilities).not.toContain("adopt.apply");
    expect(owner.root).toBe(true);
    expect((JSON.parse((await local(s)("/api/me")).body) as { principal: string }).principal).toBe("local");
    const cookie = await landing(s, V07, await linkKey(s, V07));
    expect((await as(s, cookie)("/api/me")).status).toBe(403);
  });
  it("previous: the owner is sent to the previous version (found by name)", async () => {
    const res = await ownerOf(s)(`/media/${V07}/previous`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/?r=${V06}`);
  });
});

// ----------------------------------------------------------------------- L2 --

describe("L2 · hidden rules ignore case (APFS is case-insensitive)", () => {
  it("classify", () => {
    for (const rel of [
      "entregas/REVIEW/x/review.json",
      "entregas/Review/x",
      "entregas/x_v07.SCRIPT.JSON",
      "entregas/x_v07.Timeline.Json",
      "raw/.x.mov.u-1.PART",
      "entregas/x.Part",
      "entregas/REVIEW",
    ]) expect(classify(rel).class, rel).toBe("hidden");
    // NFC: a decomposed name is compared in its composed form
    expect(classify("entregas/x.script.json".normalize("NFD")).class).toBe("hidden");
  });

  it("files routes: REVIEW/, Review/ and *.SCRIPT.JSON are never served or listed", async () => {
    const { s } = await serveRoot("l2");
    const owner = ownerOf(s);
    const q = (file: string) => `/media/project/file?path=${encodeURIComponent(CALLE)}&file=${encodeURIComponent(file)}`;
    expect((await owner(q(`entregas/REVIEW/${V07}/review.json`))).status).toBe(404);
    expect((await owner(q(`entregas/${V07}.SCRIPT.JSON`))).status).toBe(404);
    expect((await owner(q(`entregas/${V07}.Timeline.Json`))).status).toBe(404);
    const list = await owner(`/api/project/files?path=${encodeURIComponent(CALLE)}&dir=${encodeURIComponent(`entregas/Review/${V07}`)}`);
    expect(list.status).not.toBe(200);
    expect(list.body).not.toContain("review.json");
  });
});

// ----------------------------------------------------------------------- L3 --

describe.skipIf(process.getuid?.() === 0)("L3 · warnings never carry absolute paths", () => {
  it("an unreadable script sidecar: the warning names the file and the error code only", async () => {
    const dir = path.join(tmp, "l3-unit");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "clip_v01.mp4"), Buffer.alloc(3000, 1));
    const sidecar = path.join(dir, "clip_v01.script.json");
    await fs.writeFile(sidecar, "{}");
    await fs.chmod(sidecar, 0o000);
    try {
      const r = await resolveScript(path.join(dir, "clip_v01.mp4"));
      expect(r.warnings).toEqual(["ignored clip_v01.script.json: EACCES"]);
    } finally {
      await fs.chmod(sidecar, 0o644);
    }
  });

  it("open-review as the owner: warnings carry no absolute path (the report's reproduction)", async () => {
    const { s, root } = await serveRoot("l3");
    const sidecar = path.join(root, CALLE, "entregas", "anteriores", `${V06}.script.json`);
    await fs.writeFile(sidecar, "{}");
    await fs.chmod(sidecar, 0o000);
    try {
      const res = await ownerOf(s)("/api/project/open-review", { method: "POST", json: { path: CALLE, file: `entregas/anteriores/${V06}.mp4` } });
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { warnings: string[] };
      expect(body.warnings.join("\n")).toContain("EACCES");
      expect(res.body).not.toContain(tmp);
      expect(res.body).not.toContain(await fs.realpath(tmp));
    } finally {
      await fs.chmod(sidecar, 0o644);
    }
  });

  it("redactWarnings: remote callers get <path>, the local client the message as is", () => {
    const w = ["ignored x: EACCES: permission denied, open '/home/someone/p/x.script.json'"];
    expect(redactWarnings(w, true)[0]).not.toContain("/home/someone");
    expect(redactWarnings(w, false)).toEqual(w);
  });
});

// ----------------------------------------------------------------------- L4 --

describe("L4 · a file preview checks what was opened against the path again", () => {
  it("same file → true; another inode or a path outside the project → false", async () => {
    const proj = path.join(tmp, "l4");
    await fs.mkdir(proj, { recursive: true });
    const a = path.join(proj, "a.txt");
    await fs.writeFile(a, "a");
    const real = await fs.realpath(a);
    const fh = await fs.open(real, "r");
    try {
      const st = await fh.stat();
      expect(await openedInside(fh.fd, st, proj, real)).toBe(true);
      expect(await openedInside(fh.fd, { dev: st.dev, ino: st.ino + 1 }, proj, real)).toBe(false);
      const outside = path.join(tmp, "outside.txt");
      await fs.writeFile(outside, "x");
      expect(await openedInside(fh.fd, st, proj, await fs.realpath(outside))).toBe(false);
      // the path now resolves elsewhere (a parent swapped for a symlink): what was opened no longer matches
      await fs.rename(real, `${real}.moved`);
      expect(await openedInside(fh.fd, st, proj, real)).toBe(false);
    } finally {
      await fh.close();
    }
  });
});

// ----------------------------------------------------------------------- I2 --

describe("I2 · presence reads the event log only when it changed", () => {
  it("cached by size/mtime/inode; a new event is seen at once", async () => {
    const { s, root } = await serveRoot("i2");
    await openReview(s, CALLE, `entregas/${V07}.mp4`);
    const reviewDir = path.join(root, CALLE, "entregas", "review", V07);
    const events = path.join(reviewDir, "events.ndjson");
    const post = () => ownerOf(s)(`/api/reviews/${V07}/comments`, { method: "POST", json: { comment: { anchor: { time: { start: 0 } }, category: "cut", body: "x" } } });
    expect((await post()).status).toBe(201);
    const first = await readPresence(reviewDir);
    expect(first.lastHuman?.type).toBe("comment.created");
    // same length, same mtime, same inode: a cached read does not see the change (proves the log is not re-read)
    const st = await fs.stat(events);
    const text = await fs.readFile(events, "utf8");
    const fh = await fs.open(events, "r+");
    await fh.write(Buffer.from(text.replace(/"human"/g, '"agent"')), 0, undefined, 0);
    await fh.close();
    await fs.utimes(events, st.atimeMs / 1000, st.mtimeMs / 1000);
    const st2 = await fs.stat(events);
    expect(st2.size).toBe(st.size);
    if (st2.mtimeMs === st.mtimeMs) expect((await readPresence(reviewDir)).lastHuman).toEqual(first.lastHuman);
    // a real new event (append) changes the size and is visible on the next call
    expect((await post()).status).toBe(201);
    const after = await readPresence(reviewDir);
    expect(after.lastHuman?.seq).toBeGreaterThan(first.lastHuman!.seq);
  });
});
