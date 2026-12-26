/**
 * BL-118 — multicam lanes over HTTP (docs/PROTOCOL.md §6.1). Read-only routes. A reviewer link never reaches the source
 * recordings: it gets the view without speakers and the strips of the delivered cut (`video`), nothing else.
 *
 *   GET /api/reviews/:rid/multicam                      -> MulticamView (lanes, segments in deliverable time) | 404
 *   GET /api/reviews/:rid/multicam/:speaker/waveform    -> Waveform in deliverable time (?buckets=N)
 *   GET /media/:rid/multicam/:speaker/:source|audio     -> the file (Range requests)
 *   GET /media/:rid/thumbs/:who/:step/:n                -> JPEG strip of THUMB_PER_SHEET tiles (who: video | <speaker>.<i>)
 *
 * Files are named by position (speaker id + index), never by a path from the client. The stored relative path is checked
 * when served with the rules of files in agent replies (`checkAttachment`: inside the project root, never hidden, no
 * symlink escape), and a take or an audio master must also be an audio or video file by extension (`mediaKindOf`, of the
 * name and of what a link leads to), for every principal: a sidecar cannot turn another project file into a lane. Thumbnails are made with ffmpeg (one process per strip, keyframe seeks: cost does not grow with the
 * step), cached on disk by file identity, and generated at most THUMB_CONCURRENCY at a time.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Express, Request, RequestHandler, Response } from "express";
import {
  MULTICAM_COLORS, MULTICAM_LIMITS, attachmentRoot, checkAttachment, childEnv, fallbackDurations, findBinary, mediaKindOf, multicamContext,
  peaksToOutput, placeable, probeVideo, readReview, readTimeline, refSegments, PEAK_WINDOW_RATE,
  type MulticamAudioRef, type MulticamSpeaker, type MulticamView, type PeakPart, type Timeline, type Waveform,
} from "../core/index.js";
import { AssetHttpError, isAssetReview } from "./assets.js";
import { sendConfinedFile } from "./files.js";
import type { PeakCache } from "./peaks-cache.js";
import type { RegistryEntry } from "./registry.js";

export const THUMB_TILE_W = 160;
export const THUMB_TILE_H = 90;
export const THUMB_PER_SHEET = 10;
/** seconds of file time between two tiles; the UI picks the smallest step >= the time one thumbnail spans on screen */
export const THUMB_STEPS = [1, 2, 5, 10, 30, 60, 150, 300, 600] as const;
const THUMB_CONCURRENCY = 2;
const MAX_WAVE_BUCKETS = 30_000;

export interface MulticamRouteOptions {
  entryOf: (req: Request) => RegistryEntry;
  /** where thumbnail strips are cached (default: `<FRAMEBACK_HOME>/cache/thumbs`) */
  cacheDir: string;
  /** decoded peak windows, one decode per file for the whole server (shared with the Audio lane's waveform route) */
  peaks: PeakCache;
}

interface Resolved {
  key: string;
  tl: Timeline;
  root: string;
  view: MulticamView;
  /** `<speaker>/<index>` and `<speaker>/audio` → absolute path of a checked file */
  files: Map<string, string>;
}

const fail = (status: number, message: string, code = status === 404 ? "not_found" : "invalid"): never => {
  throw new AssetHttpError(status, message, code);
};

/** Small LRU of promises (dedupes concurrent work too). */
class Lru<V> {
  private map = new Map<string, Promise<V>>();
  constructor(private max: number) {}
  get(key: string, make: () => Promise<V>): Promise<V> {
    let hit = this.map.get(key);
    if (hit) {
      this.map.delete(key);
      this.map.set(key, hit);
      return hit;
    }
    hit = make();
    this.map.set(key, hit);
    hit.catch(() => this.map.delete(key));
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
    return hit;
  }
}

/** Runs at most `n` jobs at once. */
export function limiter(n: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(job: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((resolve) => queue.push(resolve)); // it is given the place of the one that ends
    else active++;
    try {
      return await job();
    } finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  };
}

