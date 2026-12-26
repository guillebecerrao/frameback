/** BL-171: a comment on a stretch with no recording (a title card) stays on it in the next version. */
import { describe, expect, it } from "vitest";
import { remapAnchor } from "./remap.js";
import type { Anchor, Timeline } from "./schema.js";

/** cuts as [start, end, source start]; what no cut covers is a title card */
const version = (duration: number, list: [number, number, number][], graphics: [string, number, number][] = []): Timeline => ({
  schemaVersion: 1,
  duration,
  tracks: [
    { id: "cuts", label: "Cuts", kind: "segments", items: list.map(([start, end, src], i) => ({ id: `c${i}`, type: "range", start, end, source: { name: "rec", start: src, end: src + (end - start) } })) },
    { id: "graphics", label: "Graphics", kind: "segments", items: graphics.map(([id, start, end]) => ({ id, type: "image", label: id, start, end })) },
  ],
});
// cards: 0–10, 30–40 and 60–70
const before = version(70, [[10, 30, 100], [40, 60, 200]]);
// the same cards, shorter (4, 3 and 3 s), and the second cut now starts 5 s of recording later
const after = version(45, [[4, 24, 100], [27, 42, 205]]);

const carry = (time: Anchor["time"], extra: Partial<Anchor> = {}) => remapAnchor(before, after, { time, ...extra }, 30);

describe("a comment on a stretch with no recording", () => {
  it("on the opening card stays on it, though the card is shorter", () => {
    const r = carry({ start: 0, end: 0.958 }, { frame: 0 });
    expect(r.remap.status).not.toBe("lost");
    expect(r.anchor.time).toEqual({ start: 0, end: 0.958 });
    expect(r.anchor.frame).toBe(0);
    // 2 s before the first cut: still 2 s before it
    expect(carry({ start: 8 }).anchor.time).toEqual({ start: 2 });
  });

  it("on a card between two cuts keeps its distance to the nearer edge", () => {
    expect(carry({ start: 31 })).toMatchObject({ anchor: { time: { start: 25 } }, remap: { status: "exact" } });
    expect(carry({ start: 39 })).toMatchObject({ anchor: { time: { start: 26 } }, remap: { status: "exact" } });
    // farther from the edge than the new card is long: on the card still
    const far = carry({ start: 34.9 });
    expect(far.remap.status).toBe("clamped");
    expect(far.anchor.time!.start).toBeGreaterThanOrEqual(24);
    expect(far.anchor.time!.start).toBeLessThan(27);
  });

  it("on the closing card keeps its distance to the last cut, and never passes the end", () => {
    expect(carry({ start: 61, end: 62 })).toMatchObject({ anchor: { time: { start: 43, end: 44 } }, remap: { status: "exact" } });
    const late = carry({ start: 69 });
    expect(late.remap.status).toBe("clamped");
    expect(late.anchor.time!.start).toBeGreaterThan(42);
    expect(late.anchor.time!.start).toBeLessThan(45);
  });

  it("follows the graphic it names when that graphic is still there", () => {
    const b = version(70, [[10, 30, 100]], [["title", 0, 10]]);
    const a = version(45, [[4, 24, 100]], [["title", 30, 34]]);
    const r = remapAnchor(b, a, { time: { start: 2 }, entity: { track: "graphics", id: "title", type: "image" } }, 30);
    expect(r.anchor.time).toEqual({ start: 32 });
    expect(r.remap).toEqual({ method: "target", status: "exact" });
  });

  it("is not lost when the card is gone: it stays where the card was", () => {
    const none = version(35, [[0, 20, 100], [20, 35, 205]]);
    for (const t of [1, 35, 65]) expect(remapAnchor(before, none, { time: { start: t } }, 30).remap.status).toBe("clamped");
  });
});
