/**
 * BL-126 — which stretches of a long video other pieces of its project use (docs/PROTOCOL.md §9.14). Pure functions; the
 * server (src/server/reel-usage.ts) adds files, versions and HTTP.
 *
 * Both timelines place their cuts on the same recording clock (`source {name, start, end}`), so a use is an overlap of
 * source ranges with the same source name, mapped to the long video's output time. Material the long video cut out
 * overlaps nothing and gives nothing. Cuts come from `primaryCuts`, the same ones the remap and the multicam lanes use
 * (any item of the `cuts` track that carries `source`, whatever its `type`).
 */
import { primaryCuts } from "./remap.js";
import type { Timeline } from "./schema.js";

/** One cut: recording time [srcStart, srcEnd) of `name` plays at output time [start, end). Speed = the two lengths. */
export interface SourceCut {
  name: string;
  srcStart: number;
  srcEnd: number;
  start: number;
  end: number;
}

export interface PieceCuts {
  /** output duration of the piece (seconds) */
  duration: number;
  cuts: SourceCut[];
}

export interface Stretch {
  start: number;
  end: number;
}

/** A piece is compared as "long vs short" only when it lasts at least this many times the other one. */
export const LONG_RATIO = 2;
/** A piece with at least this share of its source material inside a longer piece is cut from it: it is not a long video. */
export const DERIVED_SHARE = 0.5;
/** Uses of one piece closer than this (seconds) are one stretch; what is left shorter than it is a rounding sliver. */
const JOIN_S = 0.1;

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** The cuts of a timeline with usable source times, or null when it has none. */
export function pieceCuts(tl: Timeline | null | undefined): PieceCuts | null {
  const cuts = (primaryCuts(tl) ?? [])
    .filter((c) => c.srcEnd > c.srcStart)
    .map(({ name, srcStart, srcEnd, start, end }) => ({ name, srcStart, srcEnd, start, end }));
  if (!cuts.length) return null;
  return { duration: tl!.duration ?? Math.max(...cuts.map((c) => c.end)), cuts };
}

function join(list: Stretch[], gap: number): Stretch[] {
  const out: Stretch[] = [];
  for (const s of [...list].sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && s.start - last.end <= gap) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

/** Stretches of `long` (its output time) whose source material `piece` also uses, in order, never overlapping. */
export function usedStretches(long: PieceCuts, piece: PieceCuts): Stretch[] {
  const hits: Stretch[] = [];
  for (const l of long.cuts) {
    const rate = (l.end - l.start) / (l.srcEnd - l.srcStart); // output seconds per source second (1 = normal speed)
    for (const p of piece.cuts) {
      if (p.name !== l.name) continue;
      const lo = Math.max(l.srcStart, p.srcStart);
      const hi = Math.min(l.srcEnd, p.srcEnd);
      if (hi > lo) hits.push({ start: l.start + (lo - l.srcStart) * rate, end: l.start + (hi - l.srcStart) * rate });
    }
  }
  return join(hits, JOIN_S)
    .filter((s) => s.end - s.start >= JOIN_S)
    .map((s) => ({ start: r3(s.start), end: r3(s.end) }));
}

/** Share (0..1) of the source material of `piece` that `other` also has. */
export function sharedShare(piece: PieceCuts, other: PieceCuts): number {
  let total = 0;
  let shared = 0;
  for (const name of new Set(piece.cuts.map((c) => c.name))) {
    const ranges = (p: PieceCuts) => join(p.cuts.filter((c) => c.name === name).map((c) => ({ start: c.srcStart, end: c.srcEnd })), 0);
    const theirs = ranges(other);
    for (const a of ranges(piece)) {
      total += a.end - a.start;
      for (const b of theirs) shared += Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
    }
  }
  return total > 0 ? shared / total : 0;
}

/**
 * The uses to show on `target`, one entry per piece that uses it; empty when `target` is not a long video.
 *
 * Long video = a piece whose material clearly shorter pieces reuse (`LONG_RATIO`) and which is not itself mostly cut
 * from a longer one (`DERIVED_SHARE`). So two reels that share a moment show nothing on each other, and neither does a
 * reel with a teaser cut from it when both come from the same long video. Names (`yt`, `reel`) are never looked at.
 */
export function usesOf<T extends { cuts: PieceCuts }>(target: PieceCuts, others: T[]): { piece: T; stretches: Stretch[] }[] {
  const longer = (a: PieceCuts, b: PieceCuts) => a.duration >= LONG_RATIO * b.duration;
  if (others.some((o) => longer(o.cuts, target) && sharedShare(target, o.cuts) >= DERIVED_SHARE)) return [];
  return others
    .filter((o) => longer(target, o.cuts))
    .map((piece) => ({ piece, stretches: usedStretches(target, piece.cuts) }))
    .filter((u) => u.stretches.length > 0);
}
