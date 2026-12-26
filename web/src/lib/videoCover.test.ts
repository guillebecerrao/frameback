import { describe, expect, it } from "vitest";
import { coverChangeLine, coverInvitation, coverLabel, hasSomethingToProcess, openWork, pendingCover } from "./videoCover";

const c = (id: string, status: string, request: unknown) => ({ id, human: { status }, agent: { status: "pending" }, thread: [], request }) as never;

describe("pendingCover", () => {
  it("is the open cover comment; resolved, deleted or other requests do not count", () => {
    expect(pendingCover([])).toBeNull();
    expect(pendingCover([c("c-1", "open", null), c("c-2", "open", { kind: "variants", count: 2 })])).toBeNull();
    expect(pendingCover([c("c-3", "verified", { kind: "cover", basedOn: "x_reel_cover-9x16_a_v01" })])).toBeNull();
    expect(pendingCover([c("c-4", "reopened", { kind: "cover", basedOn: "x_reel_cover-9x16_a_v01" })])).toEqual({ id: "c-4", basedOn: "x_reel_cover-9x16_a_v01" });
    expect(pendingCover([c("c-5", "open", { kind: "cover", basedOn: null })])).toEqual({ id: "c-5", basedOn: null });
  });
});

describe("labels", () => {
  it("coverLabel", () => {
    expect(coverLabel("ia_charla_reel_cover-9x16_b_v03")).toBe("Cover 9:16 · B · v03");
    expect(coverLabel("ia_charla_yt_thumb-16x9_v02")).toBe("Thumb 16:9 · v02");
    expect(coverLabel(null)).toBe("none");
    expect(coverLabel("something-else")).toBe("something-else");
  });
  it("coverInvitation leads to a regeneration and never says it starts by itself", () => {
    expect(coverInvitation("ia_charla_reel_cover-9x16_b_v03")).toBe("New cover chosen (Cover 9:16 · B · v03): regenerate the video with it.");
    expect(coverInvitation(null)).toContain("without a cover frame");
  });
});

describe("BL-105 r2: the cover change on the send", () => {
  it("coverChangeLine names it the way the confirmation shows it", () => {
    expect(coverChangeLine("ia_charla_reel-1-hook_cover-9x16_b_v02")).toBe("Cover change: use cover-9x16 b");
    expect(coverChangeLine("ia_charla_yt_thumb-16x9_v03")).toBe("Cover change: use thumb-16x9");
    expect(coverChangeLine(null)).toBe("Cover change: no cover");
  });
  it("hasSomethingToProcess: open or reopened comments only", () => {
    expect(hasSomethingToProcess([])).toBe(false);
    expect(hasSomethingToProcess([c("c-1", "verified", null), c("c-2", "deleted", null)])).toBe(false);
    expect(hasSomethingToProcess([c("c-3", "open", { kind: "cover", basedOn: null })])).toBe(true);
  });
});


describe("BL-141: a cover change that is already done", () => {
  const A = "x_reel_cover-9x16_a_v01";
  const cover = (o: { agent?: object; basedOn?: string | null; revision?: number } = {}) =>
    ({ id: "c-1", human: { status: "open", revision: o.revision ?? 1 }, agent: { status: "pending", ...o.agent }, thread: [], request: { kind: "cover", basedOn: o.basedOn === undefined ? A : o.basedOn } }) as never;
  it("is not pending when the video carries it, nor when the agent applied it", () => {
    expect(pendingCover([cover()], null)).toMatchObject({ basedOn: A });
    expect(pendingCover([cover()], "x_reel_cover-9x16_b_v01")).toMatchObject({ basedOn: A });
    expect(pendingCover([cover()], A)).toBeNull();
    expect(pendingCover([cover({ basedOn: null })], null)).toBeNull();
    expect(pendingCover([cover({ agent: { status: "applied", seenRevision: 1 } })], null)).toBeNull();
  });
  it("changed after the agent applied it, it is pending again", () => {
    expect(pendingCover([cover({ agent: { status: "applied", seenRevision: 1 }, revision: 2 })], null)).toMatchObject({ basedOn: A });
  });
  it("does not hold Process review on; neither does a message of the agent nobody answered", () => {
    expect(hasSomethingToProcess(openWork([cover()], A))).toBe(false);
    expect(hasSomethingToProcess(openWork([cover()], null))).toBe(true);
    const note = (author: string) => ({ id: "c-2", openedBy: "agent", human: { status: "open" }, agent: { status: "applied" }, thread: [{ author }] }) as never;
    expect(hasSomethingToProcess(openWork([note("agent")], null))).toBe(false);
    expect(hasSomethingToProcess(openWork([note("human")], null))).toBe(true);
  });
});
