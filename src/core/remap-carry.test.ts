/**
 * BL-177: a carried comment opens the same moment in the next version, even when the producer renumbered its objects,
 * removed a sentence or added excerpts at the start.
 */
import { describe, expect, it } from "vitest";
import { mapSpan, mapTime, remapAnchor } from "./remap.js";
import type { Anchor, Script, Timeline } from "./schema.js";

type Graphic = { id: string; start: number; end: number; label?: string };

/** cuts as [source start, source end, rate?] of one recording, laid out back to back */
const version = (list: [number, number, number?][], graphics: Graphic[] = []): Timeline => {
  let at = 0;
  const items = list.map(([a, b, rate = 1], i) => {
    const start = at;
    at = Math.round((at + (b - a) / rate) * 1000) / 1000;
    return { id: `c${i}`, type: "range", start, end: at, source: { name: "rec", start: a, end: b } };
  });
  return {
    schemaVersion: 1,
    duration: at,
    tracks: [
      { id: "cuts", label: "Cuts", kind: "segments", items },
      { id: "graphics", label: "Graphics", kind: "segments", items: graphics.map((g) => ({ type: "clip", ...g })) },
    ],
  };
};

const script = (n: number, animations: { id: string; start: number; end?: number; label?: string; kind?: string }[]) =>
  ({ version: n, sections: [], guidelines: [], decisions: [], directions: [], animations: animations.map((a) => ({ kind: "layout", label: "Split screen", ...a })) }) as unknown as Script;

const onAnimation = (id: string, start: number, end: number): Anchor => ({
  time: { start, end },
  target: { kind: "animation", id, label: "Layout · Split screen", scriptVersion: 1 },
});

describe("an id that now names another object", () => {
  const same = version([[0, 300]]);
  // the producer numbers its windows and inserted one before the second
  const renumbered = script(2, [{ id: "w-1", start: 10, end: 20 }, { id: "w-2", start: 40, end: 50 }, { id: "w-3", start: 100, end: 115 }]);

  it("follows the animation that is where the comment was", () => {
    const r = remapAnchor(same, same, onAnimation("w-2", 100, 115), 30, renumbered);
    expect(r.anchor.time).toEqual({ start: 100, end: 115 });
    expect(r.anchor.target).toMatchObject({ id: "w-3", scriptVersion: 2 });
    expect(r.anchor.target?.missing).toBeUndefined();
    expect(r.remap).toEqual({ method: "target", status: "exact" });
  });

  it("does so through a re-cut at 1.2×", () => {
    // 12 s of recording (10 s of output) removed before the moment
    const after = version([[0, 24, 1.2], [36, 300, 1.2]]);
    const before = version([[0, 300, 1.2]]);
    const r = remapAnchor(before, after, onAnimation("w-2", 100, 110), 30, script(2, [{ id: "w-2", start: 30, end: 40 }, { id: "w-3", start: 90, end: 100 }]));
    expect(r.anchor.target?.id).toBe("w-3");
    expect(r.anchor.time).toEqual({ start: 90, end: 100 });
  });

  it("goes by the recording when the id has another label elsewhere and nothing matches", () => {
    const r = remapAnchor(same, same, onAnimation("w-2", 100, 115), 30, script(2, [{ id: "w-2", start: 200, end: 210, label: "Closing card" }]));
    expect(r.anchor.time).toEqual({ start: 100, end: 115 });
    expect(r.anchor.target).toMatchObject({ id: "w-2", missing: true });
    expect(r.remap.method).toBe("source");
  });

  it("keeps the id when the producer moved the animation and no other one is there", () => {
    const r = remapAnchor(same, same, onAnimation("w-2", 100, 115), 30, script(2, [{ id: "w-2", start: 200, end: 215 }]));
    expect(r.anchor.time).toEqual({ start: 200, end: 215 });
    expect(r.anchor.target).toMatchObject({ id: "w-2" });
    expect(r.anchor.target?.missing).toBeUndefined();
  });

  it("keeps the id of an animation relabelled in place", () => {
    const r = remapAnchor(same, same, onAnimation("w-2", 100, 115), 30, script(2, [{ id: "w-2", start: 100, end: 115, label: "Guest close-up" }]));
    expect(r.anchor.target).toMatchObject({ id: "w-2" });
    expect(r.anchor.target?.missing).toBeUndefined();
    expect(r.remap.method).toBe("target");
  });

  it("keeps the id when what was commented is gone", () => {
    const cut = version([[0, 90], [130, 300]]);
    const r = remapAnchor(same, cut, onAnimation("w-2", 100, 115), 30, script(2, [{ id: "w-2", start: 40, end: 55 }]));
    expect(r.anchor.time).toEqual({ start: 40, end: 55 });
    expect(r.anchor.target?.id).toBe("w-2");
  });
});

