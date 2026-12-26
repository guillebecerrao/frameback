/**
 * BL-118 — multicam lanes in the browser: which thumbnail tile to draw at a deliverable time, which waveform resolution to
 * ask for, lane colours and the collapsed state. Pure, so the desktop and the phone timelines share it.
 */
import type { MulticamLaneView, MulticamView } from "@core/api";

export type LaneSource = Pick<MulticamLaneView["sources"][number], "index" | "segments" | "ok">;
type Seg = LaneSource["segments"][number];

/** The smallest server step that is at least the file time one thumbnail spans on screen (else the largest). */
export function pickStep(secondsPerThumb: number, steps: readonly number[]): number {
  for (const s of steps) if (s >= secondsPerThumb) return s;
  return steps[steps.length - 1];
}

/** The segment of a lane showing deliverable time `t`, with the file time there; null in a gap. */
export function sourceAt(sources: LaneSource[], t: number): { source: LaneSource; seg: Seg; fileT: number } | null {
  for (const source of sources) {
    if (!source.ok) continue;
    for (const seg of source.segments) if (t >= seg.outStart && t < seg.outEnd) return { source, seg, fileT: seg.srcStart + (t - seg.outStart) * (seg.rate ?? 1) };
  }
  return null;
}

export interface Tile {
  /** slot number (stable React key) */
  k: number;
  /** deliverable time where the tile is drawn */
  start: number;
  /** thumbnail strip URL and tile position in it */
  url: string;
  tile: number;
}

/**
 * Tiles of one lane for the window `[t0, t1]`: one slot every `slotDur` seconds of deliverable time; a slot in a gap has
 * no tile. `who` is `video` (the deliverable) or `<speaker>.<source index>`.
 */
export function laneTiles(
  rid: string, speaker: string | null, sources: LaneSource[], t0: number, t1: number, slotDur: number, step: number, perSheet: number, duration: number,
): Tile[] {
  if (!(slotDur > 0)) return [];
  const out: Tile[] = [];
  const k0 = Math.max(0, Math.floor(t0 / slotDur));
  const k1 = Math.min(Math.ceil(duration / slotDur), Math.ceil(t1 / slotDur));
  for (let k = k0; k < k1; k++) {
    const mid = Math.min(duration, (k + 0.5) * slotDur);
    const hit = sourceAt(sources, mid);
    if (!hit) continue;
    const idx = Math.max(0, Math.floor(hit.fileT / step)); // floor: never past the end of the file
    const who = speaker == null ? "video" : `${speaker}.${hit.source.index}`;
    out.push({ k, start: k * slotDur, url: thumbUrl(rid, who, step, Math.floor(idx / perSheet)), tile: idx % perSheet });
  }
  return out;
}

export const thumbUrl = (rid: string, who: string, step: number, n: number) =>
  `/media/${encodeURIComponent(rid)}/thumbs/${who}/${step}/${n}`;

/** The deliverable as a lane of its own (identity mapping) for the filmstrip. */
export const deliverableSources = (duration: number): LaneSource[] => [{ index: 0, ok: true, segments: [{ outStart: 0, outEnd: duration, srcStart: 0 }] }];

/** Covered stretches of a lane inside `[t0, t1]` (the gaps are what is between them). */
export function coverage(sources: LaneSource[], t0: number, t1: number): Seg[] {
  const out: Seg[] = [];
  for (const s of sources) if (s.ok) for (const seg of s.segments) if (seg.outEnd >= t0 && seg.outStart <= t1) out.push(seg);
  return out.sort((a, b) => a.outStart - b.outStart);
}

/**
 * Waveform resolution for a zoom: a power of two of buckets close to one per pixel of the whole timeline, so zooming
 * refetches only a few levels (and the phone never downloads more than it can draw).
 */
export function waveBuckets(duration: number, pps: number, max = 30_000): number {
  const want = Math.max(256, Math.ceil(duration * pps));
  return Math.min(max, 2 ** Math.ceil(Math.log2(want)));
}

const COLLAPSED_KEY = "frameback.multicamCollapsed";
export function readCollapsed(): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
    return new Set(Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}
export function saveCollapsed(s: Set<string>): void {
  try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...s])); } catch { /* storage unavailable */ }
}

/** The lanes in display order: people first (as declared), then screens. */
export const orderedLanes = (view: MulticamView): MulticamLaneView[] =>
  [...view.speakers.filter((s) => s.kind !== "screen"), ...view.speakers.filter((s) => s.kind === "screen")];

/** What a lane says when some of its takes (or its audio) cannot be placed: the producer gave no cut times. Null: all placed. */
export function unplacedNotice(lane: Pick<MulticamLaneView, "unplaced" | "sources">): string | null {
  if (!lane.unplaced) return null;
  const takes = lane.sources.length;
  const unplacedTakes = lane.sources.filter((s) => !s.placed).length;
  if (takes > 0 && unplacedTakes === takes) return `Can't place ${takes === 1 ? "this take" : "these takes"}: the producer gave no cut times`;
  return `${lane.unplaced} of this lane's media can't be placed: the producer gave no cut times`;
}
