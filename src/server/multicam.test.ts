/**
 * BL-118 — multicam lanes end to end, with a synthetic 2-speaker project made with ffmpeg test sources:
 * a deliverable, two takes of "host" (a reconnect gap between them, and a third take no cut uses), one take of
 * "guest" (precomputed peaks), and a screen share. Generic names and synthetic media only.
 */
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MulticamView, ReviewBundle, Waveform } from "../core/api.js";
import { findBinary } from "../core/probe.js";
import { ownerCookieName, remoteAllowed } from "./share.js";
import { startServer, type RunningServer } from "./index.js";

const ffmpeg = await findBinary("ffmpeg");
let tmp: string;
let server: RunningServer;

/** testsrc2 video with a sine tone; `expr` overrides the audio (aevalsrc expression of t). */
function makeMedia(file: string, seconds: number, opts: { video?: boolean; expr?: string; freq?: number } = {}) {
  const args = ["-v", "error", "-y"];
  if (opts.video !== false) args.push("-f", "lavfi", "-i", `testsrc2=size=160x90:rate=10:duration=${seconds}`);
  args.push("-f", "lavfi", "-i", opts.expr ? `aevalsrc=${opts.expr}:s=8000:d=${seconds}` : `sine=frequency=${opts.freq ?? 440}:sample_rate=8000:duration=${seconds}`);
  if (opts.video !== false) args.push("-pix_fmt", "yuv420p", "-c:v", "libx264", "-g", "10", "-c:a", "aac", "-shortest");
  args.push(file);
  execFileSync(ffmpeg!, args);
}

const cutsTrack = {
  id: "cuts", label: "Cuts", kind: "segments",
  items: [
    { id: "range:0", type: "range", start: 0, end: 4, source: { name: "session", start: 0, end: 4 } },
    { id: "range:1", type: "range", start: 4, end: 8, source: { name: "session", start: 10, end: 14 } },
    { id: "range:2", type: "range", start: 8, end: 12, source: { name: "session", start: 20, end: 24 } },
  ],
};
const speakerTrack = (id: string) => ({ id: `speaker-${id}`, label: id, kind: "segments", items: [{ id: `${id}:0`, type: "speaker", start: 0, end: 2, meta: { speaker: id } }] });

/** guest peaks, 20 per second of FILE time over 30 s: loud on file seconds 22–26 (clock 20–24 → deliverable 8–12) */
const guestPeaks = Array.from({ length: 600 }, (_, i) => (i >= 440 && i < 520 ? 1 : 0.1));

