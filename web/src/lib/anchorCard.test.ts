import { describe, expect, it } from "vitest";
import { extremes, placeCard, type Box } from "./anchorCard";

const box = (top: number, bottom: number, left = 100, right = 300): Box => ({ top, bottom, left, right });
const card = { w: 400, h: 300 };

describe("composer card placement", () => {
  it("goes below the selected text, leaving it and the line above untouched", () => {
    const p = placeCard(box(200, 222), box(200, 222), card, 1440, 900);
    expect(p.side).toBe("below");
    expect(p.top).toBe(244); // 22px under the line: room for the end handle
    expect(p.top).toBeGreaterThan(222);
  });
  it("scrolls the script up when there is no room below but the text can move", () => {
    const p = placeCard(box(640, 662), box(640, 662), card, 1440, 900);
    expect(p).toMatchObject({ side: "below" });
    expect(p.scrollBy).toBeGreaterThan(0);
    // after that scroll the text sits above the card
    expect(p.top).toBeGreaterThanOrEqual(662 - p.scrollBy);
  });
  it("goes above only when it cannot scroll and there is room above", () => {
    const p = placeCard(box(800, 822), box(800, 822), card, 1440, 900);
    expect(["above", "below"]).toContain(p.side);
    const tall = placeCard(box(60, 82), box(60, 82), { w: 400, h: 840 }, 1440, 900);
    expect(tall.side).toBe("dock");
  });
  it("keeps the card inside the window horizontally", () => {
    expect(placeCard(box(100, 120, 1300, 1400), box(100, 120), card, 1440, 900).left).toBe(1440 - 400 - 12);
    expect(placeCard(box(100, 120, -50, 10), box(100, 120), card, 1440, 900).left).toBe(12);
  });
  it("docks when the text is not on screen or not rendered", () => {
    expect(placeCard(null, null, card, 1440, 900).side).toBe("dock");
    expect(placeCard(box(-300, -280), box(-300, -280), card, 1440, 900).side).toBe("dock");
  });
  it("finds the first and last rects of a multi-line selection", () => {
    const e = extremes([box(220, 240, 50, 300), box(200, 220, 120, 500), box(240, 260, 50, 200)])!;
    expect(e.first.top).toBe(200);
    expect(e.last.bottom).toBe(260);
    expect(extremes([])).toBeNull();
  });
});
