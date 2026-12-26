/**
 * BL-169: a round is reviewed with what a video has: the sidecars beside its folder (lanes, script, multicam), the
 * comments of the previous version, and only by the owner. Synthetic media in temp folders only.
 */
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findBinary } from "../core/probe.js";
import { openReview } from "../core/store.js";
import { startServer, type RunningServer } from "./index.js";
import { ownerCookieName, shareCookieName } from "./share.js";

const ffmpeg = await findBinary("ffmpeg");
const STEM = "topic_talk_yt_16x9";

describe.skipIf(!ffmpeg || process.platform === "win32")("a round reviewed like a video", () => {
  let tmp: string;
  let root: string;
  let yt: string;
  let srv: RunningServer;

  const write = (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value));
  const api = async (url: string, body?: unknown) => {
    const res = await fetch(`${srv.url}${url}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  const openRound = (name: string) => api(`/api/live/review?dir=${encodeURIComponent(`proj/entregas/yt/${name}.round`)}`, {});

  const words = [{ id: "w1", type: "word", start: 1, end: 1.5, label: "hello" }, { id: "w2", type: "word", start: 1.5, end: 2, label: "there" }];
  /** the sidecar a producer writes: its cuts name one recording, whatever the manifest calls its sources */
  const sidecar = (video: string, extra: Record<string, unknown> = {}) => ({
    schemaVersion: 1, video, duration: 12, origin: "producer", quality: "draft",
    speakers: { a: { label: "Ana" } },
    tracks: [
      { id: "chapters", label: "Chapters", kind: "segments", items: [{ id: "ch1", type: "chapter", start: 0, end: 12, label: "Intro" }] },
      { id: "speaker-a", label: "Ana", kind: "segments", items: [{ id: "s1", type: "speech", start: 0, end: 12, label: "Ana" }] },
      { id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "c1", type: "cut", start: 0, end: 12, source: { name: "full-session", start: 100, end: 112 } }] },
      { id: "layout", label: "Layout", kind: "segments", items: [{ id: "l1", type: "layout", start: 0, end: 12, label: "duo" }] },
      { id: "words", label: "Words", kind: "segments", items: words },
    ],
    multicam: { speakers: [{ id: "a", label: "Ana", video: [{ file: "raw/full.mp4", at: 0 }] }] },
    ...extra,
  });
  const script = (video: string) => ({
    schemaVersion: 1, kind: "frameback.script", scriptId: "talk", version: 1, source: "prewritten",
    video: { file: video, duration: 12 }, title: "The talk",
    sections: [{ id: "intro", title: "Intro", text: "hello there", ranges: [{ start: 0, end: 12 }] }],
  });
  const manifest = {
    version: 1, duration: 12, fps: 10, size: [320, 180], sources: { camA: { path: "cam.mp4" } },
    layers: [
      { kind: "video", source: "camA", start: 0, end: 12, srcStart: 0, box: [0, 0, 320, 180] },
      { kind: "image", id: "chapter-1", path: "pill.png", start: 2, end: 6, box: [10, 10, 40, 40], z: 2 },
    ],
  };
  async function round(name: string) {
    const dir = path.join(yt, `${name}.round`);
    await fs.mkdir(dir, { recursive: true });
    await fs.copyFile(path.join(tmp, "cam.mp4"), path.join(dir, "cam.mp4"));
    await fs.copyFile(path.join(tmp, "pill.png"), path.join(dir, "pill.png"));
    await write(path.join(dir, "manifest.json"), manifest);
    return dir;
  }

  beforeAll(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-round-")));
    root = path.join(tmp, "root");
    yt = path.join(root, "proj", "entregas", "yt");
    await fs.mkdir(path.join(yt, "anteriores"), { recursive: true });
    await fs.mkdir(path.join(root, "proj", "raw"), { recursive: true });
    const run = (...a: string[]) => execFileSync(ffmpeg!, ["-v", "error", "-y", ...a]);
    run("-f", "lavfi", "-i", "testsrc2=s=320x180:r=10:d=130", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(tmp, "cam.mp4"));
    run("-f", "lavfi", "-i", "color=c=yellow:s=40x40,format=rgba", "-frames:v", "1", path.join(tmp, "pill.png"));
    await fs.copyFile(path.join(tmp, "cam.mp4"), path.join(root, "proj", "raw", "full.mp4"));
    await write(path.join(root, "proj", "proyecto.json"), { schemaVersion: 1, name: "Proj", pieces: [{ id: "yt" }] });

    // v03, a video, already archived with its review: one comment open and one resolved
    const prev = path.join(yt, "anteriores", `${STEM}_v03.mp4`);
    run("-i", path.join(tmp, "cam.mp4"), "-t", "12", "-c", "copy", prev);
    await write(prev.replace(".mp4", ".timeline.json"), sidecar(`${STEM}_v03.mp4`, { quality: undefined }));
    srv = await startServer({ port: 0, serveWeb: false, root, liveTrial: true });
    const { entry } = await srv.registry.register(prev);
    for (const [body, time] of [["still open", 3], ["done already", 5]] as const) {
      const made = await api(`/api/reviews/${entry.rid}/comments`, { comment: { body, anchor: { time: { start: time } }, category: "cut" } });
      expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
      if (body === "done already") expect((await api(`/api/reviews/${entry.rid}/comments/${made.body.comment?.id ?? made.body.id}/status`, { status: "resolved_by_human" })).status).toBeLessThan(300);
    }
  }, 120_000);

  afterAll(async () => {
    await srv?.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  let rid: string;

  it("takes its lanes, script and multicam from the files beside the folder, with graphics from the manifest", async () => {
    await round(`${STEM}_v04`);
    await write(path.join(yt, `${STEM}_v04.timeline.json`), sidecar(`${STEM}_v04.round`));
    await write(path.join(yt, `${STEM}_v04.script.json`), script(`${STEM}_v04.round`));
    const opened = await openRound(`${STEM}_v04`);
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    rid = opened.body.rid;
    const b = (await api(`/api/reviews/${rid}`)).body;
    expect(b.timeline.tracks.map((t: { id: string }) => t.id)).toEqual(["chapters", "speaker-a", "cuts", "layout", "words", "graphics"]);
    expect(b.timeline.tracks.find((t: { id: string }) => t.id === "cuts").items[0].source.name).toBe("full-session");
    expect(b.timeline.tracks.find((t: { id: string }) => t.id === "graphics").items.map((i: { id: string }) => i.id)).toEqual(["chapter-1"]);
    expect(b.script.title).toBe("The talk");
    expect(b.scriptStatus).toBe("ok");
    expect(b.review.script.warnings).toEqual([]);
    expect(b.review.video).toMatchObject({ duration: 12, fps: 10, width: 320, height: 180 });
    expect(b.live.playlist).toMatch(/index\.m3u8$/);
    const lanes = await api(`/api/reviews/${rid}/multicam`);
    expect(lanes.status, JSON.stringify(lanes.body)).toBe(200);
    expect(lanes.body.speakers[0].sources[0].ok).toBe(true);
    expect(lanes.body.film).toBe(false);
    expect((await api(`/api/reviews/${rid}/sidecars`)).body.available).toBe(false);
  }, 60_000);

  it("carries the open comments of the previous video, from anteriores/, by the sidecar's source", async () => {
    const b = (await api(`/api/reviews/${rid}`)).body;
    expect(b.review.previous).toBe(`${STEM}_v03`);
    expect(b.comments.map((c: { body: string }) => c.body)).toEqual(["still open"]);
    expect(b.comments[0].carriedFrom).toMatchObject({ review: `${STEM}_v03` });
    expect(b.comments[0].anchor.time.start).toBeCloseTo(3);
  });

  it("what changed against the video before it is compared by the sidecars' cuts alone", async () => {
    const v = (await api(`/api/reviews/${rid}/changes`)).body;
    expect(v).toMatchObject({ previous: `${STEM}_v03.mp4`, spans: [] });
    expect(v.reason).toBeUndefined();
  });

  it("opening it again changes nothing; a graphic comment keeps its id in the next round", async () => {
    const made = await api(`/api/reviews/${rid}/comments`, { comment: { body: "the pill", anchor: { time: { start: 3 }, entity: { track: "graphics", id: "chapter-1", type: "image" } }, category: "cut" } });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    expect((await openRound(`${STEM}_v04`)).body).toMatchObject({ rid, carried: 0 });
    await round(`${STEM}_v05`);
    const next = await openRound(`${STEM}_v05`);
    const b = (await api(`/api/reviews/${next.body.rid}`)).body;
    expect(b.review.previous).toBe(`${STEM}_v04`);
    const pill = b.comments.find((c: { body: string }) => c.body === "the pill");
    expect(pill.anchor.entity).toMatchObject({ track: "graphics", id: "chapter-1" });
    // without its own sidecar there is no common base with the one before: no band, no "Next change"
    expect((await api(`/api/reviews/${next.body.rid}/changes`)).body).toMatchObject({ reason: "no_timeline", spans: [] });
    // no sidecar yet: what the manifest says
    expect(b.timeline.tracks.map((t: { id: string }) => t.id)).toEqual(["cuts", "graphics"]);
  }, 60_000);

  it("sidecars that arrive after the round was opened are taken the next time it opens", async () => {
    await write(path.join(yt, `${STEM}_v05.timeline.json`), sidecar(`${STEM}_v05.round`));
    await write(path.join(yt, `${STEM}_v05.script.json`), script(`${STEM}_v05.round`));
    const again = await openRound(`${STEM}_v05`);
    const b = (await api(`/api/reviews/${again.body.rid}`)).body;
    expect(b.timeline.tracks.map((t: { id: string }) => t.id)).toContain("words");
    expect(b.script.title).toBe("The talk");
  });

  it("a video after a round takes the round's comments, not the older video's", async () => {
    const mp4 = path.join(yt, `${STEM}_v06.mp4`);
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-i", path.join(tmp, "cam.mp4"), "-t", "12", "-c", "copy", mp4]);
    const { entry, prepared } = await srv.registry.register(mp4);
    expect(prepared.review.previous).toBe(`${STEM}_v05`);
    expect(prepared.carried).toBeGreaterThan(0);
    await openReview(mp4);
    expect(entry.rid).toBeTruthy();
  }, 60_000);

  it("a sidecar that is a link out of the folder is not followed", async () => {
    await round(`${STEM}_v07`);
    await write(path.join(tmp, "elsewhere.timeline.json"), sidecar("x", { tracks: [{ id: "stolen", label: "x", kind: "segments", items: [] }] }));
    await fs.symlink(path.join(tmp, "elsewhere.timeline.json"), path.join(yt, `${STEM}_v07.timeline.json`));
    const opened = await openRound(`${STEM}_v07`);
    const b = (await api(`/api/reviews/${opened.body.rid}`)).body;
    expect(b.timeline.tracks.map((t: { id: string }) => t.id)).toEqual(["cuts", "graphics"]);
  }, 60_000);

  it("a reviewer link gets neither the round nor its recordings", async () => {
    const host = "review-mac.example.ts.net";
    const net = { links: [{ host, kind: "tailscale" as const }], accepted: [host], listen: [] };
    const shared = await startServer({ port: 0, serveWeb: false, root, liveTrial: true, share: "tailscale", shareNetwork: net });
    const call = (method: string, p: string, cookie: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ method, host: "127.0.0.1", port: shared.port, path: p, headers: { Host: host, Cookie: cookie, "Content-Type": "application/json", Origin: `http://${host}` } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c)).on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
      });
      req.on("error", reject);
      req.end(method === "POST" ? "{}" : undefined);
    });
    try {
      const owner = `${ownerCookieName(shared.share!)}=${shared.share!.ownerKey}`;
      const opened = await call("POST", `/api/live/review?dir=${encodeURIComponent(`proj/entregas/yt/${STEM}_v04.round`)}`, owner);
      expect(opened.status, opened.body).toBe(200);
      const id = (JSON.parse(opened.body) as { rid: string }).rid;
      // the link's key is for this very review: still nothing
      const reviewer = `${shareCookieName(shared.share!)}=${shared.share!.key}`;
      expect((await call("GET", `/api/reviews/${id}/multicam`, owner)).status).toBe(200);
      for (const p of [`/api/reviews/${id}`, `/api/reviews/${id}/multicam`, `/api/reviews/${id}/comments`, `/media/${id}/multicam/a/0`, `/media/${id}/thumbs/a.0/1/0`]) {
        expect((await call("GET", p, reviewer)).status, p).toBeGreaterThanOrEqual(400);
      }
      expect((await call("GET", "/api/reviews", reviewer)).body).not.toContain(STEM + "_v04");
    } finally {
      await shared.close();
    }
  }, 60_000);
});

