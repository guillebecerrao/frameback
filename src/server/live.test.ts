/**
 * BL-167 trial — a live round from a manifest: validation and path guard, a command built only from numbers and
 * resolved paths, owner-only routes behind the opt-in, and the engine (segments on demand, seek, 2 viewers, idle stop,
 * cache by fingerprint outside the manifest folder). Synthetic media in temp folders only.
 */
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { findBinary } from "../core/probe.js";
import { mayCall } from "./capabilities.js";
import { startServer, type RunningServer } from "./index.js";
import { BusyError, LIVE_LIMITS, LiveEngine, ManifestError, buildArgs, canDropPackets, TS_BASE, inputCount, liveStats, maxDecodedPixels, runCost, readAheadToPause, parseManifest, playlist, previousRoundDir, segmentsOf, shapeOfRound, timelineOfRound, type LiveRound, graphFileFlag } from "./live.js";

const ffmpeg = await findBinary("ffmpeg");
let tmp: string;
let root: string;
let round: string;
let cache: string;

const manifest = (over: Record<string, unknown> = {}) => ({
  version: 1, duration: 12, fps: 10, size: [320, 180], speed: 1,
  audio: { path: "mix.m4a" },
  sources: { a: { path: "cams/a.mp4" }, b: { path: "cams/b.mp4" } },
  layers: [
    { kind: "video", source: "a", start: 0, end: 6, srcStart: 1, box: [0, 0, 320, 180], z: 1 },
    { kind: "video", source: "a", start: 6, end: 12, srcStart: 9, box: [0, 0, 160, 180], crop: [10, 0, 100, 90], z: 1 },
    { kind: "video", source: "b", start: 6, end: 12, srcStart: 0, box: [160, 0, 160, 180], z: 1 },
    { kind: "image", id: "pill", path: "g/pill.png", start: 1, end: 9, box: [10, 10, 40, 40], z: 5 },
    { kind: "clip", id: "card", path: "g/card.mov", start: 2, end: 4, z: 6 },
  ],
  ...over,
});

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-live-")));
  root = path.join(tmp, "root");
  round = path.join(root, "trial", "v1");
  cache = path.join(tmp, "cache");
  await fs.mkdir(path.join(round, "cams"), { recursive: true });
  await fs.mkdir(path.join(round, "g"), { recursive: true });
  await fs.writeFile(path.join(tmp, "outside.mp4"), "x");
  if (ffmpeg) {
    const run = (...a: string[]) => execFileSync(ffmpeg, ["-v", "error", "-y", ...a]);
    run("-f", "lavfi", "-i", "testsrc2=s=320x180:r=10:d=30", "-c:v", "libx264", "-g", "10", "-pix_fmt", "yuv420p", path.join(round, "cams/a.mp4"));
    run("-f", "lavfi", "-i", "smptebars=s=320x180:r=10:d=30", "-c:v", "libx264", "-g", "10", "-pix_fmt", "yuv420p", path.join(round, "cams/b.mp4"));
    run("-f", "lavfi", "-i", "color=c=yellow:s=40x40,format=rgba", "-frames:v", "1", path.join(round, "g/pill.png"));
    run("-f", "lavfi", "-i", "color=c=red@0.5:s=100x50:r=10:d=2,format=yuva444p10le", "-c:v", "prores_ks", "-profile:v", "4444", path.join(round, "g/card.mov"));
    run("-f", "lavfi", "-i", "sine=f=440:d=12", "-c:a", "aac", path.join(round, "mix.m4a"));
  } else {
    for (const f of ["cams/a.mp4", "cams/b.mp4", "g/pill.png", "g/card.mov", "mix.m4a"]) await fs.writeFile(path.join(round, f), "x");
  }
  await fs.writeFile(path.join(round, "manifest.json"), JSON.stringify(manifest()));
});

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe.skipIf(!ffmpeg)("parseManifest", () => {
  it("accepts the agreed shape, warns on unknown keys and ignores empty layers", async () => {
    const m = manifest({ extra: 1 });
    (m.layers as object[]).push({ kind: "image", id: "empty", path: "g/pill.png", start: 3, end: 3, z: 1 });
    const r = await parseManifest(m, round);
    expect(r.layers).toHaveLength(5);
    expect(r.warnings.join("\n")).toMatch(/unknown key 'extra'/);
    expect(r.warnings.join("\n")).toMatch(/layer 5: shows nothing/);
    expect(r.layers.map((l) => l.z)).toEqual([1, 1, 1, 5, 6]); // drawn bottom to top
    expect(r.layers[4].box).toEqual([0, 0, 320, 180]); // no box: the whole frame
    expect(r.fp).toMatch(/^[a-f0-9]{24}$/);
  });

  it("refuses absolute paths, '..', hidden files and symlinks that leave the folder", async () => {
    await fs.symlink(path.join(tmp, "outside.mp4"), path.join(round, "cams", "link.mp4")).catch(() => undefined);
    for (const p of [path.join(tmp, "outside.mp4"), "../../../outside.mp4", "cams/../../x.mp4", ".hidden.mp4", "cams/link.mp4"]) {
      await expect(parseManifest(manifest({ sources: { a: { path: p }, b: { path: "cams/b.mp4" } } }), round), p).rejects.toBeInstanceOf(ManifestError);
    }
  });

  it("refuses more than 4 video layers at once (3 people + the screen), a size over 1920×1080 and an unknown kind", async () => {
    const five = [0, 1, 2, 3, 4].map((i) => ({ kind: "video", source: "a", start: 0, end: 5, srcStart: i, box: [0, 0, 32, 18], z: i }));
    await expect(parseManifest(manifest({ layers: five.slice(0, 4) }), round)).resolves.toBeTruthy();
    await expect(parseManifest(manifest({ layers: five }), round)).rejects.toThrow(/at most 4 video layers/);
    await expect(parseManifest(manifest({ size: [3840, 2160] }), round)).rejects.toThrow(/size/);
    await expect(parseManifest(manifest({ layers: [{ kind: "text", start: 0, end: 1 }] }), round)).rejects.toThrow(/kind/);
  });

  it("a touching cut (one layer ends where the next starts) is not three at once", async () => {
    const layers = [
      { kind: "video", source: "a", start: 0, end: 5, srcStart: 0, box: [0, 0, 32, 18] },
      { kind: "video", source: "a", start: 5, end: 9, srcStart: 7, box: [0, 0, 32, 18] },
      { kind: "video", source: "b", start: 0, end: 9, srcStart: 0, box: [32, 0, 32, 18] },
      { kind: "video", source: "b", start: 0, end: 9, srcStart: 3, box: [64, 0, 32, 18] },
    ];
    await expect(parseManifest(manifest({ layers }), round)).resolves.toBeTruthy();
  });

  it("the fingerprint changes with the manifest and with a file's content", async () => {
    const a = await parseManifest(manifest(), round);
    const moved = manifest();
    (moved.layers as { start: number; end: number }[])[3] = { ...(moved.layers as object[])[3], start: 2, end: 10 } as never;
    expect((await parseManifest(moved, round)).fp).not.toBe(a.fp);
    const pill = path.join(round, "g/pill.png");
    const t = new Date(Date.now() + 5_000);
    await fs.utimes(pill, t, t);
    expect((await parseManifest(manifest(), round)).fp).not.toBe(a.fp);
  });
});

describe.skipIf(!ffmpeg)("parseManifest — resource limits", () => {
  it("keeps a box as given, on or off the canvas, and clamps a crop to the source size", async () => {
    const m = manifest({ layers: [
      { kind: "video", source: "a", start: 0, end: 5, srcStart: 0, box: [-900, 200, 800, 800], crop: [300, 100, 8000, 8000], z: 1 },
      { kind: "image", id: "big", path: "g/pill.png", start: 0, end: 5, box: [-10, -10, 640, 360], z: 2 },
    ] });
    const r = await parseManifest(m, round);
    const [v, img] = r.layers;
    expect(v.box).toEqual([-900, 200, 800, 800]);
    expect(v.crop![0] + v.crop![2]).toBeLessThanOrEqual(320); // the source is 320×180
    expect(v.crop![1] + v.crop![3]).toBeLessThanOrEqual(180);
    expect(img.box).toEqual([-10, -10, 640, 360]);
  });

  it("refuses an image larger than 3840×2160 (decoded pixels per layer are bounded)", async () => {
    // a PNG header that claims 20000×20000: refused before anything decodes it
    const ihdr = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(ihdr, 0);
    ihdr.writeUInt32BE(13, 8);
    ihdr.write("IHDR", 12, "ascii");
    ihdr.writeUInt32BE(20000, 16);
    ihdr.writeUInt32BE(20000, 20);
    await fs.writeFile(path.join(round, "g/huge.png"), ihdr);
    const m = manifest({ layers: [{ kind: "image", id: "huge", path: "g/huge.png", start: 0, end: 2, z: 1 }] });
    await expect(parseManifest(m, round)).rejects.toThrow(/too large/);
  });

  it("refuses more than 16 layers on screen at the same moment", async () => {
    const many = Array.from({ length: 17 }, (_, i) => ({ kind: "image", id: `i${i}`, path: "g/pill.png", start: 0, end: 3, box: [i, 0, 20, 20], z: i }));
    await expect(parseManifest(manifest({ layers: many }), round)).rejects.toThrow(/at most 16 layers/);
  });
});

