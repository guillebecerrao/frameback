import { describe, expect, it } from "vitest";
import { finalRequestText, versionOf } from "./finalRequests";

describe("final requests on the piece (BL-164)", () => {
  it("says each state", () => {
    const base = { file: "entregas/reel/demo_reel_v03.mp4", at: "2026-12-20T10:00:00.000Z" };
    expect(finalRequestText({ ...base, state: "requested" })).toBe("Waiting for the full-quality render of demo_reel_v03.mp4");
    expect(finalRequestText({ ...base, state: "ready", readyFile: "entregas/reel/demo_reel_v04.mp4" })).toBe("Full-quality render demo_reel_v04.mp4 is ready to approve: watch it in its review");
    expect(versionOf("entregas/reel/demo_reel_v04.mp4")).toBe(4);
    expect(versionOf("entregas/reel/demo_reel_final.mp4")).toBeNull();
    expect(finalRequestText({ ...base, state: "delivered", deliveredFile: "entregas/reel/demo_reel_v04.mp4" })).toBe("Full-quality render demo_reel_v04.mp4 of demo_reel_v03.mp4 is the final");
    expect(finalRequestText({ ...base, state: "cancelled", cancelledBy: "entregas/reel/demo_reel_v07.mp4" })).toContain("demo_reel_v07.mp4 was approved");
  });
});
