/**
 * BL-040 (EP-002 S9): attack tests for everything the script view added — sidecar limits and paths, `target`
 * validation, script versions, proposals and their acceptance — from the local client and from a `--share` peer
 * that holds the key. Generic, made-up content only (this repository is public).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import * as S from "../core/store.js";
import type { Comment, ReviewBundle } from "../core/api.js";
import { prepareReview, startServer, type RunningServer } from "./index.js";
import { shareCookieName, type ShareNetwork } from "./share.js";

const PEER_HOST = "review-box.example.ts.net";
const NET: ShareNetwork = { links: [{ host: PEER_HOST, kind: "tailscale" }], accepted: [PEER_HOST], listen: [] };

/** A small valid script; `over` replaces top-level fields. */
function doc(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1, kind: "frameback.script", scriptId: "attack-demo", version: 1, source: "prewritten",
    producer: { name: "example-producer", version: "1" }, video: { file: "clip.mp4", duration: null, hash: null },
    title: "Attack demo", summary: null,
    sections: [
      { id: "s-hook", title: "Hook", purpose: "Open", ranges: [{ start: 0, end: 1 }], text: "Every round costs a day." },
      { id: "s-cut", title: "Cut", purpose: null, ranges: [], text: "Not in this cut.", omitted: true },
    ],
    guidelines: [{ id: "g-1", section: null, text: "Two colors at most." }],
    decisions: [], animations: [{ id: "a-1", section: "s-hook", kind: "card", label: "Card", start: 0.2, end: 0.8 }], directions: [],
    ...over,
  };
}

let tmp: string;
let n = 0;
/** `<tmp>/tN/<stem>.mp4` (+ sidecar). Distinct bytes per folder so fingerprints never collide. */
async function video(sidecar?: string | Buffer, stem = "clip_v1"): Promise<string> {
  const dir = path.join(tmp, `t${++n}`);
  await fs.mkdir(dir);
  const v = path.join(dir, `${stem}.mp4`);
  await fs.writeFile(v, Buffer.alloc(3000, n % 250));
  if (sidecar !== undefined) await fs.writeFile(path.join(dir, `${stem}.script.json`), sidecar);
  return v;
}
const reviewDirOf = (v: string) => path.join(path.dirname(v), "review", path.basename(v, path.extname(v)));

interface Raw { status: number; body: string }
function raw(port: number, p: string, headers: Record<string, string>, opts: { method?: string; body?: string } = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method: opts.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

let local: RunningServer;
let shared: RunningServer;
/** A remote peer with the key (through a local proxy: loopback socket, foreign Host, key cookie). */
const peer = (p: string, o: { method?: string; json?: unknown; key?: boolean } = {}) =>
  raw(shared.port, p, {
    Host: PEER_HOST,
    ...(o.key === false ? {} : { Cookie: `${shareCookieName(shared.share!)}=${shared.share!.key}` }),
    // its length too: Node 20 sends the body of a DELETE without one, and the next request on that connection breaks
    ...(o.json !== undefined ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(JSON.stringify(o.json))) } : {}),
  }, { method: o.method, body: o.json !== undefined ? JSON.stringify(o.json) : undefined });
const api = (p: string, json?: unknown, method?: string) =>
  fetch(`${local.url}${p}`, {
    method: method ?? (json === undefined ? "GET" : "POST"),
    headers: json === undefined ? {} : { "Content-Type": "application/json" },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
const register = async (v: string, extra: object = {}) =>
  (await (await api("/api/reviews", { video: v, ...extra })).json()) as { rid: string; warnings: string[] };

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-attack-"));
  local = await startServer({ port: 0, serveWeb: false });
  shared = await startServer({ port: 0, serveWeb: false, share: true, shareNetwork: NET });
});
afterAll(async () => {
  await Promise.all([local.close(), shared.close()]);
  await fs.rm(tmp, { recursive: true, force: true });
});

// ------------------------------------------------------------------ limits --

