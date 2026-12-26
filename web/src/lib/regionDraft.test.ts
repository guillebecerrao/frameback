import { describe, expect, it } from "vitest";
import { isAdjustingRegion, regionPhase, type RegionEvent, type RegionPhase } from "./regionDraft";

const run = (start: RegionPhase, ...events: RegionEvent[]) => events.reduce(regionPhase, start);

describe("region draft state machine", () => {
  it("drawing leaves the region on screen, no composer", () => {
    expect(run("idle", "draw")).toBe("drawn");
    expect(isAdjustingRegion("drawn")).toBe(true);
  });
  it("touching a handle moves to adjusting; still no composer", () => {
    expect(run("idle", "draw", "adjust")).toBe("adjusting");
    expect(run("idle", "draw", "adjust", "adjust")).toBe("adjusting");
    expect(isAdjustingRegion("adjusting")).toBe(true);
  });
  it("drawing again replaces the region and starts over", () => {
    expect(run("idle", "draw", "adjust", "draw")).toBe("drawn");
  });
  it("only Comment opens the composer", () => {
    expect(run("idle", "draw", "comment")).toBe("composing");
    expect(run("idle", "draw", "adjust", "comment")).toBe("composing");
    expect(isAdjustingRegion("composing")).toBe(false);
  });
  it("composing <-> minimized, any number of times", () => {
    expect(run("composing", "minimize")).toBe("minimized");
    expect(run("composing", "minimize", "restore")).toBe("composing");
    expect(run("composing", "minimize", "restore", "minimize", "restore", "minimize")).toBe("minimized");
  });
  it("adjusting the region while minimized keeps it minimized (the draft survives)", () => {
    expect(run("minimized", "adjust")).toBe("minimized");
    expect(run("minimized", "draw")).toBe("minimized");
  });
  it("Comment from the minimized pill brings the composer back", () => expect(run("minimized", "comment")).toBe("composing"));
  it("minimize and restore do nothing outside their state", () => {
    expect(run("drawn", "minimize")).toBe("drawn");
    expect(run("composing", "restore")).toBe("composing");
    expect(run("idle", "minimize", "restore")).toBe("idle");
  });
  it("Redraw drops back to idle only while adjusting", () => {
    expect(run("idle", "draw", "redraw")).toBe("idle");
    expect(run("idle", "draw", "adjust", "redraw")).toBe("idle");
    expect(run("composing", "redraw")).toBe("composing");
    expect(run("minimized", "redraw")).toBe("minimized");
  });
  it("sent or cancelled ends it from every state", () => {
    for (const s of ["idle", "drawn", "adjusting", "composing", "minimized"] as const) expect(run(s, "end")).toBe("idle");
  });
});
