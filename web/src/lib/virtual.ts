/** Windowing for timeline lanes: a words track can hold tens of thousands of items, only the visible ones render. */
import type { TimelineItem, TimelineTrack } from "@core/schema";

export interface IndexedTrack {
  track: TimelineTrack;
  /** items sorted by start */
  items: TimelineItem[];
  /** effective end of each item (markers and point items end where they start) */
  ends: number[];
  /** running maximum of `ends`: monotonic, so the first visible item is found by binary search */
  maxEnd: number[];
}

export const itemEnd = (it: TimelineItem): number => (it.end != null && it.end > it.start ? it.end : it.start);

export function indexTrack(track: TimelineTrack): IndexedTrack {
  const items = [...track.items].sort((a, b) => a.start - b.start);
  const ends = items.map(itemEnd);
  const maxEnd: number[] = [];
  let m = -Infinity;
  for (const e of ends) maxEnd.push((m = Math.max(m, e)));
  return { track, items, ends, maxEnd };
}

/** First index in [0, n) where pred(i) is true, assuming pred is monotonic (false… then true…). */
function firstWhere(n: number, pred: (i: number) => boolean): number {
  let lo = 0, hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pred(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Items intersecting the closed window [t0, t1]. */
export function visibleItems(idx: IndexedTrack, t0: number, t1: number): TimelineItem[] {
  const first = firstWhere(idx.items.length, (i) => idx.maxEnd[i] >= t0);
  const last = firstWhere(idx.items.length, (i) => idx.items[i].start > t1); // exclusive
  const out: TimelineItem[] = [];
  for (let i = first; i < last; i++) if (idx.ends[i] >= t0) out.push(idx.items[i]);
  return out;
}

/** Visible time window for a scroll position, with a margin so blocks do not pop in at the edges. */
export function visibleWindow(scrollLeft: number, viewWidth: number, pxPerSec: number, gutter: number, marginPx = 200) {
  const t0 = Math.max(0, (scrollLeft - gutter - marginPx) / pxPerSec);
  const t1 = (scrollLeft + viewWidth - gutter + marginPx) / pxPerSec;
  return { t0, t1 };
}

/** Smallest "nice" tick step (seconds) giving at least `minPx` between labelled ticks. */
export function tickStep(pxPerSec: number, minPx = 90): number {
  const steps = [0.04, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  return steps.find((s) => s * pxPerSec >= minPx) ?? 3600;
}

/** Greedy lane packing for overlapping spans; returns the row of each span (input order) and the row count. */
export function packRows(spans: { start: number; end: number }[], gap = 0): { rows: number[]; count: number } {
  const order = spans.map((_, i) => i).sort((a, b) => spans[a].start - spans[b].start);
  const rowEnds: number[] = [];
  const rows = new Array<number>(spans.length).fill(0);
  for (const i of order) {
    let r = rowEnds.findIndex((e) => e + gap <= spans[i].start);
    if (r === -1) {
      r = rowEnds.length;
      rowEnds.push(0);
    }
    rowEnds[r] = spans[i].end;
    rows[i] = r;
  }
  return { rows, count: Math.max(1, rowEnds.length) };
}

/** Merge items whose gap is below `minGap` seconds into runs (level of detail for dense tracks). Items must be sorted by start. */
export function mergeRuns(items: TimelineItem[], minGap: number): { start: number; end: number }[] {
  const runs: { start: number; end: number }[] = [];
  for (const it of items) {
    const end = itemEnd(it);
    const last = runs[runs.length - 1];
    if (last && it.start - last.end <= minGap) last.end = Math.max(last.end, end);
    else runs.push({ start: it.start, end });
  }
  return runs;
}

// ------------------------------------------------------------------ vertical lists ----
// Windowing for a vertical list of rows with variable heights (the script pane, BL-037): estimated heights are
// replaced by measured ones as rows mount; offsets are prefix sums rebuilt lazily after changes.

export class HeightIndex {
  private h: Float64Array;
  private measured: Uint8Array;
  private prefix: Float64Array; // prefix[i] = top of row i; prefix[n] = total
  private dirty = true;

  constructor(count: number, private estimate: (i: number) => number) {
    this.h = new Float64Array(count);
    this.measured = new Uint8Array(count);
    this.prefix = new Float64Array(count + 1);
    for (let i = 0; i < count; i++) this.h[i] = estimate(i);
  }

  get count() { return this.h.length; }

  /** Record a measured height; returns the change (0 when equal within half a pixel). */
  set(i: number, height: number): number {
    if (i < 0 || i >= this.h.length) return 0;
    this.measured[i] = 1;
    const d = height - this.h[i];
    if (Math.abs(d) < 0.5) return 0;
    this.h[i] = height;
    this.dirty = true;
    return d;
  }

  height(i: number) { return this.h[i]; }
  isMeasured(i: number) { return this.measured[i] === 1; }

  /** Re-estimate the rows that were never measured (e.g. after the list width changed). */
  reestimate(estimate: (i: number) => number) {
    this.estimate = estimate;
    for (let i = 0; i < this.h.length; i++) if (!this.measured[i]) this.h[i] = estimate(i);
    this.dirty = true;
  }

  private build() {
    if (!this.dirty) return;
    let y = 0;
    for (let i = 0; i < this.h.length; i++) {
      this.prefix[i] = y;
      y += this.h[i];
    }
    this.prefix[this.h.length] = y;
    this.dirty = false;
  }

  offsetOf(i: number): number {
    this.build();
    return this.prefix[Math.max(0, Math.min(i, this.h.length))];
  }

  total(): number {
    this.build();
    return this.prefix[this.h.length];
  }

  /** Index of the row covering y (clamped to the list). */
  indexAt(y: number): number {
    this.build();
    const n = this.h.length;
    if (n === 0) return 0;
    let lo = 0, hi = n; // first row whose bottom > y
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.prefix[mid + 1] > y) hi = mid;
      else lo = mid + 1;
    }
    return Math.min(lo, n - 1);
  }
}

/** Rows to render for a viewport: [first, last] inclusive, with `overscan` px above and below. */
export function windowRows(idx: HeightIndex, scrollTop: number, viewHeight: number, overscan = 600): { first: number; last: number } {
  if (idx.count === 0) return { first: 0, last: -1 };
  const first = idx.indexAt(Math.max(0, scrollTop - overscan));
  const last = idx.indexAt(scrollTop + Math.max(0, viewHeight) + overscan);
  return { first, last };
}
