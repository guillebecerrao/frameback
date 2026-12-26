/**
 * BL-089 — `GET /media/:rid/attachments/:id/:message/:index` over HTTP: the owner and the local client open the files the
 * agent attached; a reviewer opens only those of the reviews in their scope (BL-087), without Files access; content
 * policy as in Files; attack cases. Generic, made-up names only (this repository is public).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cpSync, promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, type RunningServer } from "./index.js";
import { ownerCookieName, type ShareNetwork } from "./share.js";
import { agentReply, createComment, p, readEvents } from "../core/index.js";
import { decodeStats } from "../core/probe.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../core/__fixtures__/projects/root");
const CALLE = "clientes/2026-11-20_ia_entrevista-calle";
const TALLER = "clientes/2026-11-01_ia_taller-mixto";
const V07 = "ia_entrevista-calle_reel_v07";
const FEED = "ia_taller-mixto_feed_v01";
const TS_NAME = "review-mac.example.ts.net";
const NET: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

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

const as = (s: RunningServer, cookie?: string) => (p: string, o: { method?: string; json?: unknown } = {}) =>
  raw(s.port, p, { Host: TS_NAME, ...(cookie ? { Cookie: cookie } : {}), ...(o.json !== undefined ? { "Content-Type": "application/json" } : {}) }, { method: o.method, body: o.json !== undefined ? JSON.stringify(o.json) : undefined });
const local = (s: RunningServer) => (p: string, o: { method?: string; json?: unknown } = {}) =>
  raw(s.port, p, { Host: `127.0.0.1:${s.port}`, ...(o.json !== undefined ? { "Content-Type": "application/json" } : {}) }, { method: o.method, body: o.json !== undefined ? JSON.stringify(o.json) : undefined });
const ownerOf = (s: RunningServer) => as(s, `${ownerCookieName(s.share!)}=${s.share!.ownerKey}`);

async function linkKey(s: RunningServer, rid: string): Promise<string> {
  const res = await local(s)(`/api/share?rid=${encodeURIComponent(rid)}`);
  const body = JSON.parse(res.body) as { links: { url: string }[] };
  return new URL(body.links[0].url).searchParams.get("key")!;
}
async function landing(s: RunningServer, rid: string, key: string): Promise<string> {
  const res = await as(s)(`/?r=${encodeURIComponent(rid)}&key=${encodeURIComponent(key)}`);
  expect(res.status).toBe(302);
  return String(res.headers["set-cookie"]![0]).split(";")[0];
}

let tmp: string;
let realFfmpeg: string | undefined;
let root: string;
let s: RunningServer;
let reviewDir: string;
let commentId: string;
let cookieV07: string;
let cookieFeed: string;
const url = (m: number, i: number, q = "") => `/media/${V07}/attachments/${commentId}/${m}/${i}${q}`;

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-att-http-")));
  root = path.join(tmp, "root");
  cpSync(FIXTURE, root, { recursive: true });
  await fs.rm(path.join(root, CALLE, "entregas", "review"), { recursive: true, force: true });
  const project = path.join(root, CALLE);
  await fs.mkdir(path.join(project, "edit", "variaciones"), { recursive: true });
  await fs.writeFile(path.join(project, "edit", "variaciones", "a.png"), PNG);
  await fs.writeFile(path.join(project, "edit", "variaciones", "b.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
  await fs.writeFile(path.join(project, "edit", "variaciones", "notas.md"), "# Notes\nshort");
  await fs.writeFile(path.join(tmp, "secret.png"), PNG);
  // BL-125: an audio option; a fake ffmpeg stands in for the decoder (0.2 s of a constant level)
  await fs.writeFile(path.join(project, "edit", "variaciones", "mix-a.mp3"), "synthetic audio");
  const fake = path.join(tmp, "fake-ffmpeg");
  await fs.writeFile(fake, "#!/bin/sh\nhead -c 3200 /dev/zero | tr '\\0' '\\020'\n", { mode: 0o755 });
  realFfmpeg = process.env.FFMPEG;
  process.env.FFMPEG = fake;
  s = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: NET, root });
  for (const [proj, file] of [[CALLE, `entregas/${V07}.mp4`], [TALLER, `deliveries/${FEED}.mp4`]]) {
    const res = await ownerOf(s)("/api/project/open-review", { method: "POST", json: { path: proj, file } });
    expect(res.status, res.body).toBe(200);
  }
  cookieV07 = await landing(s, V07, await linkKey(s, V07));
  cookieFeed = await landing(s, FEED, await linkKey(s, FEED));
  reviewDir = path.join(project, "entregas", "review", V07);
  const c = await createComment(reviewDir, { anchor: { scope: "video" }, category: "other", body: "Show me two options for the cover" });
  commentId = c.id;
  // the agent delivers project-relative files (the attachment root of a v1 project is the project folder)
  await agentReply(reviewDir, {
    commentId,
    text: "Two options",
    attachments: [{ path: "edit/variaciones/a.png", label: "A" }, { path: "edit/variaciones/b.svg" }, { path: "edit/variaciones/notas.md" }, { path: "edit/variaciones/mix-a.mp3", label: "Mix A" }],
  });
});
afterAll(async () => {
  await s?.close();
  if (realFfmpeg === undefined) delete process.env.FFMPEG;
  else process.env.FFMPEG = realFfmpeg;
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("who may open an attachment", () => {
  it("the bundle carries the attachments (project-relative, no absolute paths)", async () => {
    const res = await ownerOf(s)(`/api/reviews/${V07}`);
    expect(res.status).toBe(200);
    const bundle = JSON.parse(res.body);
    const msg = bundle.comments.find((c: { id: string }) => c.id === commentId).thread[0];
    expect(msg.attachments[0]).toEqual({ path: "edit/variaciones/a.png", label: "A", kind: "image" });
    expect(res.body).not.toContain(tmp);
  });

  it("owner and local client: 200 inline image, nosniff", async () => {
    for (const client of [ownerOf(s), local(s)]) {
      const res = await client(url(0, 0));
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toBe("image/png");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(String(res.headers["content-disposition"])).toMatch(/^inline;/);
    }
    expect((await ownerOf(s)(url(0, 0, "?download=1"))).headers["content-disposition"]).toMatch(/^attachment;/);
  });

  it("the reviewer of this review: 200, even though Files answers 403 to them", async () => {
    const res = await as(s, cookieV07)(url(0, 0));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    const files = await as(s, cookieV07)(`/media/project/file?path=${encodeURIComponent(CALLE)}&file=${encodeURIComponent("edit/variaciones/a.png")}`);
    expect(files.status).toBe(403);
  });

  it("a reviewer of ANOTHER review: 404 (no oracle), and no cookie at all: 401", async () => {
    expect((await as(s, cookieFeed)(url(0, 0))).status).toBe(404);
    expect((await as(s)(url(0, 0))).status).toBe(401);
  });

  it("HEAD and Range work like Files", async () => {
    const head = await as(s, cookieV07)(url(0, 0), { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers["content-length"]).toBe(String(PNG.length));
    const range = await raw(s.port, url(0, 0), { Host: `127.0.0.1:${s.port}`, Range: "bytes=0-3" });
    expect(range.status).toBe(206);
  });
});

describe("content policy and attacks", () => {
  it("an SVG is never inline: octet-stream attachment with a sandboxing CSP", async () => {
    const res = await as(s, cookieV07)(url(0, 1));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/octet-stream");
    expect(String(res.headers["content-disposition"])).toMatch(/^attachment;/);
    expect(String(res.headers["content-security-policy"])).toContain("sandbox");
  });

  it("text is inline as text/plain with the sandboxing CSP", async () => {
    const res = await as(s, cookieV07)(url(0, 2));
    expect(res.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(String(res.headers["content-security-policy"])).toContain("sandbox");
  });

  it("unknown positions and malformed addresses: 404/400", async () => {
    expect((await as(s, cookieV07)(url(0, 9))).status).toBe(404);
    expect((await as(s, cookieV07)(url(7, 0))).status).toBe(404);
    expect((await local(s)(`/media/${V07}/attachments/${commentId}/x/0`)).status).toBe(400);
    expect((await local(s)(`/media/${V07}/attachments/not-a-comment/0/0`)).status).toBe(400);
    // the reviewer allowlist only knows the numeric form
    expect((await as(s, cookieV07)(`/media/${V07}/attachments/${commentId}/0/..%2F..`)).status).toBe(403);
  });

  it("a tampered comment pointing outside, at review internals or at a dot-file is not served", async () => {
    const file = p.comment(reviewDir, commentId);
    const original = await fs.readFile(file, "utf8");
    const tamper = async (bad: string) => {
      const json = JSON.parse(original);
      json.thread[0].attachments[0].path = bad;
      await fs.writeFile(file, JSON.stringify(json));
      return (await as(s, cookieV07)(url(0, 0))).status;
    };
    try {
      await fs.writeFile(path.join(root, CALLE, ".env"), "SECRET=1");
      expect(await tamper(".env")).toBe(404);
      expect(await tamper(`entregas/review/${V07}/review.json`)).toBe(404);
      expect(await tamper(".frameback/anything")).toBe(404);
      expect(await tamper("../../../secret.png")).toBe(404);
      // another project's file (another review's project): outside this review's root
      expect(await tamper(`../2026-11-01_ia_taller-mixto/deliveries/${FEED}.mp4`)).toBe(404);
    } finally {
      await fs.writeFile(file, original);
    }
  });

  it("a symlink swapped in after the attachment was written is not followed", async () => {
    const target = path.join(root, CALLE, "edit", "variaciones", "a.png");
    await fs.rename(target, `${target}.bak`);
    await fs.symlink(path.join(tmp, "secret.png"), target);
    try {
      expect((await as(s, cookieV07)(url(0, 0))).status).toBe(403);
    } finally {
      await fs.rm(target);
      await fs.rename(`${target}.bak`, target);
    }
    expect((await as(s, cookieV07)(url(0, 0))).status).toBe(200);
  });
});

describe("the waveform of an attached audio file (BL-125)", () => {
  const wave = (m: number | string, i: number | string, q = "?buckets=50") => `/api/reviews/${V07}/comments/${commentId}/attachments/${m}/${i}/waveform${q}`;

  it("owner, local client and the reviewer of this review get the peaks, decoded once", async () => {
    const before = decodeStats().started;
    for (const client of [ownerOf(s), local(s), as(s, cookieV07)]) {
      const res = await client(wave(0, 3));
      expect(res.status, res.body).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toMatchObject({ buckets: 50, duration: 0.2 });
      expect(body.peaks).toHaveLength(50);
      expect(Math.max(...body.peaks)).toBe(1);
    }
    expect(decodeStats().started - before).toBe(1);
  });

  it("the audio itself is inline and seekable (Range)", async () => {
    const res = await raw(s.port, url(0, 3), { Host: `127.0.0.1:${s.port}`, Range: "bytes=0-1" });
    expect(res.status).toBe(206);
    expect(res.headers["content-type"]).toBe("audio/mpeg");
    expect(res.headers["content-range"]).toBe("bytes 0-1/15");
  });

  it("a reviewer of another review: 404; no key: 401", async () => {
    expect((await as(s, cookieFeed)(wave(0, 3))).status).toBe(404);
    expect((await as(s)(wave(0, 3))).status).toBe(401);
  });

  it("a file that is not audio starts no decode; bad addresses are refused", async () => {
    const before = decodeStats().started;
    expect((await local(s)(wave(0, 0))).status).toBe(404);
    expect((await local(s)(wave(0, 9))).status).toBe(404);
    expect((await local(s)(wave("x", 3))).status).toBe(400);
    expect((await as(s, cookieV07)(wave(0, "..%2F.."))).status).toBe(403);
    expect(decodeStats().started).toBe(before);
  });

  it("the checks run again: a tampered path or a symlink out of the project is not decoded", async () => {
    const file = p.comment(reviewDir, commentId);
    const original = await fs.readFile(file, "utf8");
    const target = path.join(root, CALLE, "edit", "variaciones", "mix-a.mp3");
    await fs.writeFile(path.join(tmp, "secret.mp3"), "outside");
    const before = decodeStats().started;
    const json = JSON.parse(original);
    json.thread[0].attachments[3].path = "../../../secret.mp3";
    await fs.writeFile(file, JSON.stringify(json));
    try {
      expect((await as(s, cookieV07)(wave(0, 3))).status).toBe(404);
    } finally {
      await fs.writeFile(file, original);
    }
    await fs.rename(target, `${target}.bak`);
    await fs.symlink(path.join(tmp, "secret.mp3"), target);
    try {
      expect((await as(s, cookieV07)(wave(0, 3))).status).toBe(403);
    } finally {
      await fs.rm(target);
      await fs.rename(`${target}.bak`, target);
    }
    expect(decodeStats().started).toBe(before);
  });
});

describe("the reviewer answers about one attachment", () => {
  it("POST thread {text, about} stores the reference and the agent sees it in the event", async () => {
    const res = await as(s, cookieV07)(`/api/reviews/${V07}/comments/${commentId}/thread`, { method: "POST", json: { text: "Keep A", about: { path: "edit/variaciones/a.png" } } });
    expect(res.status, res.body).toBe(200);
    const c = JSON.parse(res.body);
    expect(c.thread.at(-1)).toMatchObject({ author: "human", text: "Keep A", about: { path: "edit/variaciones/a.png", label: "A" } });
    const ev = (await readEvents(reviewDir)).at(-1)!;
    expect(ev).toMatchObject({ type: "thread.message", actor: "human", data: { about: { path: "edit/variaciones/a.png", label: "A" } } });
  });

  it("a reference to a file that is not an attachment of the thread is refused (400)", async () => {
    const res = await as(s, cookieV07)(`/api/reviews/${V07}/comments/${commentId}/thread`, { method: "POST", json: { text: "x", about: { path: "guion.md" } } });
    expect(res.status).toBe(400);
  });
});