describe.skipIf(!ffmpeg)("buildArgs — nothing from the manifest enters the command as text", () => {
  it("only fixed words, numbers, and file: paths after -i", async () => {
    // a file name that looks like a filter and an id that looks like an option never reach the graph
    const odd = "g/x;movie=evil'[o].png";
    await fs.copyFile(path.join(round, "g/pill.png"), path.join(round, odd));
    const m = manifest();
    (m.layers as object[]).push({ kind: "image", id: "x.filter_complex", path: odd, start: 0, end: 2, box: [0, 0, 20, 20], z: 9 });
    const r = await parseManifest(m, round);
    const args = buildArgs(r, 0, 3, path.join(tmp, "out"), { encoder: "libx264" });
    const graph = args[args.indexOf("-filter_complex") + 1];
    expect(graph).not.toMatch(/movie|evil|pill|card|\.png|\.mov|\.mp4/);
    expect(graph).toMatch(/^[\w[\]=:;,.()'*+/@|-]+$/);
    expect(args).not.toContain("-filter_complex-filter_complex");
    args.forEach((a, i) => {
      if (a.startsWith("file:")) {
        expect(args[i - 1]).toBe("-i");
        expect(path.isAbsolute(a.slice(5))).toBe(true);
        expect(a.slice(5).startsWith(round)).toBe(true);
      }
    });
    expect(args.filter((a) => a === "-i")).toHaveLength(args.filter((a) => a.startsWith("file:")).length);
    // every input is file-only with a forced demuxer
    for (let i = 0; i < args.length; i++) if (args[i] === "-i") expect(args.slice(0, i).lastIndexOf("-protocol_whitelist")).toBeGreaterThan(args.slice(0, i).lastIndexOf("-i"));
    expect(args.filter((a) => !a.startsWith("file:")).join(" ")).not.toMatch(/\bconcat\b|\bhls\b|lavfi|movie=/);
  });

  it("only the layers inside the window, source time = srcStart + (t - start) × speed", async () => {
    const r = await parseManifest(manifest({ speed: 1.5 }), round);
    const args = buildArgs(r, 4, 6, path.join(tmp, "out"), { encoder: "libx264" }, 2); // t 8..12 with 2 s segments
    const inputs = args.filter((a) => a.startsWith("file:")).map((a) => path.relative(round, a.slice(5)));
    expect(inputs).toEqual(["cams/a.mp4", "cams/b.mp4", "g/pill.png", "mix.m4a"]);
    const ss = args.flatMap((a, i) => (a === "-ss" ? [Number(args[i + 1])] : []));
    expect(ss[0]).toBeCloseTo(9 + (8 - 6) * 1.5 - 0.5); // a, second cut, opened half a second early
    expect(ss[1]).toBeCloseTo(0 + (8 - 6) * 1.5 - 0.5); // b
    expect(args).toContain("-output_ts_offset");
    expect(args[args.indexOf("-output_ts_offset") + 1]).toBe("9.000"); // every segment starts one second later (TS_BASE)
    expect(args[args.indexOf("-segment_start_number") + 1]).toBe("4");
  });

  it("playlist: fixed segments for the whole round", async () => {
    const r = { duration: 7 } as LiveRound;
    expect(segmentsOf(r, 2)).toEqual([2, 2, 2, 1]);
    // Safari otherwise starts some seconds before a jump and composes them first
    expect(playlist(r as LiveRound, 2)).toContain("#EXT-X-INDEPENDENT-SEGMENTS");
    expect(playlist({ ...r, fp: "x" } as LiveRound, 2)).toMatch(/#EXT-X-PLAYLIST-TYPE:VOD[\s\S]*#EXTINF:1.000,\n3.ts\n#EXT-X-ENDLIST/);
  });
});

describe("capabilities", () => {
  it("owner and local reach the live routes; a reviewer never does", () => {
    const fp = "a".repeat(24);
    const v = "b".repeat(16);
    for (const p of ["/api/live", "/api/live/changes", `/media/live/${fp}/${v}/index.m3u8`, `/media/live/${fp}/${v}/3.ts`]) {
      expect(mayCall("owner", "GET", p), p).toBe(true);
      expect(mayCall("local", "GET", p), p).toBe(true);
      expect(mayCall("reviewer", "GET", p), p).toBe(false);
    }
    expect(mayCall("owner", "GET", `/media/live/${fp}/${v}/../x`)).toBe(false);
  });
});

describe.skipIf(!ffmpeg)("engine", () => {
  let r: LiveRound;
  let engine: LiveEngine;
  let now = 0;
  beforeAll(async () => {
    r = await parseManifest(manifest(), round);
    engine = new LiveEngine({ cacheDir: cache, idleMs: 60_000, now: () => now });
    engine.register(r);
  });
  afterAll(() => engine.close());

  it("composes a segment on demand, then seeks; segments are valid MPEG-TS at the right time, cached outside the folder", async () => {
    now = 1;
    const first = await engine.segment(r.fp, "1".repeat(16), 0);
    expect(first.startsWith(cache)).toBe(true);
    const seek = await engine.segment(r.fp, "1".repeat(16), 5);
    const probe = (f: string) => execFileSync(ffmpeg!.replace(/ffmpeg$/, "ffprobe"), ["-v", "error", "-show_entries", "format=start_time:stream=codec_name", "-of", "json", f]).toString();
    const p = JSON.parse(probe(seek));
    expect(p.streams.map((s: { codec_name: string }) => s.codec_name).sort()).toEqual(["aac", "h264"]);
    expect(Number(p.format.start_time)).toBeGreaterThan(TS_BASE + 5 * LIVE_LIMITS.segment - 0.2);
    expect(Number(p.format.start_time)).toBeLessThan(TS_BASE + 5 * LIVE_LIMITS.segment + 0.2);
    // nothing written in the manifest folder
    const names = await fs.readdir(round, { recursive: true });
    expect(names.some((n) => String(n).endsWith(".ts"))).toBe(false);
  }, 60_000);

  it("a cached segment is served again without composing", async () => {
    const before = engine.stats.started;
    await engine.segment(r.fp, "1".repeat(16), 0);
    expect(engine.stats.started).toBe(before);
  });

  it("at most 2 viewers; an idle viewer's encoder stops and frees its place", async () => {
    now = 2;
    await engine.segment(r.fp, "2".repeat(16), 0);
    await expect(engine.segment(r.fp, "3".repeat(16), 1)).rejects.toBeInstanceOf(BusyError);
    now = 100_000;
    engine.sweep();
    expect(engine.stats.sessions).toBe(0);
    await vi.waitFor(() => expect(engine.stats.runs).toBe(0), { timeout: 5_000 }); // the encoders were killed
    await expect(engine.segment(r.fp, "3".repeat(16), 2)).resolves.toMatch(/2\.ts$/);
  }, 60_000);

  it("with both places taken, a viewer silent for a while gives up its place (a closed tab)", async () => {
    now = 100_001;
    await engine.segment(r.fp, "4".repeat(16), 0);
    await expect(engine.segment(r.fp, "5".repeat(16), 0)).rejects.toBeInstanceOf(BusyError);
    now = 110_000;
    await expect(engine.segment(r.fp, "5".repeat(16), 0)).resolves.toMatch(/0\.ts$/);
    expect(engine.stats.sessions).toBe(2);
  }, 60_000);
});

describe.skipIf(!ffmpeg)("small hardening (BL-169 review finding 4)", () => {
  it("srcStart is capped at its source's duration; no 'Infinity' ever reaches -ss", async () => {
    for (const bad of [1e308, 1e15, 31]) {
      const err = await parseManifest(manifest({ layers: [{ kind: "video", source: "a", start: 0, end: 2, srcStart: bad, box: [0, 0, 320, 180] }] }), round).catch((e) => e as ManifestError);
      expect(err, String(bad)).toBeInstanceOf(ManifestError);
      expect((err as ManifestError).problems.join()).toMatch(/srcStart is past the end of its source/);
    }
    const ok = await parseManifest(manifest({ layers: [{ kind: "video", source: "a", start: 0, end: 2, srcStart: 29.5, box: [0, 0, 320, 180] }] }), round);
    expect(ok.layers[0].srcStart).toBe(29.5);
    // the command refuses a time that is not a number, whatever got past validation
    const forged = { ...ok, layers: ok.layers.map((l) => ({ ...l, srcStart: 1e308 })) };
    expect(() => buildArgs(forged, 0, 2, "/tmp/x", { encoder: "libx264" })).toThrow(/not a number/);
  });

  it("a stuck ffmpeg is killed at its wall-clock limit and frees the viewer's place", async () => {
    const r = await parseManifest(manifest(), round);
    const seen: number[] = [];
    const engine = new LiveEngine({ cacheDir: path.join(tmp, "cache-stuck"), idleMs: 60_000, runTimeout: (s) => (seen.push(s), 20) });
    engine.register(r);
    try {
      await expect(engine.segment(r.fp, "d".repeat(16), 0)).rejects.toThrow(/timed out/);
      expect(seen[0]).toBeGreaterThan(0);
      await vi.waitFor(() => expect(engine.stats.runs).toBe(0), { timeout: 5_000 });
      expect(engine.stats.sessions).toBe(0);
    } finally {
      engine.close();
    }
    // by default: 3 times the seconds it composes, at least 10 s (a real run finishes far before)
    const real = new LiveEngine({ cacheDir: path.join(tmp, "cache-nostuck"), idleMs: 60_000 });
    real.register(r);
    try {
      await expect(real.segment(r.fp, "e".repeat(16), 0)).resolves.toMatch(/0\.ts$/);
    } finally {
      real.close();
    }
  }, 60_000);

  it("MP4 remuxes count in the process cap", async () => {
    const r = await parseManifest(manifest(), round);
    const engine = new LiveEngine({ cacheDir: path.join(tmp, "cache-remux"), idleMs: 60_000, maxProcs: 2 });
    engine.register(r);
    try {
      // one after another: asked at once, a slow machine may supersede one of them (503, ask again)
      const ts: string[] = [];
      for (const n of [0, 1, 2, 3]) ts.push(await engine.segment(r.fp, "f".repeat(16), n));
      await vi.waitFor(() => expect(engine.stats.runs).toBe(0), { timeout: 10_000 });
      const base = engine.stats.peakRuns;
      const out = await Promise.all(ts.map((f) => engine.remux(f)));
      expect(out.every((f) => f.endsWith(".mp4"))).toBe(true);
      expect(engine.stats.peakRuns).toBe(2); // two at a time, never four; before: not counted at all (peak stayed at the compose's)
      expect(engine.stats.peakRuns).toBeGreaterThan(base - 1);
      expect(engine.stats.runs).toBe(0);
    } finally {
      engine.close();
    }
  }, 60_000);
});

describe.skipIf(!ffmpeg)("engine — resource limits", () => {
  it("30 parallel requests from one viewer never run more than one ffmpeg; every request settles", async () => {
    const r = await parseManifest(manifest({ duration: 30, layers: [{ kind: "video", source: "a", start: 0, end: 30, srcStart: 0, box: [0, 0, 320, 180], z: 1 }] }), round);
    const engine = new LiveEngine({ cacheDir: path.join(tmp, "cache-par"), idleMs: 60_000 });
    engine.register(r);
    try {
      const all = await Promise.allSettled(Array.from({ length: 30 }, (_, n) => engine.segment(r.fp, "4".repeat(16), n)));
      expect(engine.stats.peakRuns).toBe(1);
      expect(all.length).toBe(30);
      expect(all.filter((x) => x.status === "fulfilled").length).toBeGreaterThan(0);
      for (const x of all) if (x.status === "rejected") expect(x.reason).toBeInstanceOf(BusyError); // 503: try again
    } finally {
      engine.close();
    }
  }, 120_000);

  it("a global cap on ffmpeg processes across viewers", async () => {
    const r = await parseManifest(manifest(), round);
    const engine = new LiveEngine({ cacheDir: path.join(tmp, "cache-cap"), idleMs: 60_000, maxSessions: 4, maxProcs: 2 });
    engine.register(r);
    try {
      await Promise.allSettled(["5", "6", "7", "8"].map((v, i) => engine.segment(r.fp, v.repeat(16), i * 3)));
      expect(engine.stats.peakRuns).toBeLessThanOrEqual(2);
    } finally {
      engine.close();
    }
  }, 60_000);

  it("a failed composition releases the viewer's place at once", async () => {
    await fs.writeFile(path.join(round, "cams", "broken.mp4"), "not a video");
    const engine = new LiveEngine({ cacheDir: path.join(tmp, "cache-fail"), idleMs: 60_000 });
    const good = await parseManifest(manifest(), round);
    const bad = { ...good, fp: "b".repeat(24), layers: good.layers.map((l) => (l.kind === "video" ? { ...l, file: path.join(round, "cams", "broken.mp4") } : l)) };
    engine.register(bad);
    engine.register(good);
    try {
      // the reason is kept for the log: exit code and ffmpeg's last line, without folders
      await expect(engine.segment(bad.fp, "9".repeat(16), 0)).rejects.toSatisfy((e: Error) => /^compose failed \(exit \d+\): \S/.test(e.message) && !e.message.includes(tmp));
      await expect(engine.segment(bad.fp, "a".repeat(16), 0)).rejects.toThrow(/compose failed/);
      expect(engine.stats.sessions).toBe(0);
      await expect(engine.segment(good.fp, "c".repeat(16), 0)).resolves.toMatch(/0\.ts$/);
    } finally {
      engine.close();
    }
  }, 60_000);
});

describe("the filter graph from a file", () => {
  it("drops packets by time only where it works", () => {
    const has = "  -drop              <string>     ...VA...B..\n", v = (n: string) => `ffmpeg version ${n} Copyright`;
    expect(canDropPackets(v("5.1.9-0+deb12u1"), has)).toBe(false);
    for (const n of ["6.1.1-3ubuntu5", "9.0.2", "N-118000-g0123456"]) expect(canDropPackets(v(n), has), n).toBe(true);
    expect(canDropPackets(v("6.1.1"), "  -amount <string>\n")).toBe(false);
  });

  it("uses the option this ffmpeg release knows", () => {
    const flag = (v: string) => graphFileFlag(`ffmpeg version ${v} Copyright (c) 2000-2026 the FFmpeg developers`);
    for (const old of ["5.1.9-0+deb12u1", "6.1.1-3ubuntu5", "n4.4.2"]) expect(flag(old), old).toBe("-filter_complex_script");
    for (const recent of ["7.0", "7.1.3-0+deb13u1", "9.0.2", "N-118000-g0123456"]) expect(flag(recent), recent).toBe("-/filter_complex");
  });
});

describe.skipIf(!ffmpeg)("HTTP (opt-in)", () => {
  let on: RunningServer;
  let off: RunningServer;
  beforeAll(async () => {
    on = await startServer({ port: 0, serveWeb: false, root, liveTrial: true });
    off = await startServer({ port: 0, serveWeb: false, root });
  });
  afterAll(async () => {
    await on.close();
    await off.close();
  });

  it("off by default: nothing is mounted", async () => {
    expect((await fetch(`${off.url}/api/live?dir=trial/v1`)).status).toBe(404);
  });

  it("opens a round, serves its playlist and a segment; refuses folders outside the root", async () => {
    const res = await fetch(`${on.url}/api/live?dir=trial/v1`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { fp: string; playlist: string; duration: number };
    expect(body.duration).toBe(12);
    const pl = body.playlist.replace("VIEWER", "c".repeat(16));
    const list = await fetch(`${on.url}${pl}`);
    expect(list.headers.get("content-type")).toMatch(/mpegurl/);
    expect(await list.text()).toMatch(/0\.ts/);
    const seg = await fetch(`${on.url}${pl.replace("index.m3u8", "1.ts")}`);
    expect(seg.status).toBe(200);
    expect(seg.headers.get("content-type")).toBe("video/mp2t");
    expect((await seg.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    for (const d of ["../", "..", "/etc", "trial/../.."]) expect((await fetch(`${on.url}/api/live?dir=${encodeURIComponent(d)}`)).status, d).toBeGreaterThanOrEqual(400);
    expect((await fetch(`${on.url}/media/live/${"f".repeat(24)}/${"c".repeat(16)}/0.ts`)).status).toBe(404);
  }, 60_000);

  it("12 parallel segment requests: each answers 200 or 503 (try again)", async () => {
    const body = (await (await fetch(`${on.url}/api/live?dir=trial/v1`)).json()) as { playlist: string };
    const base = `${on.url}${body.playlist.replace("VIEWER", "e".repeat(16)).replace("index.m3u8", "")}`;
    const codes = await Promise.all(Array.from({ length: 12 }, (_, n) => fetch(`${base}${n}.ts`).then((r) => r.status)));
    expect(codes.every((c) => c === 200 || c === 503)).toBe(true);
    expect(codes).toContain(200);
  }, 60_000);

  it("a bad manifest answers 422 with its problems", async () => {
    await fs.mkdir(path.join(root, "bad"), { recursive: true });
    await fs.writeFile(path.join(root, "bad", "manifest.json"), JSON.stringify(manifest({ sources: { a: { path: "/etc/hosts" } } })));
    const res = await fetch(`${on.url}/api/live?dir=bad`);
    expect(res.status).toBe(422);
    expect(((await res.json()) as { problems: string[] }).problems.join(" ")).toMatch(/absolute/);
  });
});

describe("what changed between rounds (BL-168)", () => {
  it("previous round: the highest lower version of the same series, here, in anteriores/ or above it", async () => {
    const mk = async (rel: string) => {
      await fs.mkdir(path.join(root, rel), { recursive: true });
      await fs.writeFile(path.join(root, rel, "manifest.json"), "{}");
    };
    const piece = "p/entregas/yt";
    await mk(`${piece}/anteriores/demo_x_yt_v01.round`);
    await mk(`${piece}/anteriores/demo_x_yt_v02.round`);
    await mk(`${piece}/anteriores/demo_x_reel_v02.round`); // another series
    await mk(`${piece}/demo_x_yt_v04.round`);
    await fs.mkdir(path.join(root, piece, "demo_x_yt_v03.round"), { recursive: true }); // no manifest: not a round
    expect(await previousRoundDir(root, `${piece}/demo_x_yt_v04.round`)).toBe(`${piece}/anteriores/demo_x_yt_v02.round`);
    expect(await previousRoundDir(root, `${piece}/anteriores/demo_x_yt_v02.round`)).toBe(`${piece}/anteriores/demo_x_yt_v01.round`);
    expect(await previousRoundDir(root, `${piece}/anteriores/demo_x_yt_v01.round`)).toBeNull();
    await mk("trial2/v01");
    await mk("trial2/v02");
    expect(await previousRoundDir(root, "trial2/v02")).toBe("trial2/v01");
    // a candidate that is a symlink out of the root is never followed
    await fs.mkdir(path.join(tmp, "elsewhere", "v01"), { recursive: true });
    await fs.writeFile(path.join(tmp, "elsewhere", "v01", "manifest.json"), "{}");
    await mk("trial3/v02");
    await fs.symlink(path.join(tmp, "elsewhere", "v01"), path.join(root, "trial3", "v01"));
    expect(await previousRoundDir(root, "trial3/v02")).toBeNull();
  });

  it.skipIf(!ffmpeg)("a round's shape: video layers are pieces of their source in their box; clips and images are graphics", async () => {
    const shape = shapeOfRound(await parseManifest(manifest(), round));
    expect(shape.duration).toBe(12);
    expect(shape.pieces.map((p) => [p.name, p.start, p.end, p.srcStart, p.srcEnd])).toEqual([["a", 0, 6, 1, 7], ["a", 6, 12, 9, 15], ["b", 6, 12, 0, 6]]);
    expect(new Set(shape.pieces.map((p) => p.key)).size).toBe(3);
    expect(shape.graphics.map((g) => [g.id, g.type, g.start, g.end])).toEqual([["pill", "image", 1, 9], ["card", "clip", 2, 4]]);
  });

  it.skipIf(!ffmpeg)("GET /api/live/changes compares with the previous round folder (media hardlinked)", async () => {
    const v2 = path.join(root, "trial", "v2");
    for (const f of ["cams/a.mp4", "cams/b.mp4", "g/pill.png", "g/card.mov", "mix.m4a"]) {
      await fs.mkdir(path.dirname(path.join(v2, f)), { recursive: true });
      await fs.link(path.join(round, f), path.join(v2, f)).catch(() => fs.copyFile(path.join(round, f), path.join(v2, f)));
    }
    const m = manifest();
    const layers = m.layers as Record<string, unknown>[];
    layers[1].srcStart = 10; // the second cut starts one second later
    layers[3].start = 3; // the pill comes in later
    await fs.writeFile(path.join(v2, "manifest.json"), JSON.stringify(m));
    const s = await startServer({ port: 0, serveWeb: false, root, liveTrial: true });
    try {
      const first = await (await fetch(`${s.url}/api/live/changes?dir=trial/v1`)).json();
      expect(first).toEqual({ previous: null, reason: "no_previous", spans: [] });
      const res = await fetch(`${s.url}/api/live/changes?dir=trial/v2`);
      expect(res.status).toBe(200);
      const r = (await res.json()) as { previous: string; spans: { start: number; end: number; kinds: string[] }[] };
      expect(r.previous).toBe("trial/v1");
      expect(r.spans.some((x) => x.kinds.includes("cut") && x.start <= 6 && x.end >= 6)).toBe(true);
      expect(r.spans.some((x) => x.kinds.includes("graphic") && x.start <= 3 && x.end >= 3)).toBe(true);
      expect(r.spans.some((x) => x.start < 2.5)).toBe(false);
      expect((await fetch(`${s.url}/api/live/changes?dir=${encodeURIComponent("../")}`)).status).toBeGreaterThanOrEqual(400);
    } finally {
      await s.close();
    }
  }, 30_000);
});

describe.skipIf(!ffmpeg)("episode caps (BL-169 C2)", () => {
  it("a 48-min episode: 3000 layers with 900 subtitle images validates, and fast once its files are known", async () => {
    const ep = path.join(root, "ep", "demo_x_yt_v05.round");
    await fs.mkdir(path.join(ep, "subs"), { recursive: true });
    await fs.mkdir(path.join(ep, "cams"), { recursive: true });
    for (const f of ["a", "b"]) await fs.link(path.join(round, "cams", `${f}.mp4`), path.join(ep, "cams", `${f}.mp4`));
    const png = await fs.readFile(path.join(round, "g/pill.png"));
    await Promise.all(Array.from({ length: 900 }, (_, i) => fs.writeFile(path.join(ep, "subs", `s${i}.png`), png)));
    const layers: Record<string, unknown>[] = [];
    for (let i = 0; i < 2100; i++) layers.push({ kind: "video", source: i % 2 ? "a" : "b", start: i * 1.37, end: (i + 1) * 1.37, srcStart: 12 + (i % 7), box: [0, 0, 320, 180] });
    for (let i = 0; i < 900; i++) layers.push({ kind: "image", id: `sub-${i}`, label: `line ${i}`, path: `subs/s${i}.png`, start: i * 3.2, end: i * 3.2 + 2, box: [10, 140, 40, 40], z: 9 });
    const m = { version: 1, duration: 2880, fps: 30, size: [320, 180], sources: { a: { path: "cams/a.mp4" }, b: { path: "cams/b.mp4", at: 12 } }, layers };
    expect(JSON.stringify(m).length).toBeGreaterThan(1 << 18);
    const first = await parseManifest(m, ep);
    expect(first.layers).toHaveLength(3000);
    expect(first.warnings).toEqual([]); // `label` and `sources.<id>.at` are known keys
    const t = performance.now();
    await parseManifest(m, ep);
    const ms = performance.now() - t;
    console.log(`  parse of 3000 layers, files known: ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(1000);
  }, 60_000);

  it("caps: 5000 layers, 3 h, 4000 distinct files; a source's `at` moves its clock", async () => {
    expect(LIVE_LIMITS.layers).toBe(5000);
    expect(LIVE_LIMITS.duration).toBe(10_800);
    expect(LIVE_LIMITS.manifestBytes).toBe(4 << 20);
    expect(LIVE_LIMITS.files).toBe(4000);
    await expect(parseManifest(manifest({ duration: 10_801 }), round)).rejects.toBeInstanceOf(ManifestError);
    // srcStart is in the recording's clock: a proxy that starts at its second 0.5 is read from srcStart − 0.5
    const r = await parseManifest(manifest({ sources: { a: { path: "cams/a.mp4", at: 0.5 }, b: { path: "cams/b.mp4" } } }), round);
    expect(r.layers[0].srcStart).toBe(1);
    expect(r.layers[0].at).toBe(0.5);
    const args = buildArgs(r, 0, 1, "/tmp/x", { encoder: "libx264" });
    expect(args[args.indexOf("-ss") + 1]).toBe("0.000"); // second 0.5 of the file, opened half a second early
    expect(args[args.indexOf("-filter_complex") + 1]).toContain("setpts=PTS-(0.501)/TB");
    // a stretch before the proxy starts is refused
    await expect(parseManifest(manifest({ sources: { a: { path: "cams/a.mp4", at: 2 }, b: { path: "cams/b.mp4" } } }), round)).rejects.toBeInstanceOf(ManifestError);
    await expect(parseManifest(manifest({ sources: { a: { path: "cams/a.mp4", at: -1 }, b: { path: "cams/b.mp4" } } }), round)).rejects.toBeInstanceOf(ManifestError);
    await expect(parseManifest(manifest({ layers: [{ kind: "image", id: "x", label: 5, path: "g/pill.png", start: 0, end: 1 }] }), round)).rejects.toBeInstanceOf(ManifestError);
  });

  it("segment numbers up to 5 digits reach the route; 6 do not", () => {
    const fp = "a".repeat(24);
    const v = "b".repeat(16);
    expect(mayCall("owner", "GET", `/media/live/${fp}/${v}/10799.ts`)).toBe(true);
    expect(mayCall("owner", "GET", `/media/live/${fp}/${v}/100000.ts`)).toBe(false);
  });
});

describe.skipIf(!ffmpeg)("a round's derived timeline (BL-169 C1)", () => {
  it("cuts from the video layers (source clock), graphics from clips and images by id; diffs like the round itself", async () => {
    const m = manifest();
    (m.layers as Record<string, unknown>[])[3].label = "Pill";
    const r = await parseManifest(m, round);
    const tl = timelineOfRound(r);
    expect(tl.duration).toBe(12);
    const cuts = tl.tracks.find((t) => t.id === "cuts")!.items;
    expect(cuts.map((i) => [i.start, i.end, i.source])).toEqual([[0, 6, { name: "a", start: 1, end: 7 }], [6, 12, { name: "a", start: 9, end: 15 }], [6, 12, { name: "b", start: 0, end: 6 }]]);
    const g = tl.tracks.find((t) => t.id === "graphics")!.items;
    expect(g.map((i) => [i.id, i.type, i.start, i.end, i.label])).toEqual([["pill", "image", 1, 9, "Pill"], ["card", "clip", 2, 4, undefined]]);
  });
});

describe.skipIf(!ffmpeg)("animated boxes: the manifest contract (BL-169 C2)", () => {
  const cams = (layer: Record<string, unknown>) => manifest({ layers: [{ kind: "video", source: "a", start: 0, end: 12, srcStart: 1, box: [0, 0, 160, 180], ...layer }] });
  const move = [{ t: 0, box: [0, 0, 160, 180] }, { t: 2, box: [0, 0, 160, 180] }, { t: 2.54, box: [160, 0, 160, 180], ease: [0.65, 0, 0.35, 1], opacity: 0.5 }];

  it("accepts keys (t from the layer start), fit with focus, radius, opacity and a cubic-bezier ease", async () => {
    const r = await parseManifest(cams({ keys: move, fit: "cover", focus: [0.5, 0.3], radius: 24 }), round);
    const l = r.layers[0];
    expect(l.keys).toEqual([{ t: 0, box: [0, 0, 160, 180], ease: "inOut", opacity: 1 }, { t: 2, box: [0, 0, 160, 180], ease: "inOut", opacity: 1 }, { t: 2.54, box: [160, 0, 160, 180], ease: [0.65, 0, 0.35, 1], opacity: 0.5 }]);
    expect([l.fit, l.focus, l.radius]).toEqual(["cover", [0.5, 0.3], 24]);
    const fp = r.fp;
    const moved = structuredClone(move);
    moved[2].t = 3;
    expect((await parseManifest(cams({ keys: moved, fit: "cover", focus: [0.5, 0.3], radius: 24 }), round)).fp).not.toBe(fp);
  });

  it("refuses: first key not at 0, keys out of order or past the layer, non-integer boxes, a transition under 0.2 s, fit with crop, a bad ease", async () => {
    const bad: Record<string, unknown>[] = [
      { keys: [{ t: 0.1, box: [0, 0, 160, 180] }] },
      { keys: [{ t: 0, box: [0, 0, 160, 180] }, { t: 3, box: [1, 0, 160, 180] }, { t: 2, box: [2, 0, 160, 180] }] },
      { keys: [{ t: 0, box: [0, 0, 160, 180] }, { t: 13, box: [1, 0, 160, 180] }] },
      { keys: [{ t: 0, box: [0, 0, 160.5, 180] }] },
      { keys: [{ t: 0, box: [0, 0, 160, 180] }, { t: 0.1, box: [100, 0, 160, 180] }] },
      { fit: "cover", crop: [0, 0, 100, 90] },
      { keys: [{ t: 0, box: [0, 0, 160, 180] }, { t: 1, box: [9, 0, 160, 180], ease: [1.5, 0, 0.3, 1] }] },
      { keys: [{ t: 0, box: [0, 0, 160, 180] }, { t: 1, box: [9, 0, 160, 180], ease: "bounce" }] },
      { keys: [{ t: 0, box: [0, 0, 160, 180], opacity: 2 }] },
      { keys: Array.from({ length: 9 }, (_, i) => ({ t: i, box: [i, 0, 160, 180] })) },
      { radius: -1 },
      { focus: [2, 0], fit: "cover" },
    ];
    for (const b of bad) await expect(parseManifest(cams(b), round), JSON.stringify(b)).rejects.toBeInstanceOf(ManifestError);
  });

  it(`at most ${LIVE_LIMITS.animated} layers moving at the same moment`, async () => {
    const n = LIVE_LIMITS.animated + 1;
    const layers = Array.from({ length: n }, (_, i) => ({ kind: "image", id: `g${i}`, path: "g/pill.png", start: 0, end: 6, box: [0, 0, 40, 40], keys: [{ t: 0, box: [0, 0, 40, 40] }, { t: 1, box: [40, 0, 40, 40] }] }));
    await expect(parseManifest(manifest({ layers }), round)).rejects.toBeInstanceOf(ManifestError);
    await expect(parseManifest(manifest({ layers: layers.slice(1) }), round)).resolves.toBeTruthy();
  });

  it("what changed: a transition carried by a cut is no change; a transition moved within its material is a layout change only there", async () => {
    const at = (t: number) => cams({ keys: [{ t: 0, box: [0, 0, 160, 180] }, { t, box: [0, 0, 160, 180] }, { t: t + 0.54, box: [160, 0, 160, 180] }] });
    const a = shapeOfRound(await parseManifest(at(4), round));
    const b = shapeOfRound(await parseManifest(at(6), round));
    const { diffRounds } = await import("../core/changes.js");
    expect(diffRounds(a, a).spans).toEqual([]);
    const spans = diffRounds(a, b).spans;
    expect(spans.length).toBeGreaterThan(0);
    expect(spans.every((s) => s.kinds.every((k) => k === "layout"))).toBe(true);
    expect(spans[0].start).toBeGreaterThanOrEqual(3.4);
    expect(spans[spans.length - 1].end).toBeLessThanOrEqual(12);
  });
});

describe("large manifests stay cheap (security re-check)", () => {
  const fakeClips = async (n: number) => {
    const d = path.join(round, "fake");
    await fs.mkdir(d, { recursive: true });
    for (let i = 0; i < n; i++) await fs.writeFile(path.join(d, `c${i}.mov`), "not a movie");
    return Array.from({ length: n }, (_, i) => ({ kind: "clip", id: `c${i}`, path: `fake/c${i}.mov`, start: 0, end: 6, z: 2 }));
  };

  it("structural limits are checked before any file is probed", async () => {
    const clips = await fakeClips(LIVE_LIMITS.onScreen + 2);
    const before = liveStats.probes;
    const err = await parseManifest(manifest({ layers: clips }), round).catch((e) => e as ManifestError);
    expect(err).toBeInstanceOf(ManifestError);
    expect(err.problems.join("\n")).toMatch(/at most 16 layers on screen/);
    expect(liveStats.probes - before).toBe(0);
  });

  it("probing stops at the first problem", async () => {
    const clips = await fakeClips(5);
    const err = await parseManifest(manifest({ layers: clips }), round).catch((e) => e as ManifestError);
    expect(err).toBeInstanceOf(ManifestError);
    expect(err.problems.filter((p) => /can't read its size/.test(p))).toHaveLength(1);
  });

  it.skipIf(!ffmpeg)("a manifest whose file did not change is not read or validated again", async () => {
    const s = await startServer({ port: 0, serveWeb: false, root, liveTrial: true });
    try {
      const n0 = liveStats.parses;
      expect((await fetch(`${s.url}/api/live?dir=trial/v1`)).status).toBe(200);
      const n1 = liveStats.parses;
      expect(n1 - n0).toBe(1);
      expect((await fetch(`${s.url}/api/live?dir=trial/v1`)).status).toBe(200);
      expect((await fetch(`${s.url}/api/live/changes?dir=trial/v1`)).status).toBe(200);
      expect(liveStats.parses).toBe(n1);
      const mf = path.join(round, "manifest.json");
      await fs.writeFile(mf, JSON.stringify(manifest({ duration: 11 })));
      expect((await (await fetch(`${s.url}/api/live?dir=trial/v1`)).json()).duration).toBe(11);
      expect(liveStats.parses).toBe(n1 + 1);
      await fs.writeFile(mf, JSON.stringify(manifest()));
    } finally {
      await s.close();
    }
  }, 30_000);
});

describe.skipIf(!ffmpeg)("a round folder as a version of the normal review page (BL-169 C1)", () => {
  it("the owner opens it: frozen timeline, HLS playlist, MP4 segments for MSE; a reviewer gets nothing", async () => {
    const http = await import("node:http");
    const { ownerCookieName, shareCookieName } = await import("./share.js");
    const s = await startServer({ port: 0, serveWeb: false, root, liveTrial: true, share: "tailscale", shareNetwork: { links: [{ host: "review-mac.example.ts.net", kind: "tailscale" }], accepted: ["review-mac.example.ts.net"], listen: [] } });
    const call = (method: string, p: string, cookie: string) => new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
      const req = http.request({ method, host: "127.0.0.1", port: s.port, path: p, headers: { Host: `review-mac.example.ts.net:${s.port}`, Cookie: cookie, "Content-Type": "application/json", Origin: `http://review-mac.example.ts.net:${s.port}` } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c)).on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end(method === "POST" ? "{}" : undefined);
    });
    const owner = `${ownerCookieName(s.share!)}=${s.share!.ownerKey}`;
    const reviewer = `${shareCookieName(s.share!)}=${s.share!.key}`;
    await fs.cp(round, path.join(root, "trial", "demo_x_yt_v01.round"), { recursive: true });
    const dir = "trial/demo_x_yt_v01.round";
    try {
      expect((await call("POST", `/api/live/review?dir=${dir}`, reviewer)).status).toBe(403);
      const opened = await call("POST", `/api/live/review?dir=${dir}`, owner);
      expect(opened.status).toBe(200);
      const { rid } = JSON.parse(String(opened.body)) as { rid: string };
      expect(rid).toBe("demo_x_yt_v01");
      // the same folder twice is the same version
      expect(JSON.parse(String((await call("POST", `/api/live/review?dir=${dir}`, owner)).body)).rid).toBe(rid);

      const b = JSON.parse(String((await call("GET", `/api/reviews/${rid}`, owner)).body));
      expect(b.live).toMatchObject({ segment: LIVE_LIMITS.segment });
      expect(b.live.playlist).toMatch(/^\/media\/live\/[a-f0-9]{24}\/VIEWER\/index\.m3u8$/);
      expect(b.review.video.duration).toBe(12);
      expect(b.timeline.tracks.find((t: { id: string }) => t.id === "cuts").items).toHaveLength(3);
      expect(b.timeline.tracks.find((t: { id: string }) => t.id === "graphics").items.map((g: { id: string }) => g.id)).toEqual(["pill", "card"]);
      expect((await call("GET", `/media/${rid}/video`, owner)).status).toBe(404);

      const seg = b.live.playlist.replace("VIEWER", "0123456789abcdef").replace("index.m3u8", "1.mp4");
      const mp4 = await call("GET", seg, owner);
      expect(mp4.status, String(mp4.body)).toBe(200);
      expect(mp4.body.subarray(4, 8).toString("latin1")).toBe("ftyp");
      expect(mp4.body.includes(Buffer.from("moof"))).toBe(true);

      const rb = await call("GET", `/api/reviews/${rid}`, reviewer);
      if (rb.status === 200) expect(JSON.parse(String(rb.body)).live).toBeUndefined();
      expect(String(rb.body)).not.toMatch(/\/media\/live/);
      expect((await call("GET", seg, reviewer)).status).toBe(403);
    } finally {
      await s.close();
    }
  }, 60_000);
});

describe.skipIf(!ffmpeg)("a round never takes over another video's review (BL-169 review finding 1)", () => {
  const post = (s: RunningServer, dir: string) => fetch(`${s.url}/api/live/review?dir=${encodeURIComponent(dir)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  it("refuses a folder that is not named _vNN.round, and one whose review folder belongs to a video", async () => {
    const { openReview } = await import("../core/index.js");
    const piece = path.join(root, "proj");
    await fs.mkdir(piece, { recursive: true });
    await fs.cp(round, path.join(piece, "piece_v02.round"), { recursive: true });
    await fs.cp(round, path.join(piece, "notround"), { recursive: true });
    const mp4 = path.join(piece, "piece_v02.mp4");
    await fs.copyFile(path.join(round, "cams/a.mp4"), mp4);
    const review = await openReview(mp4, { videoInfo: { duration: 30, fps: 10, width: 320, height: 180 } });
    const before = await fs.readFile(path.join(review.dir, "review.json"), "utf8");
    const s = await startServer({ port: 0, serveWeb: false, root, liveTrial: true });
    try {
      const clash = await post(s, "proj/piece_v02.round");
      expect(clash.status).toBe(409);
      expect(((await clash.json()) as { error: string }).error).toMatch(/next version number/);
      expect(await fs.readFile(path.join(review.dir, "review.json"), "utf8")).toBe(before); // frozen timeline untouched
      expect((await post(s, "proj/notround")).status).toBe(400);
      expect((await post(s, "proj/notround/")).status).toBe(400);
    } finally {
      await s.close();
    }
  }, 30_000);
});

describe.skipIf(!ffmpeg)("drawing animated boxes, one decoder per source (BL-169 C2)", () => {
  const ff = (...a: string[]) => execFileSync(ffmpeg!, ["-v", "error", "-y", ...a]);
  /** Compose a round's first segments with the real command; returns a function reading one RGB pixel at time t. */
  const compose = async (r: LiveRound, last: number) => {
    const out = await fs.mkdtemp(path.join(tmp, "draw-"));
    const args = buildArgs(r, 0, last, out, { encoder: "libx264" });
    execFileSync(ffmpeg!, args, { stdio: ["ignore", "ignore", "pipe"] });
    const list = Array.from({ length: last }, (_, i) => `file '${path.join(out, `${i}.ts`)}'`).join("\n");
    await fs.writeFile(path.join(out, "list.txt"), list);
    ff("-f", "concat", "-safe", "0", "-i", path.join(out, "list.txt"), "-c", "copy", path.join(out, "all.ts"));
    return {
      // by frame number (the round's fps), so container seeking never blurs the moment
      pixel: (t: number, x: number, y: number) => [...ff("-i", path.join(out, "all.ts"), "-vf", `select='eq(n,${Math.round(t * r.fps)})',crop=2:2:${x}:${y}`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1")].slice(0, 3),
      frame: (t: number) => ff("-i", path.join(out, "all.ts"), "-vf", `select='eq(n,${Math.round(t * r.fps)})',scale=80:45`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"),
    };
  };
  const diff = (a: Buffer, b: Buffer) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;

  it("consecutive jump cuts of one source read it once (split and trim in the graph), at the right source time", async () => {
    const cuts = [[0, 3, 1], [3, 6, 4.5], [6, 9, 8], [9, 12, 11.2]].map(([start, end, srcStart]) => ({ kind: "video", source: "a", start, end, srcStart, box: [0, 0, 320, 180] }));
    const r = await parseManifest(manifest({ audio: undefined, layers: cuts }), round);
    const args = buildArgs(r, 0, 12, "/tmp/x", { encoder: "libx264" });
    expect(args.filter((a) => a.endsWith("cams/a.mp4"))).toHaveLength(1);
    expect(args[args.indexOf("-filter_complex") + 1]).toMatch(/split=4/);
    expect(inputCount(r, 0, 12)).toBe(1);
    // a cut that goes back in the source opens its own reading
    const back = await parseManifest(manifest({ audio: undefined, layers: [cuts[0], { ...cuts[1], srcStart: 0.5 }] }), round);
    expect(inputCount(back, 0, 6)).toBe(2);
    // the picture at 7.5 s is the source at 8 + 1.5
    const { frame } = await compose(r, 9);
    const src = ff("-ss", "9.5", "-i", path.join(round, "cams/a.mp4"), "-frames:v", "1", "-vf", "scale=80:45", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1");
    const wrong = ff("-ss", "8.5", "-i", path.join(round, "cams/a.mp4"), "-frames:v", "1", "-vf", "scale=80:45", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1");
    const got = frame(7.5);
    expect(diff(got, src)).toBeLessThan(diff(got, wrong));
    expect(diff(got, src)).toBeLessThan(6);
  }, 60_000);

  it("a box that moves, with round corners and opacity: before, after, and the corners", async () => {
    ff("-f", "lavfi", "-i", "color=c=red:s=320x180:r=10:d=20", "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(round, "cams/red.mp4"));
    const layer = {
      kind: "video", source: "r", start: 0, end: 6, srcStart: 0, fit: "cover", radius: 20,
      keys: [{ t: 0, box: [0, 40, 100, 100] }, { t: 2, box: [0, 40, 100, 100] }, { t: 3, box: [200, 40, 100, 100], opacity: 0.5 }],
    };
    const r = await parseManifest(manifest({ audio: undefined, sources: { r: { path: "cams/red.mp4" } }, layers: [layer] }), round);
    const graph = buildArgs(r, 0, 6, "/tmp/x", { encoder: "libx264" })[buildArgs(r, 0, 6, "/tmp/x", { encoder: "libx264" }).indexOf("-filter_complex") + 1];
    expect(graph).toMatch(/eval=frame/);
    expect(graph).toMatch(/^[\w[\]=:;,.()'*+/@|-]+$/);
    const { pixel } = await compose(r, 6);
    const red = (p: number[]) => p[0] > 150 && p[1] < 90;
    const black = (p: number[]) => p[0] < 40 && p[1] < 40 && p[2] < 40;
    expect(red(pixel(1, 50, 90))).toBe(true); // still, at the first box
    expect(black(pixel(1, 250, 90))).toBe(true);
    expect(black(pixel(1, 1, 41))).toBe(true); // a round corner: outside the arc
    expect(red(pixel(1, 50, 41))).toBe(true); // the top edge, away from the corner
    expect(black(pixel(4, 50, 90))).toBe(true); // after the move: gone from the first box
    const half = pixel(4, 250, 90); // at the second box, at half opacity
    expect(half[0]).toBeGreaterThan(80);
    expect(half[0]).toBeLessThan(180);
    const mid = pixel(2.5, 150, 90); // halfway (inOut): the box covers the middle
    expect(mid[0]).toBeGreaterThan(80);
  }, 60_000);

  it("a graphic that fades out: its own alpha times the opacity, per frame", async () => {
    const pill = { kind: "image", id: "pill", path: "g/pill.png", start: 0, end: 3, box: [100, 60, 40, 40], keys: [{ t: 0, box: [100, 60, 40, 40] }, { t: 1, box: [100, 60, 40, 40] }, { t: 2, box: [100, 60, 40, 40], opacity: 0 }] };
    const r = await parseManifest(manifest({ audio: undefined, layers: [pill] }), round);
    expect(buildArgs(r, 0, 3, "/tmp/x", { encoder: "libx264" }).join(" ")).not.toMatch(/alpha\(X,Y\)/); // never per pixel
    const { pixel } = await compose(r, 3);
    const yellow = (p: number[]) => p[0] > 180 && p[1] > 180 && p[2] < 90;
    expect(yellow(pixel(0.5, 120, 80))).toBe(true);
    const mid = pixel(1.5, 120, 80);
    expect(mid[0]).toBeGreaterThan(40);
    expect(mid[0]).toBeLessThan(200);
    expect(pixel(2.5, 120, 80)[0]).toBeLessThan(40);
  }, 60_000);

  it("a graphic that moves and fades at once (image and clip) composes: the alpha is applied at its own size", async () => {
    const pill = { kind: "image", id: "pill", path: "g/pill.png", start: 0, end: 3, box: [20, 60, 40, 40], keys: [{ t: 0, box: [20, 60, 40, 40] }, { t: 1, box: [20, 60, 40, 40] }, { t: 2.5, box: [220, 40, 80, 80], opacity: 0.4 }] };
    const card = { kind: "clip", id: "card", path: "g/card.mov", start: 0, end: 2, z: 6, keys: [{ t: 0, box: [10, 10, 100, 50] }, { t: 1.8, box: [150, 100, 160, 80], opacity: 0.2 }] };
    const r = await parseManifest(manifest({ audio: undefined, layers: [pill, card] }), round);
    const { pixel } = await compose(r, 3); // ffmpeg exits non-zero (EINVAL) when blend sees a size that changes per frame
    const yellow = (p: number[]) => p[0] > 150 && p[1] > 150 && p[2] < 120;
    expect(yellow(pixel(0.5, 30, 70))).toBe(true); // still, opaque
    expect(yellow(pixel(2.9, 260, 80))).toBe(false); // arrived, mostly faded: not full yellow
    expect(pixel(2.9, 260, 80)[0]).toBeGreaterThan(30); // but still visible
  }, 60_000);

  describe("memory of a run with animated layers (BL-169 review finding 2)", () => {
    const keyed = (id: string, i: number) => {
      const lay = (n: number) => [[0, 0, 160, 90], [160, 0, 160, 90], [0, 90, 160, 90], [160, 90, 160, 90]].map((b) => (n % 2 ? b : [b[0], b[1] + 0, b[2], b[3]]))[i];
      const alt = (n: number) => (n % 2 ? [0, 0, 320, 180] : lay(0));
      return { kind: "video", source: id, start: 0, end: 12, srcStart: 1 + i, z: i, keys: [0, 2, 2.6, 5, 5.6, 8, 8.6, 12].map((t, n) => ({ t, box: alt(Math.floor((n + 1) / 2)) })) };
    };
    it("a layer with many keys is one input, one overlay and never a split decoder; a moving layer is not shared", async () => {
      const r = await parseManifest(manifest({ audio: undefined, layers: [keyed("a", 0)] }), round);
      const args = buildArgs(r, 0, 12, "/tmp/x", { encoder: "libx264" });
      const graph = args[args.indexOf("-filter_complex") + 1];
      expect(args.filter((a) => a.endsWith("cams/a.mp4"))).toHaveLength(1);
      expect(graph.match(/\bsplit=|[\];,]trim=(?!end_frame)/g)).toBeNull(); /* video split or trim (the silence has an atrim) */
      expect(graph.match(/overlay=/g)).toHaveLength(1);
      // two moving layers of one source: each its own input (a moving decoder is never split between layers)
      const two = await parseManifest(manifest({ audio: undefined, layers: [keyed("a", 0), { ...keyed("a", 1), srcStart: 13 }] }), round);
      expect(inputCount(two, 0, 12)).toBe(2);
      expect(args.join(" ")).toMatch(/-threads 1 /); // a threaded decoder holds a dozen frames per input
    });

    it("the window shrinks where animated inputs weigh too much (1080p inputs count by their pixels)", async () => {
      const dir = await fs.mkdtemp(path.join(tmp, "cost-"));
      await fs.mkdir(path.join(dir, "cams"));
      execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=1920x1080:r=10:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(dir, "cams/big.mp4")]);
      const many = Array.from({ length: 48 }, (_, i) => ({
        kind: "video", source: "big", start: i * 0.25, end: i * 0.25 + 0.25, srcStart: 0.1 * (i % 4), z: i % 4,
        keys: [{ t: 0, box: [0, 0, 160, 90] }, { t: 0.25, box: [160, 0, 160, 90] }],
      }));
      const r = await parseManifest({ version: 1, duration: 12, fps: 10, size: [320, 180], sources: { big: { path: "cams/big.mp4" } }, layers: many }, dir);
      expect(runCost(r, 0, 1)).toBeLessThanOrEqual(LIVE_LIMITS.runCost);
      expect(runCost(r, 0, 12)).toBeGreaterThan(LIVE_LIMITS.runCost);
    });

    it.skipIf(os.platform() !== "darwin")("4 moving 1080p layers with 8 keys each: peak RSS of the ffmpeg run stays well below the split-decoder one", async () => {
      const dir = await fs.mkdtemp(path.join(tmp, "mem-"));
      await fs.mkdir(path.join(dir, "cams"));
      execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30:d=16", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-g", "30", "-pix_fmt", "yuv420p", path.join(dir, "cams/a.mp4")]);
      const ids = ["a", "b", "c", "d"];
      for (const id of ids.slice(1)) await fs.link(path.join(dir, "cams/a.mp4"), path.join(dir, `cams/${id}.mp4`));
      const boxes = [[0, 0, 960, 540], [960, 0, 960, 540], [0, 540, 960, 540], [960, 540, 960, 540]];
      const layers = ids.map((id, i) => ({ kind: "video", source: id, start: 0, end: 12, srcStart: 1, z: i, keys: [0, 2, 2.6, 5, 5.6, 8, 8.6, 12].map((t, n) => ({ t, box: Math.floor((n + 1) / 2) % 2 ? boxes[(i + 1) % 4] : boxes[i] })) }));
      const m = { version: 1, duration: 14, fps: 30, size: [1920, 1080], sources: Object.fromEntries(ids.map((id) => [id, { path: `cams/${id}.mp4` }])), layers };
      const r = await parseManifest(m, dir);
      const out = await fs.mkdtemp(path.join(tmp, "mem-out-"));
      const args = buildArgs(r, 0, 12, out, { encoder: "libx264" });
      const gi = args.indexOf("-filter_complex");
      await fs.writeFile(path.join(out, "graph.txt"), args[gi + 1]);
      args.splice(gi, 2, "-/filter_complex", path.join(out, "graph.txt"));
      const err = await new Promise<string>((resolve, reject) => {
        const p = execFile("/usr/bin/time", ["-l", ffmpeg!, ...args], { maxBuffer: 1 << 24 }, (e, _o, se) => (e ? reject(new Error(String(se).slice(-400))) : resolve(String(se))));
        p.on("error", reject);
      });
      const rss = Number(/(\d+)\s+maximum resident set size/.exec(err)?.[1]) / 1048576;
      console.log(`  4 moving 1080p layers, 8 keys, 12 s window (libx264): peak RSS ${rss.toFixed(0)} MB`);
      expect(rss).toBeLessThan(900); // one split decoder per layer: ~2200 MB
    }, 120_000);
  });

  it("a viewer who seeks goes first: other viewers' read-ahead pauses", () => {
    const sessions = [
      { viewer: "a", lastN: 10, run: { next: 18 } }, // composing ahead of what it watches
      { viewer: "b", lastN: 30, run: { next: 31 } }, // composing what it waits for
      { viewer: "c", lastN: 5 }, // idle
    ];
    expect(readAheadToPause(sessions, "b")).toEqual(["a"]);
    expect(readAheadToPause(sessions, "a")).toEqual([]);
  });
});

describe.skipIf(!ffmpeg)("N1: a video and a round never share a review folder", () => {
  let srv: RunningServer;
  beforeAll(async () => {
    srv = await startServer({ port: 0, serveWeb: false, root, liveTrial: true });
  });
  afterAll(() => srv.close());

  /** `<root>/n1/<stem>.round` and, on demand, `<stem>.mp4` next to it */
  const pair = async (stem: string) => {
    const dir = path.join(root, "n1", `${stem}.round`);
    await fs.cp(round, dir, { recursive: true, verbatimSymlinks: true });
    await fs.rm(path.join(dir, "cams", "link.mp4"), { force: true });
    const mp4 = path.join(root, "n1", `${stem}.mp4`);
    await fs.copyFile(path.join(round, "cams/a.mp4"), mp4);
    return { dir, mp4, review: path.join(root, "n1", "review", stem) };
  };
  const openRound = (stem: string) => fetch(`${srv.url}/api/live/review?dir=${encodeURIComponent(`n1/${stem}.round`)}`, { method: "POST" });
  const openVideo = (video: string) => fetch(`${srv.url}/api/reviews`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ video }) });
  const held = async (review: string) => JSON.parse(await fs.readFile(path.join(review, "review.json"), "utf8")) as { video: { file: string }; timeline: unknown };

  it("round first: the video with the same number is refused (409) and the round's review is untouched", async () => {
    const x = await pair("a_v01");
    expect((await openRound("a_v01")).status).toBe(200);
    const before = await held(x.review);
    const res = await openVideo(x.mp4);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/next version number/);
    expect(await held(x.review)).toEqual(before);
    expect((await openRound("a_v01")).status).toBe(200); // the round itself opens again
  });

  it("video first: the round is refused (409); the video registers again as before", async () => {
    const x = await pair("b_v01");
    expect((await openVideo(x.mp4)).status).toBeLessThan(300);
    const before = await held(x.review);
    const res = await openRound("b_v01");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/next version number/);
    expect(await held(x.review)).toEqual(before);
    expect((await openVideo(x.mp4)).status).toBeLessThan(300);
  });

  it("asked at the same time, exactly one wins, every time", async () => {
    for (let i = 1; i <= 8; i++) {
      const stem = `c${i}_v01`;
      const x = await pair(stem);
      // the manifest is validated beforehand, so the round's request arrives while the video is still being probed
      expect((await fetch(`${srv.url}/api/live?dir=${encodeURIComponent(`n1/${stem}.round`)}`)).status).toBe(200);
      const video = srv.registry.register(x.mp4).then(() => true, () => false);
      const results = [(await openRound(stem)).status === 200, await video];
      expect(results.filter(Boolean), `${stem}: [round, video] = ${results}`).toHaveLength(1);
    }
  }, 60_000);
});

/** A stand-in ffmpeg: a shell script; `$out` is the run folder. */
async function fakeFfmpeg(name: string, body: string): Promise<string> {
  const file = path.join(tmp, `${name}.sh`);
  await fs.writeFile(file, `#!/bin/sh\ncase "$2" in -encoders|-h|-version) exit 0;; esac\nfor a; do last=$a; done\nout=$(dirname "$last")\n${body}\n`, { mode: 0o755 });
  return file;
}

describe.skipIf(!ffmpeg || process.platform === "win32")("N2, N3: an ffmpeg that dies or never starts", () => {
  const viewer = "a1".repeat(8);
  const engineWith = async (dir: string, bin: string) => {
    const r = await parseManifest(manifest(), round);
    const engine = new LiveEngine({ cacheDir: path.join(tmp, dir), idleMs: 60_000, ffmpeg: bin });
    engine.register(r);
    return { r, engine };
  };

  it("N2: the segment cut short by a signal is neither served nor cached; the complete one is", async () => {
    // what ffmpeg does on an external SIGTERM: it closes the segment it was writing, lists it and exits 255
    const bin = await fakeFfmpeg("sigterm", 'printf whole > "$out/0.ts"; printf whole > "$out/1.ts"; echo 0.ts; printf half > "$out/1.ts"; echo 1.ts; exit 255');
    const { r, engine } = await engineWith("cache-sigterm", bin);
    try {
      const [zero, one] = await Promise.allSettled([engine.segment(r.fp, viewer, 0), engine.segment(r.fp, viewer, 1)]);
      expect(zero.status).toBe("fulfilled");
      expect(one.status).toBe("rejected");
      expect(await fs.readdir(path.join(tmp, "cache-sigterm", r.fp))).toEqual(["0.ts"]);
    } finally {
      await engine.close();
    }
  });

  it("N2: a segment is served as soon as the next one is being written; the last one when ffmpeg exits well", async () => {
    const bin = await fakeFfmpeg("slow", 'printf a > "$out/0.ts"; echo 0.ts; printf b > "$out/1.ts"; sleep 1; echo 1.ts; exit 0');
    const { r, engine } = await engineWith("cache-slow", bin);
    try {
      const t = Date.now();
      await engine.segment(r.fp, viewer, 0);
      expect(Date.now() - t).toBeLessThan(900); // not held until the next one is listed
      await expect(engine.segment(r.fp, viewer, 1)).resolves.toMatch(/1\.ts$/);
    } finally {
      await engine.close();
    }
  });

  it("N3: an ffmpeg that can't start rejects the request and frees the place; the server lives", async () => {
    const { r, engine } = await engineWith("cache-nospawn", path.join(tmp, "no-such-ffmpeg"));
    try {
      for (const v of ["1", "2", "3", "4"]) await expect(engine.segment(r.fp, v.repeat(16), 0)).rejects.toThrow(/could not start ffmpeg/);
      expect(engine.stats.sessions).toBe(0);
      expect(engine.stats.runs).toBe(0);
      expect(await fs.readdir(path.join(tmp, "cache-nospawn", "runs"))).toEqual([]);
    } finally {
      await engine.close();
    }
  });
});

describe.skipIf(!ffmpeg)("N4: what one ffmpeg run can't hold is refused when the manifest is validated", () => {
  const video = (over: Record<string, unknown> = {}) => ({ kind: "video", source: "a", start: 0, end: 4, srcStart: 0, box: [0, 0, 320, 180], ...over });
  const lavfi = (name: string, size: string) => execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=gray:s=${size}:r=10:d=1`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(round, "cams", name)]);
  const problemsOf = async (over: Record<string, unknown>) => parseManifest(manifest(over), round).then(() => [] as string[], (e: ManifestError) => e.problems);

  it("more inputs in one second than a run takes: refused, with the second", async () => {
    // one after another, never two at once, and all inside second 3
    const layers = Array.from({ length: LIVE_LIMITS.runInputs + 1 }, (_, i) => ({ kind: "image", id: `i${i}`, path: "g/pill.png", start: 3 + i * 0.02, end: 3.02 + i * 0.02, box: [0, 0, 20, 20] }));
    expect((await problemsOf({ fps: 60, layers })).join()).toMatch(/second 3\b.*41 inputs.*at most 40/);
    await expect(parseManifest(manifest({ fps: 60, layers: layers.slice(1) }), round)).resolves.toBeTruthy();
  });

  it("decoders heavier than a run holds: refused, with the second", async () => {
    lavfi("uhd.mp4", "3840x2160");
    const moving = [0, 1, 2, 3].map((i) => video({ source: "u", start: 5, end: 7, box: undefined, keys: [{ t: 0, box: [i * 80, 0, 80, 180] }, { t: 1, box: [i * 80, 0, 80, 90] }], z: i }));
    const sources = { a: { path: "cams/a.mp4" }, u: { path: "cams/uhd.mp4" } };
    expect((await problemsOf({ sources, layers: moving })).join()).toMatch(/second 5\b.*weigh.*at most 8/);
    await expect(parseManifest(manifest({ sources, layers: moving.slice(0, 2) }), round)).resolves.toBeTruthy();
  });

  it("a picture scaled far past its box (a strip with cover) is refused; the same strip stretched is not", async () => {
    lavfi("strip.mp4", "3072x16");
    const sources = { a: { path: "cams/a.mp4" }, s: { path: "cams/strip.mp4" } };
    expect((await problemsOf({ sources, layers: [video({ source: "s", fit: "cover" })] })).join()).toMatch(/layer 0: .*scaled to 34560×180/);
    await expect(parseManifest(manifest({ sources, layers: [video({ source: "s", fit: "contain" })] }), round)).resolves.toBeTruthy();
    await expect(parseManifest(manifest({ sources, layers: [video({ source: "s" })] }), round)).resolves.toBeTruthy();
  });

  it("an image is decoded once, with one thread, and weighs by its pixels (memory of one run)", async () => {
    const run = (size: string, file: string) => execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=red:s=${size},format=rgba`, "-frames:v", "1", path.join(round, "g", file)]);
    run("1920x1080", "hd.png");
    run("3840x2160", "uhd.png");
    const image = (path: string, over: Record<string, unknown> = {}) => ({ kind: "image", id: "i", path, start: 0, end: 4, box: [0, 0, 320, 180], ...over });
    const still = await parseManifest(manifest({ layers: [image("g/hd.png")] }), round);
    const big = await parseManifest(manifest({ layers: [image("g/uhd.png")] }), round);
    const moving = await parseManifest(manifest({ layers: [image("g/uhd.png", { box: undefined, keys: [{ t: 0, box: [0, 0, 320, 180] }, { t: 2, box: [20, 20, 320, 180] }] })] }), round);
    expect(runCost(still, 0, 1)).toBeCloseTo(0.2);
    expect(runCost(big, 0, 1)).toBeCloseTo(0.8);
    expect(runCost(moving, 0, 1)).toBeCloseTo(1.6);
    const args = buildArgs(big, 0, 4, "/tmp/x", { encoder: "libx264" });
    expect(args).not.toContain("-loop"); // read again for every frame, by as many threads as cores: gigabytes
    const input = args.indexOf(args.find((a) => a.endsWith("uhd.png"))!);
    expect(args.slice(args.lastIndexOf("-protocol_whitelist", input), input).join(" ")).toContain("-threads 1");
    expect(args[args.indexOf("-filter_complex") + 1]).toContain("loop=loop=-1:size=1,trim=end_frame=");
  });

  it("warnings stop at 50 and say how many were left out (H3)", async () => {
    const extra = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, 1]));
    const r = await parseManifest(manifest(extra), round);
    expect(r.warnings).toHaveLength(51);
    expect(r.warnings.at(-1)).toMatch(/^and \d+ more$/);
    expect(Number(/\d+/.exec(r.warnings.at(-1)!)![0]) + 50).toBeGreaterThanOrEqual(300);
  });

  it("the scaled picture counts in the weight of a run", async () => {
    const r = await parseManifest(manifest({ layers: [video()] }), round);
    const big: LiveRound = { ...r, layers: [{ ...r.layers[0], box: [0, 0, 3840, 2160] }] };
    expect(runCost(big, 0, 1) - runCost(r, 0, 1)).toBeCloseTo(1.5); // three extra 1080p pictures, still input: half each
  });
});

