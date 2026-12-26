/**
 * BL-168 — what changed since the previous version, in the time of the version being watched. Pure, no I/O.
 *
 * Both versions become a "round shape": pieces (stretches of a source, with a layout key) and graphics (anything with
 * an id drawn over them). A frozen timeline gives its primary cuts (key "") and the items of its other tracks; a live
 * round manifest gives its video layers (key = box + crop) and its clips and images.
 *
 * - an edge (a piece starting or ending) is a change when what is on screen just before and just after it does not
 *   match any moment of the previous version: trims, reorders, a moved start, a trimmed end;
 * - source the previous version did not use is new material; the same source in another box is a layout change;
 * - a graphic is matched by id (or by type + text at the position carried through the source) and is a change when it
 *   is new, moved beyond what its cut moved it, longer or shorter, or different (text, box, file); a removed one marks
 *   where it would be now.
 */
import type { Timeline } from "./schema.js";
import { primaryCuts } from "./remap.js";

export interface RoundPiece { name: string; key: string; start: number; end: number; srcStart: number; srcEnd: number }
export interface RoundGraphic { id: string; type: string; label: string; start: number; end: number; sig: string }
export interface RoundShape { duration: number; pieces: RoundPiece[]; graphics: RoundGraphic[] }
export type ChangeKind = "cut" | "layout" | "graphic";
export interface ChangeSpan { start: number; end: number; kinds: ChangeKind[]; notes: string[] }
export interface RoundChanges { before: number; after: number; spans: ChangeSpan[] }
/** GET /api/reviews/:rid/changes and GET /api/live/changes */
export interface RoundChangesView extends Partial<RoundChanges> {
  /** the previous version's name; null = none found */
  previous: string | null;
  reason?: "no_previous" | "no_timeline" | "too_large";
  spans: ChangeSpan[];
}

/** Past these, the comparison answers `too_large` instead of running (the server answers everyone from one thread). */
export const CHANGES_LIMITS = {
  /** pieces (cuts, video layers) and graphics per version: a 48-min episode has ~2000 cuts and ~900 subtitles */
  pieces: 5000, graphics: 5000,
  /** pieces on screen at one moment (a live round has at most 3 cameras), and uses of one source moment */
  overlap: 4, reuse: 32,
} as const;
const EPS = 0.01;
const TOL = 0.05;
const EDGE = 0.5;
const MERGE_GAP = 0.25;
const MAX_SPANS = 1000;
const CANDIDATES = 8;
const TWINS = 4;
const WALK = 256;
const NOT_GRAPHICS = new Set(["word", "speaker", "transition", "range", "cut"]);
const r3 = (n: number) => Math.round(n * 1000) / 1000;

class TooLarge extends Error {}

/**
 * Intervals [lo, hi) on one axis, answered by binary search: the axis is cut at every bound and each elementary
 * stretch keeps the list of intervals over it. More than `limit` at once throws TooLarge.
 */
