import { describe, it, expect } from "vitest";
import { mapTime, mapSpan, remapAnchor } from "./remap.js";
import type { Anchor, Timeline } from "./schema.js";
import { tl } from "./remap.fixture.js";

// v1: cam 0-10 | 20-30 | 40-50  (output 0-10, 10-20, 20-30)
const v1 = tl([["cam", 0, 10], ["cam", 20, 30], ["cam", 40, 50]]);
const dropMiddle = tl([["cam", 0, 10], ["cam", 40, 50]]);

describe("mapTime", () => {
  it("shifts earlier when a segment before it was removed", () => {
    expect(mapTime(v1, dropMiddle, 25)).toEqual({ time: 15, method: "source", status: "exact" });
  });
  it("is lost when the containing segment was removed, with a neighbour fallback", () => {
    const m = mapTime(v1, dropMiddle, 15);
    expect(m.status).toBe("lost");
    expect(m.time).toBe(10);
  });
  it("follows reordered segments", () => {
    const v2 = tl([["cam", 40, 50], ["cam", 0, 10], ["cam", 20, 30]]);
    expect(mapTime(v1, v2, 5).time).toBe(10 + 5);
    expect(mapTime(v1, v2, 25).time).toBe(5);
  });
  it("handles a trimmed segment (point inside the cut part is lost, inside the kept part moves)", () => {
    const v2 = tl([["cam", 0, 10], ["cam", 24, 30], ["cam", 40, 50]]);
    expect(mapTime(v1, v2, 11).status).toBe("lost"); // src 21 trimmed away
    expect(mapTime(v1, v2, 18)).toEqual({ time: 14, method: "source", status: "exact" }); // src 28
  });
  it("uses anchor.source as key", () => {
    const v2 = tl([["cam", 40, 50]]);
    expect(mapTime(null, v2, 99, { name: "cam", time: 45 })).toEqual({ time: 5, method: "source", status: "exact" });
  });
  it("falls back to identity without source info", () => {
    const plain: Timeline = { schemaVersion: 1, tracks: [] };
    expect(mapTime(plain, v1, 7)).toEqual({ time: 7, method: "identity", status: "exact" });
    expect(mapTime(v1, plain, 7).method).toBe("identity");
    expect(mapTime(null, null, 7).method).toBe("identity");
  });
  it("prefers the occurrence near the original order when a source range repeats", () => {
    const v2 = tl([["cam", 0, 10], ["cam", 0, 10]]);
    expect(mapTime(tl([["cam", 0, 10]]), v2, 2).time).toBe(2);
    expect(mapTime(tl([["x", 0, 1], ["cam", 0, 10]]), v2, 3).time).toBe(12);
  });
});

describe("mapSpan", () => {
  it("clamps a span partly cut", () => {
    const v2 = tl([["cam", 0, 10], ["cam", 24, 30], ["cam", 40, 50]]);
    const m = mapSpan(v1, v2, { start: 12, end: 18 }); // src 22-28 survives as 24-28
    expect(m.status).toBe("clamped");
    expect(m.time).toEqual({ start: 10, end: 14 });
  });
  it("is exact for a surviving span and lost when fully cut", () => {
    expect(mapSpan(v1, dropMiddle, { start: 21, end: 24 })).toEqual({ time: { start: 11, end: 14 }, method: "source", status: "exact" });
    expect(mapSpan(v1, dropMiddle, { start: 12, end: 18 }).status).toBe("lost");
  });
  it("is identity without source info", () => {
    expect(mapSpan(null, null, { start: 1, end: 2 })).toEqual({ time: { start: 1, end: 2 }, method: "identity", status: "exact" });
  });
});

describe("remapAnchor", () => {
  it("updates frame and entity, keeps region", () => {
    const r = remapAnchor(v1, dropMiddle, {
      time: { start: 25 }, frame: 600, region: { shape: "point", x: 0.5, y: 0.5 },
      entity: { track: "cuts", id: "range:2", type: "range", label: "old" },
    }, 24);
    expect(r.anchor.time.start).toBe(15);
    expect(r.anchor.frame).toBe(360);
    expect(r.anchor.entity?.id).toBe("range:1");
    expect(r.anchor.region).toEqual({ shape: "point", x: 0.5, y: 0.5 });
  });
  it("drops the entity (and frame without fps) when lost", () => {
    const r = remapAnchor(v1, dropMiddle, { time: { start: 15 }, frame: 360, entity: { track: "cuts", id: "range:1", type: "range" } }, null);
    expect(r.remap.status).toBe("lost");
    expect(r.anchor.entity).toBeUndefined();
    expect(r.anchor.frame).toBeUndefined();
    expect(r.from).toEqual({ start: 15 });
  });
});