describe("a graphic id that now names another graphic", () => {
  const card = (id: string, start: number, label = "Split screen"): Graphic => ({ id, start, end: start + 10, label });
  const before = version([[0, 300]], [card("g-1", 10), card("g-2", 100)]);
  const comment: Anchor = { time: { start: 103, end: 105 }, entity: { track: "graphics", id: "g-2", type: "clip", label: "Split screen" } };

  it("follows the twin that is there, at the same distance from its start", () => {
    const after = version([[0, 300]], [card("g-1", 10), card("g-2", 40), card("g-3", 101)]);
    const r = remapAnchor(before, after, comment, 30);
    expect(r.anchor.time).toEqual({ start: 104, end: 106 });
    expect(r.anchor.entity?.id).toBe("g-3");
    expect(r.remap).toEqual({ method: "target", status: "exact" });
  });

  it("follows it too when the id has another text now", () => {
    const after = version([[0, 300]], [card("g-2", 40, "Closing card"), card("g-3", 100)]);
    expect(remapAnchor(before, after, comment, 30).anchor.entity?.id).toBe("g-3");
  });

  it("keeps the comment on a graphic relabelled in place", () => {
    const after = version([[0, 300]], [card("g-2", 100, "Guest close-up")]);
    const r = remapAnchor(before, after, comment, 30);
    expect(r.anchor.time).toEqual({ start: 103, end: 105 });
    expect(r.anchor.entity).toMatchObject({ id: "g-2", label: "Guest close-up" });
  });

  it("still follows a graphic moved on purpose", () => {
    const after = version([[0, 300]], [card("g-1", 10), card("g-2", 200)]);
    expect(remapAnchor(before, after, comment, 30).anchor.time).toEqual({ start: 203, end: 205 });
  });
});

describe("removed content lands on its join", () => {
  it("at the end of what survives of the same cut, not of the cut before it", () => {
    const before = version([[0, 30], [100, 200]]);
    const after = version([[0, 30], [100, 119], [134, 200]]);
    // recording 125, inside the removed 119–134
    expect(mapTime(before, after, 55)).toEqual({ time: 49, method: "source", status: "lost" });
    expect(mapSpan(before, after, { start: 52, end: 60 })).toEqual({ time: { start: 49 }, method: "source", status: "lost" });
  });

  it("at the last of the pieces an earlier cut was split into", () => {
    const before = version([[0, 60], [100, 130]]);
    const after = version([[0, 20], [40, 60]]);
    expect(mapTime(before, after, 70).time).toBe(40);
  });

  it("at the start when nothing before it survives, and at the end when nothing after it does", () => {
    const before = version([[0, 100]]);
    expect(mapTime(before, version([[10, 100]]), 3)).toMatchObject({ time: 0, status: "lost" });
    expect(mapTime(before, version([[0, 90]]), 95)).toMatchObject({ time: 90, status: "lost" });
    // and after content that was added in front
    expect(mapTime(before, version([[500, 520], [10, 100]]), 3).time).toBe(20);
  });

  it("respects the speed of each piece", () => {
    const before = version([[0, 120, 1.2]]);
    const after = version([[0, 60, 1.2], [84, 120, 1.2]]);
    // 60 s of output is recording 72, inside the removed 60–84
    expect(mapTime(before, after, 60)).toEqual({ time: 50, method: "source", status: "lost" });
  });
});

describe("a moment that appears twice", () => {
  const body: [number, number][] = [[0, 100], [100, 200], [200, 300], [300, 400], [400, 500], [500, 600]];

  it("a comment in the conversation does not jump to the excerpt added at the start", () => {
    const before = version([[0, 600]]);
    const after = version([[302, 312], [500, 510], ...body]);
    // recording 305 is now at 23 s (excerpt at 3 s)
    expect(mapTime(before, after, 305).time).toBe(325);
    expect(mapSpan(before, after, { start: 303, end: 308 }).time).toEqual({ start: 323, end: 328 });
  });

  it("a comment on an excerpt stays on the excerpts, and one in the conversation stays there", () => {
    const excerpts: [number, number][] = [[50, 60], [150, 160], [450, 460], [302, 312]];
    const before = version([...excerpts, [0, 600]]);
    const after = version([[302, 312], ...body]);
    expect(mapTime(before, after, 33).time).toBe(3);
    const later = version([[520, 530], [302, 312], ...body]);
    // recording 305 in the conversation: 345 s before, 325 s now
    expect(mapTime(before, later, 345).time).toBe(325);
  });

  it("also when the removed sentence is partly repeated at the start", () => {
    const before = version([[0, 600]]);
    const after = version([[296, 298], [0, 299], [320, 600]]);
    expect(mapTime(before, after, 305)).toMatchObject({ time: 301, status: "lost" });
  });
});