class Axis<T> {
  private bounds: number[] = [];
  private states: T[][] = [];
  constructor(items: T[], lo: (x: T) => number, hi: (x: T) => number, limit: number) {
    const ev = items.filter((x) => hi(x) > lo(x)).flatMap((x) => [[lo(x), 1, x], [hi(x), -1, x]] as [number, number, T][]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const on = new Set<T>();
    for (let i = 0; i < ev.length; ) {
      const t = ev[i][0];
      for (; i < ev.length && ev[i][0] === t; i++) ev[i][1] > 0 ? on.add(ev[i][2]) : on.delete(ev[i][2]);
      if (on.size > limit) throw new TooLarge();
      this.bounds.push(t);
      this.states.push([...on]);
    }
  }
  private find(t: number): number {
    let a = 0, b = this.bounds.length - 1, k = -1;
    while (a <= b) { const m = (a + b) >> 1; if (this.bounds[m] <= t) { k = m; a = m + 1; } else b = m - 1; }
    return k;
  }
  /** what covers `t` */
  at(t: number): T[] {
    const k = this.find(t);
    return k < 0 ? [] : this.states[k];
  }
  /** what touches [a, b] (at most `max`) */
  over(a: number, b: number, max: number): T[] {
    const out = new Set<T>();
    for (let k = Math.max(0, this.find(a)); k < this.bounds.length && this.bounds[k] <= b && out.size < max; k++) for (const x of this.states[k]) out.add(x);
    return [...out].slice(0, max);
  }
}

/** The shape of a frozen timeline: its primary cuts and the items of its other tracks that are graphics. */
export function shapeOfTimeline(tl: Timeline): RoundShape {
  const cuts = primaryCuts(tl) ?? [];
  const cutItems = new Set(cuts.map((c) => c.item));
  const pieces = cuts.map((c) => ({ name: c.name, key: "", start: c.start, end: c.end, srcStart: c.srcStart, srcEnd: c.srcEnd }));
  const graphics: RoundGraphic[] = [];
  for (const t of tl.tracks) {
    if (t.id === "words" || t.id.startsWith("speaker-")) continue;
    for (const i of t.items) {
      if (cutItems.has(i) || NOT_GRAPHICS.has(i.type)) continue;
      if (graphics.length > CHANGES_LIMITS.graphics) break;
      graphics.push({ id: `${t.id}/${i.id}`, type: i.type, label: i.label ?? "", start: i.start, end: i.end ?? i.start, sig: i.meta ? JSON.stringify(i.meta) : "" });
    }
  }
  const last = pieces.reduce((m, p) => Math.max(m, p.end), 0);
  return { duration: tl.duration ?? last, pieces, graphics };
}

const rate = (p: RoundPiece) => (p.end > p.start ? (p.srcEnd - p.srcStart) / (p.end - p.start) : 1);
const srcAt = (p: RoundPiece, t: number) => p.srcStart + (t - p.start) * rate(p);
const outAt = (p: RoundPiece, s: number) => p.start + (s - p.srcStart) / rate(p);

interface Seen { name: string; key: string; src: number }

/** One version, indexed: what is on screen at a time, and where a source moment is used. */
class Indexed {
  readonly screen: Axis<RoundPiece>;
  private bySource = new Map<string, Axis<RoundPiece>>();
  private merged = new Map<string, [number, number][]>();
  constructor(readonly shape: RoundShape) {
    this.screen = new Axis(shape.pieces, (p) => p.start, (p) => p.end, CHANGES_LIMITS.overlap);
    const groups = new Map<string, RoundPiece[]>();
    for (const p of shape.pieces) for (const g of [p.name, `${p.name}\u0000${p.key}`]) groups.set(g, [...(groups.get(g) ?? []), p]);
    for (const [g, ps] of groups) {
      this.bySource.set(g, new Axis(ps, (p) => p.srcStart, (p) => p.srcEnd, CHANGES_LIMITS.reuse));
      const iv = ps.map((p) => [p.srcStart, p.srcEnd] as [number, number]).sort((x, y) => x[0] - y[0]);
      const m: [number, number][] = [];
      for (const [x, y] of iv) { const l = m[m.length - 1]; if (l && x <= l[1] + TOL) l[1] = Math.max(l[1], y); else m.push([x, y]); }
      this.merged.set(g, m);
    }
  }
  stateAt(t: number): Seen[] {
    if (t < 0 || t > this.shape.duration) return [];
    return this.screen.at(t).map((p) => ({ name: p.name, key: p.key, src: srcAt(p, t) }));
  }
  /** pieces showing source moment `s` of `name` (in box `key` when given) */
  using(name: string, s: number, key?: string): RoundPiece[] {
    return this.bySource.get(key === undefined ? name : `${name}\u0000${key}`)?.over(s - TOL, s + TOL, CANDIDATES) ?? [];
  }
  /** parts of source [a, b] of `name` (in box `key`) this version never shows */
  unused(name: string, a: number, b: number, key?: string): [number, number][] {
    const m = this.merged.get(key === undefined ? name : `${name}\u0000${key}`) ?? [];
    let lo = 0, hi = m.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (m[mid][1] < a) lo = mid + 1; else hi = mid; }
    const out: [number, number][] = [];
    let at = a;
    for (let k = lo, n = 0; k < m.length && m[k][0] <= b && n < WALK; k++, n++) {
      if (m[k][0] - at > TOL) out.push([at, m[k][0]]);
      at = Math.max(at, m[k][1]);
    }
    if (b - at > TOL) out.push([at, b]);
    return out;
  }
}