describe("sidecar limits: oversized, deeply nested, huge arrays", () => {
  it("over 2 MB (auto-detected and --script) -> ignored with a warning, the review still opens", async () => {
    const big = JSON.stringify(doc({ padding: "x".repeat(2 * 1024 * 1024) }));
    const v = await video(big);
    const p = await prepareReview(v);
    expect(p.review.script ?? null).toBeNull();
    expect(p.warnings.join("\n")).toMatch(/over the 2 MB limit/);
    const explicit = path.join(path.dirname(v), "other.json");
    await fs.writeFile(explicit, big);
    const again = await prepareReview(v, { scriptPath: explicit });
    expect(again.review.script ?? null).toBeNull();
    expect(again.warnings.join("\n")).toMatch(/over the 2 MB limit/);
  });

  it("deeply nested JSON under 2 MB never crashes the server; unknown fields are not kept", async () => {
    const depth = 400_000;
    const nested = `${"[".repeat(depth)}${"]".repeat(depth)}`;
    const text = JSON.stringify(doc()).replace(/^\{/, `{"junk":${nested},`);
    expect(Buffer.byteLength(text)).toBeLessThan(2 * 1024 * 1024);
    const v = await video(text);
    const res = await api("/api/reviews", { video: v });
    expect(res.status).toBe(200);
    const frozen = await fs.readFile(path.join(reviewDirOf(v), "script.json"), "utf8").catch(() => null);
    if (frozen) expect(frozen).not.toContain("junk"); // parsed: the unknown field is dropped
    expect((await api("/api/health")).status).toBe(200);
    // a deep value in a KNOWN field is just a type error
    const v2 = await video(JSON.stringify(doc()).replace(/"title":"Attack demo"/, `"title":${"[".repeat(1000)}${"]".repeat(1000)}`));
    const p2 = await prepareReview(v2);
    expect(p2.review.script ?? null).toBeNull();
    expect(p2.warnings.join("\n")).toMatch(/ignored invalid script/);
  });

  it("list and length limits are enforced (sections, items, ranges, beats, strings, control characters)", async () => {
    const section = (i: number) => ({ id: `s-${i}`, title: "S", ranges: [] });
    const cases: [string, Record<string, unknown>][] = [
      ["1001 sections", { sections: Array.from({ length: 1001 }, (_, i) => section(i)) }],
      ["5001 guidelines", { guidelines: Array.from({ length: 5001 }, (_, i) => ({ id: `g-${i}`, text: "g" })) }],
      ["501 ranges", { sections: [{ id: "s-a", title: "A", ranges: Array.from({ length: 501 }, (_, i) => ({ start: i, end: i + 0.5 })) }] }],
      ["51 beats", { sections: [{ id: "s-a", title: "A", beats: Array.from({ length: 51 }, (_, i) => `B${i}`) }] }],
      ["title over 300", { title: "t".repeat(301) }],
      ["section text over 50 000", { sections: [{ id: "s-a", title: "A", ranges: [], text: "w".repeat(50_001) }] }],
      ["control character", { title: "bad\u0007bell" }],
      ["id with a path", { sections: [{ id: "../etc", title: "A", ranges: [] }] }],
      ["200 000 junk sections", { sections: Array.from({ length: 200_000 }, () => 0) }],
    ];
    for (const [name, over] of cases) {
      const t0 = Date.now();
      const p = await prepareReview(await video(JSON.stringify(doc(over))));
      expect(p.review.script ?? null, name).toBeNull();
      expect(p.warnings.join("\n"), name).toMatch(/ignored (invalid script|.*2 MB)/);
      expect(Date.now() - t0, name).toBeLessThan(5000);
    }
  });
});

// ------------------------------------------------------------------- paths --

describe("paths: only <stem>.script.json or --script are read", () => {
  it("video.file and other paths inside the script are never opened", async () => {
    const secret = path.join(tmp, "secret.txt");
    await fs.writeFile(secret, "TOP-SECRET-CONTENT");
    const v = await video(JSON.stringify(doc({ video: { file: secret, duration: null, hash: null }, producer: { name: "../../../../etc/passwd" } })));
    const { rid, warnings } = await register(v);
    const b = (await (await api(`/api/reviews/${rid}`)).json()) as ReviewBundle;
    expect(b.script?.title).toBe("Attack demo");
    expect(b.videoName).toBe("clip_v1.mp4");
    expect(JSON.stringify(b)).not.toContain("TOP-SECRET-CONTENT");
    expect(warnings.join("\n")).not.toContain("TOP-SECRET-CONTENT");
  });

  it("a sidecar that is a directory, or a link to a file outside the folder, is ignored", async () => {
    const v = await video();
    await fs.mkdir(path.join(path.dirname(v), "clip_v1.script.json"));
    expect((await prepareReview(v)).warnings.join("\n")).toMatch(/not a regular file/);
    const outside = path.join(tmp, "outside.script.json");
    await fs.writeFile(outside, JSON.stringify(doc()));
    const v2 = await video();
    await fs.symlink(outside, path.join(path.dirname(v2), "clip_v1.script.json"));
    const p2 = await prepareReview(v2);
    expect(p2.review.script ?? null).toBeNull();
    expect(p2.warnings.join("\n")).toMatch(/points outside the video's folder/);
    // a link that stays inside the folder is fine
    const v3 = await video();
    await fs.mkdir(path.join(path.dirname(v3), "scripts"));
    await fs.writeFile(path.join(path.dirname(v3), "scripts", "real.json"), JSON.stringify(doc()));
    await fs.symlink(path.join("scripts", "real.json"), path.join(path.dirname(v3), "clip_v1.script.json"));
    expect((await prepareReview(v3)).review.script?.scriptId).toBe("attack-demo");
  });

  it("--script pointing at a non-script file: ignored, its content never echoed", async () => {
    const v = await video();
    const notes = path.join(tmp, "notes.txt");
    await fs.writeFile(notes, "PRIVATE-NOTES line one\nline two");
    const p = await prepareReview(v, { scriptPath: notes });
    expect(p.review.script ?? null).toBeNull();
    expect(p.warnings.join("\n")).toMatch(/ignored invalid script notes\.txt: script is not valid JSON/);
    expect(p.warnings.join("\n")).not.toContain("PRIVATE-NOTES");
  });

  it("a tampered review.json cannot point the frozen script or the version chain outside the review", async () => {
    const v = await video(JSON.stringify(doc()));
    const { rid } = await register(v);
    const dir = reviewDirOf(v);
    const outside = path.join(tmp, "planted.json");
    await fs.writeFile(outside, JSON.stringify(doc({ title: "PLANTED" })));
    const review = JSON.parse(await fs.readFile(path.join(dir, "review.json"), "utf8"));
    for (const file of [path.relative(dir, outside), outside, "../../../planted.json"]) {
      await fs.writeFile(path.join(dir, "review.json"), JSON.stringify({ ...review, script: { ...review.script, file } }));
      const b = (await (await api(`/api/reviews/${rid}`)).json()) as ReviewBundle;
      expect(b.script, file).toBeNull();
    }
    for (const previous of ["..", "../..", "../../t1/review/clip_v1", "/etc"]) {
      await fs.writeFile(path.join(dir, "review.json"), JSON.stringify({ ...review, previous }));
      const list = (await (await api(`/api/reviews/${rid}/script-versions`)).json()) as { versions: { id: string }[] };
      expect(list.versions.map((x) => x.id), previous).toEqual([]);
    }
  });
});

// ------------------------------------------------- remote peer with the key --

describe("a --share peer with the key", () => {
  let rid: string;
  let dir: string;
  let comment: Comment;
  beforeAll(async () => {
    const v = await video(JSON.stringify(doc()), "peer_v1");
    rid = (await shared.registry.register(v, {})).entry.rid;
    dir = reviewDirOf(v);
    comment = await S.createComment(dir, { anchor: { target: { kind: "section", id: "s-hook" } }, category: "other", body: "hook" });
  });
  const post = (target: unknown) => peer(`/api/reviews/${rid}/comments`, { method: "POST", json: { comment: { anchor: { target }, category: "other", body: "x" } } });

  it("invalid, unknown or oversized targets are rejected (400) and nothing is stored", async () => {
    const before = (await S.listComments(dir)).length;
    const bad: [unknown, string][] = [
      [{ kind: "section", id: "s-nope" }, "invalid_target"],
      [{ kind: "animation", id: "s-hook" }, "invalid_target"],
      [{ kind: "text", id: "s-hook", field: "purpose", quote: "Open", offsets: { start: 0, end: 999 } }, "invalid_target"],
      [{ kind: "transcript", id: "s-cut", quote: "Not" }, "invalid_target"], // omitted section: no transcript
      [{ kind: "text", id: "s-hook", field: "title", quote: "q".repeat(501) }, "invalid"],
      [{ kind: "section", id: "s-hook", label: "l".repeat(201) }, "invalid"],
      [{ kind: "section", id: "S-HOOK" }, "invalid"],
      [{ kind: "section", id: "../../etc/passwd" }, "invalid"],
      [{ kind: "section", id: "s-hook", label: "bad\u0000nul" }, "invalid"],
      [{ kind: "script", id: "s-hook" }, "invalid"],
      [{ kind: "section", id: "s-hook", field: "text" }, "invalid"],
      [{ kind: "section", id: "x".repeat(10_000) }, "invalid"],
    ];
    for (const [target, code] of bad) {
      const res = await post(target);
      expect(res.status, JSON.stringify(target).slice(0, 80)).toBe(400);
      expect(JSON.parse(res.body).code, JSON.stringify(target).slice(0, 80)).toBe(code);
    }
    expect((await S.listComments(dir)).length).toBe(before);
    expect((await post({ kind: "guideline", id: "g-1" })).status).toBe(201);
  });

  it("PATCH cannot swap in an invalid target either", async () => {
    const patch = (target: unknown) => peer(`/api/reviews/${rid}/comments/${comment.id}`, { method: "PATCH", json: { anchor: { target } } });
    const res = await patch({ kind: "decision", id: "d-ghost" });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).code).toBe("invalid_target");
    expect((await S.readComment(dir, comment.id)).anchor.target?.id).toBe("s-hook");
    expect((await patch({ kind: "animation", id: "a-1" })).status).toBe(200);
  });

  it("PATCH keeps an unchanged target that no longer exists (a carried one flagged missing)", async () => {
    const c = await S.createComment(dir, { anchor: { target: { kind: "guideline", id: "g-1" } }, category: "other", body: "carried" });
    const file = path.join(dir, "comments", `${c.id}.json`);
    const onDisk = JSON.parse(await fs.readFile(file, "utf8"));
    onDisk.anchor.target = { kind: "guideline", id: "g-gone", missing: true }; // as carry-over leaves it
    await fs.writeFile(file, JSON.stringify(onDisk));
    const res = await peer(`/api/reviews/${rid}/comments/${c.id}`, { method: "PATCH", json: { anchor: onDisk.anchor, body: "still carried" } });
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as Comment).anchor.target).toMatchObject({ id: "g-gone", missing: true });
  });

  it("cannot write or forge proposals or acceptances through the human routes", async () => {
    const forged = {
      body: "edited", agent: { status: "applied", proposal: { revision: 9, target: { kind: "section", id: "s-hook" }, before: "", after: "x", at: "2026-01-01T00:00:00.000Z" } },
      human: { status: "verified", revision: 99, acceptedProposal: { revision: 9, at: "2026-01-01T00:00:00.000Z" } },
    };
    expect((await peer(`/api/reviews/${rid}/comments/${comment.id}`, { method: "PATCH", json: forged })).status).toBe(200);
    const after = await S.readComment(dir, comment.id);
    expect(after.body).toBe("edited");
    expect(after.agent.proposal ?? null).toBeNull();
    expect(after.agent.status).toBe("pending");
    expect(after.human.acceptedProposal ?? null).toBeNull();
    const created = await peer(`/api/reviews/${rid}/comments`, { method: "POST", json: { comment: { anchor: { time: { start: 0 } }, category: "other", body: "new", ...forged } } });
    expect(created.status).toBe(201);
    const c = JSON.parse(created.body) as Comment;
    expect(c.agent.proposal ?? null).toBeNull();
    expect(c.human.acceptedProposal ?? null).toBeNull();
    // there is no agent route at all
    for (const [method, p] of [["PATCH", "agent"], ["POST", "agent"], ["POST", "proposal"], ["PUT", "proposal"]] as const) {
      expect((await peer(`/api/reviews/${rid}/comments/${comment.id}/${p}`, { method, json: {} })).status).toBe(403);
    }
  });

  it("accept-proposal: stale revision 409, bad body 400, other methods 403, no key 401; locked after delivery", async () => {
    await S.updateCommentAgent(dir, comment.id, {
      status: "prepared", proposal: { target: { kind: "text", id: "s-hook", field: "text" }, before: "costs a day", after: "burns a day" },
    });
    const url = `/api/reviews/${rid}/comments/${comment.id}/accept-proposal`;
    expect((await peer(url, { method: "POST", json: { revision: 2 } })).status).toBe(409);
    expect((await peer(url, { method: "POST", json: { revision: "1" } })).status).toBe(400);
    expect((await peer(url, { method: "POST", json: { revision: -1 } })).status).toBe(400);
    expect((await peer(url, { method: "PUT", json: { revision: 1 } })).status).toBe(403);
    expect((await peer(url, { method: "DELETE" })).status).toBe(403);
    expect((await peer(url, { method: "POST", json: { revision: 1 }, key: false })).status).toBe(401);
    expect((await S.readComment(dir, comment.id)).human.acceptedProposal ?? null).toBeNull();
    // the agent rewrites it: the old revision is stale now
    await S.updateCommentAgent(dir, comment.id, {
      proposal: { target: { kind: "text", id: "s-hook", field: "text" }, before: "costs a day", after: "eats a day" },
    });
    expect((await peer(url, { method: "POST", json: { revision: 1 } })).status).toBe(409);
    // submitted / processing: still allowed
    expect((await peer(`/api/reviews/${rid}/submit`, { method: "POST" })).status).toBe(200);
    expect((await peer(url, { method: "POST", json: { revision: 2 } })).status).toBe(200);
    // delivered, closed: refused
    await S.setReviewState(dir, "delivered", { force: true });
    await S.updateCommentAgent(dir, comment.id, {
      proposal: { target: { kind: "text", id: "s-hook", field: "text" }, before: "costs a day", after: "takes a day" },
    });
    const delivered = await peer(url, { method: "POST", json: { revision: 3 } });
    expect(delivered.status).toBe(409);
    expect(JSON.parse(delivered.body).error).toMatch(/delivered/);
    await S.setReviewState(dir, "closed", { force: true });
    expect((await peer(url, { method: "POST", json: { revision: 3 } })).status).toBe(409);
    expect((await S.readComment(dir, comment.id)).human.acceptedProposal?.revision).toBe(2);
  });

  it("script versions: ids outside the chain are 404, never a path; writes 403; no key 401", async () => {
    const base = `/api/reviews/${rid}/script-versions`;
    expect(JSON.parse((await peer(base)).body)).toEqual({ versions: [] });
    for (const vid of ["original", "peer_v0", "..", "%2e%2e", "..%2F..%2Fetc%2Fpasswd", "..%5C..%5Cwindows", "%00", "x".repeat(300), "clip_v1"]) {
      const res = await peer(`${base}/${vid}`);
      expect([400, 404], vid.slice(0, 40)).toContain(res.status);
      expect(res.body).not.toMatch(/root:|\/Users\/|\/home\/|\/tmp\//);
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect((await peer(base, { method, json: {} })).status, method).toBe(403);
      expect((await peer(`${base}/peer_v1`, { method, json: {} })).status, method).toBe(403);
    }
    expect((await peer(base, { key: false })).status).toBe(401);
    expect((await peer(`/api/reviews/${rid}`, { key: false })).status).toBe(401);
  });

  it("cannot register a sidecar path or re-freeze the script", async () => {
    const res = await peer("/api/reviews", { method: "POST", json: { video: path.join(tmp, "t1", "clip_v1.mp4"), script: "/etc/hosts" } });
    expect(res.status).toBe(403);
  });
});
