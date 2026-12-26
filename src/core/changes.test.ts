import { describe, expect, it } from "vitest";
import { CHANGES_LIMITS, changesView, diffRounds, shapeOfTimeline, type RoundShape } from "./changes.js";
import type { Timeline, TimelineItem } from "./schema.js";

/** Cuts are [source, srcStart, srcEnd], back to back; extra tracks as given. */
function tl(cuts: [string, number, number][], tracks: { id: string; items: Partial<TimelineItem>[] }[] = []): Timeline {
  let at = 0;
  const items = cuts.map(([name, s, e], i) => ({ id: `range:${i}`, type: "range", start: at, end: (at += e - s), source: { name, start: s, end: e } }));
  return {
    schemaVersion: 1, duration: at,
    tracks: [
      { id: "cuts", label: "Cuts", kind: "segments", items },
      ...tracks.map((t) => ({ id: t.id, label: t.id, kind: "segments" as const, items: t.items.map((i, k) => ({ id: `${t.id}:${k}`, type: "overlay", start: 0, ...i })) as TimelineItem[] })),
    ],
  };
}
const diff = (a: Timeline, b: Timeline) => diffRounds(shapeOfTimeline(a), shapeOfTimeline(b));
const near = (a: number, b: number) => Math.abs(a - b) < 0.02;

describe("diffRounds over timelines (BL-168)", () => {
  it("same cut: no change", () => {
    const a = tl([["cam", 0, 10], ["cam", 20, 30]]);
    expect(diff(a, a).spans).toEqual([]);
  });

  it("a cut split in two pieces that stay continuous is no change", () => {
    const r = diff(tl([["cam", 0, 10]]), tl([["cam", 0, 4], ["cam", 4, 10]]));
    expect(r.spans).toEqual([]);
  });

  it("a trim in the middle marks only the new join, not what moved after it", () => {
    // v1: 0-10, 20-30, 40-50; v2 drops 25-30 of the second cut
    const r = diff(tl([["cam", 0, 10], ["cam", 20, 30], ["cam", 40, 50]]), tl([["cam", 0, 10], ["cam", 20, 25], ["cam", 40, 50]]));
    expect(r.spans).toHaveLength(1);
    expect(near(r.spans[0].start, 14.5) && near(r.spans[0].end, 15.5)).toBe(true);
    expect(r.spans[0].kinds).toEqual(["cut"]);
    expect(r.before).toBe(30);
    expect(r.after).toBe(25);
  });

  it("new material is marked over its whole length", () => {
    const r = diff(tl([["cam", 0, 10], ["cam", 20, 30]]), tl([["cam", 0, 10], ["broll", 0, 4], ["cam", 20, 30]]));
    expect(r.spans).toHaveLength(1);
    expect(near(r.spans[0].start, 9.5) && near(r.spans[0].end, 14.5)).toBe(true);
    expect(r.spans[0].notes.join(" ")).toMatch(/new material/);
  });

  it("a trimmed ending and a moved start are marked", () => {
    const r = diff(tl([["cam", 0, 10], ["cam", 20, 30]]), tl([["cam", 2, 10], ["cam", 20, 27]]));
    const ends = r.spans.map((s) => [s.start, s.end]);
    expect(ends[0][0]).toBe(0);
    expect(near(ends[ends.length - 1][1], 15)).toBe(true);
  });

  it("graphics: carried by the cut = unchanged; moved, changed, new and removed are marked", () => {
    const before = tl([["cam", 0, 10], ["cam", 20, 30], ["cam", 40, 50]], [{ id: "overlays", items: [
      { id: "title", start: 1, end: 3, label: "Title" },
      { id: "lower", start: 22, end: 24, label: "Name" },      // after the trim: carried, unchanged
      { id: "cta", start: 25, end: 27, label: "Follow" },      // moved 3 s later than the cut moved it
      { id: "chart", start: 12, end: 14, label: "Chart" },     // removed
    ] }]);
    const after = tl([["cam", 0, 10], ["cam", 22, 30], ["cam", 40, 50]], [{ id: "overlays", items: [
      { id: "title", start: 1, end: 3, label: "Title v2" },    // text changed
      { id: "lower", start: 20, end: 22, label: "Name" },
      { id: "cta", start: 26, end: 28, label: "Follow" },
      { id: "logo", start: 5, end: 6, label: "Logo" },         // new
    ] }]);
    const r = diff(before, after);
    const at = (t: number) => r.spans.find((s) => s.start <= t && t <= s.end);
    expect(at(2)?.kinds).toContain("graphic");
    expect(at(5.5)?.kinds).toContain("graphic");
    expect(at(21)).toBeUndefined();
    expect(at(27)?.kinds).toContain("graphic");
    expect(at(10)?.kinds).toContain("cut"); // the trimmed join (and the removed chart sat there)
    expect(r.spans.flatMap((s) => s.notes).join(" ")).toMatch(/removed/);
  });

  it("graphics with ids that are not stable match by type and text at the carried position", () => {
    const a = tl([["cam", 0, 10], ["cam", 20, 30]], [{ id: "captions", items: [{ id: "c:0", type: "caption", start: 1, end: 2, label: "hi" }, { id: "c:1", type: "caption", start: 12, end: 13, label: "there" }] }]);
    const b = tl([["cam", 0, 8], ["cam", 20, 30]], [{ id: "captions", items: [{ id: "c:0", type: "caption", start: 1, end: 2, label: "hi" }, { id: "c:5", type: "caption", start: 10, end: 11, label: "there" }] }]);
    const r = diff(a, b);
    expect(r.spans.every((s) => s.kinds.every((k) => k === "cut"))).toBe(true);
  });

  it("words, speakers and transitions are not graphics", () => {
    const a = tl([["cam", 0, 10]], [{ id: "words", items: [{ type: "word", start: 1, end: 2, label: "a" }] }]);
    const b = tl([["cam", 0, 10]], [{ id: "words", items: [{ type: "word", start: 1, end: 2, label: "b" }] }]);
    expect(diff(a, b).spans).toEqual([]);
  });

  it("a timeline without cuts compares only graphics", () => {
    const a: Timeline = { schemaVersion: 1, duration: 10, tracks: [{ id: "o", label: "o", kind: "segments", items: [{ id: "x", type: "overlay", start: 1, end: 2 }] }] };
    const b: Timeline = { ...a, tracks: [{ ...a.tracks[0], items: [{ id: "x", type: "overlay", start: 4, end: 5 }] }] };
    const r = diff(a, b);
    expect(r.spans).toHaveLength(1);
    expect(r.spans[0].start).toBe(4);
  });
});