const api = (p: string, init?: RequestInit) => fetch(`${server.url}${p}`, init);
const json = async <T>(p: string): Promise<T> => (await api(p)).json() as Promise<T>;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-multicam-"));
  if (ffmpeg) {
    await fs.mkdir(path.join(tmp, "raw"));
    await fs.mkdir(path.join(tmp, "audio"));
    makeMedia(path.join(tmp, "talk_v1.mp4"), 12);
    makeMedia(path.join(tmp, "talk_v2.mp4"), 12);
    makeMedia(path.join(tmp, "raw", "host_take-1.mp4"), 6);
    makeMedia(path.join(tmp, "raw", "host_take-2.mp4"), 6);
    makeMedia(path.join(tmp, "raw", "host_take-3.mp4"), 3);
    makeMedia(path.join(tmp, "raw", "guest_take-1.mp4"), 30, { freq: 880 });
    makeMedia(path.join(tmp, "raw", "screen.mp4"), 3);
    // host master on the clock: a tone, silent on clock 10–14 (deliverable 4–8)
    makeMedia(path.join(tmp, "audio", "host.wav"), 30, { video: false, expr: "'sin(2*PI*440*t)*(lt(t,10)+gte(t,14))'" });
    await fs.writeFile(path.join(tmp, "audio", "guest.peaks.json"), JSON.stringify({ data: guestPeaks }));
    await fs.writeFile(path.join(tmp, "..", `${path.basename(tmp)}-outside.mp4`), "outside");
    await fs.symlink(path.join(tmp, "..", `${path.basename(tmp)}-outside.mp4`), path.join(tmp, "raw", "escape.mp4"));

    await fs.writeFile(path.join(tmp, "talk_v1.timeline.json"), JSON.stringify({
      schemaVersion: 1, duration: 12,
      tracks: [cutsTrack, speakerTrack("host"), speakerTrack("guest"), { id: "words", label: "Words", kind: "segments", items: [] }],
      multicam: {
        clock: "session",
        speakers: [
          { id: "host", label: "A Very Long Full Name For The Host Of This Conversation", color: "blue",
            video: [
              { file: "raw/host_take-1.mp4", at: 0, duration: 6 },
              { file: "raw/host_take-2.mp4", at: 9 }, // duration probed
              { file: "raw/host_take-3.mp4", at: 30, duration: 3 }, // no cut uses it
              { file: "../outside.mp4", at: 0 },
              { file: "raw/escape.mp4", at: 0 },
            ],
            audio: { file: "audio/host.wav", at: 0 } },
          { id: "guest", label: "Guest", color: "orange", track: "speaker-guest",
            video: [{ file: "raw/guest_take-1.mp4", at: -2, duration: 30 }],
            audio: { file: "raw/guest_take-1.mp4", at: -2, peaks: { rate: 20, data: guestPeaks } } },
          { id: "screen", label: "Screen share", kind: "screen", owner: "guest",
            video: [{ file: "raw/screen.mp4", segments: [{ outStart: 9, outEnd: 12, srcStart: 0 }] }] },
        ],
      },
    }));
    // v2: peaks from a file, and a speaker without audio (waveform from their video files)
    await fs.writeFile(path.join(tmp, "talk_v2.timeline.json"), JSON.stringify({
      schemaVersion: 1, duration: 12, tracks: [cutsTrack],
      multicam: { speakers: [
        { id: "host", label: "Host", video: [{ file: "raw/host_take-1.mp4", at: 0 }, { file: "raw/host_take-2.mp4", at: 9 }] },
        { id: "guest", label: "Guest", audio: { at: -2, peaks: { rate: 20, file: "audio/guest.peaks.json" } } },
      ] },
    }));
  }
  server = await startServer({ port: 0, serveWeb: false });
  if (ffmpeg) {
    for (const v of ["talk_v1.mp4", "talk_v2.mp4"]) {
      const res = await api("/api/reviews", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ video: path.join(tmp, v) }) });
      expect(res.status).toBe(200);
    }
  }
}, 60_000);

afterAll(async () => {
  await server?.close();
  await fs.rm(tmp, { recursive: true, force: true });
  await fs.rm(path.join(tmp, "..", `${path.basename(tmp)}-outside.mp4`), { force: true });
});

