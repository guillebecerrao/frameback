import { describe, expect, it } from "vitest";
import type { Timeline } from "@core/schema";
import {
  availableTracks, clampPps, defaultPps, defaultTrack, dragTime, filmSlots, isDoubleTap, itemAt, MAX_PPS, moveHandle,
  pinchPps, rangeEnd, rangeFromItem, rangeReady, tapSide, thumbFrame, timeToX, viewportFraction, visibleSpan, xToTime,
} from "./mobileTimeline";

const item = (id: string, start: number, end?: number) => ({ id, type: "range", start, ...(end != null ? { end } : {}) });
const tl = (tracks: Timeline["tracks"]): Timeline => ({ schemaVersion: 1, tracks } as unknown as Timeline);

describe("centered playhead", () => {
  it("keeps the current time at the center and maps both ways", () => {
    expect(timeToX(10, 10, 50, 196)).toBe(196);
    expect(timeToX(12, 10, 50, 196)).toBe(296);
    expect(xToTime(296, 10, 50, 196)).toBeCloseTo(12);
    expect(xToTime(timeToX(7.3, 10, 80, 200), 10, 80, 200)).toBeCloseTo(7.3);
  });
  it("dragging right goes back in time and clamps to the video", () => {
    expect(dragTime(10, 100, 50, 30)).toBe(8);
    expect(dragTime(10, -100, 50, 30)).toBe(12);
    expect(dragTime(1, 500, 50, 30)).toBe(0);
    expect(dragTime(29, -500, 50, 30)).toBe(30);
  });
  it("computes the visible window and the mini-map rectangle", () => {
    const { t0, t1 } = visibleSpan(10, 50, 400, 0);
    expect(t0).toBeCloseTo(6);
    expect(t1).toBeCloseTo(14);
    const f = viewportFraction(10, 50, 400, 20);
    expect(f.left).toBeCloseTo(0.3);
    expect(f.width).toBeCloseTo(0.4);
    expect(viewportFraction(0, 50, 400, 20).left).toBe(0);
  });
});

describe("zoom", () => {
  it("clamps between fit-all and the frame level", () => {
    expect(clampPps(1000, 400, 40)).toBe(MAX_PPS);
    expect(clampPps(0.001, 400, 40)).toBeCloseTo(10);
    expect(clampPps(30, 400, 40)).toBe(30);
  });
  it("default shows about 12 s, or the whole short clip", () => {
    expect(defaultPps(360, 60)).toBeCloseTo(30);
    expect(defaultPps(360, 6)).toBeCloseTo(60);
  });
  it("pinch scales the zoom the pinch started from", () => {
    expect(pinchPps(30, 100, 200, 400, 60)).toBeCloseTo(60);
    expect(pinchPps(30, 100, 50, 400, 60)).toBeCloseTo(15);
    expect(pinchPps(30, 100, 10000, 400, 60)).toBe(MAX_PPS);
    expect(pinchPps(30, 100, 1, 400, 60)).toBeCloseTo(400 / 60);
    expect(pinchPps(30, 0, 200, 400, 60)).toBe(30);
  });
});

describe("filmstrip slots", () => {
  it("covers the window with fixed slots drawn from their middle", () => {
    const s = filmSlots(1, 4, 1, 10);
    expect(s.map((x) => x.k)).toEqual([1, 2, 3, 4]);
    expect(s[0].mid).toBeCloseTo(1.5);
  });
  it("stays inside the video", () => {
    expect(filmSlots(-5, 100, 2, 6).map((x) => x.k)).toEqual([0, 1, 2, 3]);
    expect(filmSlots(0, 1, 0, 6)).toEqual([]);
    expect(filmSlots(0, 5, 2, 5).at(-1)!.mid).toBe(5);
  });
  it("keys thumbnails by frame", () => {
    expect(thumbFrame(1.02, 25)).toBe(26);
  });
});

describe("tracks", () => {
  it("offers only tracks that have items, one at a time", () => {
    expect(availableTracks(null)).toEqual(["none", "audio"]);
    const t = tl([
      { id: "cuts", label: "Cuts", kind: "segments", items: [item("a", 0, 1)] },
      { id: "captions", label: "C", kind: "segments", items: [] },
      { id: "words", label: "W", kind: "segments", items: [item("w", 0, 1)] },
    ]);
    expect(availableTracks(t)).toEqual(["none", "audio", "cuts", "words"]);
  });
  it("defaults to no track for reels and audio for interviews", () => {
    expect(defaultTrack(null)).toBe("none");
    expect(defaultTrack(tl([{ id: "cuts", label: "x", kind: "segments", items: [item("a", 0, 1)] }]))).toBe("none");
    expect(defaultTrack(tl([{ id: "speakers", label: "x", kind: "segments", items: [item("s", 0, 3)] }]))).toBe("audio");
  });
  it("finds the item under a time", () => {
    const items = [item("a", 0, 2), item("b", 2, 5)];
    expect(itemAt(items, 1)?.id).toBe("a");
    expect(itemAt(items, 2)?.id).toBe("b");
    expect(itemAt(items, 5)).toBeUndefined();
  });
});

describe("range", () => {
  it("takes the bounds of a highlighted item, not of a point", () => {
    expect(rangeFromItem(item("a", 2, 5))).toEqual({ start: 2, end: 5 });
    expect(rangeFromItem(item("p", 3))).toBeNull();
    expect(rangeFromItem(null)).toBeNull();
  });
  it("the end follows the playhead but never before one frame after the start", () => {
    expect(rangeEnd({ start: 2, end: null }, 5, 25, 30)).toBe(5);
    expect(rangeEnd({ start: 2, end: null }, 1, 25, 30)).toBeCloseTo(2.04);
    expect(rangeEnd({ start: 2, end: 4 }, 9, 25, 30)).toBe(4);
    expect(rangeEnd({ start: 2, end: null }, 99, 25, 30)).toBe(30);
  });
  it("moves handles without crossing and inside the video", () => {
    expect(moveHandle("in", 9, { start: 2, end: 4 }, 25, 30)).toEqual({ start: 3.96, end: 4 });
    expect(moveHandle("in", -3, { start: 2, end: 4 }, 25, 30).start).toBe(0);
    expect(moveHandle("out", 1, { start: 2, end: 4 }, 25, 30).end).toBeCloseTo(2.04);
    expect(moveHandle("out", 99, { start: 2, end: 4 }, 25, 30).end).toBe(30);
    expect(rangeReady(2, 2.04, 25)).toBe(true);
    expect(rangeReady(2, 2.01, 25)).toBe(false);
  });
});

describe("video gestures", () => {
  it("left half skips back, right half forward", () => {
    expect(tapSide(50, 0, 200)).toBe("back");
    expect(tapSide(150, 0, 200)).toBe("forward");
  });
  it("double tap needs the same half within the window", () => {
    expect(isDoubleTap(null, 100, "back")).toBe(false);
    expect(isDoubleTap({ at: 0, side: "back" }, 250, "back")).toBe(true);
    expect(isDoubleTap({ at: 0, side: "back" }, 250, "forward")).toBe(false);
    expect(isDoubleTap({ at: 0, side: "back" }, 400, "back")).toBe(false);
  });
});
