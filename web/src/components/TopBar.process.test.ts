// BL-100: "Process review" must not invite a send once the version is approved as final.
import { describe, expect, it } from "vitest";
import { APPROVED_AS_FINAL, NOTHING_TO_PROCESS, processState } from "./TopBar";
import { hasSomethingToProcess, pendingCover } from "../lib/videoCover";

describe("processState", () => {
  it("reviewing and not approved: enabled", () => {
    expect(processState("reviewing", false)).toEqual({ enabled: true, title: "Send everything to the agent" });
  });
  it("approved as final: disabled with the reason, whatever the review state", () => {
    for (const s of ["reviewing", "submitted", "delivered", "closed"] as const) {
      expect(processState(s, true)).toEqual({ enabled: false, title: APPROVED_AS_FINAL });
    }
    expect(APPROVED_AS_FINAL).toBe("Approved as final");
  });
  it("approval gone (another version became the final): back to normal", () => {
    expect(processState("reviewing", false).enabled).toBe(true);
  });
  it("already sent: disabled with the old reason", () => {
    expect(processState("submitted", false)).toEqual({ enabled: false, title: "This review was already sent" });
  });
});

// BL-105: a pending cover change counts like a comment, also on an approved final; it never enables a review already sent.
describe("processState with a pending cover change", () => {
  it("approved as final + cover pending + reviewing: enabled, with its own title", () => {
    expect(processState("reviewing", true, true)).toEqual({ enabled: true, title: "Send the cover change to the agent" });
  });
  it("approved as final, no cover change: still disabled (BL-100)", () => {
    expect(processState("reviewing", true, false)).toEqual({ enabled: false, title: APPROVED_AS_FINAL });
    expect(processState("reviewing", true)).toEqual({ enabled: false, title: APPROVED_AS_FINAL });
  });
  it("a review already sent stays closed to a new send, cover change or not", () => {
    expect(processState("submitted", true, true).enabled).toBe(false);
    expect(processState("submitted", false, true)).toEqual({ enabled: false, title: "This review was already sent" });
  });
  it("not approved: unchanged", () => {
    expect(processState("reviewing", false, true)).toEqual({ enabled: true, title: "Send everything to the agent" });
  });
});

// BL-105 r2 (real use): Process review is enabled exactly when there is something to process. After ★ on a cover, the cover's
// own review had no comments but offered Process review, and the dialog said "no comments, nothing to change".
describe("processState: nothing to process", () => {
  it("reviewing with no open comment: disabled, with the reason", () => {
    expect(processState("reviewing", false, false, false)).toEqual({ enabled: false, title: NOTHING_TO_PROCESS });
  });
  it("the cover change alone is something to process (it is a comment), also on an approved final", () => {
    expect(processState("reviewing", false, true, true).enabled).toBe(true);
    expect(processState("reviewing", false, true, false).enabled).toBe(true);
    expect(processState("reviewing", true, true, false).enabled).toBe(true);
  });
  it("with the real predicate: an open cover comment counts; resolved or deleted comments do not", () => {
    const c = (status: string, request: unknown = null) => ({ id: "c-1", human: { status }, agent: { status: "pending" }, request }) as never;
    const cover = [c("open", { kind: "cover", artifact: "cover-9x16", basedOn: "x_reel_cover-9x16_b_v02" })];
    expect(processState("reviewing", false, !!pendingCover(cover), hasSomethingToProcess(cover)).enabled).toBe(true);
    const done = [c("verified"), c("resolved_by_human"), c("deleted")];
    expect(processState("reviewing", false, !!pendingCover(done), hasSomethingToProcess(done))).toEqual({ enabled: false, title: NOTHING_TO_PROCESS });
    expect(processState("reviewing", false, false, hasSomethingToProcess([c("reopened")])).enabled).toBe(true);
  });
  it("a sent review stays closed whatever it holds", () => {
    expect(processState("submitted", false, false, false)).toEqual({ enabled: false, title: "This review was already sent" });
  });
});