describe.skipIf(!ffmpeg)("multicam lanes", () => {
  it("resolves the lanes in deliverable time: reconnect gap, late start, unused take, refused files", async () => {
    const view = await json<MulticamView>("/api/reviews/talk_v1/multicam");
    expect(view.duration).toBe(12);
    expect(view.thumbs).toMatchObject({ available: true, tileW: 160, tileH: 90, perSheet: 10 });
    const [host, guest, screen] = view.speakers;
    expect(host).toMatchObject({ id: "host", kind: "person", color: "blue", track: "speaker-host", waveform: true, audio: true });
    expect(host.sources.map((s) => [s.name, s.ok, s.segments])).toEqual([
      ["host_take-1.mp4", true, [{ outStart: 0, outEnd: 4, srcStart: 0 }]],
      ["host_take-2.mp4", true, [{ outStart: 4, outEnd: 8, srcStart: 1 }]], // starts at clock 9, the cut at 10: file second 1
      ["host_take-3.mp4", true, []],
      ["outside.mp4", false, []],
      ["escape.mp4", false, []],
    ]);
    expect(host.sources[1].duration).toBeCloseTo(6, 0);
    expect(guest).toMatchObject({ track: "speaker-guest", waveform: true });
    expect(guest.sources[0].segments).toEqual([
      { outStart: 0, outEnd: 4, srcStart: 2 }, { outStart: 4, outEnd: 8, srcStart: 12 }, { outStart: 8, outEnd: 12, srcStart: 22 },
    ]);
    expect(screen).toMatchObject({ kind: "screen", owner: "guest", waveform: false, track: null });
    expect(view.warnings.join("\n")).toMatch(/host video 3: outside\.mp4: '\.\.' is not allowed/);
    expect(view.warnings.join("\n")).toMatch(/host video 4: escape\.mp4: the file is outside the project/);
    expect(JSON.stringify(view)).not.toContain(tmp); // never an absolute path
  });

  it("keeps the peaks arrays out of the bundle and the timeline route", async () => {
    const bundle = await json<ReviewBundle>("/api/reviews/talk_v1");
    expect(bundle.timeline?.multicam?.speakers[1].audio?.peaks).toEqual({ rate: 20 });
    const tl = await json<ReviewBundle["timeline"]>("/api/reviews/talk_v1/timeline");
    expect(JSON.stringify(tl).length).toBeLessThan(5000);
  });

  it("serves a waveform in deliverable time: decoded master (silent stretch), inline peaks, peaks file, video audio", async () => {
    const host = await json<Waveform>("/api/reviews/talk_v1/multicam/host/waveform?buckets=120");
    expect(host.buckets).toBe(120);
    const avg = (w: Waveform, a: number, b: number) => w.peaks.slice(a * 10, b * 10).reduce((s, v) => s + v, 0) / ((b - a) * 10);
    expect(avg(host, 0, 4)).toBeGreaterThan(0.5);
    expect(avg(host, 4.5, 7.5)).toBeLessThan(0.05); // the master is silent on clock 10–14
    const guest = await json<Waveform>("/api/reviews/talk_v1/multicam/guest/waveform?buckets=120");
    expect(avg(guest, 0, 8)).toBeCloseTo(0.1, 2);
    expect(avg(guest, 8, 12)).toBeCloseTo(1, 2);
    expect((await api("/api/reviews/talk_v1/multicam/screen/waveform")).status).toBe(404);
    expect((await api("/api/reviews/talk_v1/multicam/nobody/waveform")).status).toBe(404);

    const fromFile = await json<Waveform>("/api/reviews/talk_v2/multicam/guest/waveform?buckets=120");
    expect(fromFile.peaks).toEqual(guest.peaks);
    const fromVideo = await json<Waveform>("/api/reviews/talk_v2/multicam/host/waveform?buckets=120");
    expect(avg(fromVideo, 0, 8)).toBeGreaterThan(0.5);
    expect(avg(fromVideo, 8.5, 12)).toBe(0); // no take of host on clock 20–24
  });

  it("range-serves a speaker's files by position, never by path", async () => {
    const part = await api("/media/talk_v1/multicam/host/0", { headers: { Range: "bytes=0-9" } });
    expect(part.status).toBe(206);
    expect((await part.arrayBuffer()).byteLength).toBe(10);
    expect((await api("/media/talk_v1/multicam/host/audio")).status).toBe(200);
    const bad = await api("/media/talk_v1/multicam/host/0", { headers: { Range: "bytes=99999999-" } });
    expect(bad.status).toBe(416);
    expect(bad.headers.get("content-type")).toMatch(/^application\/json/);
    expect(bad.headers.get("content-disposition")).toBeNull();
    expect((await api("/media/talk_v1/multicam/host/3")).status).toBe(404); // refused file
    expect((await api("/media/talk_v1/multicam/host/4")).status).toBe(404); // symlink escape
    expect((await api("/media/talk_v1/multicam/host/..%2F..%2Fx")).status).toBe(400);
    expect((await api("/media/talk_v1/multicam/screen/audio")).status).toBe(404);
  });

  it("makes thumbnail strips with ffmpeg and caches them", async () => {
    const t0 = performance.now();
    const first = await api("/media/talk_v1/thumbs/host.1/1/0");
    const cold = performance.now() - t0;
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("image/jpeg");
    const bytes = Buffer.from(await first.arrayBuffer());
    expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    const t1 = performance.now();
    const again = Buffer.from(await (await api("/media/talk_v1/thumbs/host.1/1/0")).arrayBuffer());
    expect(again.equals(bytes)).toBe(true);
    expect(performance.now() - t1).toBeLessThan(cold);
    expect((await api("/media/talk_v1/thumbs/video/2/0")).status).toBe(200);
    expect((await api("/media/talk_v1/thumbs/video/7/0")).status).toBe(400); // not a step
    expect((await api("/media/talk_v1/thumbs/video/1/5")).status).toBe(404); // past the end
    expect((await api("/media/talk_v1/thumbs/host.3/1/0")).status).toBe(404); // refused file
    expect((await api("/media/talk_v1/thumbs/..%2Fx/1/0")).status).toBe(400);
  });

  it("a sidecar without multicam keeps the timeline as before (404 on the lanes)", async () => {
    const plain = path.join(tmp, "plain_v1.mp4");
    await fs.copyFile(path.join(tmp, "talk_v1.mp4"), plain);
    await fs.writeFile(path.join(tmp, "plain_v1.timeline.json"), JSON.stringify({ schemaVersion: 1, duration: 12, tracks: [cutsTrack] }));
    await api("/api/reviews", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ video: plain }) });
    expect((await api("/api/reviews/plain_v1/multicam")).status).toBe(404);
    const bundle = await json<ReviewBundle>("/api/reviews/plain_v1");
    expect(bundle.timeline?.multicam).toBeUndefined();
    expect(bundle.timeline?.tracks).toHaveLength(1);
  });
});

