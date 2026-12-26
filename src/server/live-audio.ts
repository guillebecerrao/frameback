/**
 * BL-174 — the audio tracks of a live version (PROTOCOL §9.14.5): the manifest's list, the gain curve, the part of a
 * window's ffmpeg graph that sums them, what an approval freezes and the waveform of one track.
 *
 * Times are seconds of the version; `srcStart` is in the file's own clock. The sum is computed on the 48 kHz sample grid
 * of the version, so a window and the next one meet on the same sample with the same gain. As in live.ts, only validated
 * numbers and our own templates reach the graph.
 */
import path from "node:path";

export const AUDIO_LIMITS = {
  tracks: 8, clips: 500, gainKeys: 5000, label: 80, gainMin: -60, gainMax: 12,
  /** audio inputs of one ffmpeg run (apart from the video ones): the engine shortens a window that needs more */
  inputs: 32,
} as const;

export const AUDIO_EXT: Record<string, string> = { ".m4a": "mov", ".mp4": "mov", ".aac": "aac", ".wav": "wav", ".mp3": "mp3" };

const RATE = 48_000;
/** Largest forward jump in a file (seconds) still read through instead of opening it again. */
const REUSE_GAP = 3;
/** How much earlier than the first wanted sample a file is opened. */
const PREROLL = 0.3;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/**
 * Every source as stereo. Mono goes to both channels at gain 1 (a player plays it so), not at the -3 dB of ffmpeg's own
 * upmix; more than two channels take ffmpeg's standard downmix. `pan` reads a channel the input lacks as silence.
 */
const STEREO = "aformat=sample_fmts=fltp:channel_layouts=mono|stereo,pan=stereo|c0=FL+FC|c1=FR+FC";

export interface LiveClip { start: number; end: number; srcStart: number }
export type GainKey = [t: number, db: number];
export interface LiveTrack {
  id: string;
  label: string;
  /** as the manifest writes it (the render declares it back) */
  path: string;
  /** absolute, checked path */
  file: string;
  demux: string;
  /** the group an option turns on and off */
  group?: string;
  /** BL-176: dB the owner added to the whole track; not part of the manifest */
  volume?: number;
  /** sorted by start, never overlapping */
  clips: LiveClip[];
  gain: GainKey[];
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const isDb = (v: unknown): v is number => num(v) && v >= AUDIO_LIMITS.gainMin && v <= AUDIO_LIMITS.gainMax;

export interface TrackChecks {
  problems: string[];
  warnings: string[];
  /** the latest time a clip or a gain key may name, and the latest second of a file */
  maxTime: number;
  maxSource: number;
  /** resolves a path of the manifest with its guard; null (and a problem) when refused */
  file: (rel: unknown, what: string) => Promise<string | null>;
}

/** The `master` of a manifest whose `audio` is a list. */
export function parseMaster(raw: unknown, problems: string[]): number {
  if (raw === undefined) return 0;
  if (isDb(raw)) return raw;
  problems.push(`master must be dB from ${AUDIO_LIMITS.gainMin} to ${AUDIO_LIMITS.gainMax}`);
  return 0;
}

/** The tracks of `audio` as a list; pushes every problem found. */
export async function parseTracks(raw: unknown[], checks: TrackChecks): Promise<LiveTrack[]> {
  const { problems, warnings, file, maxTime, maxSource } = checks;
  const unknown = (o: Record<string, unknown>, allowed: string[], where: string) => {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) warnings.push(`${where}: unknown key '${k.slice(0, 40)}' ignored`);
  };
  if (!raw.length || raw.length > AUDIO_LIMITS.tracks) {
    problems.push(`audio as a list has 1 to ${AUDIO_LIMITS.tracks} tracks`);
    return [];
  }
  const count = (key: "clips" | "gain") => raw.reduce<number>((n, t) => { const v = obj(t)[key]; return n + (Array.isArray(v) ? v.length : 0); }, 0);
  if (count("clips") > AUDIO_LIMITS.clips) problems.push(`at most ${AUDIO_LIMITS.clips} audio clips in all`);
  if (count("gain") > AUDIO_LIMITS.gainKeys) problems.push(`at most ${AUDIO_LIMITS.gainKeys} gain keys in all`);
  if (problems.length) return [];