describe("animation targets carry by target (BL-079)", () => {
  it("a comment on an animation follows the animation's new span in the next version's script", () => {
    const script = { version: 2, sections: [], guidelines: [], decisions: [], directions: [], animations: [{ id: "a1", kind: "lower_third", label: "Name", start: 12, end: 15 }] } as unknown as import("./schema.js").Script;
    const anchor = { time: { start: 2, end: 5 }, target: { kind: "animation" as const, id: "a1", scriptVersion: 1 } };
    const r = remapAnchor(v1, v1, anchor, 30, script);
    expect(r.remap.method).toBe("target");
    expect(r.anchor.time).toEqual({ start: 12, end: 15 });
    expect(r.anchor.target).toMatchObject({ kind: "animation", id: "a1", scriptVersion: 2 });
    const gone = remapAnchor(v1, v1, anchor, 30, { ...script, animations: [] } as typeof script);
    expect(gone.anchor.target?.missing).toBe(true);
  });
});

// BL-105: sidecar times are file times with the cover frames included; carrying across a different coverFrames must not shift comments
describe("coverFrames (BL-105)", () => {
  const anchor = { time: { start: 10, end: 12 } };
  const bare = { schemaVersion: 1 as const, tracks: [] };
  it("none -> 1 cover frame at 25 fps: an identity carry moves later by one frame; 1 -> none moves back", () => {
    const withCover = { ...bare, coverFrames: 1 };
    expect(remapAnchor(bare, withCover, anchor, 25).anchor.time).toEqual({ start: 10.04, end: 12.04 });
    expect(remapAnchor(withCover, bare, anchor, 25).anchor.time).toEqual({ start: 9.96, end: 11.96 });
    expect(remapAnchor(withCover, { ...bare, coverFrames: 3 }, anchor, 25).anchor.time).toEqual({ start: 10.08, end: 12.08 });
  });
  it("same coverFrames, no fps, or a source remap: untouched", () => {
    expect(remapAnchor({ ...bare, coverFrames: 1 }, { ...bare, coverFrames: 1 }, anchor, 25).anchor.time).toEqual({ start: 10, end: 12 });
    expect(remapAnchor(bare, { ...bare, coverFrames: 1 }, anchor, null).anchor.time).toEqual({ start: 10, end: 12 });
    // cuts are in file time already (the cover frame sits before the first cut): the source map is exact, no extra shift
    const a = tl([["cam", 0, 10]]);
    const b = { ...tl([["cam", 0, 10]]), coverFrames: 1 };
    b.tracks[0].items.forEach((i) => ((i.start += 0.04), (i.end = (i.end ?? 0) + 0.04)));
    expect(remapAnchor(a, b, { time: { start: 5 } }, 25).anchor.time).toEqual({ start: 5.04 });
  });
});

describe("carry-over by graphic id (BL-169 C3)", () => {
  const tl = (cuts: [number, number][], overlays: { id: string; start: number; end: number; label?: string; type?: string }[]): Timeline => {
    let at = 0;
    const items = cuts.map(([s, e], i) => ({ id: `range:${i}`, type: "range", start: at, end: (at += e - s), source: { name: "cam", start: s, end: e } }));
    return { schemaVersion: 1, duration: at, tracks: [
      { id: "cuts", label: "Cuts", kind: "segments", items },
      { id: "graphics", label: "Graphics", kind: "segments", items: overlays.map((o) => ({ type: "clip", ...o })) },
    ] };
  };
  const onTitle = (start: number, end: number): Anchor => ({ time: { start, end }, entity: { track: "graphics", id: "chapter-3", type: "clip", label: "Chapter 3" } });

  it("a comment on a graphic follows it when the graphic moved on its own (same material)", () => {
    const a = tl([[0, 60]], [{ id: "chapter-3", start: 10, end: 14, label: "Chapter 3" }]);
    const b = tl([[0, 60]], [{ id: "chapter-3", start: 20, end: 24, label: "Chapter 3" }]);
    const r = remapAnchor(a, b, onTitle(11, 12));
    expect(r.anchor.time).toEqual({ start: 21, end: 22 });
    expect(r.anchor.entity?.id).toBe("chapter-3");
    expect(r.remap).toEqual({ method: "target", status: "exact" });
  });

  it("a graphic that is gone, or an id reused for another text, falls back to the source time", () => {
    const a = tl([[0, 60]], [{ id: "chapter-3", start: 10, end: 14, label: "Chapter 3" }]);
    const gone = tl([[0, 60]], []);
    expect(remapAnchor(a, gone, onTitle(11, 12)).remap.method).toBe("source");
    const reused = tl([[0, 60]], [{ id: "chapter-3", start: 40, end: 44, label: "Outro" }]);
    expect(remapAnchor(a, reused, onTitle(11, 12)).anchor.time).toEqual({ start: 11, end: 12 });
  });

  it("cuts and words never move by id (their ids are positions)", () => {
    const a = tl([[0, 10], [20, 30]], []);
    const b = tl([[0, 5], [20, 30]], []);
    const r = remapAnchor(a, b, { time: { start: 12 }, entity: { track: "cuts", id: "range:1", type: "range" } });
    expect(r.remap.method).toBe("source");
    expect(r.anchor.time).toEqual({ start: 7 });
  });
});
