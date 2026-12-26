import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Multicam } from "./multicam-schema.js";
import { defaultClock, fallbackDurations, mapThroughCuts, multicamContext, peaksToOutput, placeable, refSegments } from "./multicam.js";
import { primaryCuts } from "./remap.js";
import type { Timeline } from "./schema.js";
import { resolveTimeline } from "./timeline.js";

/** Three cuts on one recording clock "session": out 0–4 ← 0–4, out 4–8 ← 10–14, out 8–12 ← 20–24. */
const tl = (extra: Partial<Timeline> = {}): Timeline => ({
  schemaVersion: 1,
  duration: 12,
  tracks: [{
    id: "cuts", label: "Cuts", kind: "segments",
    items: [
      { id: "range:0", type: "range", start: 0, end: 4, source: { name: "session", start: 0, end: 4 } },
      { id: "range:1", type: "range", start: 4, end: 8, source: { name: "session", start: 10, end: 14 } },
      { id: "range:2", type: "range", start: 8, end: 12, source: { name: "session", start: 20, end: 24 } },
    ],
  }],
  ...extra,
});
const cuts = primaryCuts(tl());

describe("mapping through the cuts", () => {
  it("uses the single source name as the default clock", () => {
    expect(defaultClock(cuts)).toBe("session");
    expect(defaultClock(null)).toBeNull();
  });

  it("a take that ends early leaves the rest of the lane empty", () => {
    expect(mapThroughCuts(cuts, "session", 0, 6, 12)).toEqual([{ outStart: 0, outEnd: 4, srcStart: 0 }]);
    expect(mapThroughCuts(cuts, "session", 0, 2.5, 12)).toEqual([{ outStart: 0, outEnd: 2.5, srcStart: 0 }]);
  });

  it("a take that starts late (after a reconnect) starts mid-cut, with its own file time", () => {
    expect(mapThroughCuts(cuts, "session", 11, 20, 12)).toEqual([
      { outStart: 5, outEnd: 8, srcStart: 0 },
      { outStart: 8, outEnd: 12, srcStart: 9 },
    ]);
  });

  it("a take no cut uses maps to nothing (harmless)", () => {
    expect(mapThroughCuts(cuts, "session", 30, 65, 12)).toEqual([]);
    expect(mapThroughCuts(cuts, "session", 5, 4, 12)).toEqual([]); // inside the 4–10 stretch the cuts skip
  });

  it("a negative `at` (the file started before the clock) and an open-ended file", () => {
    expect(mapThroughCuts(cuts, "session", -2, null, 12)).toEqual([
      { outStart: 0, outEnd: 4, srcStart: 2 },
      { outStart: 4, outEnd: 8, srcStart: 12 },
      { outStart: 8, outEnd: 12, srcStart: 22 },
    ]);
  });

  it("cuts on another clock never show the file", () => {
    expect(mapThroughCuts(cuts, "other", 0, 100, 12)).toEqual([]);
  });

  it("adjacent cuts that continue the same file merge into one segment", () => {
    const contiguous = primaryCuts(tl({ tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items: [
      { id: "a", type: "range", start: 0, end: 2, source: { name: "session", start: 5, end: 7 } },
      { id: "b", type: "range", start: 2, end: 5, source: { name: "session", start: 7, end: 10 } },
    ] }] }));
    expect(mapThroughCuts(contiguous, "session", 0, null, 5)).toEqual([{ outStart: 0, outEnd: 5, srcStart: 5 }]);
  });

  it("without cuts on the clock nothing is placed (never a guess), and the ref says it cannot be placed", () => {
    expect(mapThroughCuts(null, null, 3, 20, 12)).toEqual([]);
    expect(placeable({}, { cuts: null, clock: null })).toBe(false);
    expect(placeable({}, { cuts, clock: "session" })).toBe(true);
    expect(placeable({ clock: "other" }, { cuts, clock: "session" })).toBe(false);
    expect(placeable({ segments: [] }, { cuts: null, clock: null })).toBe(true);
  });

  it.each(["range", "cut", "clip"])("reads `source` from every item of the cuts track (type %s)", (type) => {
    const t = tl({ tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items: [
      { id: "cut-0", type, start: 0, end: 6, label: "x", source: { name: "clock", start: 815.1, end: 821.1 } },
      { id: "cut-1", type, start: 6, end: 9, source: { name: "clock", start: 900, end: 903 } },
    ] }] });
    const ctx = multicamContext(t);
    expect(ctx.clock).toBe("clock");
    expect(placeable({ at: 0 }, ctx)).toBe(true);
    expect(refSegments({ at: 0 }, { ...ctx, duration: 2000 })).toEqual([
      { outStart: 0, outEnd: 6, srcStart: 815.1 }, { outStart: 6, outEnd: 9, srcStart: 900 },
    ]);
  });

  it("explicit segments are sorted and clipped; refs read the multicam default clock", () => {
    const ctx = { ...multicamContext(tl()), duration: null };
    expect(refSegments({ segments: [{ outStart: 9, outEnd: 20, srcStart: 1 }, { outStart: 1, outEnd: 2, srcStart: 0 }] }, ctx)).toEqual([
      { outStart: 1, outEnd: 2, srcStart: 0 },
      { outStart: 9, outEnd: 12, srcStart: 1 },
    ]);
    expect(refSegments({ at: 20 }, ctx)).toEqual([{ outStart: 8, outEnd: 12, srcStart: 0 }]);
  });

  it("a ref without duration runs until the next ref of the same speaker", () => {
    expect(fallbackDurations([{ at: 0 }, { at: 9 }, { at: 30 }])).toEqual([9, 21, null]);
  });
});