const fileKey = async (abs: string): Promise<string> => {
  const st = await fs.stat(abs);
  return `${abs}\u0000${st.size}\u0000${Math.floor(st.mtimeMs)}`;
};

export function mountMulticamRoutes(app: Express, opts: MulticamRouteOptions): void {
  const route = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
    fn(req, res).catch(next);
  };
  const resolved = new Lru<Resolved>(16);
  const durations = new Lru<number | null>(256);
  const peakFiles = new Lru<number[]>(4);
  const waves = new Lru<Waveform>(32);
  const strips = new Map<string, Promise<Buffer>>();
  const runThumb = limiter(THUMB_CONCURRENCY);

  const durationOf = async (abs: string): Promise<number | null> =>
    durations.get(await fileKey(abs), async () => (await probeVideo(abs))?.duration ?? null);

  // ---------------------------------------------------------------- resolve --

  const resolve = async (entry: RegistryEntry): Promise<Resolved> => {
    const review = await readReview(entry.reviewDir);
    if (isAssetReview(review)) fail(404, "an asset review has no timeline");
    // a re-frozen timeline (BL-119 "Load it") changes the hash / mtime, so the lanes are resolved again
    const key = `${entry.rid}\u0000${review.timeline?.file ?? ""}\u0000${review.timeline?.sourceMtime ?? ""}\u0000${review.timeline?.sourceHash ?? ""}\u0000${review.timeline?.displayHash ?? ""}`;
    return resolved.get(key, async () => {
      const tl = await readTimeline(entry.reviewDir);
      if (!tl?.multicam) fail(404, "this review has no multicam lanes");
      const r = await build(key, tl as Timeline & { multicam: NonNullable<Timeline["multicam"]> }, await attachmentRoot(entry.reviewDir));
      if (entry.videoPath.endsWith(".round")) r.view.film = false; // BL-169: there is no video file to take it from
      return r;
    });
  };

  const build = async (key: string, tl: Timeline & { multicam: NonNullable<Timeline["multicam"]> }, root: string): Promise<Resolved> => {
    const ctx = multicamContext(tl);
    const warnings: string[] = [];
    const files = new Map<string, string>();
    const trackIds = new Set(tl.tracks.map((t) => t.id));
    const ffmpeg = await findBinary("ffmpeg");
    const isMedia = (name: string) => ["video", "audio"].includes(mediaKindOf(path.basename(name)));
    const check = async (speaker: string, what: string, rel: string | undefined, media = true): Promise<string | null> => {
      if (!rel) return null;
      const c = await checkAttachment(root, rel);
      const reason = !c.ok ? c.reason : media && !(isMedia(rel) && isMedia(c.abs)) ? "not an audio or video file" : null;
      if (reason || !c.ok) {
        warnings.push(`${speaker} ${what}: ${path.posix.basename(rel)}: ${reason}`);
        return null;
      }
      return c.abs;
    };
    if (!ctx.clock && ctx.cuts?.length && tl.multicam.speakers.some((s) => s.video?.some((v) => v.at != null) || s.audio?.at != null)) {
      warnings.push("the cuts use several source clocks and multicam.clock is not set: `at` refs match no cut");
    }
    const speakers: MulticamView["speakers"] = [];
    for (const s of tl.multicam.speakers) {
      const refs = s.video ?? [];
      const fallback = fallbackDurations(refs);
      const sources: MulticamView["speakers"][number]["sources"] = [];
      for (const [index, ref] of refs.entries()) {
        const abs = await check(s.id, `video ${index}`, ref.file);
        if (abs) files.set(`${s.id}/${index}`, abs);
        const duration = ref.duration ?? (abs ? await durationOf(abs) : null) ?? fallback[index];
        const placed = placeable(ref, ctx);
        if (!placed) warnings.push(`${s.id} video ${index}: can't place this take: no cut with source times on its clock and no segments`);
        const segments = abs && placed ? refSegments(ref, { ...ctx, duration }) : [];
        sources.push({ index, name: path.posix.basename(ref.file ?? ""), ok: !!abs, placed, duration, segments });
      }
      const audioPlaced = !s.audio || placeable(s.audio, ctx);
      if (!audioPlaced) warnings.push(`${s.id} audio: can't place it: no cut with source times on its clock and no segments`);
      const audioAbs = await check(s.id, "audio", s.audio?.file);
      if (audioAbs) files.set(`${s.id}/audio`, audioAbs);
      const peaksAbs = await check(s.id, "peaks", s.audio?.peaks?.file, false); // numbers (JSON), never served
      if (peaksAbs) files.set(`${s.id}/peaks`, peaksAbs);
      const waveform = audioPlaced && (s.audio?.peaks?.data != null || !!peaksAbs || (!!ffmpeg && (!!audioAbs || (!s.audio && s.kind !== "screen" && sources.some((x) => x.ok && x.placed)))));
      speakers.push({
        id: s.id,
        label: s.label,
        kind: s.kind ?? "person",
        color: s.color && (MULTICAM_COLORS as readonly string[]).includes(s.color) ? s.color : null,
        track: s.track && trackIds.has(s.track) ? s.track : trackIds.has(`speaker-${s.id}`) ? `speaker-${s.id}` : null,
        owner: s.owner ?? null,
        sources,
        waveform,
        audio: !!audioAbs,
        unplaced: sources.filter((x) => !x.placed).length + (audioPlaced ? 0 : 1),
      });
    }
    const view: MulticamView = {
      duration: tl.duration ?? Math.max(0, ...(ctx.cuts ?? []).map((c) => c.end)),
      speakers,
      thumbs: { available: !!ffmpeg, tileW: THUMB_TILE_W, tileH: THUMB_TILE_H, perSheet: THUMB_PER_SHEET, steps: [...THUMB_STEPS] },
      warnings,
    };
    return { key, tl, root, view, files };
  };

  const speakerOf = (r: Resolved, id: string): MulticamSpeaker =>
    r.tl.multicam!.speakers.find((s) => s.id === id) ?? fail(404, `unknown speaker '${id}'`);

  // --------------------------------------------------------------- waveform --

  const fineWindows = async (abs: string) => {
    const data = await opts.peaks.get(abs);
    return data ? { data, rate: PEAK_WINDOW_RATE } : null;
  };

  const readPeaksFile = async (abs: string): Promise<number[]> =>
    peakFiles.get(await fileKey(abs), async () => {
      const st = await fs.stat(abs);
      if (st.size > MULTICAM_LIMITS.peaksFileBytes) fail(422, "the peaks file is too large");
      const raw = JSON.parse(await fs.readFile(abs, "utf8")) as unknown;
      const data = Array.isArray(raw) ? raw : (raw as { data?: unknown })?.data;
      if (!Array.isArray(data) || data.length > MULTICAM_LIMITS.peaks || !data.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)) {
        fail(422, "the peaks file must hold an array of numbers >= 0 (or {data: [...]})");
      }
      return data as number[];
    });

  const audioParts = async (r: Resolved, s: MulticamSpeaker): Promise<PeakPart[]> => {
    const ctx = multicamContext(r.tl);
    const audio: MulticamAudioRef | undefined = s.audio;
    if (audio) {
      if (!placeable(audio, ctx)) return [];
      const given = audio.peaks?.data ?? (r.files.has(`${s.id}/peaks`) ? await readPeaksFile(r.files.get(`${s.id}/peaks`)!) : null);
      if (given && audio.peaks) {
        const duration = audio.duration ?? given.length / audio.peaks.rate;
        return [{ segments: refSegments(audio, { ...ctx, duration }), windows: given, rate: audio.peaks.rate, scale: 1 }];
      }
      const abs = r.files.get(`${s.id}/audio`);
      const fine = abs ? await fineWindows(abs) : null;
      if (!fine) return [];
      const duration = audio.duration ?? fine.data.length / fine.rate;
      return [{ segments: refSegments(audio, { ...ctx, duration }), windows: fine.data, rate: fine.rate, scale: maxOf(fine.data) }];
    }
    // no audio ref: the audio tracks of the person's own video files (a screen lane is video only)
    if (s.kind === "screen") return [];
    const view = r.view.speakers.find((v) => v.id === s.id)!;
    const parts: PeakPart[] = [];
    for (const src of view.sources) {
      const abs = r.files.get(`${s.id}/${src.index}`);
      const fine = abs && src.segments.length ? await fineWindows(abs) : null;
      if (fine) parts.push({ segments: src.segments, windows: fine.data, rate: fine.rate, scale: 0 });
    }
    const scale = Math.max(0, ...parts.map((p) => maxOf(p.windows)));
    return parts.map((p) => ({ ...p, scale }));
  };

  // ----------------------------------------------------------------- thumbs --

  const stripFor = async (abs: string, step: number, n: number): Promise<Buffer> => {
    const id = createHash("sha256").update(await fileKey(abs)).digest("hex").slice(0, 32);
    const out = path.join(opts.cacheDir, id, `${step}-${n}.jpg`);
    const cached = await fs.readFile(out).catch(() => null);
    if (cached) return cached;
    let pending = strips.get(out);
    if (!pending) {
      pending = runThumb(async () => {
        const again = await fs.readFile(out).catch(() => null);
        if (again) return again;
        const duration = await durationOf(abs);
        const first = n * THUMB_PER_SHEET * step;
        if (duration != null && first >= duration) fail(404, "past the end of the file");
        const last = duration != null ? Math.max(0, duration - 0.5) : Infinity;
        const times = Array.from({ length: THUMB_PER_SHEET }, (_, i) => Math.min(first + i * step, last));
        const jpg = await renderStrip(abs, times);
        if (!jpg) fail(404, "thumbnails unavailable (ffmpeg missing or no video stream)");
        await fs.mkdir(path.dirname(out), { recursive: true });
        const tmp = `${out}.${process.pid}.${Date.now()}.tmp`;
        await fs.writeFile(tmp, jpg!);
        await fs.rename(tmp, out);
        return jpg!;
      });
      strips.set(out, pending);
      pending.then(() => strips.delete(out), () => strips.delete(out));
    }
    return pending;
  };

  // ----------------------------------------------------------------- routes --

  /** The second lock behind the reviewer allowlist: nothing of the source recordings leaves for a reviewer. */
  const refuseReviewer = (res: Response) => {
    if (res.locals.principal === "reviewer") fail(403, "not available with a review link", "forbidden");
  };

  app.get("/api/reviews/:rid/multicam", route(async (req, res) => {
    const r = await resolve(opts.entryOf(req));
    // a reviewer draws the filmstrip of the cut only: no speaker lanes, file names, muted stretches nor warnings
    res.json(res.locals.principal === "reviewer" ? { ...r.view, speakers: [], warnings: [] } : r.view);
  }));

  app.get("/api/reviews/:rid/multicam/:speaker/waveform", route(async (req, res) => {
    refuseReviewer(res);
    const r = await resolve(opts.entryOf(req));
    const s = speakerOf(r, String(req.params.speaker));
    const buckets = Math.min(MAX_WAVE_BUCKETS, Math.max(50, parseInt(String(req.query.buckets ?? "2000"), 10) || 2000));
    const wave = await waves.get(`${r.key}\u0000${s.id}\u0000${buckets}`, async () => {
      const parts = await audioParts(r, s);
      if (!parts.length) fail(404, "no waveform for this speaker (no peaks, or ffmpeg missing)");
      return peaksToOutput(parts, r.view.duration, buckets);
    });
    res.setHeader("Cache-Control", String(res.getHeader("Cache-Control") ?? "private, max-age=300"));
    res.json(wave);
  }));

  app.get("/media/:rid/multicam/:speaker/:what", route(async (req, res) => {
    refuseReviewer(res);
    const r = await resolve(opts.entryOf(req));
    const s = speakerOf(r, String(req.params.speaker));
    const what = String(req.params.what);
    if (what !== "audio" && !/^\d{1,2}$/.test(what)) fail(400, "invalid media address");
    const abs = r.files.get(`${s.id}/${what}`) ?? fail(404, "not found");
    await sendConfinedFile(req, res, r.root, abs, path.basename(abs));
  }));

  app.get("/media/:rid/thumbs/:who/:step/:n", route(async (req, res) => {
    const entry = opts.entryOf(req);
    const who = String(req.params.who);
    if (who !== "video") refuseReviewer(res);
    const step = Number(req.params.step);
    const n = Number(req.params.n);
    if (!(THUMB_STEPS as readonly number[]).includes(step) || !/^\d{1,6}$/.test(String(req.params.n))) fail(400, "invalid thumbnail address");
    let abs: string;
    if (who === "video") {
      if (isAssetReview(await readReview(entry.reviewDir))) fail(404, "an asset review has no video");
      if (entry.videoPath.endsWith(".round")) fail(404, "a live version has no video file"); // BL-169
      abs = entry.videoPath;
    } else {
      const m = /^([a-z0-9][a-z0-9_-]{0,39})\.(\d{1,2})$/.exec(who) ?? fail(400, "invalid thumbnail address");
      const r = await resolve(entry);
      abs = r.files.get(`${speakerOf(r, m[1]).id}/${m[2]}`) ?? fail(404, "not found");
    }
    const jpg = await stripFor(abs, step, n);
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", String(res.getHeader("Cache-Control") ?? "private, max-age=86400"));
    res.end(jpg);
  }));
}

