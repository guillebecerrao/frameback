import { describe, expect, it } from "vitest";
import { unplacedNotice, coverage, deliverableSources, laneTiles, orderedLanes, pickStep, sourceAt, thumbUrl, waveBuckets, type LaneSource } from "./multicam";
import type { MulticamView } from "@core/api";

const STEPS = [1, 2, 5, 10, 30, 60, 150, 300, 600];
/** host: take 0 on 0–4 (file 0), reconnect gap 4–5, take 1 on 5–8 (file 1), take 2 refused */
const host: LaneSource[] = [
  { index: 0, ok: true, segments: [{ outStart: 0, outEnd: 4, srcStart: 0 }] },
  { index: 1, ok: true, segments: [{ outStart: 5, outEnd: 8, srcStart: 1 }] },
  { index: 2, ok: false, segments: [{ outStart: 8, outEnd: 12, srcStart: 0 }] },
];

describe("multicam lanes (UI)", () => {
  it("picks the smallest step covering one thumbnail", () => {
    expect(pickStep(0.4, STEPS)).toBe(1);
    expect(pickStep(7, STEPS)).toBe(10);
    expect(pickStep(5000, STEPS)).toBe(600);
  });

  it("finds the file time at a deliverable time, null in gaps and refused files", () => {
    expect(sourceAt(host, 2)).toMatchObject({ source: { index: 0 }, fileT: 2 });
    expect(sourceAt(host, 6)).toMatchObject({ source: { index: 1 }, fileT: 2 });
    expect(sourceAt(host, 4.5)).toBeNull();
    expect(sourceAt(host, 9)).toBeNull();
  });

  it("lays out tiles per slot, skipping gaps, addressed by speaker.source, step and sheet", () => {
    const tiles = laneTiles("r1", "host", host, 0, 12, 1, 1, 10, 12);
    expect(tiles.map((t) => t.k)).toEqual([0, 1, 2, 3, 5, 6, 7]);
    expect(tiles[0]).toEqual({ k: 0, start: 0, url: "/media/r1/thumbs/host.0/1/0", tile: 0 }); // mid 0.5 → file 0.5 → tile 0
    expect(tiles[4]).toMatchObject({ k: 5, url: "/media/r1/thumbs/host.1/1/0", tile: 1 }); // mid 5.5 → file 1.5 → tile 1
    const far = laneTiles("r1", null, deliverableSources(6000), 5990, 6000, 10, 10, 10, 6000);
    expect(far).toEqual([{ k: 599, start: 5990, url: thumbUrl("r1", "video", 10, 59), tile: 9 }]);
  });

  it("only computes the slots in the window (100 minutes stay cheap)", () => {
    const t = performance.now();
    const tiles = laneTiles("r1", null, deliverableSources(6240), 3000, 3060, 2, 2, 10, 6240);
    expect(tiles).toHaveLength(30);
    expect(performance.now() - t).toBeLessThan(20);
  });

  it("lists covered stretches in the window", () => {
    expect(coverage(host, 3, 6).map((s) => s.outStart)).toEqual([0, 5]);
  });

  it("asks for a power of two of buckets near one per pixel, capped", () => {
    expect(waveBuckets(6240, 0.2)).toBe(2048);
    expect(waveBuckets(6240, 2)).toBe(16384);
    expect(waveBuckets(6240, 800)).toBe(30000);
    expect(waveBuckets(10, 1)).toBe(256);
  });

  it("puts screens last", () => {
    const lane = (id: string, kind: "person" | "screen") => ({ id, label: id, kind, color: null, track: null, owner: null, sources: [], waveform: false, audio: false });
    const view = { speakers: [lane("screen", "screen"), lane("host", "person"), lane("guest", "person")] } as unknown as MulticamView;
    expect(orderedLanes(view).map((l) => l.id)).toEqual(["host", "guest", "screen"]);
  });

  it("says why a lane is empty when its takes cannot be placed", () => {
    const src = (placed: boolean) => ({ index: 0, name: "a.mp4", ok: true, placed, duration: 10, segments: [] });
    expect(unplacedNotice({ unplaced: 0, sources: [src(true)] })).toBeNull();
    expect(unplacedNotice({ unplaced: 1, sources: [src(false)] })).toBe("Can't place this take: the producer gave no cut times");
    expect(unplacedNotice({ unplaced: 2, sources: [src(false), src(false)] })).toMatch(/^Can't place these takes/);
    expect(unplacedNotice({ unplaced: 1, sources: [src(true), src(false)] })).toMatch(/^1 of this lane's media/);
  });
});