describe("waveform in deliverable time", () => {
  it("places file peaks through the segments and leaves gaps at 0", () => {
    // 20 peaks per second of FILE time: file seconds 0–2 loud, 2–4 quiet
    const data = [...Array(40).fill(1), ...Array(40).fill(0.25)];
    const w = peaksToOutput([{ segments: [{ outStart: 4, outEnd: 8, srcStart: 0 }], windows: data, rate: 20, scale: 1 }], 12, 12);
    expect(w.buckets).toBe(12);
    expect(w.duration).toBe(12);
    expect(w.peaks).toEqual([0, 0, 0, 0, 1, 1, 0.25, 0.25, 0, 0, 0, 0]);
  });

  it("divides raw magnitudes by the scale and clamps to 1", () => {
    const w = peaksToOutput([{ segments: [{ outStart: 0, outEnd: 2, srcStart: 0 }], windows: [100, 200, 400], rate: 1, scale: 200 }], 2, 2);
    expect(w.peaks).toEqual([0.5, 1]);
  });

  it("is fast for 104 minutes of 20/s peaks", () => {
    const n = 104 * 60 * 20;
    const data = Array.from({ length: n }, (_, i) => (i % 37) / 37);
    const segments = Array.from({ length: 100 }, (_, i) => ({ outStart: i * 60, outEnd: i * 60 + 55, srcStart: i * 61 }));
    const t = performance.now();
    const w = peaksToOutput([{ segments, windows: data, rate: 20, scale: 1 }], 6240, 16384);
    expect(w.peaks).toHaveLength(16384);
    expect(performance.now() - t).toBeLessThan(500);
  });
});

describe("schema", () => {
  const speaker = { id: "host", label: "Host Person", video: [{ file: "raw/a.mp4", at: 0 }] };
  it("accepts the documented shapes", () => {
    expect(Multicam.safeParse({ clock: "session", speakers: [
      { ...speaker, color: "blue", track: "speaker-host", audio: { file: "audio/host.wav", at: 0, peaks: { rate: 20, data: [0, 0.5, 1] } } },
      { id: "guest", label: "Guest", audio: { at: 0, peaks: { rate: 20, file: "audio/guest.peaks.json" } } },
      { id: "screen", label: "Screen share", kind: "screen", owner: "guest", video: [{ file: "raw/s.mp4", segments: [{ outStart: 1, outEnd: 2, srcStart: 0 }] }] },
    ] }).success).toBe(true);
  });
  it.each([
    ["both at and segments", { speakers: [{ ...speaker, video: [{ file: "a.mp4", at: 0, segments: [] }] }] }],
    ["neither at nor segments", { speakers: [{ ...speaker, video: [{ file: "a.mp4" }] }] }],
    ["a video ref without file", { speakers: [{ ...speaker, video: [{ at: 0 }] }] }],
    ["audio without file or peaks", { speakers: [{ ...speaker, audio: { at: 0 } }] }],
    ["peaks with data and file", { speakers: [{ ...speaker, audio: { at: 0, peaks: { rate: 20, data: [1], file: "p.json" } } }] }],
    ["a bad id", { speakers: [{ ...speaker, id: "Host Person" }] }],
    ["duplicate ids", { speakers: [speaker, speaker] }],
    ["no speakers", { speakers: [] }],
    ["segment with outEnd <= outStart", { speakers: [{ ...speaker, video: [{ file: "a.mp4", segments: [{ outStart: 2, outEnd: 2, srcStart: 0 }] }] }] }],
  ])("refuses %s", (_name, value) => {
    expect(Multicam.safeParse(value).success).toBe(false);
  });
});

describe("sidecar", () => {
  let dir: string;
  beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "fb-mc-")); });
  afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it("keeps a valid multicam block", async () => {
    const video = path.join(dir, "talk_v1.mp4");
    await fs.writeFile(video, "x");
    await fs.writeFile(path.join(dir, "talk_v1.timeline.json"), JSON.stringify(tl({ multicam: { speakers: [{ id: "host", label: "Host", video: [{ file: "raw/a.mp4", at: 0 }] }] } })));
    const frozen = await resolveTimeline(video);
    expect(frozen?.timeline.multicam?.speakers[0].id).toBe("host");
    expect(frozen?.warnings).toEqual([]);
  });

  it("drops an invalid multicam block with a warning; the rest of the sidecar still loads", async () => {
    const video = path.join(dir, "talk_v2.mp4");
    await fs.writeFile(video, "x");
    await fs.writeFile(path.join(dir, "talk_v2.timeline.json"), JSON.stringify(tl({ multicam: { speakers: [{ id: "host", label: "Host", video: [{ file: "a.mp4" }] }] } as never })));
    const frozen = await resolveTimeline(video);
    expect(frozen?.timeline.multicam).toBeUndefined();
    expect(frozen?.timeline.tracks).toHaveLength(1);
    expect(frozen?.warnings.join(" ")).toMatch(/ignored invalid multicam: speakers\.0\.video\.0/);
  });
});