  const out: LiveTrack[] = [];
  const ids = new Set<string>();
  for (const [i, t] of raw.entries()) {
    const where = `audio[${i}]`;
    const T = obj(t);
    const before = problems.length;
    unknown(T, ["id", "label", "path", "group", "clips", "gain"], where);
    if (typeof T.id !== "string" || !ID.test(T.id) || ids.has(T.id)) problems.push(`${where}: id is required and unique (letters, digits, _ . -)`);
    else ids.add(T.id);
    if (typeof T.label !== "string" || !T.label.trim() || T.label.length > AUDIO_LIMITS.label || /[\p{Cc}\p{Bidi_Control}]/u.test(T.label)) {
      problems.push(`${where}: label must be 1 to ${AUDIO_LIMITS.label} characters of plain text`);
    }
    if (T.group !== undefined && !(typeof T.group === "string" && ID.test(T.group))) problems.push(`${where}: group must be 1 to 64 letters, digits, _ . -`);
    const abs = await file(T.path, where);
    const demux = abs ? AUDIO_EXT[path.extname(abs).toLowerCase()] : undefined;
    if (abs && !demux) problems.push(`${where}: use .m4a, .mp4, .aac, .wav or .mp3`);

    const clips: LiveClip[] = [];
    if (!Array.isArray(T.clips)) problems.push(`${where}: clips must be a list of {start, end, srcStart}`);
    else for (const [j, c] of T.clips.entries()) {
      const C = obj(c);
      unknown(C, ["start", "end", "srcStart"], `${where} clip ${j}`);
      if (num(C.start) && num(C.end) && num(C.srcStart) && C.start >= 0 && C.end > C.start && C.end <= maxTime && C.srcStart >= 0 && C.srcStart <= maxSource) {
        clips.push({ start: C.start, end: C.end, srcStart: C.srcStart });
      } else problems.push(`${where} clip ${j}: needs 0 <= start < end (at most ${maxTime}) and srcStart >= 0`);
    }
    clips.sort((a, b) => a.start - b.start);
    if (clips.some((c, j) => j > 0 && c.start < clips[j - 1].end - 1e-9)) problems.push(`${where}: clips of one track must not overlap (to cross them, use two tracks)`);

    const gain: GainKey[] = [];
    if (T.gain !== undefined && !Array.isArray(T.gain)) problems.push(`${where}: gain must be a list of [seconds, dB]`);
    else for (const [j, k] of ((T.gain as unknown[] | undefined) ?? []).entries()) {
      if (!Array.isArray(k) || k.length !== 2 || !num(k[0]) || Math.abs(k[0]) > maxTime || !isDb(k[1])) {
        problems.push(`${where} gain ${j}: must be [seconds, dB from ${AUDIO_LIMITS.gainMin} to ${AUDIO_LIMITS.gainMax}]`);
      } else if (gain.length && k[0] <= gain[gain.length - 1][0]) problems.push(`${where} gain ${j}: times must go strictly forward`);
      else gain.push([k[0], k[1]]);
      if (problems.length >= 50) break;
    }
    if (problems.length === before && abs && demux) {
      out.push({ id: T.id as string, label: T.label as string, path: T.path as string, file: abs, demux, ...(T.group ? { group: T.group as string } : {}), clips, gain });
    }
  }
  return out;
}

// ------------------------------------------------------------------- gain --

/** dB of the curve at `t`: linear between keys, ends held; without keys 0 dB. */
export function gainAt(keys: GainKey[], t: number): number {
  if (!keys.length) return 0;
  // the first key after t
  let lo = 0, hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (keys[mid][0] <= t) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return keys[0][1];
  if (lo === keys.length) return keys[lo - 1][1];
  const [t0, v0] = keys[lo - 1], [t1, v1] = keys[lo];
  return v0 + ((v1 - v0) * (t - t0)) / (t1 - t0);
}

/** Linear amplitude of a dB value; the bottom of the scale is silence. */
export const amplitude = (db: number) => (db <= AUDIO_LIMITS.gainMin ? 0 : 10 ** (db / 20));

/** Lowest and highest dB of the curve in [a, b]. */
function gainRange(keys: GainKey[], a: number, b: number): [number, number] {
  let lo = Math.min(gainAt(keys, a), gainAt(keys, b)), hi = Math.max(gainAt(keys, a), gainAt(keys, b));
  for (const [t, v] of keys) if (t > a && t < b) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  return [lo, hi];
}

const n9 = (v: number) => String(Math.round(v * 1e9) / 1e9);

/**
 * The amplitude of the curve over [a, b] as an ffmpeg expression of `ld(1)` (seconds of the version). Only the keys that
 * window needs, in a balanced tree of `if`: the depth and the cost per sample grow with log2 of the keys.
 */