describe.skipIf(!ffmpeg || process.platform === "win32")("N5: a remux that ignores SIGTERM", () => {
  it("is killed for good at its limit, frees its place and leaves no .part", async () => {
    const dir = path.join(tmp, "cache-deaf");
    await fs.mkdir(dir, { recursive: true });
    const ts = path.join(dir, "0.ts");
    await fs.writeFile(ts, "x");
    const bin = await fakeFfmpeg("deaf", `trap '' TERM; printf half > "\${last#file:}"; exec sleep 8`);
    const engine = new LiveEngine({ cacheDir: dir, ffmpeg: bin, remuxTimeout: 300 });
    try {
      const t = Date.now();
      await expect(engine.remux(ts)).rejects.toThrow(/remux/);
      expect(Date.now() - t).toBeLessThan(4_000);
      expect(engine.stats.runs).toBe(0);
      expect((await fs.readdir(dir)).sort()).toEqual(["0.ts"]);
    } finally {
      await engine.close();
    }
  }, 20_000);
});

describe.skipIf(!ffmpeg)("N6: an opacity curve that overshoots stays opaque", () => {
  /** the brightness of the middle pixel of each frame of a segment */
  const middles = (file: string) => {
    const raw = execFileSync(ffmpeg!, ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"], { maxBuffer: 1 << 26 });
    const frame = 320 * 180 * 1.5;
    return Array.from({ length: raw.length / frame }, (_, i) => raw[i * frame + 90 * 320 + 160]);
  };
  beforeAll(() => {
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=white:s=320x180:r=10:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(round, "cams/white.mp4")]);
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=white:s=320x180,format=rgba", "-frames:v", "1", path.join(round, "g/white.png")]);
  });

  // progress passes 1 (to about 2) on the way from 0 to 1: alpha 510 of 255 used to wrap around
  const keys = [{ t: 0, box: [0, 0, 320, 180], opacity: 0 }, { t: 1, box: [0, 0, 320, 180], ease: [0.3, 2.5, 0.7, 2.5] }];
  for (const [what, layer] of [["video", { kind: "video", source: "w", srcStart: 0 }], ["graphic", { kind: "image", id: "w", path: "g/white.png" }]] as const) {
    it(`on a ${what}`, async () => {
      const r = await parseManifest(manifest({ audio: undefined, sources: { w: { path: "cams/white.mp4" } }, layers: [{ ...layer, start: 0, end: 2, keys }] }), round);
      const engine = new LiveEngine({ cacheDir: path.join(tmp, `cache-alpha-${what}`) });
      engine.register(r);
      try {
        const seen = middles(await engine.segment(r.fp, "a6".repeat(8), 0));
        expect(seen).toHaveLength(10);
        expect(Math.min(...seen.slice(3)), seen.join()).toBeGreaterThan(225); // white from there on
      } finally {
        await engine.close();
      }
    }, 30_000);
  }
});