describe("diffRounds over manifest shapes (BL-168)", () => {
  const shape = (pieces: RoundShape["pieces"], graphics: RoundShape["graphics"] = []): RoundShape => ({ duration: 20, pieces, graphics });
  const cam = (name: string, start: number, end: number, srcStart: number, key: string) => ({ name, key, start, end, srcStart, srcEnd: srcStart + end - start });

  it("several cameras at once: the same layout is no change; one camera in another box is a layout change", () => {
    const a = shape([cam("a", 0, 20, 100, "L"), cam("b", 0, 20, 100, "R")]);
    expect(diffRounds(a, a).spans).toEqual([]);
    const b = shape([cam("a", 0, 10, 100, "L"), cam("b", 0, 10, 100, "R"), cam("a", 10, 20, 110, "R"), cam("b", 10, 20, 110, "L")]);
    const r = diffRounds(a, b);
    expect(r.spans.some((s) => s.kinds.includes("layout") && s.end >= 19.9)).toBe(true);
    expect(r.spans.some((s) => s.start < 9)).toBe(false);
  });

  it("a graphic clip re-rendered (same id and time, other file) is a change", () => {
    const a = shape([cam("a", 0, 20, 0, "F")], [{ id: "t", type: "clip", label: "t", start: 2, end: 4, sig: "f1" }]);
    const b = shape([cam("a", 0, 20, 0, "F")], [{ id: "t", type: "clip", label: "t", start: 2, end: 4, sig: "f2" }]);
    expect(diffRounds(a, b).spans).toEqual([{ start: 2, end: 4, kinds: ["graphic"], notes: ["clip t changed"] }]);
  });
});

describe("bounded work (BL-168 security review)", () => {
  const back = (n: number, drop = -1): RoundShape => {
    let at = 0;
    const pieces = Array.from({ length: n }, (_, i) => {
      const len = i === drop ? 0.5 : 1;
      const p = { name: ["a", "b", "c"][i % 3], key: "", start: at, end: at + len, srcStart: i * 2, srcEnd: i * 2 + len };
      at += len;
      return p;
    });
    return { duration: at, pieces, graphics: [] };
  };
  const timed = <T>(fn: () => T): [T, number] => { const t = performance.now(); const r = fn(); return [r, performance.now() - t]; };

  it("10k back-to-back cuts: too large, answered at once", () => {
    const [r, ms] = timed(() => changesView("v01", back(10_000), back(10_000, 3)));
    expect(r.reason).toBe("too_large");
    expect(r.spans).toEqual([]);
    expect(ms).toBeLessThan(50);
  });

  it("1000 cuts stacked at the same time: too large", () => {
    const stack = (): RoundShape => ({ duration: 10, graphics: [], pieces: Array.from({ length: 1000 }, (_, i) => ({ name: `s${i}`, key: "", start: 0, end: 10, srcStart: 0, srcEnd: 10 })) });
    const [r, ms] = timed(() => changesView("v01", stack(), stack()));
    expect(r.reason).toBe("too_large");
    expect(ms).toBeLessThan(50);
  });

  it("3000 graphics with the same type and label, all moved: bounded", () => {
    const g = (shift: number): RoundShape => ({ ...back(10), duration: 10_000, graphics: Array.from({ length: 3000 }, (_, i) => ({ id: `g${i}`, type: "caption", label: "same", start: i * 3 + shift, end: i * 3 + shift + 1, sig: "" })) });
    const [r, ms] = timed(() => changesView("v01", g(0), g(0.5)));
    expect(r.reason).toBeUndefined();
    expect(r.spans.length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(300);
  });

  it("the worst case inside the bound takes a fraction of a second; a 48-min episode is inside it", () => {
    const n = CHANGES_LIMITS.pieces;
    const big = (shift: number, drop: number): RoundShape => ({ ...back(n, drop), graphics: Array.from({ length: CHANGES_LIMITS.graphics }, (_, i) => ({ id: `c${i}`, type: "caption", label: `w${i % 50}`, start: i * 2 + shift, end: i * 2 + shift + 1, sig: "" })) });
    const runs = [1, 2, 3].map(() => timed(() => changesView("v01", big(0, -1), big(0.3, 7))));
    expect(runs[0][0].reason).toBeUndefined();
    expect(Math.min(...runs.map(([, ms]) => ms))).toBeLessThan(600); // the best of three: a busy machine is not a slow algorithm
    expect(CHANGES_LIMITS.pieces).toBeGreaterThanOrEqual(2000);
    expect(CHANGES_LIMITS.graphics).toBeGreaterThanOrEqual(900);
    expect(CHANGES_LIMITS.overlap).toBeGreaterThanOrEqual(3);
  });
});
