import { describe, expect, it } from "vitest";
import type { ReelUse } from "@core/api";
import { leavingAt, longHref, reelHref, reelNumber, reelRuns, reelStatusText, returnTo, startAt } from "./reelUsage";

const use = (piece: string, ...stretches: [number, number][]): ReelUse => ({
  piece, file: `${piece}.mp4`, version: 1, rid: null, state: "reviewing", isFinal: false, stretches: stretches.map(([start, end]) => ({ start, end })),
});

describe("reelRuns", () => {
  it("stacks overlapping reels and keeps separate ones on one row", () => {
    const { runs, rows } = reelRuns([use("a", [0, 40]), use("b", [20, 60]), use("c", [100, 120])], 10, 14);
    expect(rows).toBe(2);
    expect(runs.map((r) => [r.use.piece, r.row])).toEqual([["a", 0], ["b", 1], ["c", 0]]);
  });
  it("joins the cuts of one reel when the zoom cannot tell them apart, never two reels", () => {
    const uses = [use("a", [0, 10], [11, 20]), use("b", [20.5, 30])];
    expect(reelRuns(uses, 1, 1).runs.map((r) => [r.use.piece, r.start, r.end, r.count])).toEqual([["a", 0, 20, 2], ["b", 20.5, 30, 1]]);
    expect(reelRuns(uses, 10, 1).runs).toHaveLength(3);
  });
  it("blocks widened to the minimum do not cover each other", () => {
    expect(reelRuns([use("a", [0, 1]), use("b", [5, 6])], 1, 14).rows).toBe(2);
  });
  it("no uses, no rows", () => expect(reelRuns([], 1, 14)).toEqual({ runs: [], rows: 0 }));
});

describe("labels", () => {
  it("Final comes from the pointer, not the state", () => {
    expect(reelStatusText({ isFinal: true, state: "reviewing" })).toBe("Final ✓");
    expect(reelStatusText({ isFinal: false, state: "reviewing" })).toBe("In review");
    expect(reelStatusText({ isFinal: false, state: null })).toBe("Not reviewed yet");
  });
  it("the number of a piece id", () => expect([reelNumber("reel-7-idea"), reelNumber("reel")]).toEqual(["7", ""]));
});

describe("there and back", () => {
  const from = { rid: "talk yt&1", piece: "yt", time: 485.333 };
  it("the reel's link brings back the long video and its moment", () => {
    const search = new URL(reelHref("clients/demo", "reel-1-hook", "r1", from), "http://x").search;
    expect(returnTo(search)).toEqual({ ...from, time: 485.33 });
    const back = new URL(longHref("clients/demo", returnTo(search)!), "http://x");
    expect(back.pathname).toBe("/p/clients/demo/review/yt");
    expect([back.searchParams.get("r"), startAt(back.search)]).toEqual([from.rid, 485.33]);
  });
  it("ignores a missing or malformed moment", () => {
    for (const s of ["", "?from=x", "?from=x&ft=-1", "?from=x&ft=1e9", "?ft=3"]) expect(returnTo(s)).toBeNull();
    expect(startAt("?t=abc")).toBeNull();
  });
  it("comes back to the playhead when it is inside the block, else to the block", () => {
    expect(leavingAt(12, { start: 10, end: 20 })).toBe(12);
    expect(leavingAt(0, { start: 10, end: 20 })).toBe(10);
  });
});