describe.skipIf(!ffmpeg)("takes that cannot be placed", () => {
  it("no cut times on the clock: the lane says so, nothing is drawn at a guessed time; cuts of type \"cut\" do place", async () => {
    for (const [name, tracks] of [
      ["nocuts_v1", [{ id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "cut-0", type: "cut", start: 0, end: 6 }] }]],
      ["reel_v1", [{ id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "cut-0", type: "cut", start: 0, end: 6, source: { name: "session", start: 2, end: 8 } }] }]],
    ] as const) {
      await fs.copyFile(path.join(tmp, "talk_v1.mp4"), path.join(tmp, `${name}.mp4`));
      await fs.writeFile(path.join(tmp, `${name}.timeline.json`), JSON.stringify({
        schemaVersion: 1, duration: 12, tracks,
        multicam: { speakers: [{ id: "host", label: "Host", video: [{ file: "raw/host_take-1.mp4", at: 0, duration: 6 }], audio: { at: 0, peaks: { rate: 20, data: guestPeaks } } }] },
      }));
      await api("/api/reviews", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ video: path.join(tmp, `${name}.mp4`) }) });
    }
    const none = await json<MulticamView>("/api/reviews/nocuts_v1/multicam");
    expect(none.speakers[0]).toMatchObject({ unplaced: 2, waveform: false });
    expect(none.speakers[0].sources[0]).toMatchObject({ ok: true, placed: false, segments: [] });
    expect(none.warnings.join("\n")).toMatch(/host video 0: can't place this take/);
    expect((await api("/api/reviews/nocuts_v1/multicam/host/waveform")).status).toBe(404);
    const reel = await json<MulticamView>("/api/reviews/reel_v1/multicam");
    expect(reel.speakers[0]).toMatchObject({ unplaced: 0, waveform: true });
    expect(reel.speakers[0].sources[0].segments).toEqual([{ outStart: 0, outEnd: 4, srcStart: 2 }]); // the take ends at clock 6
  });
});

describe.skipIf(!ffmpeg)("multicam that appears later", () => {
  it("a sidecar that gains multicam after the review was frozen shows the lanes without reloading (BL-161)", async () => {
    const late = path.join(tmp, "late_v1.mp4");
    await fs.copyFile(path.join(tmp, "talk_v1.mp4"), late);
    await fs.writeFile(path.join(tmp, "late_v1.timeline.json"), JSON.stringify({ schemaVersion: 1, duration: 12, tracks: [cutsTrack] }));
    await api("/api/reviews", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ video: late }) });
    expect((await api("/api/reviews/late_v1/multicam")).status).toBe(404);

    // the producer rewrites the sidecar with multicam (a different mtime and content)
    await new Promise((r) => setTimeout(r, 20));
    await fs.writeFile(path.join(tmp, "late_v1.timeline.json"), JSON.stringify({
      schemaVersion: 1, duration: 12, tracks: [cutsTrack],
      multicam: { speakers: [{ id: "host", label: "Host", video: [{ file: "raw/host_take-1.mp4", at: 0, duration: 6 }] }] },
    }));
    // BL-161: the lanes move no comment, so they come in without "Load it"
    const status = await json<{ timeline: { state: string } }>("/api/reviews/late_v1/sidecars");
    expect(status.timeline.state).toBe("same");
    const view = await json<MulticamView>("/api/reviews/late_v1/multicam");
    expect(view.speakers.map((s) => s.id)).toEqual(["host"]);
    expect(view.speakers[0].sources[0].segments).toEqual([{ outStart: 0, outEnd: 4, srcStart: 0 }]);
  });
});

