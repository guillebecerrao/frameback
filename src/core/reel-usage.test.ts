import { describe, expect, it } from "vitest";
import { pieceCuts, sharedShare, usedStretches, usesOf, type PieceCuts } from "./reel-usage.js";
import type { Timeline } from "./schema.js";

/** Cuts as [source start, source end, output start, speed = 1] on one clock. */
const tl = (cuts: [number, number, number, number?][], type = "cut", name = "session"): Timeline => ({
  schemaVersion: 1,
  tracks: [{
    id: "cuts", label: "Cuts", kind: "segments",
    items: cuts.map(([s, e, out, speed = 1], i) => ({ id: `${type}:${i}`, type, start: out, end: out + (e - s) / speed, source: { name, start: s, end: e } })),
  }],
});
const pc = (...a: Parameters<typeof tl>): PieceCuts => pieceCuts(tl(...a))!;

// recording 0–1000; the long video drops 100–200 and opens with a teaser of 500–510
const long = pc([[500, 510, 0], [0, 100, 10], [200, 1000, 110]], "range");

describe("pieceCuts", () => {
  it("reads items of any type that carry source in the cuts track", () => {
    expect(pc([[0, 10, 0]], "range").cuts).toEqual(pc([[0, 10, 0]], "cut").cuts);
  });
  it("is null without a timeline or without source times", () => {
    expect(pieceCuts(null)).toBeNull();
    expect(pieceCuts({ schemaVersion: 1, tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "a", type: "cut", start: 0, end: 5 }] }] })).toBeNull();
  });
});

describe("usedStretches", () => {
  it("maps source overlaps to the long video's output time, one stretch per cut", () => {
    expect(usedStretches(long, pc([[300, 310, 0], [40, 50, 10]]))).toEqual([{ start: 50, end: 60 }, { start: 210, end: 220 }]);
  });
  it("material the long video cut out gives nothing; a cut across the edge gives only what survived", () => {
    expect(usedStretches(long, pc([[120, 180, 0]]))).toEqual([]);
    expect(usedStretches(long, pc([[90, 210, 0]]))).toEqual([{ start: 100, end: 120 }]); // 90–100 and 200–210 play back to back
  });
  it("a moment the long video shows twice (cold open) is marked twice", () => {
    expect(usedStretches(long, pc([[500, 505, 0]]))).toEqual([{ start: 0, end: 5 }, { start: 410, end: 415 }]);
  });
  it("another source name never matches", () => {
    expect(usedStretches(long, pc([[300, 310, 0]], "cut", "other"))).toEqual([]);
  });
  it("a sped-up reel covers its whole source range; a sped-up long video is mapped at its speed", () => {
    expect(usedStretches(long, pc([[300, 312, 0, 1.2]]))).toEqual([{ start: 210, end: 222 }]);
    expect(usedStretches(pc([[0, 100, 0, 2]]), pc([[20, 40, 0]]))).toEqual([{ start: 10, end: 20 }]);
  });
  it("a reel that repeats a moment does not mark it twice", () => {
    expect(usedStretches(long, pc([[300, 310, 0], [305, 320, 10]]))).toEqual([{ start: 210, end: 230 }]);
  });
});

describe("usesOf: what a long video is", () => {
  const a = { id: "a", cuts: pc([[300, 345, 0]]) };
  const b = { id: "b", cuts: pc([[310, 370, 0]]) };
  const teaser = { id: "t", cuts: pc([[315, 330, 0]]) };
  const L = { id: "L", cuts: long };
  const ids = (target: PieceCuts, others: { id: string; cuts: PieceCuts }[]) => usesOf(target, others).map((u) => u.piece.id);

  it("the long video shows every reel, also two on the same stretch", () => {
    expect(ids(L.cuts, [a, b, teaser])).toEqual(["a", "b", "t"]);
  });
  it("reels that share material show nothing on each other, with or without the long video around", () => {
    expect(sharedShare(a.cuts, b.cuts)).toBeCloseTo(35 / 45);
    expect(ids(a.cuts, [b, L])).toEqual([]);
    expect(ids(b.cuts, [a, L])).toEqual([]);
    expect(ids(b.cuts, [a])).toEqual([]); // 60 s against 45 s: neither is the long one
  });
  it("a reel cut from the long video shows nothing, even with a much shorter teaser of it", () => {
    expect(ids(b.cuts, [teaser, L])).toEqual([]);
  });
  it("without reuse there is nothing", () => {
    expect(usesOf(L.cuts, [])).toEqual([]);
    expect(ids(L.cuts, [{ id: "x", cuts: pc([[120, 150, 0]]) }])).toEqual([]);
  });
});
