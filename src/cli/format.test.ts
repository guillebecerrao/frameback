import { describe, expect, it } from "vitest";
import type { Event } from "../core/schema.js";
import { formatCommentRow, formatEventText, truncate } from "./format.js";
import { describeAsset, formatRequest } from "../core/export.js";

const ev = (type: Event["type"], data: Record<string, unknown>, commentId?: string, seq = 7): Event => ({
  seq, at: "2026-01-01T00:00:00.000Z", type, review: "r", actor: "agent", commentId, data,
});

describe("formatEventText", () => {
  it("renders agent status, thread and state events", () => {
    expect(formatEventText(ev("comment.agent_status", { status: "prepared", plan: "shift crop", reply: null, appliedIn: "r_v2" }, "c-0001"), "/x"))
      .toBe('#7 comment.agent_status c-0001 agent=prepared plan="shift crop" applied-in=r_v2');
    expect(formatEventText(ev("thread.message", { author: "human", text: "a cut" }, "c-0002"), "/x")).toBe('#7 thread.message c-0002 human: "a cut"');
    expect(formatEventText(ev("review.state", { state: "delivered", nextVideo: "../../r_v2.mp4" }), "/x")).toBe("#7 review.state state=delivered next=../../r_v2.mp4");
    expect(formatEventText(ev("review.state", { state: "reviewing", reopened: true, round: 2 }), "/x")).toBe("#7 review.state state=reviewing reopened round=2");
  });

  it("renders asset reviews (BL-058): image targets with region, variant requests, choice.set, the subject", () => {
    const data = { target: { kind: "image", id: "cover-9x16", variant: "b" }, region: { shape: "rect" }, category: "framing", priority: "should", body: "warmer", request: { kind: "variants", count: 3, basedOn: "b" } };
    expect(formatEventText(ev("comment.created", data, "c-0002"), "/x")).toBe('#7 comment.created c-0002 [should/framing] cover-9x16/b region(rect) request(variants x3 from b) "warmer"');
    expect(formatEventText(ev("choice.set", { variant: "c", previous: "b" }), "/x")).toBe("#7 choice.set variant=c (was b)");
    expect(formatEventText(ev("choice.set", { variant: null, previous: "c" }), "/x")).toBe("#7 choice.set choice cleared (was c)");
    expect(formatEventText(ev("review.opened", { video: "../../a_v02.jpg", subject: "image-set" }), "/x")).toBe("#7 review.opened video=../../a_v02.jpg subject=image-set");
  });

  it("renders proposals (BL-041): written by the agent and accepted by the reviewer", () => {
    const proposal = { revision: 2, target: { kind: "text", id: "s-hook", field: "text" }, before: "costs you a day", after: "burns a full day" };
    expect(formatEventText(ev("comment.agent_status", { status: "prepared", proposal, proposalChanged: true }, "c-0001"), "/x"))
      .toBe('#7 comment.agent_status c-0001 agent=prepared proposal=rev2 text s-hook/text "costs you a day" → "burns a full day"');
    expect(formatEventText(ev("comment.agent_status", { status: "prepared", proposal }, "c-0001"), "/x")).toBe("#7 comment.agent_status c-0001 agent=prepared");
    expect(formatEventText(ev("comment.proposal_accepted", { ...proposal }, "c-0001"), "/x"))
      .toBe('#7 comment.proposal_accepted c-0001 proposal accepted rev=2 text s-hook/text "costs you a day" → "burns a full day"');
  });

  it("renders carried and updated comments", () => {
    const data = { time: { start: 1 }, category: "cut", priority: "nit", body: "b", snapshot: null };
    expect(formatEventText(ev("comment.carried", { ...data, from: { review: "r_v1", id: "c-0003" }, agentStatus: "applied" }, "c-0001"), "/x"))
      .toBe('#7 comment.carried c-0001 [nit/cut] 00:01.00 "b" carried-from=r_v1/c-0003 agent=applied (verify)');
    expect(formatEventText(ev("comment.updated", { ...data, fields: ["body"], revision: 2 }, "c-0001"), "/x"))
      .toBe('#7 comment.updated c-0001 [nit/cut] 00:01.00 "b" changed=body rev=2');
  });

  it("flattens and truncates long bodies", () => {
    expect(truncate("a\n  b", 10)).toBe("a b");
    expect(truncate("x".repeat(100), 10)).toBe("xxxxxxxxx…");
  });
});

describe("asset rows and summaries (EP-004)", () => {
  it("lists a variant comment with its region and request, and describes the asset", () => {
    const c: any = {
      id: "c-0002", priority: "should", category: "framing", action: "change", body: "warmer", human: { status: "open" }, agent: { status: "pending" }, thread: [],
      anchor: { target: { kind: "image", id: "cover-9x16", variant: "b" }, region: { shape: "rect", x: 0, y: 0, w: 1, h: 1 } },
      request: { kind: "variants", count: 3, basedOn: "b" },
    };
    expect(formatCommentRow(c, "/x")).toBe('c-0002  cover-9x16/b  should  framing/change  agent=pending  "warmer" region(rect) request(variants x3 based on b)');
    expect(formatRequest(null)).toBe("");
    const subject: any = { kind: "image-set", artifact: "cover-9x16", variants: [{ id: "a" }, { id: "b" }] };
    expect(describeAsset({ subject, choice: { variant: "b", at: "t" } })).toBe("image-set cover-9x16 · variants a,b · choice b");
    expect(describeAsset({ subject: { kind: "video" } })).toBeNull();
  });
});
