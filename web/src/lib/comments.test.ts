import { describe, expect, it } from "vitest";
import type { Comment } from "@core/schema";
import { canVerify, filterCounts, firstLine, hasUnansweredQuestion, isGeneral, isResolved, partitionResolved, isAnsweredWaiting, isCarriedOpen, matchesFilter, needsVerification, sortByTime } from "./comments";
import { unsentCount } from "./finalState";

const base = (over: Record<string, unknown>) => ({
  id: "c-0001",
  human: { status: "open", revision: 1 },
  agent: { status: "needs_info" },
  thread: [],
  ...over,
}) as unknown as Comment;

const msg = (author: "human" | "agent") => ({ author, at: "2026-01-01T00:00:00Z", text: "x" });

describe("questions", () => {
  it("is unanswered until the human replies last", () => {
    expect(hasUnansweredQuestion(base({ thread: [msg("agent")] }))).toBe(true);
    const answered = base({ thread: [msg("agent"), msg("human")] });
    expect(hasUnansweredQuestion(answered)).toBe(false);
    expect(isAnsweredWaiting(answered)).toBe(true);
  });

  // BL-073: only real questions count; an informative agent reply never blocks "Process review"
  const agentMsg = (asks?: boolean) => ({ ...msg("agent"), ...(asks === undefined ? {} : { asks }) });
  it("ignores informative agent replies", () => {
    for (const status of ["pending", "acknowledged", "in_progress", "prepared", "applied", "declined"]) {
      expect(hasUnansweredQuestion(base({ agent: { status }, thread: [agentMsg(false)] }))).toBe(false);
      // legacy (0.1.2) message without `asks`: informative unless the agent is in needs_info
      expect(hasUnansweredQuestion(base({ agent: { status }, thread: [agentMsg()] }))).toBe(false);
    }
  });

  it("counts explicit questions and needs_info", () => {
    expect(hasUnansweredQuestion(base({ agent: { status: "prepared" }, thread: [agentMsg(true)] }))).toBe(true);
    expect(hasUnansweredQuestion(base({ agent: { status: "needs_info" }, thread: [agentMsg()] }))).toBe(true);
    expect(hasUnansweredQuestion(base({ agent: { status: "needs_info" }, thread: [] }))).toBe(true);
    expect(hasUnansweredQuestion(base({ agent: { status: "prepared" }, thread: [agentMsg(true), msg("human")] }))).toBe(false);
  });
});

describe("the owner wrote and the agent had not read it", () => {
  const c = (seenMessages: number) => base({ agent: { status: "applied", seenMessages }, thread: [msg("human"), msg("human")] });
  it("waits for the agent, also when it is applied", () => {
    expect([c(1), c(2)].map(isAnsweredWaiting)).toEqual([true, false]);
    expect([c(1), c(2)].map((x) => matchesFilter(x, "needs_action"))).toEqual([true, false]);
    expect([c(1), c(2)].map((x) => unsentCount([x]))).toEqual([1, 0]);
  });
});

describe("carried comments", () => {
  const carried = { review: "r1", id: "c-0005" };
  it("only asks to verify what the agent applied", () => {
    expect(needsVerification(base({ carriedFrom: carried, agent: { status: "applied" } }))).toBe(true);
    const pending = base({ carriedFrom: carried });
    expect(needsVerification(pending)).toBe(false);
    expect(isCarriedOpen(pending)).toBe(true);
  });
});

describe("resolved grouping", () => {
  const st = (id: string, status: string) => base({ id, human: { status, revision: 1 } });
  it("treats verified and resolved_by_human as resolved", () => {
    expect(isResolved(st("a", "verified"))).toBe(true);
    expect(isResolved(st("a", "resolved_by_human"))).toBe(true);
    expect(isResolved(st("a", "open"))).toBe(false);
    expect(isResolved(st("a", "reopened"))).toBe(false);
  });
  it("partitions preserving order", () => {
    const { active, resolved } = partitionResolved([st("a", "open"), st("b", "verified"), st("c", "reopened"), st("d", "resolved_by_human")]);
    expect(active.map((c) => c.id)).toEqual(["a", "c"]);
    expect(resolved.map((c) => c.id)).toEqual(["b", "d"]);
  });
  it("takes the first non-empty line", () => {
    expect(firstLine("\n  hello\nworld")).toBe("hello");
    expect(firstLine("")).toBe("");
  });
});

describe("general comments (BL-080)", () => {
  const at = (id: string, anchor: Record<string, unknown>) => base({ id, anchor });
  it("are pinned first, before timed and script-only comments", () => {
    const list = [
      at("c-0001", { time: { start: 5 } }),
      at("c-0002", { target: { kind: "decision", id: "d-1" } }),
      at("c-0003", { scope: "video" }),
      at("c-0004", { time: { start: 1 } }),
      at("c-0005", { scope: "video" }),
    ];
    expect(sortByTime(list).map((c) => c.id)).toEqual(["c-0003", "c-0005", "c-0004", "c-0001", "c-0002"]);
    expect(list.filter(isGeneral).map((c) => c.id)).toEqual(["c-0003", "c-0005"]);
  });
});

describe("BL-141: verify what was asked and applied in the same version", () => {
  it("while reviewing, and never on a message of the agent", () => {
    const applied = base({ agent: { status: "applied", seenRevision: 1 } });
    expect(canVerify(applied, "reviewing")).toBe(true);
    expect(canVerify(applied, "delivered")).toBe(false); // it is verified on the next version
    expect(canVerify(base({ agent: { status: "prepared" } }), "reviewing")).toBe(false);
    expect(canVerify({ ...applied, openedBy: "agent" } as typeof applied, "reviewing")).toBe(false);
    expect(canVerify({ ...applied, human: { ...applied.human, status: "verified" } } as typeof applied, "reviewing")).toBe(false);
  });
});

describe("BL-158: messages the agent opened", () => {
  const m = (over: Record<string, unknown>) => base({ openedBy: "agent", agent: { status: "applied" }, thread: [{ ...msg("agent"), asks: false }], ...over });
  const q = [{ ...msg("agent"), asks: true }];
  it("are not work applied; they count while they ask or while a reply waits", () => {
    expect(filterCounts([m({})])).toMatchObject({ all: 1, needs_action: 0, applied: 0, needs_info: 0 });
    expect(filterCounts([m({ thread: q })])).toMatchObject({ needs_action: 0, needs_info: 1 });
    expect(filterCounts([m({ thread: [...q, msg("human")] })])).toMatchObject({ needs_action: 1, needs_info: 0 }); // it may be an instruction
    expect(filterCounts([m({ thread: [{ ...msg("agent"), asks: false }, msg("human")] })])).toMatchObject({ needs_action: 1 });
  });
  it("a question closed without an answer is not asked any more", () => {
    expect(hasUnansweredQuestion(m({ thread: q }))).toBe(true);
    expect(hasUnansweredQuestion(m({ thread: q, human: { status: "resolved_by_human" } }))).toBe(false);
  });
});