describe.skipIf(!ffmpeg || process.platform === "win32")("N7: nothing is left running or lying around", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("close() kills the encoder, waits for it and empties its run folder", async () => {
    const pidFile = path.join(tmp, "n7.pid");
    const bin = await fakeFfmpeg("forever", `echo $$ > '${pidFile}'; exec sleep 30`);
    const r = await parseManifest(manifest(), round);
    const engine = new LiveEngine({ cacheDir: path.join(tmp, "cache-close"), ffmpeg: bin });
    engine.register(r);
    const asked = engine.segment(r.fp, "a7".repeat(8), 0).catch((e: Error) => e);
    await vi.waitFor(async () => expect((await fs.readFile(pidFile, "utf8")).trim()).toMatch(/^\d+$/), { timeout: 5_000 });
    const pid = Number(await fs.readFile(pidFile, "utf8"));
    await engine.close();
    expect(alive(pid)).toBe(false);
    expect(await asked).toBeInstanceOf(BusyError);
    expect(await fs.readdir(path.join(tmp, "cache-close", "runs"))).toEqual([]);
  });

  it("closing the server closes the engine", async () => {
    const closed = vi.spyOn(LiveEngine.prototype, "close");
    try {
      const server = await startServer({ port: 0, serveWeb: false, root, liveTrial: true });
      await server.close();
      expect(closed).toHaveBeenCalledTimes(1);
    } finally {
      closed.mockRestore();
    }
  });

  it("at start, leftover run folders go; those another running server may be using stay", async () => {
    const runs = path.join(tmp, "cache-left", "runs");
    const dead = spawnSync("true").pid!;
    const names = { dead: `${dead}-aaaaaaaaaaaa`, mine: `${process.pid}-bbbbbbbbbbbb`, old: "cccccccccccc", unnamed: "dddddddddddd" };
    for (const n of Object.values(names)) await fs.mkdir(path.join(runs, n), { recursive: true });
    const long = new Date(Date.now() - 2 * 3_600_000);
    await fs.utimes(path.join(runs, names.old), long, long);
    const engine = new LiveEngine({ cacheDir: path.join(tmp, "cache-left") });
    try {
      // a running owner, or a recent folder with no owner in its name (an older version still composing)
      await vi.waitFor(async () => expect((await fs.readdir(runs)).sort()).toEqual([names.mine, names.unnamed].sort()), { timeout: 5_000 });
    } finally {
      await engine.close();
    }
  });
});

