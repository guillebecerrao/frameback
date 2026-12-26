/**
 * BL-118 — multicam lanes (docs/PROTOCOL.md §6.1): where each speaker's files sit in the deliverable, and their waveform
 * in deliverable time. Pure functions; the server (src/server/multicam.ts) adds files, probes and HTTP.
 *
 * A media ref is placed either by `at` (its file time 0 sits at `at` on the recording clock: mapped through the primary
 * cuts, the same ones the carry-over remap uses) or by explicit `segments`. A segment says: deliverable time
 * `[outStart, outEnd)` shows file time `srcStart + (t − outStart) × rate` (`rate` absent = 1; a sped-up cut has its own).
 */
import type { Waveform } from "./api.js";
import type { MulticamAudioRef, MulticamVideoRef } from "./multicam-schema.js";
import { primaryCuts } from "./remap.js";
import type { Timeline } from "./schema.js";

export interface MapSegment {
  outStart: number;
  outEnd: number;
  srcStart: number;
  rate?: number;
}

type Cuts = NonNullable<ReturnType<typeof primaryCuts>>;

const EPS = 1e-6;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** The recording clock when the sidecar does not name one: the single source name of the cuts, else null. */
export function defaultClock(cuts: Cuts | null): string | null {
  if (!cuts?.length) return null;
  const names = new Set(cuts.map((c) => c.name));
  return names.size === 1 ? cuts[0].name : null;
}

/**
 * Segments of a file that starts at `at` on `clock` and lasts `duration` (null: open-ended), through the cuts.
 * Without cuts on that clock nothing can be placed (see `placeable`): the result is empty, never a guess.
 */
export function mapThroughCuts(cuts: Cuts | null, clock: string | null, at: number, duration: number | null, _outDuration?: number | null): MapSegment[] {
  const fileEnd = duration == null ? Infinity : at + duration;
  if (!cuts?.length || clock == null) return [];
  const out: MapSegment[] = [];
  for (const c of cuts) {
    if (clock != null && c.name !== clock) continue;
    const lo = Math.max(c.srcStart, at);
    const hi = Math.min(c.srcEnd, fileEnd, c.srcStart + (c.end - c.start) * c.rate);
    if (hi - lo <= EPS) continue;
    const seg: MapSegment = { outStart: r3(c.start + (lo - c.srcStart) / c.rate), outEnd: r3(c.start + (hi - c.srcStart) / c.rate), srcStart: r3(lo - at), ...(c.rate !== 1 ? { rate: Math.round(c.rate * 1e4) / 1e4 } : {}) };
    // adjacent cuts that continue the same file are one segment (fewer boxes to draw)
    const prev = out[out.length - 1];
    const rate = prev?.rate ?? 1;
    if (prev && Math.abs(rate - (seg.rate ?? 1)) < 0.002 && Math.abs(prev.outEnd - seg.outStart) < 2e-3 && Math.abs(prev.srcStart + (prev.outEnd - prev.outStart) * rate - seg.srcStart) < 5e-3) prev.outEnd = seg.outEnd;
    else out.push(seg);
  }
  return out;
}

/**
 * Can this ref be placed in the deliverable? Explicit `segments` always can; an `at` ref needs at least one cut with
 * `source` on its clock (the producer gave cut times). A take that cuts on its clock simply do not use is placeable (it
 * maps to nothing); a ref with no cut times at all is not, and the UI says so instead of drawing it at a wrong time.
 */
export function placeable(ref: Pick<MulticamVideoRef | MulticamAudioRef, "segments" | "clock">, ctx: { cuts: Cuts | null; clock: string | null }): boolean {
  if (ref.segments) return true;
  const clock = ref.clock ?? ctx.clock;
  return clock != null && !!ctx.cuts?.some((c) => c.name === clock);
}

/** Segments of one media ref (explicit `segments` are sorted and clipped to the deliverable). */
export function refSegments(
  ref: Pick<MulticamVideoRef | MulticamAudioRef, "at" | "segments" | "clock">,
  ctx: { cuts: Cuts | null; clock: string | null; duration: number | null; outDuration: number | null },
): MapSegment[] {
  if (ref.segments) {
    const end = ctx.outDuration ?? Infinity;
    return ref.segments
      .filter((s) => s.outStart < end)
      .map((s) => ({ outStart: s.outStart, outEnd: Math.min(s.outEnd, end), srcStart: s.srcStart }))
      .sort((a, b) => a.outStart - b.outStart);
  }
  return mapThroughCuts(ctx.cuts, ref.clock ?? ctx.clock, ref.at ?? 0, ctx.duration, ctx.outDuration);
}

/** The cuts and default clock of a timeline, for `refSegments`. */
export function multicamContext(tl: Timeline): { cuts: Cuts | null; clock: string | null; outDuration: number | null } {
  const cuts = primaryCuts(tl);
  return { cuts, clock: tl.multicam?.clock ?? defaultClock(cuts), outDuration: tl.duration ?? null };
}

/** Duration of refs without one: until the next ref of the same speaker starts on the clock (open-ended for the last). */
export function fallbackDurations(refs: { at?: number }[]): (number | null)[] {
  return refs.map((r, i) => {
    if (r.at == null) return null;
    const next = refs.filter((o, j) => j !== i && o.at != null && o.at > r.at!).map((o) => o.at!);
    return next.length ? Math.min(...next) - r.at : null;
  });
}

/** One piece of a speaker's audio: fine peak windows of a file (`rate` per second of file time) and where it plays. */
export interface PeakPart {
  segments: MapSegment[];
  windows: ArrayLike<number>;
  rate: number;
  /** windows are divided by this and clamped to 1 (1 for producer peaks, already 0..1) */
  scale: number;
}

/**
 * The waveform of a speaker in deliverable time: `buckets` peaks over `duration` seconds. Each bucket takes the highest
 * file window that plays in it; time where nothing of this speaker plays is 0. Work is O(windows mapped + buckets).
 */
export function peaksToOutput(parts: PeakPart[], duration: number, buckets: number): Waveform {
  const peaks = new Float64Array(buckets);
  const w = duration / buckets;
  if (w > 0) {
    for (const part of parts) {
      const n = part.windows.length;
      const scale = part.scale > 0 ? part.scale : 1;
      for (const s of part.segments) {
        const b0 = Math.max(0, Math.floor(s.outStart / w));
        const b1 = Math.min(buckets, Math.ceil(s.outEnd / w));
        for (let b = b0; b < b1; b++) {
          const lo = Math.max(b * w, s.outStart);
          const hi = Math.min((b + 1) * w, s.outEnd);
          if (hi <= lo) continue;
          const speed = s.rate ?? 1;
          const i0 = Math.max(0, Math.floor((s.srcStart + (lo - s.outStart) * speed) * part.rate));
          const i1 = Math.min(n, Math.max(i0 + 1, Math.ceil((s.srcStart + (hi - s.outStart) * speed) * part.rate)));
          let peak = peaks[b];
          for (let i = i0; i < i1; i++) {
            const v = part.windows[i] / scale;
            if (v > peak) peak = v;
          }
          peaks[b] = peak;
        }
      }
    }
  }
  return {
    buckets,
    duration: r3(duration),
    peaks: Array.from(peaks, (p) => Math.round(Math.min(1, p) * 1000) / 1000),
  };
}
