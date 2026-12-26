import { describe, expect, it } from "vitest";
import { GRID_GAP, PROFILE_WIDTH, THUMB_FEED_WIDTH, artifactRatio, boxStyle, feedSize, gridCrop, safeZones, tileWidth, zonesTouched } from "./feedPreview";

describe("feed sizes (EP-004 §4)", () => {
  it("thumb 16:9 is 320 px wide at its ratio", () => {
    expect(THUMB_FEED_WIDTH).toBe(320);
    expect(feedSize("thumb-16x9")).toEqual({ width: 320, height: 180 });
    expect(feedSize("thumb-16x9", 1200)).toEqual({ width: 320, height: 180 }); // not tied to the grid
  });

  it("9:16 is one third of the grid width (gutters out), at 9:16", () => {
    const w = tileWidth(PROFILE_WIDTH);
    expect(w).toBeCloseTo((PROFILE_WIDTH - 2 * GRID_GAP) / 3, 6);
    const s = feedSize("cover-9x16", 390);
    expect(s.width).toBeCloseTo(128.67, 2);
    expect(s.height / s.width).toBeCloseTo(16 / 9, 2);
    expect(feedSize("cover-9x16", 602).width).toBeCloseTo(199.33, 2);
  });

  it("4:5 is one third of the grid width at 4:5 (the 1:1 crop is drawn on top)", () => {
    const s = feedSize("cover-4x5", 390);
    expect(s.width).toBeCloseTo(128.67, 2);
    expect(s.height / s.width).toBeCloseTo(5 / 4, 2);
  });

  it("an empty grid has no tiles", () => {
    expect(tileWidth(0)).toBe(0);
    expect(tileWidth(Number.NaN)).toBe(0);
  });
});

describe("grid crop", () => {
  it("4:5 → centered 1:1 (10 % cut at the top and at the bottom)", () => {
    const c = gridCrop("cover-4x5")!;
    expect(c).toEqual({ x: 0, y: 0.1, w: 1, h: 0.8 });
    // the crop is square in pixels: w * ratio / h = 1
    expect((c.w * artifactRatio("cover-4x5")) / c.h).toBeCloseTo(1, 6);
  });

  it("9:16 → centered 3:4 in the profile grid", () => {
    const c = gridCrop("cover-9x16")!;
    expect(c.x).toBe(0);
    expect(c.w).toBe(1);
    expect(c.y).toBeCloseTo(0.125, 4);
    expect(c.h).toBeCloseTo(0.75, 4);
    expect((c.w * artifactRatio("cover-9x16")) / c.h).toBeCloseTo(3 / 4, 4);
  });

  it("a thumbnail is never cropped", () => {
    expect(gridCrop("thumb-16x9")).toBeNull();
  });
});

describe("safe zones", () => {
  it("every zone is inside the image", () => {
    for (const a of ["cover-9x16", "cover-4x5", "thumb-16x9"] as const) {
      const zones = safeZones(a);
      expect(zones.length).toBeGreaterThan(0);
      for (const z of zones) {
        expect(z.x).toBeGreaterThanOrEqual(0);
        expect(z.y).toBeGreaterThanOrEqual(0);
        expect(z.x + z.w).toBeLessThanOrEqual(1 + 1e-9);
        expect(z.y + z.h).toBeLessThanOrEqual(1 + 1e-9);
        expect(z.w).toBeGreaterThan(0);
        expect(z.h).toBeGreaterThan(0);
      }
      expect(new Set(zones.map((z) => z.id)).size).toBe(zones.length);
    }
  });

  it("9:16 has the top bar, the caption and the side buttons of a reel player", () => {
    expect(safeZones("cover-9x16").map((z) => z.id)).toEqual(["top", "actions", "caption"]);
  });

  it("4:5 zones are exactly what the 1:1 grid crop cuts", () => {
    const [top, bottom] = safeZones("cover-4x5");
    const c = gridCrop("cover-4x5")!;
    expect(top.h).toBeCloseTo(c.y, 6);
    expect(bottom.y).toBeCloseTo(c.y + c.h, 6);
    expect(bottom.y + bottom.h).toBeCloseTo(1, 6);
  });

  it("thumb: the duration badge sits at the bottom right", () => {
    const [d] = safeZones("thumb-16x9");
    expect(d.id).toBe("duration");
    expect(d.x).toBeGreaterThan(0.5);
    expect(d.y).toBeGreaterThan(0.5);
  });

  it("zonesTouched: a title at the bottom of a 9:16 cover sits under the caption; a centered point touches nothing", () => {
    const zones = safeZones("cover-9x16");
    expect(zonesTouched({ shape: "rect", x: 0.1, y: 0.8, w: 0.7, h: 0.15 }, zones).map((z) => z.id)).toEqual(["caption"]);
    expect(zonesTouched({ shape: "point", x: 0.5, y: 0.5 }, zones)).toEqual([]);
    expect(zonesTouched({ shape: "point", x: 0.9, y: 0.5 }, zones).map((z) => z.id)).toEqual(["actions"]);
  });

  it("boxStyle → CSS percentages", () => {
    expect(boxStyle({ x: 0, y: 0.1, w: 1, h: 0.8 })).toEqual({ left: "0%", top: "10%", width: "100%", height: "80%" });
  });
});
