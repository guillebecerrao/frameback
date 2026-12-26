/** BL-123: what a review's comments ask of the owner, from the existing comment states only. */
import { describe, expect, it } from "vitest";
import type { Comment } from "./schema.js";
import { awaitsAnswer, awaitsVerification, hasNewMessage, isOpenComment, isReplyToAgent, tallyComments } from "./review-tally.js";
import { isUnansweredQuestion } from "./store.js";

type C = Pick<Comment, "human" | "agent" | "thread" | "carriedFrom">;
const c = (o: { human?: Comment["human"]["status"]; agent?: Comment["agent"]["status"]; appliedIn?: string | null; thread?: Comment["thread"]; carried?: boolean } = {}): C => ({
  human: { status: o.human ?? "open", revision: 1 },
  agent: { status: o.agent ?? "pending", plan: null, reply: null, appliedIn: o.appliedIn ?? null, seenRevision: null, updatedAt: null },
  thread: o.thread ?? [],
  carriedFrom: o.carried ? { review: "demo_v1", id: "c-0001" } : null,
});
const ask = (asks: boolean | undefined) => [{ author: "agent" as const, at: "2026-12-01T00:00:00.000Z", text: "?", ...(asks === undefined ? {} : { asks }) }];
const human = [{ author: "human" as const, at: "2026-12-01T00:00:01.000Z", text: "yes" }];

describe("tallyComments", () => {
  it("counts each state once, deleted excluded", () => {
    const t = tallyComments(
      [
        c(), // new: to process
        c({ human: "deleted" }),
        c({ carried: true, agent: "applied" }), // to verify
        c({ carried: true, agent: "pending" }), // carried but never applied: nothing to verify, not "to process" either
        c({ agent: "needs_info" }), // to answer
        c({ thread: ask(true) }), // to answer (explicit question), not to process
        c({ human: "verified", agent: "applied" }), // resolved
        c({ human: "resolved_by_human" }), // resolved
        c({ agent: "applied" }), // applied here (not carried): resolved
        c({ agent: "in_progress" }),
      ],
      "reviewing",
    );
    expect(t).toEqual({ total: 9, open: 7, resolved: 3, toVerify: 1, toAnswer: 2, toProcess: 1, needsSince: expect.any(String) });
  });

  it("nothing is 'to process' once the review was sent", () => {
    expect(tallyComments([c(), c()], "submitted").toProcess).toBe(0);
    expect(tallyComments([c(), c()], "reviewing").toProcess).toBe(2);
  });

  it("an answered question no longer waits on the owner", () => {
    expect(tallyComments([c({ agent: "needs_info", thread: [...ask(true), ...human] })], "reviewing").toAnswer).toBe(0);
  });

  it("awaitsAnswer follows the store's rule (BL-073), informative replies never count", () => {
    for (const x of [c(), c({ agent: "needs_info" }), c({ thread: ask(true) }), c({ thread: ask(false) }), c({ thread: ask(undefined) }), c({ agent: "needs_info", thread: [...ask(true), ...human] })]) {
      expect(awaitsAnswer(x)).toBe(isUnansweredQuestion(x));
    }
  });

  it("awaitsVerification: carried, open, applied (status or appliedIn)", () => {
    expect(awaitsVerification(c({ carried: true, appliedIn: "demo_v2" }))).toBe(true);
    expect(awaitsVerification(c({ carried: true, agent: "applied", human: "verified" }))).toBe(false);
    expect(awaitsVerification(c({ agent: "applied" }))).toBe(false);
  });
});