describe("share allowlist", () => {
  it("lets reviewers read the lanes view and the strips of the cut, nothing of the source recordings", () => {
    expect(remoteAllowed("GET", "/api/reviews/talk_v1/multicam")).toBe(true);
    expect(remoteAllowed("GET", "/media/talk_v1/thumbs/video/10/3")).toBe(true);
    expect(remoteAllowed("GET", "/api/reviews/talk_v1/multicam/host/waveform")).toBe(false);
    expect(remoteAllowed("GET", "/media/talk_v1/multicam/host/0")).toBe(false);
    expect(remoteAllowed("GET", "/media/talk_v1/multicam/host/audio")).toBe(false);
    expect(remoteAllowed("GET", "/media/talk_v1/thumbs/host.1/10/3")).toBe(false);
    expect(remoteAllowed("POST", "/api/reviews/talk_v1/multicam")).toBe(false);
    expect(remoteAllowed("GET", "/media/talk_v1/multicam/host/../../x")).toBe(false);
    expect(remoteAllowed("GET", "/media/talk_v1/thumbs/raw%2Fx.mp4/10/3")).toBe(false);
  });
});

const TS_NAME = "review-mac.example.ts.net";

/** A request as another computer sends it (loopback socket, foreign Host). */
function remote(port: number, p: string, cookie?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: p, headers: { Host: TS_NAME, ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    }).on("error", reject);
  });
}