function sameState(a: Seen[], b: Seen[], keyed = true): boolean {
  if (a.length !== b.length) return false;
  const left = [...b];
  for (const x of a) {
    const i = left.findIndex((y) => y.name === x.name && (!keyed || y.key === x.key) && Math.abs(y.src - x.src) <= TOL);
    if (i < 0) return false;
    left.splice(i, 1);
  }
  return true;
}

/** Was the edge at `t` of `cur` already somewhere in `prev`? */
function edgeKnown(prev: Indexed, cur: Indexed, t: number, L: Seen[], R: Seen[]): boolean {
  for (const q of new Set([...cur.screen.at(t - EPS), ...cur.screen.at(t + EPS)])) {
    const s = srcAt(q, Math.min(Math.max(t, q.start), q.end));
    for (const p of prev.using(q.name, s, q.key)) {
      const T = outAt(p, s);
      if (sameState(prev.stateAt(T - EPS), L) && sameState(prev.stateAt(T + EPS), R)) return true;
    }
  }
  // the very start and the very end of both versions
  return (!L.length && !R.length) || (!L.length && sameState(prev.stateAt(EPS), R)) || (!R.length && sameState(prev.stateAt(prev.shape.duration - EPS), L));
}

/** Where a moment of `from` is in `to`, through the source; null when its material is gone. */
function carry(from: Indexed, to: Indexed, T: number): number | null {
  for (const p of from.screen.at(Math.min(Math.max(T, 0), Math.max(0, from.shape.duration - EPS)))) {
    const s = srcAt(p, T);
    const same = to.using(p.name, s);
    const q = same.find((x) => x.key === p.key) ?? same[0];
    if (q) return outAt(q, s);
  }
  return null;
}

function tooLarge(s: RoundShape): boolean {
  return s.pieces.length > CHANGES_LIMITS.pieces || s.graphics.length > CHANGES_LIMITS.graphics;
}

/** The comparison as the routes answer it: `too_large` past CHANGES_LIMITS (checked before any work). */
export function changesView(previous: string, before: RoundShape, after: RoundShape): RoundChangesView {
  if (tooLarge(before) || tooLarge(after)) return { previous, reason: "too_large", spans: [] };
  try {
    return { previous, ...diffRounds(before, after) };
  } catch (e) {
    if (e instanceof TooLarge) return { previous, reason: "too_large", spans: [] };
    throw e;
  }
}

