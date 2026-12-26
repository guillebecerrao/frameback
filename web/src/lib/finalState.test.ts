// BL-127: the Review list, Publish, the top bar and the home say the same about a reopened final.
import { describe, expect, it } from "vitest";
import type { FinalState, PackageElement, ProjectSummary, ReviewableVideo } from "@core/api";
import { canKeep, finalSourceOf, stillFinal, unsentCount, unsentText } from "./finalState";
import { projectChips } from "./home";
import { finalCount, isReopened, statusGlyph, statusLong, statusText } from "./publishPackage";
import { STATUS_TEXT, needsYou, pieceView, versionStatus } from "./reviewList";

const state = (reopened: FinalState["reopened"]): FinalState => ({ file: "final/reel/a_b_reel_final.mp4", source: "entregas/reel/a_b_reel_v03.mp4", version: 3, approvedAt: "2026-12-01T10:00:00.000Z", reopened });
const open = { at: "2026-12-02T10:00:00.000Z", newer: null };
const row = (version: number, o: Partial<ReviewableVideo> = {}): ReviewableVideo => ({
  file: `entregas/reel/a_b_reel_v0${version}.mp4`, name: `a_b_reel_v0${version}.mp4`, dir: "entregas/reel", size: 1, mtime: null, version, piece: "reel", rid: null,
  review: { state: "reviewing", round: 1, counts: { total: 1, open: 1, toProcess: 1 } }, missing: false, openable: true, activityAt: null, ...o,
});

describe("finalState", () => {
  it("names the final that stands, and when the undo is open", () => {
    expect(stillFinal(3)).toBe("v03 is still the final");
    expect(canKeep(state(open))).toBe(true);
    expect(canKeep(state({ ...open, newer: "a_b_reel_v04.mp4" }))).toBe(false);
    expect(canKeep(state(null))).toBe(false);
    expect(finalSourceOf({ final: { file: "f", from: "old/x_v01.mp4", at: "t" } })).toBe("old/x_v01.mp4"); // older server
    expect(finalSourceOf({ final: { file: "f", from: "", at: "t" } })).toBeNull();
  });

  it("the list: Reopened, not done, and it asks for what waits again", () => {
    const r = row(3, { isFinal: true, finalReopened: true });
    expect(STATUS_TEXT[versionStatus(r)]).toBe("Reopened");
    expect(needsYou(r)).toMatchObject({ process: true, total: 1 });
    expect(pieceView({ piece: "reel", rows: [r] }, 0)).toMatchObject({ done: false, reopened: { version: 3 } });
    expect(needsYou(row(3, { isFinal: true })).total).toBe(0);
    expect(pieceView({ piece: "reel", rows: [row(3, { isFinal: true })] }, 0)).toMatchObject({ done: true, reopened: null });
  });

  it("the list keeps saying which final stands once the next version is on top", () => {
    const v = pieceView({ piece: "reel", rows: [row(3, { isFinal: true, finalReopened: true }), row(4)] }, 0);
    expect(v.current?.version).toBe(4);
    expect(v.reopened?.version).toBe(3);
  });

  it("Publish: the file stays final, shown as reopened and not counted as done", () => {
    const e: PackageElement = { key: "video", status: "final", file: null, version: 3, finalState: state(open) };
    expect(isReopened(e)).toBe(true);
    expect(statusGlyph(e.status, true)).toBe("◐");
    expect(statusText(e)).toBe("reopened");
    expect(statusLong(e)).toBe("Video: reopened, v03 is still the final");
    expect(finalCount({ elements: [e, { key: "post", status: "final", file: null, version: 1 }] })).toEqual({ final: 1, total: 2, text: "1 of 2 final · 1 reopened" });
    expect(statusText({ ...e, finalState: state(null) })).toBe("final");
  });

  it("comments that go nowhere on a closed final: only those still asking for a change", () => {
    const c = (human: string, agent = "pending", carriedFrom: unknown = null) => ({ human: { status: human }, agent: { status: agent }, thread: [], carriedFrom }) as never;
    expect(unsentCount([c("open"), c("reopened"), c("open", "prepared"), c("open", "pending", { review: "x_v02" })])).toBe(4);
    expect(unsentCount([c("verified"), c("resolved_by_human"), c("deleted"), c("open", "applied"), c("open", "declined"), c("open", "applied", { review: "x_v02" })])).toBe(0);
    expect(unsentText(1)).toBe("1 comment is not sent: this version is the approved final. Reopen it to send it to the agent.");
    expect(unsentText(2)).toMatch(/^2 comments are not sent: .* send them to the agent\.$/);
  });

  it("the home chip", () => {
    const p = { path: "p", name: "p", template: "v1", manifest: "ok", hasFinal: true } as unknown as ProjectSummary;
    expect(projectChips(p).map((c) => c.text)).toEqual(["Final ✓"]);
    expect(projectChips({ ...p, reopenedFinals: 1 }).map((c) => c.text)).toEqual(["Reopened"]);
  });
});

describe("BL-141: what was sent to the agent, in one sentence", () => {
  it("says processing only when an agent took it, and a final never reads as unfinished", async () => {
    const { sentNotice } = await import("./finalState");
    expect(sentNotice("submitted", false).title).toBe("Sent to the agent. It has not started yet.");
    expect(sentNotice("processing", false).title).toBe("The agent is working on it.");
    expect(sentNotice("submitted", true)).toMatchObject({ title: "This version is the final.", action: "Take it back" });
    expect(sentNotice("submitted", true).text).toContain("no agent has started");
    expect(sentNotice("processing", true).text).toContain("the agent is working on what you sent");
  });
});

it("BL-141: a remark the agent read and answered is not a comment left to send", () => {
  const c = (reply: string | null) => ({ human: { status: "open" }, agent: { status: "acknowledged", plan: null, reply }, thread: [], carriedFrom: null }) as never;
  expect(unsentCount([c("Thanks"), c(null)])).toBe(1);
});