/** The timeline as sent to the browser: multicam peaks arrays stay on the server (they are served by the waveform route). */
export function withoutPeakData(tl: Timeline | null): Timeline | null {
  if (!tl?.multicam) return tl;
  return {
    ...tl,
    multicam: {
      ...tl.multicam,
      speakers: tl.multicam.speakers.map((s) =>
        s.audio?.peaks?.data ? { ...s, audio: { ...s.audio, peaks: { rate: s.audio.peaks.rate, file: undefined } } } : s),
    },
  } as Timeline;
}

function maxOf(a: ArrayLike<number>): number {
  let m = 0;
  for (let i = 0; i < a.length; i++) if (a[i] > m) m = a[i];
  return m;
}

/**
 * One JPEG of `times.length` tiles side by side, THUMB_TILE_W×THUMB_TILE_H each (letterboxed). One input per tile with a
 * keyframe seek (`-noaccurate_seek -skip_frame nokey`): only one keyframe is decoded per tile, whatever the file size.
 */
export async function renderStrip(file: string, times: number[]): Promise<Buffer | null> {
  const ffmpeg = await findBinary("ffmpeg");
  if (!ffmpeg) return null;
  const args = ["-v", "error", "-nostdin"];
  for (const t of times) args.push("-skip_frame", "nokey", "-noaccurate_seek", "-ss", t.toFixed(3), "-i", file);
  const W = THUMB_TILE_W, H = THUMB_TILE_H;
  const chains = times.map((_, i) => `[${i}:v:0]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1[t${i}]`);
  const stack = times.length > 1 ? `${times.map((_, i) => `[t${i}]`).join("")}hstack=inputs=${times.length}[o]` : "[t0]null[o]";
  args.push("-filter_complex", [...chains, stack].join(";"), "-map", "[o]", "-frames:v", "1", "-q:v", "6", "-f", "image2", "-c:v", "mjpeg", "pipe:1");
  return new Promise((resolve) => {
    execFile(ffmpeg, args, { encoding: "buffer", maxBuffer: 8 << 20, timeout: 60_000, env: childEnv() }, (err, stdout) => {
      resolve(!err && stdout.length > 3 && stdout[0] === 0xff && stdout[1] === 0xd8 ? stdout : null);
    });
  });
}

