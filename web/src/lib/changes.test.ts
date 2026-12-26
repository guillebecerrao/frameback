import { describe, expect, it } from "vitest";
import { changeTitle, changesSummary, nextChange } from "./changes";

const spans = [
  { start: 4.5, end: 5.5, kinds: ["cut" as const], notes: ["cut changed"] },
  { start: 20, end: 26, kinds: ["cut" as const, "graphic" as const], notes: ["new material", "overlay Title new"] },
];

describe("changes (BL-168)", () => {
  it("next change: the first one that starts after now; past the last, back to the first", () => {
    expect(nextChange(spans, 0)).toBe(spans[0]);
    expect(nextChange(spans, 4.5)).toBe(spans[1]); // already there: the next one
    expect(nextChange(spans, 5)).toBe(spans[1]);
    expect(nextChange(spans, 21)).toBe(spans[0]);
    expect(nextChange([], 3)).toBeNull();
  });

  it("summary and title in plain words", () => {
    expect(changesSummary({ previous: "demo_x_yt_v01.mp4", before: 1800, after: 1500, spans })).toBe("2 changes since v01 · 30:00 → 25:00");
    expect(changesSummary({ previous: "trial/v1", before: 12, after: 12, spans: spans.slice(0, 1) })).toBe("1 change since v1");
    expect(changesSummary({ previous: "x_v02.mp4", before: 10, after: 10, spans: [] })).toBe("No changes since v02");
    expect(changeTitle(spans[1])).toBe("0:20 – 0:26 · new material, overlay Title new");
  });
});