describe.skipIf(!ffmpeg || process.platform === "win32")("N8: a round's name and review folder are the real ones", () => {
  let srv: RunningServer;
  beforeAll(async () => {
    srv = await startServer({ port: 0, serveWeb: false, root, liveTrial: true });
  });
  afterAll(() => srv.close());
  const put = async (rel: string) => {
    const dir = path.join(root, rel);
    await fs.cp(round, dir, { recursive: true, verbatimSymlinks: true });
    await fs.rm(path.join(dir, "cams", "link.mp4"), { force: true });
    return dir;
  };
  const open = (rel: string) => fetch(`${srv.url}/api/live/review?dir=${encodeURIComponent(rel)}`, { method: "POST" });

  it("a link with a version name to a folder without one is refused", async () => {
    await put("n8/plain");
    await fs.symlink(path.join(root, "n8", "plain"), path.join(root, "n8", "alias_v02.round"));
    expect((await open("n8/alias_v02.round")).status).toBe(400);
    await expect(fs.stat(path.join(root, "n8", "review"))).rejects.toThrow();
  });

  it.each(["review/d_v01", "review"])("a %s that leads out of the root is never written through", async (link) => {
    const piece = `n8/${link.replace("/", "-")}`;
    await put(`${piece}/d_v01.round`);
    const out = await fs.mkdtemp(path.join(tmp, "out-"));
    await fs.mkdir(path.dirname(path.join(root, piece, link)), { recursive: true });
    await fs.symlink(out, path.join(root, piece, link));
    expect((await open(`${piece}/d_v01.round`)).status).toBe(403);
    expect(await fs.readdir(out)).toEqual([]);
  });

  it("a root reached through a link still opens rounds and plays them in the review page", async () => {
    await put("n8/linked/e_v01.round");
    const via = path.join(tmp, "root-link");
    await fs.symlink(root, via);
    const server = await startServer({ port: 0, serveWeb: false, root: via, liveTrial: true });
    try {
      const res = await fetch(`${server.url}/api/live/review?dir=n8/linked/e_v01.round`, { method: "POST" });
      expect(res.status).toBe(200);
      const { rid } = (await res.json()) as { rid: string };
      expect(((await (await fetch(`${server.url}/api/reviews/${rid}`)).json()) as { live?: unknown }).live).toBeTruthy();
    } finally {
      await server.close();
    }
  });

  it("a review link that leads nowhere is refused too", async () => {
    await put("n8/dangling/d_v01.round");
    await fs.symlink(path.join(tmp, "not-there"), path.join(root, "n8", "dangling", "review"));
    expect((await open("n8/dangling/d_v01.round")).status).toBe(403);
    await expect(fs.stat(path.join(tmp, "not-there"))).rejects.toThrow();
  });
});