describe.skipIf(!ffmpeg)("source recordings and share links", () => {
  let shared: RunningServer;
  let reviewer: string;
  let owner: string;
  const RID = "talk_v2";

  beforeAll(async () => {
    const proj = path.join(tmp, "shared-project");
    for (const d of ["raw", "contexto", "out"]) await fs.mkdir(path.join(proj, d), { recursive: true });
    await fs.writeFile(path.join(proj, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", marcas: [{ id: "sponsor-x", papel: "apoyo" }] }));
    await fs.writeFile(path.join(proj, "contexto", "notes.md"), "private notes");
    await fs.symlink(path.join(proj, "contexto", "notes.md"), path.join(proj, "raw", "sneaky.mp4"));
    for (const f of ["out/talk_v1.mp4", "out/talk_v2.mp4", "raw/host_full.mp4"]) await fs.copyFile(path.join(tmp, "talk_v1.mp4"), path.join(proj, f));
    await fs.writeFile(path.join(proj, "out", "talk_v2.timeline.json"), JSON.stringify({
      schemaVersion: 1, duration: 12, tracks: [cutsTrack, speakerTrack("host")],
      muted: [{ speaker: "host", start: 1, end: 2 }],
      multicam: { clock: "session", speakers: [
        { id: "host", label: "Host", color: "blue", video: [{ file: "raw/host_full.mp4", at: 0 }], audio: { file: "raw/host_full.mp4", at: 0 } },
        { id: "notes", label: "Notes", video: [{ file: "contexto/notes.md", at: 0 }, { file: "proyecto.json", at: 0 }, { file: "raw/sneaky.mp4", at: 0 }], audio: { file: "proyecto.json", at: 0 } },
      ] },
    }));
    shared = await startServer({ port: 0, serveWeb: false, share: "tailscale", shareNetwork: { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] } });
    const post = await fetch(`${shared.url}/api/reviews`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ video: path.join(proj, "out", "talk_v2.mp4") }) });
    expect(post.status).toBe(200);
    const link = await remote(shared.port, `/?key=${shared.share!.key}`);
    reviewer = String(link.headers["set-cookie"]![0]).split(";")[0];
    owner = `${ownerCookieName(shared.share!)}=${shared.share!.ownerKey}`;
  }, 60_000);

  afterAll(async () => {
    await shared?.close();
  });

  const sources = [
    `/api/reviews/${RID}/multicam/host/waveform`,
    `/media/${RID}/multicam/host/0`,
    `/media/${RID}/multicam/host/audio`,
    `/media/${RID}/thumbs/host.0/1/0`,
  ];
  const cut = [`/api/reviews/${RID}`, `/api/reviews/${RID}/multicam`, `/api/reviews/${RID}/timeline`, `/media/${RID}/video`, `/media/${RID}/thumbs/video/2/0`];

  it("anonymous reaches nothing, the owner everything, a reviewer the cut and never the recordings", async () => {
    for (const p of [...sources, ...cut]) {
      expect((await remote(shared.port, p)).status, `anonymous ${p}`).toBe(401);
      expect((await remote(shared.port, p, owner)).status, `owner ${p}`).toBe(200);
    }
    for (const p of cut) expect((await remote(shared.port, p, reviewer)).status, `reviewer ${p}`).toBe(200);
    for (const p of sources) {
      expect((await remote(shared.port, p, reviewer)).status, `reviewer ${p}`).toBe(403);
      expect((await remote(shared.port, p.replace("/media/", "/MEDIA/"), reviewer)).status).toBe(403);
    }
  });

  it("tells a reviewer no source file, muted stretch, other version nor brand", async () => {
    const bundle = JSON.parse((await remote(shared.port, `/api/reviews/${RID}`, reviewer)).body) as ReviewBundle;
    expect(bundle.brands).toBeNull();
    expect(bundle.versions.map((v) => v.name)).toEqual(["talk_v2.mp4"]);
    expect(bundle.timeline?.muted).toBeUndefined();
    expect(bundle.timeline?.multicam).toEqual({ speakers: [{ id: "host", label: "Host", color: "blue" }, { id: "notes", label: "Notes" }] });
    const view = JSON.parse((await remote(shared.port, `/api/reviews/${RID}/multicam`, reviewer)).body) as MulticamView;
    expect(view).toMatchObject({ duration: 12, speakers: [], warnings: [] });
    for (const p of [`/api/reviews/${RID}`, `/api/reviews/${RID}/timeline`, `/api/reviews/${RID}/multicam`, `/api/reviews/${RID}/comments`]) {
      expect((await remote(shared.port, p, reviewer)).body, p).not.toMatch(/host_full|notes\.md|sneaky|sponsor-x|"muted"|talk_v1/);
    }
    const theirs = JSON.parse((await remote(shared.port, `/api/reviews/${RID}`, owner)).body) as ReviewBundle;
    expect(theirs.brands?.brands.map((b) => b.id)).toEqual(["sponsor-x"]);
    expect(theirs.versions.map((v) => v.name)).toEqual(["talk_v1.mp4", "talk_v2.mp4"]);
    expect(theirs.timeline?.muted).toHaveLength(1);
    expect(theirs.timeline?.multicam?.speakers[0].video?.[0].file).toBe("raw/host_full.mp4");
  });

  it("serves only audio and video files as a speaker's media, whoever asks", async () => {
    const local = (p: string) => fetch(`${shared.url}${p}`);
    for (const p of [`/media/${RID}/multicam/notes/0`, `/media/${RID}/multicam/notes/1`, `/media/${RID}/multicam/notes/2`, `/media/${RID}/multicam/notes/audio`, `/media/${RID}/thumbs/notes.2/1/0`, `/api/reviews/${RID}/multicam/notes/waveform`]) {
      expect((await local(p)).status, `local ${p}`).toBe(404);
      expect((await remote(shared.port, p, owner)).status, `owner ${p}`).toBe(404);
    }
    const view = (await (await local(`/api/reviews/${RID}/multicam`)).json()) as MulticamView;
    expect(view.speakers[1]).toMatchObject({ audio: false, waveform: false });
    expect(view.speakers[1].sources.map((x) => x.ok)).toEqual([false, false, false]);
    expect(view.warnings.filter((w) => w.startsWith("notes "))).toHaveLength(4);
    expect(view.warnings.join("\n")).toMatch(/notes video 0: notes\.md: not an audio or video file/);
  });
});