function gainExpr(keys: GainKey[], a: number, b: number): string {
  let i0 = 0;
  while (i0 + 1 < keys.length && keys[i0 + 1][0] <= a) i0++;
  let i1 = i0;
  while (i1 + 1 < keys.length && keys[i1][0] < b) i1++;
  const flat = (v: number) => n9(amplitude(v));
  const spans: { until: number; e: string }[] = [{ until: keys[i0][0], e: flat(keys[i0][1]) }];
  for (let i = i0; i < i1; i++) {
    const [t0, v0] = keys[i], [t1, v1] = keys[i + 1];
    const e = v0 === v1 ? flat(v0)
      : `(0*st(2,(${n9(v0)})+(${n9((v1 - v0) / (t1 - t0))})*(ld(1)-(${n9(t0)})))+gt(ld(2),${AUDIO_LIMITS.gainMin})*exp(ld(2)*${n9(Math.LN10 / 20)}))`;
    spans.push({ until: t1, e });
  }
  spans.push({ until: Infinity, e: flat(keys[i1][1]) });
  const tree = (lo: number, hi: number): string => {
    if (hi - lo === 1) return spans[lo].e;
    const mid = (lo + hi) >> 1;
    return `if(lt(ld(1),${n9(spans[mid - 1].until)}),${tree(lo, mid)},${tree(mid, hi)})`;
  };
  return tree(0, spans.length);
}

// ------------------------------------------------------------------- graph --

/** A stretch of a clip inside a window, in samples: at `at` of the version, `n` samples from sample `from` of the file. */
interface AudioPiece { at: number; n: number; from: number }
/** One ffmpeg input: consecutive clips of one track read forward through the file. */
export interface AudioGroup { track: LiveTrack; pieces: AudioPiece[] }

const sample = (t: number) => Math.round(t * RATE);

/** The inputs a window [t0, t1) needs: the clips that sound in it (a silent stretch of the curve opens nothing). */
export function planAudio(tracks: LiveTrack[], master: number, t0: number, t1: number): AudioGroup[] {
  const groups: AudioGroup[] = [];
  if (amplitude(master) === 0) return groups;
  for (const track of tracks) {
    let last: AudioGroup | undefined;
    for (const c of track.clips) {
      const a = Math.max(c.start, t0), b = Math.min(c.end, t1);
      const at = sample(a), n = sample(b) - at;
      if (n <= 0 || (track.gain.length && gainRange(track.gain, a, b)[1] <= AUDIO_LIMITS.gainMin)) continue;
      const piece: AudioPiece = { at, n, from: sample(c.srcStart) + at - sample(c.start) };
      const prev = last?.pieces[last.pieces.length - 1];
      const jump = prev ? piece.from - (prev.from + prev.n) : -1;
      if (last && jump >= 0 && jump <= REUSE_GAP * RATE) last.pieces.push(piece);
      else groups.push((last = { track, pieces: [piece] }));
    }
  }
  return groups;
}

/**
 * The inputs and chains that sum the tracks over the window [t0, t1) into `[aout]`. `silence` is a chain's label that
 * lasts the window; `first` is the index of the first input added here. The first `before` samples get negative times.
 */
export function audioGraph(tracks: LiveTrack[], master: number, t0: number, t1: number, first: number, silence: string, before = 0): { args: string[]; chains: string[] } {
  const args: string[] = [];
  const chains: string[] = [];
  const mixed: string[] = [];
  const start = sample(t0);
  planAudio(tracks, master, t0, t1).forEach(({ track, pieces }, i) => {
    const k = first + i;
    const head = pieces[0], tail = pieces[pieces.length - 1];
    // opened a little early (the decoder and the resampler settle), on a tenth of a second: a whole number of samples at
    // every usual rate, so every window resamples on the same grid
    const ss = Math.max(0, Math.floor((head.from / RATE - PREROLL) * 10)) / 10;
    args.push("-protocol_whitelist", "file", "-threads", "1", "-f", track.demux, "-ss", ss.toFixed(3), "-t", ((tail.from + tail.n) / RATE - ss + 0.2).toFixed(3), "-i", `file:${track.file}`);
    const split = pieces.length > 1 ? `,asplit=${pieces.length}` : "";
    const read = pieces.map((_, j) => `[a${i}_${j}]`);
    // `first_pts`: a seek into AAC in MP4 starts at the next packet and says so in its timestamps; sample 0 here is `ss`
    chains.push(`[${k}:a:0]aresample=${RATE}:first_pts=0,${STEREO},asetpts=N/SR/TB${split}${read.join("")}`);
    let done = head.at;
    pieces.forEach((p, j) => {
      const skip = p.from - sample(ss);
      // padded to its length: a clip past the end of its file is silence, and what follows stays in place
      let chain = `${read[j]}atrim=start_sample=${skip}:end_sample=${skip + p.n},asetpts=N/SR/TB,apad=whole_len=${p.n},atrim=end_sample=${p.n}`;
      if (p.at > done) chain += `,adelay=${p.at - done}S:all=1`;
      chains.push(`${chain}[p${i}_${j}]`);
      done = p.at + p.n;
    });
    const parts = pieces.map((_, j) => `[p${i}_${j}]`).join("");
    const ops = [pieces.length > 1 ? `concat=n=${pieces.length}:v=0:a=1` : "anull", "asetpts=N/SR/TB"];
    const [a, b] = [head.at / RATE, done / RATE];
    const [lo, hi] = gainRange(track.gain, a, b);
    if (lo !== hi) {
      const at = `0*st(1,(n+${head.at})/${RATE})+`;
      const e = gainExpr(track.gain, a, b);
      ops.push(`aeval=exprs='val(0)*(${at}${e})|val(1)*(${at}${e})':c=same`, "aformat=sample_fmts=fltp");
    }
    // the owner's volume (BL-176) is a factor on top: where the producer's gain is silence it stays silence
    const level = (lo === hi ? amplitude(lo) : 1) * 10 ** ((track.volume ?? 0) / 20);
    if (level !== 1) ops.push(`volume=${n9(level)}:precision=float`);
    if (head.at > start) ops.push(`adelay=${head.at - start}S:all=1`);
    chains.push(`${parts}${ops.join(",")}[m${i}]`);
    mixed.push(`[m${i}]`);
  });
  const out = [mixed.length ? `[${silence}]${mixed.join("")}amix=inputs=${mixed.length + 1}:duration=longest:normalize=0` : `[${silence}]anull`];
  if (master !== 0 && mixed.length) out.push(`volume=${n9(amplitude(master))}:precision=float`);
  out.push(`atrim=end_sample=${sample(t1) - start}`);
  if (before) out.push(`asetpts=(N-${before})/SR/TB`);
  chains.push(`${out.join(",")}[aout]`);
  return { args, chains };
}