describe.skipIf(!ffmpeg || process.platform === "win32")("N9: time-outs ask to try again; the cache is bounded in bytes", () => {
  it("a run past its limit, a wait past its limit and a stuck remux are all 'busy' (503)", async () => {
    const bin = await fakeFfmpeg("stuck", "exec sleep 8");
    const r = await parseManifest(manifest(), round);
    for (const [name, opts, why] of [["run", { runTimeout: () => 100 }, /compose timed out/], ["wait", { waitTimeout: 100 }, /segment timed out/], ["remux", { remuxTimeout: 100 }, /remux timed out/]] as const) {
      const engine = new LiveEngine({ cacheDir: path.join(tmp, `cache-503-${name}`), ffmpeg: bin, ...opts });
      engine.register(r);
      try {
        const ts = path.join(tmp, `cache-503-${name}`, "0.ts");
        await fs.mkdir(path.dirname(ts), { recursive: true });
        const asked = name === "remux" ? engine.remux(ts) : engine.segment(r.fp, "a9".repeat(8), 0);
        const e = await asked.then(() => null, (x: Error) => x);
        expect(e, name).toBeInstanceOf(BusyError);
        expect(e!.message).toMatch(why);
      } finally {
        await engine.close();
      }
    }
  }, 20_000);

  it("past the byte limit the least used segments go; what a viewer is on stays", async () => {
    const r = await parseManifest(manifest({ duration: 200, layers: [] , audio: undefined }), round);
    const other = "0".repeat(24);
    const cacheDir = path.join(tmp, "cache-bytes");
    const engine = new LiveEngine({ cacheDir, cacheBytes: 5_000, idleMs: 60_000, ffmpeg: await fakeFfmpeg("idle", "exit 0") });
    engine.register(r);
    const put = async (fp: string, name: string, minutesAgo: number) => {
      const file = path.join(cacheDir, fp, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, Buffer.alloc(1000));
      const at = new Date(Date.now() - minutesAgo * 60_000);
      await fs.utimes(file, at, at);
      return file;
    };
    try {
      for (const n of [0, 1, 2, 3]) await put(other, `${n}.ts`, 60 - n); // the oldest
      await put(other, "0.mp4", 30);
      for (const n of [0, 100, 101]) await put(r.fp, `${n}.ts`, 90 - n / 100); // older still
      await engine.segment(r.fp, "b9".repeat(8), 100); // a viewer is at second 100
      await engine.trim();
      const left = async (fp: string) => (await fs.readdir(path.join(cacheDir, fp)).catch(() => [] as string[])).sort();
      expect(await left(r.fp)).toContain("100.ts");
      expect(await left(r.fp)).toContain("101.ts"); // just ahead of the viewer
      expect(await left(r.fp)).not.toContain("0.ts");
      expect(await left(other)).toEqual(["0.mp4", "2.ts", "3.ts"]);
    } finally {
      await engine.close();
    }
  }, 20_000);
});

