/** Optional ffprobe/ffmpeg helpers. Everything degrades gracefully (returns null) when ffmpeg is not installed. */
import { execFile, spawn } from "node:child_process";
import { promises as fs, constants as fsc } from "node:fs";
import path from "node:path";
import { childEnv } from "./child-env.js";
import type { VideoInfo } from "./schema.js";
import type { Waveform } from "./api.js";

const FALLBACK_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/homebrew/opt/ffmpeg-full/bin"];
const WAVEFORM_RATE = 8000;
/** Samples per fine-grained peak window (10 ms); peaks are max-pooled into the requested buckets afterwards. */
const WINDOW_SAMPLES = WAVEFORM_RATE / 100;

const located = new Map<string, Promise<string | null>>();

/** Locate `ffprobe` / `ffmpeg`: env var (FFPROBE / FFMPEG), then PATH, then common install dirs. */
export function findBinary(name: "ffprobe" | "ffmpeg"): Promise<string | null> {
  let hit = located.get(name);
  if (!hit) {
    hit = locate(name);
    located.set(name, hit);
  }
  return hit;
}

async function locate(name: string): Promise<string | null> {
  const fromEnv = process.env[name.toUpperCase()];
  if (fromEnv && (await isExecutable(fromEnv))) return fromEnv;
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean), ...FALLBACK_DIRS];
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    await fs.access(file, fsc.X_OK);
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

function parseRate(rate: unknown): number | null {
  if (typeof rate !== "string") return null;
  const [num, den = "1"] = rate.split("/");
  const value = Number(num) / Number(den);
  return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) / 1000 : null;
}

/** One video stream as ffprobe reports it (BL-105: a cover art stream has `disposition.attached_pic: 1`). */
export interface ProbedStream {
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  disposition?: { attached_pic?: number };
  /** display rotation: `side_data_list[].rotation` (new ffmpeg) or `tags.rotate` (old) */
  side_data_list?: { rotation?: number }[];
  tags?: { rotate?: string };
}

/** Does the display rotation swap width and height (90 / 270 degrees)? */
export function isQuarterTurn(s: ProbedStream): boolean {
  const r = s.side_data_list?.find((d) => typeof d.rotation === "number")?.rotation ?? Number(s.tags?.rotate ?? 0);
  return Number.isFinite(r) && Math.abs(Math.round(r / 90)) % 2 === 1;
}

/** The first video stream that is not an attached picture (cover art): "v:0 skipping attached_pic" (PROTOCOL §10.10). */
export function pickVideoStream<T extends ProbedStream>(streams: readonly T[] | undefined): T | undefined {
  return streams?.find((s) => s.disposition?.attached_pic !== 1);
}

/**
 * How ffmpeg and ffprobe may read an input: local files only (nothing a file names is fetched), and with the demuxer
 * `demux` instead of a guess from its content, when the caller knows what kind of file it must be.
 */
const inputArgs = (demux?: string) => ["-protocol_whitelist", "file", ...(demux ? ["-f", demux] : [])];

export async function probeVideo(videoPath: string, demux?: string): Promise<Partial<Omit<VideoInfo, "file">> | null> {
  const ffprobe = await findBinary("ffprobe");
  if (!ffprobe) return null;
  const args = [
    // every video stream (BL-105: the first one may be cover art, `attached_pic`), then `pickVideoStream`
    "-v", "error", ...inputArgs(demux), "-select_streams", "v",
    "-show_entries", "stream=width,height,avg_frame_rate,r_frame_rate:stream_disposition=attached_pic:stream_side_data=rotation:stream_tags=rotate:format=duration",
    "-of", "json", videoPath,
  ];
  const stdout = await new Promise<string | null>((resolve) => {
    execFile(ffprobe, args, { timeout: 15_000, maxBuffer: 1 << 20, env: childEnv() }, (err, out) => resolve(err ? null : out));
  });
  if (!stdout) return null;
  try {
    const parsed = JSON.parse(stdout) as {
      streams?: ProbedStream[];
      format?: { duration?: string };
    };
    const stream = pickVideoStream(parsed.streams);
    const duration = Number(parsed.format?.duration);
    const info: Partial<Omit<VideoInfo, "file">> = {
      duration: Number.isFinite(duration) && duration >= 0 ? duration : null,
      fps: parseRate(stream?.avg_frame_rate) ?? parseRate(stream?.r_frame_rate),
      // the size as DISPLAYED: a phone clip stored 1920x1080 with a 90 degree rotation is 1080x1920
      width: (stream && isQuarterTurn(stream) ? stream.height : stream?.width) ?? null,
      height: (stream && isQuarterTurn(stream) ? stream.width : stream?.height) ?? null,
    };
    return stream || info.duration != null ? info : null;
  } catch {
    return null;
  }
}

/** Decode the audio track to 8 kHz mono and reduce it to `buckets` normalized peaks (0..1). Null without ffmpeg/audio. */
export async function computeWaveform(videoPath: string, buckets: number): Promise<Waveform | null> {
  if (!Number.isInteger(buckets) || buckets < 1) return null;
  const fine = await peakWindows(videoPath);
  return fine ? windowsToWaveform(fine, buckets) : null;
}

