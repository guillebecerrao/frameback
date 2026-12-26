/** BL-171: a piece delivered faster than its recording. Source moments, carry-over, lanes and what is told. */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { mapThroughCuts, peaksToOutput } from "./multicam.js";
import { primaryCuts, remapAnchor, sourceAt } from "./remap.js";
import type { Anchor, Timeline } from "./schema.js";
import { createComment, listComments, openReview, withSourceTimes } from "./store.js";

/** 1.2× : each cut's source is 1.2 times as long as what it shows */
const cuts = (list: [number, number, number][]): Timeline => ({
  schemaVersion: 1,
  tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items: list.map(([start, end, src], i) => ({ id: `c${i}`, type: "range", start, end, source: { name: "rec", start: src, end: Math.round((src + (end - start) * 1.2) * 1000) / 1000 } })) }],
});
const before = cuts([[0, 100, 0], [100, 158.959, 916.61]]);

describe("a piece at 1.2×", () => {
  it("says the source moment through the cut's own speed", () => {
    expect(sourceAt(before, 132.592)!.time).toBeCloseTo(955.72, 2);
    expect(sourceAt(before, 50)).toEqual({ name: "rec", time: 60 });
  });

  it("carries by the cuts, not by a stored source time that ignored the speed", () => {
    // the next version starts that cut 6 s of recording later, so it shows 5 s less before the moment
    const after = cuts([[0, 100, 0], [100, 153.959, 922.61]]);
    const stale: Anchor = { time: { start: 132.592 }, source: { name: "rec", time: 949.202 } };
    const r = remapAnchor(before, after, stale, 30);
    expect(r.anchor.time!.start).toBeCloseTo(127.592, 2);
    expect(r.remap.status).toBe("exact");
    expect(r.anchor.source!.time).toBeCloseTo(955.72, 2);
    // and back
    expect(remapAnchor(after, before, r.anchor, 30).anchor.time!.start).toBeCloseTo(132.592, 2);
  });

  it("a span stays exact across the same speed, and follows a change of speed", () => {
    const span: Anchor = { time: { start: 110, end: 122 } };
    expect(remapAnchor(before, before, span).anchor.time).toEqual({ start: 110, end: 122 });
    const normal: Timeline = { schemaVersion: 1, tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "c", type: "range", start: 0, end: 100, source: { name: "rec", start: 900, end: 1000 } }] }] };
    const r = remapAnchor(before, normal, span);
    expect(r.remap.status).toBe("exact");
    expect(r.anchor.time!.start).toBeCloseTo(916.61 + 12 - 900, 2);
    expect(r.anchor.time!.end! - r.anchor.time!.start).toBeCloseTo(14.4, 2);
  });

  it("places speaker files and their peaks at the piece's speed", () => {
    const segs = mapThroughCuts(primaryCuts(before), "rec", 900, null);
    const seg = segs.find((s) => s.outStart === 100)!;
    expect(seg).toMatchObject({ outEnd: 158.959, rate: 1.2 });
    expect(seg.srcStart).toBeCloseTo(16.61, 2);
    // one loud second of the file at 55.72 s (recording 955.72) is heard at 132.592 s of the piece
    const windows = new Array(200).fill(0);
    windows[55] = 1;
    const w = peaksToOutput([{ segments: segs, windows, rate: 1, scale: 0 }], 158.959, 1000);
    const at = w.peaks.findIndex((p) => p > 0.5) * (158.959 / 1000);
    expect(at).toBeGreaterThan(131);
    expect(at).toBeLessThan(133);
  });

  it("tells the right source time of a comment already written, without rewriting it", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fb-speed-"));
    try {
      const video = path.join(dir, "piece_v01.mp4");
      await fs.writeFile(video, "x");
      const review = await openReview(video, { timeline: { timeline: before, origin: "sidecar", sourceFile: video }, videoInfo: { duration: 158.959, fps: 30, width: 2, height: 2 } });
      await createComment(review.dir, { body: "here", category: "cut", anchor: { time: { start: 132.592 }, source: { name: "rec", time: 949.202 } } } as never);
      const stored = await listComments(review.dir);
      expect((await withSourceTimes(review.dir, stored))[0].anchor.source!.time).toBeCloseTo(955.72, 2);
      expect((await listComments(review.dir))[0].anchor.source!.time).toBe(949.202);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
