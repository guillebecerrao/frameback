import { describe, expect, it } from "vitest";
import type { Timeline } from "@core/schema";
import { mutedOf, unmuteComment, unmuteText } from "./muted";

const tl = { schemaVersion: 1, tracks: [], muted: [{ speaker: "guest", start: 30, end: 31 }, { speaker: "host", start: 1, end: 2 }, { speaker: "guest", start: 10, end: 12.5 }] } as Timeline;

describe("muted ranges in the lanes (BL-163)", () => {
  it("the ranges of one speaker, in time order", () => {
    expect(mutedOf(tl, "guest")).toEqual([{ start: 10, end: 12.5 }, { start: 30, end: 31 }]);
    expect(mutedOf(tl, "screen")).toEqual([]);
    expect(mutedOf(null, "guest")).toEqual([]);
    // BL-163 review: drawn inside the piece
    const far = { ...tl, duration: 60, muted: [{ speaker: "guest", start: 50, end: 1e308 }, { speaker: "guest", start: 70, end: 80 }] };
    expect(mutedOf(far, "guest")).toEqual([{ start: 50, end: 60 }]);
    expect(mutedOf({ ...far, duration: null }, "guest", 55)).toEqual([{ start: 50, end: 55 }]);
  });

  it("asks not to mute a stretch or the whole piece, as a structured request", () => {
    expect(unmuteComment("guest", "Guest", { start: 10, end: 12.5 })).toEqual({
      anchor: { time: { start: 10, end: 12.5 } }, category: "audio", action: "keep", priority: "must",
      body: "Do not mute Guest here.", request: { kind: "unmute", scope: "range", speaker: "guest", start: 10, end: 12.5 },
    });
    expect(unmuteComment("guest", "Guest", null)).toEqual({
      anchor: { scope: "video" }, category: "audio", action: "keep", priority: "must",
      body: "Do not mute Guest anywhere in this piece.", request: { kind: "unmute", scope: "piece", speaker: "guest" },
    });
  });

  it("names the request in the comment list", () => {
    expect(unmuteText({ kind: "unmute", scope: "range", speaker: "guest", start: 10, end: 12.5 })).toBe("Don't mute guest · 0:10–0:12");
    expect(unmuteText({ kind: "unmute", scope: "piece", speaker: "guest" })).toBe("Don't mute guest · whole piece");
    expect(unmuteText({ kind: "unmute", scope: "piece" })).toBe("Don't mute anyone · whole piece");
  });
});