/** Throws TooLarge past the overlap limits; use `changesView`, which also checks the sizes first. */
export function diffRounds(prevShape: RoundShape, curShape: RoundShape): RoundChanges {
  const prev = new Indexed(prevShape);
  const cur = new Indexed(curShape);
  const spans: ChangeSpan[] = [];
  const add = (start: number, end: number, kind: ChangeKind, note: string) => {
    const s = Math.max(0, start), e = Math.min(curShape.duration, Math.max(end, start));
    if (e >= s) spans.push({ start: r3(s), end: r3(e), kinds: [kind], notes: [note] });
  };

  // edges
  const times = [...new Set(curShape.pieces.flatMap((p) => [r3(p.start), r3(p.end)]))].sort((a, b) => a - b);
  for (const t of times) {
    const L = cur.stateAt(t - EPS), R = cur.stateAt(t + EPS);
    if (sameState(L, R)) continue; // continuous: not a visible edge
    if (edgeKnown(prev, cur, t, L, R)) continue;
    const layout = L.length > 0 && sameState(L, R, false);
    add(t - EDGE, t + EDGE, layout ? "layout" : "cut", layout ? "layout changed" : "cut changed");
  }

  // new material and layout
  for (const q of curShape.pieces) {
    for (const [s, e] of prev.unused(q.name, q.srcStart, q.srcEnd)) add(outAt(q, s), outAt(q, e), "cut", "new material");
    const fresh = prev.unused(q.name, q.srcStart, q.srcEnd);
    for (const [s, e] of prev.unused(q.name, q.srcStart, q.srcEnd, q.key)) {
      // used before, but not in this box: subtract what is new material
      let at = s;
      for (const [a, b] of fresh) {
        if (b <= at || a >= e) continue;
        if (a - at > TOL) add(outAt(q, at), outAt(q, a), "layout", "layout changed");
        at = Math.max(at, b);
      }
      if (e - at > TOL) add(outAt(q, at), outAt(q, e), "layout", "layout changed");
    }
  }

  // graphics
  const byId = new Map(prevShape.graphics.map((g) => [g.id, g]));
  const byText = new Map<string, RoundGraphic[]>();
  for (const g of prevShape.graphics) {
    const k = `${g.type}\u0000${g.label}`;
    const list = byText.get(k);
    if (list) list.push(g); else byText.set(k, [g]);
  }
  for (const list of byText.values()) list.sort((a, b) => a.start - b.start);
  const used = new Set<RoundGraphic>();
  const where = (g: RoundGraphic) => carry(prev, cur, g.start) ?? g.start;
  const differs = (p: RoundGraphic, c: RoundGraphic) => {
    if (p.label !== c.label || p.sig !== c.sig) return "changed";
    if (Math.abs(where(p) - c.start) > TOL) return "moved";
    if (Math.abs(p.end - p.start - (c.end - c.start)) > TOL) return "changed";
    return null;
  };
  /** graphics with the same type and text near where `c` was in the previous version (a few on each side) */
  const twins = (c: RoundGraphic): RoundGraphic[] => {
    const list = byText.get(`${c.type}\u0000${c.label}`);
    if (!list) return [];
    const T = carry(cur, prev, c.start) ?? c.start;
    let lo = 0, hi = list.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (list[m].start < T) lo = m + 1; else hi = m; }
    return list.slice(Math.max(0, lo - TWINS), lo + TWINS);
  };
  const name = (g: RoundGraphic) => `${g.type}${g.label ? ` ${g.label.slice(0, 40)}` : ""}`;
  for (const c of curShape.graphics) {
    const p = byId.get(c.id);
    const same = p && p.type === c.type ? p : undefined;
    if (same && !differs(same, c)) { used.add(same); continue; }
    const twin = twins(c).find((g) => !used.has(g) && !differs(g, c));
    if (twin) { used.add(twin); continue; }
    if (same) { used.add(same); add(c.start, c.end, "graphic", `${name(c)} ${differs(same, c)}`); }
    else add(c.start, c.end, "graphic", `${name(c)} new`);
  }
  for (const p of prevShape.graphics) {
    if (used.has(p)) continue;
    const at = carry(prev, cur, p.start);
    if (at != null) add(at, at + Math.min(1, Math.max(0, p.end - p.start)), "graphic", `${name(p)} removed`);
  }

  return { before: r3(prevShape.duration), after: r3(curShape.duration), spans: merge(spans) };
}

function merge(spans: ChangeSpan[]): ChangeSpan[] {
  const out: ChangeSpan[] = [];
  for (const s of spans.sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end + MERGE_GAP) {
      last.end = Math.max(last.end, s.end);
      for (const k of s.kinds) if (!last.kinds.includes(k)) last.kinds.push(k);
      for (const n of s.notes) if (!last.notes.includes(n) && last.notes.length < 4) last.notes.push(n);
    } else out.push({ ...s, kinds: [...s.kinds], notes: [...s.notes] });
  }
  return out.slice(0, MAX_SPANS);
}
