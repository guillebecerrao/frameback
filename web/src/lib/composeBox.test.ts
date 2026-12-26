import { describe, expect, it } from "vitest";
import { composeBox, MIN_COMPOSE_HEIGHT } from "./composeBox";

describe("composeBox (BL-030 r2)", () => {
  it("no keyboard: the whole layout viewport", () => {
    expect(composeBox({ innerHeight: 664, vvHeight: 664, vvOffsetTop: 0, scrollY: 0 })).toEqual({ top: 0, height: 664, keyboard: false, pageScrolled: false });
  });

  it("Chrome iOS / Android: the layout viewport shrinks too; nothing is subtracted twice", () => {
    // r1 computed bottom = innerHeight - vv.height with a stale innerHeight (664): 334px above a 330px viewport = off-screen.
    expect(composeBox({ innerHeight: 330, vvHeight: 330, vvOffsetTop: 0, scrollY: 0 })).toEqual({ top: 0, height: 330, keyboard: false, pageScrolled: false });
  });

  it("Safari: only the visual viewport shrinks", () => {
    expect(composeBox({ innerHeight: 664, vvHeight: 330, vvOffsetTop: 0, scrollY: 0 })).toEqual({ top: 0, height: 330, keyboard: true, pageScrolled: false });
  });

  it("iOS scroll-into-view: follows offsetTop; scrollY only flags the page for restoring", () => {
    expect(composeBox({ innerHeight: 664, vvHeight: 330, vvOffsetTop: 200, scrollY: 200 })).toEqual({ top: 200, height: 330, keyboard: true, pageScrolled: true });
  });

  it("stale vv.height larger than what is left: clamped to the layout viewport", () => {
    expect(composeBox({ innerHeight: 330, vvHeight: 664, vvOffsetTop: 0, scrollY: 0 })).toMatchObject({ top: 0, height: 330 });
    expect(composeBox({ innerHeight: 664, vvHeight: 400, vvOffsetTop: 400, scrollY: 0 })).toMatchObject({ top: 400, height: 264 });
  });

  it("bogus values never push the box off-screen or collapse it", () => {
    expect(composeBox({ innerHeight: 664, vvHeight: 330, vvOffsetTop: -50, scrollY: 0 }).top).toBe(0);
    expect(composeBox({ innerHeight: 664, vvHeight: 330, vvOffsetTop: 5000, scrollY: 0 }).top).toBe(664 - MIN_COMPOSE_HEIGHT);
    expect(composeBox({ innerHeight: 664, vvHeight: 20, vvOffsetTop: 0, scrollY: 0 }).height).toBe(MIN_COMPOSE_HEIGHT);
    expect(composeBox({ innerHeight: 664, vvHeight: Number.NaN, vvOffsetTop: null, scrollY: 0 })).toMatchObject({ top: 0, height: 664 });
  });

  it("no visualViewport: the layout viewport", () => {
    expect(composeBox({ innerHeight: 700, vvHeight: null, vvOffsetTop: null, scrollY: 12 })).toEqual({ top: 0, height: 700, keyboard: false, pageScrolled: true });
  });
});