/** Reduce 10 ms peak windows (`PEAK_WINDOW_RATE` per second) to `buckets` normalized peaks (max-pooled, 0..1). */
export function windowsToWaveform(fine: ArrayLike<number>, buckets: number): Waveform | null {
  if (!fine.length || !Number.isInteger(buckets) || buckets < 1) return null;
  const peaks = new Array<number>(buckets).fill(0);
  for (let i = 0; i < fine.length; i++) {
    const b = Math.min(buckets - 1, Math.floor((i * buckets) / fine.length));
    if (fine[i] > peaks[b]) peaks[b] = fine[i];
  }
  let max = 0;
  for (const p of peaks) if (p > max) max = p;
  const round = (n: number) => Math.round(n * 1000) / 1000;
  return {
    buckets,
    duration: round((fine.length * WINDOW_SAMPLES) / WAVEFORM_RATE),
    peaks: peaks.map((p) => (max > 0 ? round(p / max) : 0)),
  };
}

/** Peak windows per second of file time returned by `peakWindows` (10 ms windows). */
export const PEAK_WINDOW_RATE = WAVEFORM_RATE / WINDOW_SAMPLES;

/**
 * BL-118: the raw 10 ms peak windows of a file's audio (int16 magnitudes, `PEAK_WINDOW_RATE` per second of file time).
 * Null without ffmpeg/audio, or when the decode was killed (timeout). Every decode in the process goes through
 * `decodePeaks`, so the concurrency limit and the timeout below hold for all callers; servers should also cache the
 * result per file (src/server/peaks-cache.ts) so that a file is decoded once.
 */
export async function peakWindows(file: string, demux?: string): Promise<number[] | null> {
  const ffmpeg = await findBinary("ffmpeg");
  if (!ffmpeg) return null;
  const duration = (await probeVideo(file, demux))?.duration ?? null;
  const fine = await decodePeaks(ffmpeg, file, decodeTimeoutMs(duration), demux);
  return fine && fine.length ? fine : null;
}

/** At most this many audio decodes run at once in the process (a reviewer cannot start more by asking more). */
export const DECODE_CONCURRENCY = 2;
/** Hard cap of one decode, whatever the file says its duration is. */
const DECODE_TIMEOUT_CAP_MS = 10 * 60_000;

/**
 * How long a decode may run: 30 s plus 1/10 of the media duration (8 kHz mono decodes run far faster than real time),
 * capped; unknown duration = the cap. `FRAMEBACK_DECODE_TIMEOUT_MS` overrides it (tests).
 */
export function decodeTimeoutMs(duration: number | null): number {
  const env = Number(process.env.FRAMEBACK_DECODE_TIMEOUT_MS);
  if (Number.isFinite(env) && env > 0) return env;
  if (duration == null || !Number.isFinite(duration)) return DECODE_TIMEOUT_CAP_MS;
  return Math.min(DECODE_TIMEOUT_CAP_MS, 30_000 + duration * 100);
}

const decodeStatsState = { active: 0, maxActive: 0, started: 0, killed: 0, lastPid: 0 };
/** Counters of the audio decodes of this process (for tests and diagnostics). */
export const decodeStats = () => ({ ...decodeStatsState });
export const resetDecodeStats = () => Object.assign(decodeStatsState, { maxActive: decodeStatsState.active, started: 0, killed: 0 });

let decodeSlots = 0;
const decodeQueue: (() => void)[] = [];
async function withDecodeSlot<T>(job: () => Promise<T>): Promise<T> {
  while (decodeSlots >= DECODE_CONCURRENCY) await new Promise<void>((resolve) => decodeQueue.push(resolve));
  decodeSlots++;
  try {
    return await job();
  } finally {
    decodeSlots--;
    decodeQueue.shift()?.();
  }
}

/** Streams ffmpeg's PCM output and keeps only the absolute peak of each 10 ms window. Limited and killed on timeout. */
function decodePeaks(ffmpeg: string, videoPath: string, timeoutMs: number, demux?: string): Promise<number[] | null> {
  return withDecodeSlot(() => new Promise((resolve) => {
    const child = spawn(
      ffmpeg,
      ["-v", "error", "-nostdin", ...inputArgs(demux), "-i", videoPath, "-vn", "-ac", "1", "-ar", String(WAVEFORM_RATE), "-f", "s16le", "-"],
      { stdio: ["ignore", "pipe", "ignore"], env: childEnv() },
    );
    decodeStatsState.started++;
    decodeStatsState.lastPid = child.pid ?? 0;
    decodeStatsState.active++;
    decodeStatsState.maxActive = Math.max(decodeStatsState.maxActive, decodeStatsState.active);
    let done = false;
    const finish = (value: number[] | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      decodeStatsState.active--;
      resolve(value);
    };
    const timer = setTimeout(() => {
      decodeStatsState.killed++;
      child.kill("SIGKILL");
      finish(null);
    }, timeoutMs);
    const windows: number[] = [];
    let inWindow = 0;
    let peak = 0;
    let carry: Buffer | null = null;

    child.stdout.on("data", (chunk: Buffer) => {
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 2);
      for (let o = 0; o < usable; o += 2) {
        const v = Math.abs(buf.readInt16LE(o));
        if (v > peak) peak = v;
        if (++inWindow === WINDOW_SAMPLES) {
          windows.push(peak);
          inWindow = 0;
          peak = 0;
        }
      }
      carry = usable < buf.length ? buf.subarray(usable) : null;
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (inWindow > 0) windows.push(peak);
      finish(code === 0 ? windows : null);
    });
  }));
}