describe("BL-158: messages the agent opened", () => {
  const m = (thread: Comment["thread"], o: Parameters<typeof c>[0] = {}) => ({ ...c({ agent: "applied", ...o, thread }), openedBy: "agent" as const });
  const later = (status: Comment["agent"]["status"], x: ReturnType<typeof m>) => ({ ...x, agent: { ...x.agent, status, updatedAt: "2026-12-01T00:00:02.000Z" } });
  it("is open while its question has no answer, and while what the owner wrote is not applied", () => {
    const info = ask(false), question = ask(true);
    const table: [string, ReturnType<typeof m>, boolean][] = [
      ["informative", m(info), false],
      ["informative, without `asks`", m(ask(undefined)), false],
      ["asks", m(question), true],
      ["needs_info", m(info, { agent: "needs_info" }), true],
      ["asks, and then informs", m([...question, ...info]), true],
      ["asked and answered: it may be an instruction", m([...question, ...human]), true],
      ["asked, answered and applied", later("applied", m([...question, ...human])), false],
      ["needs_info and answered", m([...info, ...human], { agent: "needs_info" }), true],
      ["an instruction that the agent does not understand", later("needs_info", m([...info, ...human])), true],
      ["an instruction that the agent declines", later("declined", m([...info, ...human])), true],
      ["an instruction that was applied, with a word after", later("applied", m([...info, ...human, ...info])), false],
      ["an instruction left on it", m([...info, ...human]), true],
      ["that the agent answered with an ok", m([...info, ...human, ...info]), true],
      ["that the agent answered with a question", m([...info, ...human, ...question]), true],
      ["asked to look again", m(info, { human: "reopened", agent: "pending" }), true],
    ];
    for (const [name, x, open] of table) expect(isOpenComment(x), name).toBe(open);
    for (const status of ["verified", "resolved_by_human", "deleted"] as const)
      for (const [name, x] of table) expect(isOpenComment({ ...x, human: { status, revision: 1 } }), `${name}, ${status}`).toBe(false);
  });
  it("changes nothing for a comment of the owner", () => {
    for (const status of ["open", "reopened", "verified", "resolved_by_human", "deleted"] as const)
      for (const thread of [[], ask(true), ask(false), [...ask(true), ...human]])
        expect(isOpenComment(c({ human: status, agent: "applied", thread }))).toBe(status === "open" || status === "reopened");
  });
  it("the review list counts the same", () => {
    expect(tallyComments([m(ask(false)), m(ask(true)), m([...ask(false), ...human]), c()], "reviewing")).toMatchObject({ total: 4, open: 3, toAnswer: 1, toProcess: 1, resolved: 1 });
  });
  it("what the owner answered is for the agent to read, closed or not asked it is not", () => {
    expect(isReplyToAgent(m([...ask(false), ...human, ...ask(false)]))).toBe(true); // an ok is not applying it
    expect(isReplyToAgent(later("applied", m([...ask(false), ...human])))).toBe(false);
    expect(awaitsAnswer(m([...ask(true), ...ask(false)]))).toBe(true);
    expect([m(ask(false)), m([...ask(true), ...human]), m([...ask(false), ...human], { human: "resolved_by_human" }), c({ thread: human })].map(isReplyToAgent)).toEqual([false, true, false, false]);
  });
});

describe("a status of the agent covers only what it had read", () => {
  const at = (s: number) => `2026-12-01T00:00:0${s}.000Z`;
  const say = (s: number, author: "human" | "agent" = "human") => ({ author, at: at(s), text: `m${s}` });
  const of = (status: Comment["agent"]["status"], thread: Comment["thread"], seenMessages?: number) => {
    const x = c({ agent: status, thread });
    return { ...x, agent: { ...x.agent, updatedAt: at(5), ...(seenMessages === undefined ? {} : { seenMessages }) } };
  };
  it("what the owner wrote after what was read is new, whatever the dates say", () => {
    for (const status of ["applied", "prepared", "declined"] as const) {
      expect(hasNewMessage(of(status, [say(1), say(2)], 1)), status).toBe(true);
      expect(hasNewMessage(of(status, [say(1), say(2)], 2)), status).toBe(false);
      expect(hasNewMessage(of(status, [say(1), say(2, "agent")], 1)), status).toBe(false); // its own words
    }
    expect(isOpenComment({ ...of("applied", [say(1, "agent"), say(2), say(3)], 2), openedBy: "agent" })).toBe(true);
    expect(isOpenComment({ ...of("applied", [say(1, "agent"), say(2), say(3)], 3), openedBy: "agent" })).toBe(false);
  });
  it("without that number (from before) the dates decide; closed by the owner, nothing is new", () => {
    expect(hasNewMessage(of("applied", [say(1)]))).toBe(false);
    expect(hasNewMessage(of("applied", [say(1), say(6)]))).toBe(true);
    expect(hasNewMessage({ ...of("applied", [say(6)]), human: { status: "verified", revision: 1 } })).toBe(false);
    expect(hasNewMessage(of("in_progress", [say(6)]))).toBe(false); // open already
  });
  it("nor is one that was edited since", () => {
    const x = of("applied", []);
    expect(tallyComments([{ ...x, human: { status: "open", revision: 2 }, agent: { ...x.agent, seenRevision: 1 } }], "submitted").resolved).toBe(0);
  });
  it("it is not counted as resolved", () => {
    expect(tallyComments([of("applied", [say(1), say(2)], 1), of("applied", [say(1)], 1)], "submitted").resolved).toBe(1);
  });
});