describe.skipIf(!ffmpeg || process.platform === "win32")("a live version in the project page and the versions menu", () => {
  let tmp: string;
  let root: string;
  let yt: string;
  const FIRST = "topic_talk_yt_16x9_v01";
  const LIVE = "topic_talk_yt_16x9_v02";

  beforeAll(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-round-list-")));
    root = path.join(tmp, "root");
    yt = path.join(root, "proj", "entregas", "yt");
    const dir = path.join(yt, `${LIVE}.round`);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(root, "proj", "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Proj", pieces: [{ id: "yt" }] }));
    const run = (...a: string[]) => execFileSync(ffmpeg!, ["-v", "error", "-y", ...a]);
    run("-f", "lavfi", "-i", "testsrc2=s=320x180:r=10:d=6", "-f", "lavfi", "-i", "sine=d=6", "-shortest", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", path.join(yt, `${FIRST}.mp4`));
    await fs.copyFile(path.join(yt, `${FIRST}.mp4`), path.join(dir, "cam.mp4"));
    run("-f", "lavfi", "-i", "sine=d=6", "-c:a", "aac", path.join(dir, "mix.m4a"));
    await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify({
      version: 1, duration: 6, fps: 10, size: [320, 180], audio: { path: "mix.m4a" }, sources: { camA: { path: "cam.mp4" } },
      layers: [{ kind: "video", source: "camA", start: 0, end: 6, srcStart: 0, box: [0, 0, 320, 180] }],
    }));
  }, 120_000);
  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const get = async (s: RunningServer, url: string, body?: unknown) => {
    const res = await fetch(`${s.url}${url}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };

  it("is one more version of the piece, opens from there, and has a waveform", async () => {
    const s = await startServer({ port: 0, serveWeb: false, root, liveTrial: true });
    try {
      const file = `entregas/yt/${LIVE}.round`;
      const before = (await get(s, "/api/project?path=proj")).body;
      expect(before.reviewables.map((r: { file: string }) => r.file)).toContain(file);
      expect(before.pieces[0].artifacts[0].current.map((f: { name: string }) => f.name)).toEqual([`${LIVE}.round`, `${FIRST}.mp4`]);
      expect(before.project.currentVersion).toBe(2);
      const opened = await get(s, "/api/project/open-review", { path: "proj", file });
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      const bundle = (await get(s, `/api/reviews/${opened.body.rid}`)).body;
      expect(bundle.live.playlist).toMatch(/index\.m3u8$/);
      expect(bundle.versions).toEqual([
        { name: `${FIRST}.mp4`, rid: null, isCurrent: false },
        { name: `${LIVE}.round`, rid: opened.body.rid, isCurrent: true },
      ]);
      expect((await get(s, `/api/reviews/${opened.body.rid}/waveform?buckets=100`)).status).toBe(200);
      const after = (await get(s, "/api/project?path=proj")).body;
      expect(after.reviewables.find((r: { file: string }) => r.file === file)).toMatchObject({ rid: opened.body.rid, missing: false });
      const final = await get(s, "/api/project/final", { path: "proj", file, dryRun: true });
      // BL-169 C4: it can be approved (as a draft: live-approve.test.ts has the whole way)
      expect(final.body, JSON.stringify(final.body)).toMatchObject({ draft: true, from: file });
    } finally {
      await s.close();
    }
  }, 60_000);

  it("without --live-trial it is nowhere", async () => {
    const s = await startServer({ port: 0, serveWeb: false, root });
    try {
      const d = (await get(s, "/api/project?path=proj")).body;
      expect(d.reviewables.map((r: { file: string }) => r.file)).toEqual([`entregas/yt/${FIRST}.mp4`]);
      expect(d.project.currentVersion).toBe(1);
      expect((await get(s, "/api/project/open-review", { path: "proj", file: `entregas/yt/${LIVE}.round` })).status).toBeGreaterThanOrEqual(400);
    } finally {
      await s.close();
    }
  });
});