// ------------------------------------------------------------- declaration --

/** What an approval freezes and a render declares back in `audioTracks` of its sidecar. */
export interface AudioDeclaration {
  master: number;
  tracks: { id: string; path: string; clips: LiveClip[]; gain: GainKey[]; volume?: number }[];
}

export function declarationOf(tracks: LiveTrack[], master: number): AudioDeclaration {
  return { master, tracks: tracks.map(({ id, path, clips, gain, volume }) => ({ id, path, clips, gain, volume: volume ?? 0 })) };
}

const near = (a: unknown, b: number) => num(a) && Math.abs(a - b) <= 1e-6;

/** How a render's `audioTracks` differs from what was approved, in words that name the track; null when it matches. */
export function declarationDiffers(approved: AudioDeclaration, declared: unknown): string | null {
  const d = obj(declared);
  if (!Array.isArray(d.tracks)) return "its sidecar has no audioTracks with a list of tracks";
  if (!near(d.master ?? 0, approved.master)) return `master should be ${approved.master} dB`;
  const left = new Map(approved.tracks.map((t) => [t.id, t]));
  for (const raw of d.tracks as unknown[]) {
    const t = obj(raw);
    const id = String(t.id).slice(0, 64);
    const want = left.get(id);
    if (!want) return `track '${id}' is not one of the approved ones (or appears twice)`;
    left.delete(id);
    if (t.path !== want.path) return `track '${id}': path should be '${want.path}'`;
    const clips = Array.isArray(t.clips) ? (t.clips as unknown[]).map(obj).sort((a, b) => Number(a.start) - Number(b.start)) : null;
    if (!clips || clips.length !== want.clips.length || !want.clips.every((c, i) => near(clips[i].start, c.start) && near(clips[i].end, c.end) && near(clips[i].srcStart, c.srcStart))) {
      return `track '${id}': its clips are not the approved ones`;
    }
    const gain = t.gain === undefined ? [] : t.gain;
    if (!Array.isArray(gain) || gain.length !== want.gain.length || !want.gain.every(([at, db], i) => Array.isArray(gain[i]) && gain[i].length === 2 && near(gain[i][0], at) && near(gain[i][1], db))) {
      return `track '${id}': its gain is not the approved one`;
    }
    if (!near(t.volume ?? 0, want.volume ?? 0)) return `track '${id}': volume should be ${want.volume ?? 0} dB`;
  }
  const missing = left.keys().next().value;
  return missing === undefined ? null : `track '${missing}' is missing`;
}

// ---------------------------------------------------------------- waveform --

/**
 * The 10 ms peak windows of a track in seconds of the version: its file's windows (`fine`) placed by its clips, each
 * scaled by the track's own gain.
 */
export function trackPeaks(fine: ArrayLike<number>, track: Pick<LiveTrack, "clips" | "gain">, duration: number, rate: number): number[] {
  const out = new Array<number>(Math.ceil(duration * rate - 1e-6)).fill(0);
  for (const c of track.clips) {
    for (let i = Math.max(0, Math.round(c.start * rate)); i < Math.min(out.length, Math.round(c.end * rate)); i++) {
      const j = Math.round((c.srcStart - c.start) * rate) + i;
      if (j >= 0 && j < fine.length) out[i] = fine[j] * amplitude(gainAt(track.gain, (i + 0.5) / rate));
    }
  }
  return out;
}