describe.skipIf(!ffmpeg)("source frame by floor: what is on screen at t is the last frame that started by t", () => {
  /** numbered frames: frame n has luma 22 + 6n (the empty canvas is 16) */
  const numbered = (name: string, rate: string, frames: number, extra: string[] = ["-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p"]) =>
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=black:s=320x180:r=${rate},format=yuv420p,geq=lum='22+6*N':cb=128:cr=128`, "-frames:v", String(frames), ...extra, path.join(round, name)]);
  beforeAll(() => {
    numbered("cams/n10.mp4", "10", 39);
    numbered("cams/n2997.mp4", "30000/1001", 39);
    numbered("cams/n30.mp4", "30", 39);
  });
  const rates: Record<string, number> = { n10: 10, n2997: 30000 / 1001, n30: 30 };

  interface Cut { source: string; start: number; end: number; srcStart: number }
  /** the frame numbers seen in each output frame of segment `n` (-1: nothing drawn) */
  async function seen(fps: number, speed: number, cuts: Cut[], n = 0, extra: Record<string, unknown> = {}) {
    const sources = Object.fromEntries(Object.keys(rates).map((id) => [id, { path: `cams/${id}.mp4` }]));
    const r = await parseManifest(manifest({ audio: undefined, duration: 2, fps, speed, sources, layers: cuts.map((c) => ({ kind: "video", box: [0, 0, 320, 180], ...c, ...extra })) }), round);
    const engine = new LiveEngine({ cacheDir: path.join(tmp, `cache-floor-${r.fp}`) });
    engine.register(r);
    try {
      const raw = execFileSync(ffmpeg!, ["-v", "error", "-i", await engine.segment(r.fp, "f1".repeat(8), n), "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"], { maxBuffer: 1 << 26 });
      const size = 320 * 180 * 1.5;
      return Array.from({ length: raw.length / size }, (_, i) => {
        const y = raw[i * size + 90 * 320 + 160];
        return y < 19 ? -1 : Math.round((y - 22) / 6);
      });
    } finally {
      await engine.close();
    }
  }
  /** what the final render shows: for the output frame at `t`, floor of the source frame */
  const expected = (fps: number, speed: number, cuts: Cut[], n = 0) => Array.from({ length: Math.round(fps) }, (_, j) => {
    const t = n + j / fps;
    const c = cuts.find((x) => t >= x.start - 0.002 && t < x.end - 0.002);
    return c ? Math.floor((c.srcStart + (t - c.start) * speed + 0.001) * rates[c.source]) : -1;
  });
  const check = async (fps: number, speed: number, cuts: Cut[], n = 0, extra: Record<string, unknown> = {}) =>
    expect((await seen(fps, speed, cuts, n, extra)).join()).toBe(expected(fps, speed, cuts, n).join());

  it("a 10 fps source in a 30 fps round, starting between two frames", async () => {
    await check(30, 1, [{ source: "n10", start: 0, end: 2, srcStart: 1.05 }]);
    await check(30, 1, [{ source: "n10", start: 0, end: 2, srcStart: 1.05 }], 1);
  }, 30_000);

  it("on the frame grid: exactly that frame, at 29.97 too (times rounded to milliseconds)", async () => {
    await check(30, 1, [{ source: "n30", start: 0, end: 0.75, srcStart: 0.233 }]);
    await check(30, 1, [{ source: "n2997", start: 0, end: 0.75, srcStart: 0.501 }]);
  }, 30_000);

  it("a fractional frame rate out, and a faster round", async () => {
    await check(29.97, 1, [{ source: "n30", start: 0, end: 2, srcStart: 0.02 }]);
    await check(30, 1.5, [{ source: "n10", start: 0, end: 2, srcStart: 0.2 }]);
  }, 30_000);

  it("cuts of one source that share the decoder, one starting off the output grid", async () => {
    const cuts = [
      { source: "n10", start: 0, end: 0.4, srcStart: 0.37 },
      { source: "n10", start: 0.4, end: 0.7, srcStart: 1.37 - 0.6 },
      { source: "n10", start: 0.75, end: 1, srcStart: 2.02 },
    ];
    await check(30, 1, cuts);
  }, 30_000);

  it("the masked path (round corners) shows the same frames", async () => {
    await check(30, 1, [{ source: "n10", start: 0.35, end: 1, srcStart: 1.05 }], 0, { radius: 4 });
  }, 30_000);
});

describe.skipIf(!ffmpeg)("a box that leaves the canvas (a zoom) shows the part inside, at the box's own scale", () => {
  // four flat quarters: luma 40 | 90 on top, 150 | 210 below
  beforeAll(() => {
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=320x180:r=10:d=2,format=yuv420p,geq=lum='if(lt(Y,90),if(lt(X,160),40,90),if(lt(X,160),150,210))':cb=128:cr=128", "-c:v", "libx264", "-qp", "0", path.join(round, "cams/quad.mp4")]);
  });
  /** the brightness at a few points of the first frame */
  async function at(layer: Record<string, unknown>, points: [number, number][]) {
    const r = await parseManifest(manifest({ audio: undefined, duration: 1, sources: { q: { path: "cams/quad.mp4" } }, layers: [{ kind: "video", source: "q", start: 0, end: 1, srcStart: 0, ...layer }] }), round);
    const engine = new LiveEngine({ cacheDir: path.join(tmp, `cache-zoom-${r.fp}`) });
    engine.register(r);
    try {
      const raw = execFileSync(ffmpeg!, ["-v", "error", "-i", await engine.segment(r.fp, "c1".repeat(8), 0), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"], { maxBuffer: 1 << 24 });
      return points.map(([x, y]) => raw[y * 320 + x]);
    } finally {
      await engine.close();
    }
  }
  const close = (got: number[], want: number[]) => want.forEach((v, i) => expect(Math.abs(got[i] - v), `point ${i}: ${got.join()} for ${want.join()}`).toBeLessThan(8));
  // a 2× zoom on the middle: the box is 640×360 at (-160, -90), so the quarters meet at the centre of the canvas
  const zoom = [-160, -90, 640, 360];
  const corners: [number, number][] = [[20, 20], [300, 20], [20, 160], [300, 160]];

  it.each([["still", {}], ["with round corners", { radius: 4 }], ["moving", { box: undefined, keys: [{ t: 0, box: zoom }, { t: 0.5, box: [-160, -90, 642, 362] }] }]])("2× zoom, %s", async (_n, over) => {
    close(await at({ box: zoom, ...over }, corners), [40, 90, 150, 210]);
  });

  it("an off-centre zoom shows the right part, and a box leaving by a side is cut there, not squeezed", async () => {
    // 2× on the top left quarter's surroundings: only source x 0..160, y 0..90 is seen
    close(await at({ box: [0, 0, 640, 360] }, corners), [40, 40, 40, 40]);
    // half out to the right at its own size: the left half of the picture, from the middle of the canvas
    close(await at({ box: [160, 0, 320, 180] }, [[20, 20], [200, 20], [300, 20], [200, 160]]), [16, 40, 40, 150]);
    // entirely outside: nothing
    close(await at({ box: [400, 0, 320, 180] }, [[20, 20], [300, 160]]), [16, 16]);
  });

  it("a box beyond what can be scaled is refused", async () => {
    await expect(parseManifest(manifest({ sources: { q: { path: "cams/quad.mp4" } }, layers: [{ kind: "video", source: "q", start: 0, end: 1, srcStart: 0, box: [-3000, -3000, 8000, 8000] }] }), round)).rejects.toThrow(/scaled to 8000×8000/);
  });
});

describe.skipIf(!ffmpeg)("layers shorter than one frame", () => {
  it("are accepted with a warning that names them (the first ones, then a count)", async () => {
    // 10 fps: a frame lasts 0.1 s
    const short = Array.from({ length: 8 }, (_, i) => ({ kind: "image", id: `s${i}`, path: "g/pill.png", start: i + 0.01, end: i + 0.05, box: [0, 0, 20, 20] }));
    const whole = { kind: "image", id: "one", path: "g/pill.png", start: 2.333, end: 2.433, box: [0, 0, 20, 20] };
    const r = await parseManifest(manifest({ layers: [whole, ...short] }), round);
    const said = r.warnings.filter((w) => w.includes("shorter than one frame"));
    expect(said).toEqual(["8 layers are shorter than one frame and may never show: layers 1, 2, 3, 4, 5 and 3 more"]);
    const one = await parseManifest(manifest({ layers: [whole, short[0]] }), round);
    expect(one.warnings).toContain("1 layer is shorter than one frame and may never show: layer 1");
  });
});

describe("a segment refused while its wait is still looking at the disk", () => {
  it("is answered, never left unheard (an unhandled rejection ends the server)", async () => {
    const engine = new LiveEngine({ cacheDir: path.join(tmp, "cache-gap") });
    const inner = engine as unknown as {
      wait(fp: string, n: number): Promise<string>;
      settle(fp: string, n: number, file: string | Error): void;
      exists(p: string): Promise<boolean>;
    };
    let looked!: (there: boolean) => void;
    inner.exists = () => new Promise<boolean>((resolve) => (looked = resolve));
    const unheard: unknown[] = [];
    const hear = (reason: unknown) => void unheard.push(reason);
    process.on("unhandledRejection", hear);
    try {
      const got = inner.wait("f".repeat(24), 0);
      inner.settle("f".repeat(24), 0, new BusyError("superseded"));
      await new Promise((r) => setTimeout(r, 20)); // the gap: Node reports unheard rejections here
      looked(false);
      await expect(got).rejects.toThrow("superseded");
      expect(unheard).toEqual([]);
    } finally {
      process.off("unhandledRejection", hear);
      await engine.close();
    }
  });
});

describe.skipIf(!ffmpeg)("text of a manifest quoted in a message", () => {
  // OSC 52 (writes the clipboard), clear screen, and a right-to-left override
  const sent = ["\u001b]52;c;eA==\u0007", "\u001b[2Jall good", "\u202egpj.exe\u009b"];
  const unsafe = /[\p{Cc}\p{Bidi_Control}]/u;

  it("reaches warnings with control and bidi characters spelled out", async () => {
    const r = await parseManifest(manifest(Object.fromEntries(sent.map((k) => [k, 1]))), round);
    expect(r.warnings.join("")).not.toMatch(unsafe);
    expect(r.warnings.join("\n")).toContain("unknown key '\\u001b]52;c;eA==\\u0007' ignored");
  });

  it("and problems", async () => {
    const e = await parseManifest(manifest({ options: [{ id: "a", label: "a", default: true, groups: sent }] }), round).then(() => null, (x: ManifestError) => x);
    expect(e).toBeInstanceOf(ManifestError);
    expect(e!.problems.join("")).not.toMatch(unsafe);
    expect(e!.message).not.toMatch(unsafe);
    expect(e!.message).toContain("\\u202egpj.exe\\u009b");
  });
});

describe.skipIf(!ffmpeg || process.platform === "win32")("an input replaced after the round was validated", () => {
  it("is not read: a symlink in its place, or other content, fails the run", async () => {
    const dir = path.join(tmp, "swap", "v1");
    await fs.cp(round, dir, { recursive: true, filter: (from) => !from.endsWith("link.mp4") });
    const engine = new LiveEngine({ cacheDir: path.join(tmp, "cache-swap"), idleMs: 60_000, ffmpeg: await fakeFfmpeg("never", "exit 9") });
    const r = await parseManifest(manifest(), dir);
    engine.register(r);
    const changed = /changed or was replaced/;
    try {
      const b = path.join(dir, "cams", "b.mp4");
      await fs.rm(b);
      await fs.symlink(path.join(dir, "cams", "a.mp4"), b);
      await expect(engine.segment(r.fp, "b1".repeat(8), 4)).rejects.toThrow(changed); // second 8: b is on screen
      await fs.rm(b);
      await fs.writeFile(b, "other bytes");
      await expect(engine.segment(r.fp, "b2".repeat(8), 4)).rejects.toThrow(changed);
      expect(engine.stats).toMatchObject({ started: 0, sessions: 0 });
    } finally {
      await engine.close();
    }
  }, 30_000);
});

describe.skipIf(!ffmpeg || process.platform === "win32")("a review folder that is a link into another project", () => {
  it("is refused when the round is opened, and nothing is written there", async () => {
    const at = path.join(tmp, "two");
    const here = path.join(at, "here");
    const there = path.join(at, "there", "review");
    const dir = path.join(here, "talk_v01.round");
    await fs.cp(round, dir, { recursive: true, filter: (from) => !from.endsWith("link.mp4") });
    await fs.mkdir(there, { recursive: true });
    for (const project of ["here", "there"]) await fs.writeFile(path.join(at, project, "proyecto.json"), "{}");
    await fs.symlink(there, path.join(here, "review"));
    const srv = await startServer({ port: 0, serveWeb: false, root: at, liveTrial: true });
    const open = () => fetch(`${srv.url}/api/live/review?dir=${encodeURIComponent("here/talk_v01.round")}`, { method: "POST" });
    try {
      expect((await open()).status).toBe(403);
      expect(await fs.readdir(there)).toEqual([]);
      // a link that stays inside the project is the owner's own arrangement
      await fs.rm(path.join(here, "review"));
      await fs.mkdir(path.join(here, "notes"));
      await fs.symlink(path.join(here, "notes"), path.join(here, "review"));
      expect((await open()).status).toBe(200);
    } finally {
      await srv.close();
    }
  }, 60_000);
});

describe.skipIf(!ffmpeg)("what a picture input may decode to is capped, whatever its header said", () => {
  it("-max_pixels before every picture input; a stream larger than the cap is not decoded", async () => {
    const r = await parseManifest(manifest(), round);
    const args = buildArgs(r, 0, 6, path.join(tmp, "out"), { encoder: "libx264" });
    const inputs = args.flatMap((a, i) => (a === "-i" ? [i] : []));
    const pictures = inputs.filter((i) => !args[i + 1].endsWith("mix.m4a"));
    expect(args.filter((a) => a === "-max_pixels")).toHaveLength(pictures.length);
    for (const i of pictures) expect(args.slice(inputs[inputs.indexOf(i) - 1] ?? 0, i)).toContain("-max_pixels");
    // a UHD picture as decoders lay it out fits; twice that does not
    expect(maxDecodedPixels([3840, 2160])).toBeGreaterThanOrEqual(3840 * 2176);
    expect(maxDecodedPixels([320, 180])).toBeLessThan(2 * 3840 * 2160);
    const big = path.join(tmp, "big.mp4");
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=s=5120x2880:r=1:d=1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", big]);
    const read = spawnSync(ffmpeg!, ["-v", "error", "-max_pixels", String(maxDecodedPixels([320, 180])), "-i", big, "-frames:v", "1", "-f", "null", "-"]);
    expect(read.status).not.toBe(0);
  }, 60_000);
});

describe.skipIf(!ffmpeg || process.platform === "win32")("the segment cache is the owner's alone", () => {
  const mode = async (p: string) => (await fs.stat(p)).mode & 0o777;

  it("new folders and segments are 0700 and 0600, and what was there is put right at the start", async () => {
    const dir = path.join(tmp, "cache-private");
    const old = path.join(dir, "a".repeat(24));
    await fs.mkdir(old, { recursive: true });
    await fs.writeFile(path.join(old, "0.ts"), "x");
    const outside = path.join(tmp, "not-ours.txt");
    await fs.writeFile(outside, "x");
    for (const [p, m] of [[dir, 0o755], [old, 0o755], [path.join(old, "0.ts"), 0o644], [outside, 0o644]] as const) await fs.chmod(p, m);
    await fs.symlink(outside, path.join(old, "1.ts"));
    const engine = new LiveEngine({ cacheDir: dir, idleMs: 60_000 });
    try {
      await vi.waitFor(async () => expect(await mode(path.join(old, "0.ts"))).toBe(0o600));
      expect([await mode(dir), await mode(old), await mode(outside)]).toEqual([0o700, 0o700, 0o644]);
      const r = await parseManifest(manifest(), round);
      engine.register(r);
      const ts = await engine.segment(r.fp, "d1".repeat(8), 0);
      expect([await mode(path.dirname(ts)), await mode(ts)]).toEqual([0o700, 0o600]);
      expect(await mode(await engine.remux(ts))).toBe(0o600);
    } finally {
      await engine.close();
    }
  }, 60_000);
});

describe.skipIf(!ffmpeg)("odd values in the groups of an option", () => {
  it("are problems of the manifest, never a crash", async () => {
    const deep = JSON.parse("[".repeat(100_000) + "]".repeat(100_000));
    for (const g of [{ toString: 1, valueOf: 1 }, deep, 7, null]) {
      await expect(parseManifest(manifest({ options: [{ id: "a", label: "a", default: true, groups: [g] }] }), round)).rejects.toThrow(ManifestError);
    }
  });
});
