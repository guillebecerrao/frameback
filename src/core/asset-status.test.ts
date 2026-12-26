/** BL-136: the table of cases (decision × work in progress) of a cover and a post text. Made-up names only. */
import { describe, expect, it } from "vitest";
import { assetStatus, type AssetComment, type AssetFacts, type AssetRequest, type AssetRound } from "./asset-status.js";
import { tallyComments } from "./review-tally.js";
import type { Comment } from "./schema.js";

const T = (min: number) => new Date(Date.parse("2026-12-01T10:00:00.000Z") + min * 60_000).toISOString();
const stem = (v: number, x: string | null, a = "cover-9x16") => `demo_charla_reel_${a}${x ? `_${x}` : ""}_v0${v}`;

const comment = (o: { at?: number; agent?: Partial<Comment["agent"]>; human?: Partial<Comment["human"]>; thread?: Comment["thread"]; id?: string } & Partial<Pick<Comment, "carriedFrom" | "request" | "openedBy">> = {}): AssetComment => ({
  id: o.id ?? "c-0001",
  createdAt: T(o.at ?? 20),
  human: { status: "open", revision: 1, ...o.human },
  agent: { status: "pending", ...o.agent },
  thread: o.thread ?? [],
  ...(o.carriedFrom ? { carriedFrom: o.carriedFrom } : {}),
  ...(o.request ? { request: o.request } : {}),
  ...(o.openedBy ? { openedBy: o.openedBy } : {}),
});

/** round `v`, delivered at minute `at` */
const round = (v: number, at: number, o: { variants?: (string | null)[]; seen?: boolean; choice?: [string, number]; comments?: AssetComment[]; review?: AssetRound["review"]; a?: string } = {}): AssetRound => ({
  version: v,
  files: (o.variants ?? ["a", "b", "c"]).map((x) => ({ file: `x/${stem(v, x, o.a)}.jpg`, stem: stem(v, x, o.a), variant: x, mtimeMs: Date.parse(T(at)) })),
  review: o.review !== undefined ? o.review : { id: `r_v0${v}`, choice: o.choice ? { variant: o.choice[0], at: T(o.choice[1]) } : null, seenAt: o.seen === false ? null : T(at + 1), comments: o.comments ?? [] },
  rid: `rid${v}`,
});
const request = (state: AssetRequest["state"], created: number, changed: number | null = null, o: Partial<AssetRequest> = {}): AssetRequest => ({
  state, created: T(created), changedAt: changed === null ? null : T(changed), note: null, asset: { kind: "variants", count: 3, artifact: "cover-9x16" }, ...o,
});
const facts = (o: Partial<AssetFacts> = {}): AssetFacts => ({ artifact: "cover-9x16", rounds: [], final: null, requests: [], keptVersion: null, answersSeenAt: null, video: null, ...o });
const final = (v: number, x: string | null, at: number, a?: string): NonNullable<AssetFacts["final"]> => ({ stem: stem(v, x, a), version: v, variant: x, at: T(at), file: "final/reel/f.jpg", mtimeMs: 5 });
const post = (o: Partial<AssetFacts> = {}) => facts({ artifact: "post", ...o });
const pr = (v: number, at: number, o: Parameters<typeof round>[2] = {}) => round(v, at, { variants: [null], a: "post", ...o });

describe("the decision on a cover", () => {
  it("there is none", () => {
    expect(assetStatus(facts())).toMatchObject({ decision: "none", thumb: null, open: null, news: null, needs: 0 });
  });
  it("options and none chosen: how many, and the picture is marked as an option", () => {
    const s = assetStatus(facts({ rounds: [round(1, 0)] }));
    expect(s).toMatchObject({ decision: "options", options: 3, version: 1, variant: null, news: null, needs: 1, thumb: { file: "x/demo_charla_reel_cover-9x16_a_v01.jpg", option: true } });
    expect(s.open).toEqual({ file: "x/demo_charla_reel_cover-9x16_a_v01.jpg", rid: "rid1" });
  });
  it("options never opened: also new", () => {
    expect(assetStatus(facts({ rounds: [round(1, 0, { seen: false })] }))).toMatchObject({ decision: "options", news: { version: 1, seen: false }, needs: 1 });
    expect(assetStatus(facts({ rounds: [round(1, 0, { review: null })] }))).toMatchObject({ decision: "options", news: { version: 1, seen: false } });
  });
  it("chosen: nothing waits on the owner", () => {
    expect(assetStatus(facts({ rounds: [round(1, 0, { choice: ["b", 5] })] }))).toMatchObject({ decision: "chosen", version: 1, variant: "b", news: null, needs: 0, thumb: { file: "x/demo_charla_reel_cover-9x16_b_v01.jpg", option: false } });
  });
  it("final", () => {
    expect(assetStatus(facts({ rounds: [round(1, 0, { choice: ["b", 5] })], final: final(1, "b", 9) }))).toMatchObject({ decision: "final", version: 1, variant: "b", needs: 0, thumb: { file: "final/reel/f.jpg", option: false } });
  });
  it("another cover chosen after the final: the latest decision wins; the same one stays final", () => {
    expect(assetStatus(facts({ rounds: [round(1, 0, { choice: ["c", 12] })], final: final(1, "b", 9) }))).toMatchObject({ decision: "chosen", variant: "c" });
    expect(assetStatus(facts({ rounds: [round(1, 0, { choice: ["b", 12] })], final: final(1, "b", 9) }))).toMatchObject({ decision: "final", variant: "b" });
  });
});

describe("chosen, then something else happens", () => {
  const chosen = (o: Parameters<typeof round>[2] = {}) => round(1, 0, { choice: ["b", 5], ...o });

  it("a change asked by comment: still chosen, and a change waits or is worked on", () => {
    expect(assetStatus(facts({ rounds: [chosen({ comments: [comment({ at: 20 })] })] }))).toMatchObject({ decision: "chosen", variant: "b", waiting: { since: T(20), change: true }, working: null, needs: 0 });
    expect(assetStatus(facts({ rounds: [chosen({ comments: [comment({ agent: { status: "in_progress" } })] })] }))).toMatchObject({ decision: "chosen", waiting: null, working: { change: true } });
  });
  it("a new round: the one chosen before stays, plus new options, until the owner decides", () => {
    const at = (o: Partial<AssetFacts>, two: Parameters<typeof round>[2]) => assetStatus(facts({ rounds: [round(2, 60, two), chosen()], ...o }));
    expect(at({}, { seen: false })).toMatchObject({ decision: "chosen", version: 1, variant: "b", news: { version: 2, count: 3, seen: false }, needs: 1, thumb: { option: false }, open: { rid: "rid2" } });
    expect(at({}, { seen: true })).toMatchObject({ decision: "chosen", version: 1, news: { version: 2, seen: true }, needs: 1 });
    // chooses from the new ones
    expect(at({}, { choice: ["a", 70] })).toMatchObject({ decision: "chosen", version: 2, variant: "a", news: null, needs: 0 });
    // keeps the previous one; a later round is news again
    expect(at({ keptVersion: 2 }, {})).toMatchObject({ decision: "chosen", version: 1, news: null, needs: 0, open: { rid: "rid1" } });
    expect(assetStatus(facts({ rounds: [round(3, 90), round(2, 60), chosen()], keptVersion: 2 }))).toMatchObject({ version: 1, news: { version: 3 } });
  });
  it("the one chosen two rounds ago is still found", () => {
    expect(assetStatus(facts({ rounds: [round(3, 90), round(2, 60), chosen()] }))).toMatchObject({ decision: "chosen", version: 1, variant: "b" });
  });
  it("the final stays final when a new round arrives", () => {
    expect(assetStatus(facts({ rounds: [round(2, 60, { seen: false }), chosen()], final: final(1, "b", 9) }))).toMatchObject({ decision: "final", version: 1, news: { version: 2 }, needs: 1 });
  });
  it("the video still carries another cover", () => {
    const v = (video: AssetFacts["video"]) => assetStatus(facts({ rounds: [chosen()], video })).inVideo;
    const other = stem(1, "a");
    const mine = stem(1, "b");
    expect(v({ known: true, carries: other, wants: { basedOn: mine } })).toBe("next");
    expect(v({ known: true, carries: other, wants: null })).toBe("not-yet");
    expect(v({ known: true, carries: mine, wants: null })).toBe("carried");
    expect(v({ known: true, carries: mine, wants: { basedOn: null } })).toBe("without");
    expect(v({ known: false, carries: null, wants: null })).toBe("unknown");
    expect(v(null)).toBeNull();
    expect(assetStatus(facts({ rounds: [round(1, 0)], video: { known: true, carries: other, wants: null } })).inVideo).toBeNull();
  });
});

describe("work in progress, on any decision", () => {
  const bases: [string, Partial<AssetFacts>, string][] = [
    ["none", {}, "none"],
    ["options", { rounds: [round(1, 0)] }, "options"],
    ["chosen", { rounds: [round(1, 0, { choice: ["b", 5] })] }, "chosen"],
    ["final", { rounds: [round(1, 0)], final: final(1, "b", 9) }, "final"],
  ];
  for (const [name, base, decision] of bases) {
    it(`${name}: not taken, working, declined with its reason, unreadable`, () => {
      const s = (...requests: AssetRequest[]) => assetStatus(facts({ ...base, requests }));
      expect(s(request("pending", 30))).toMatchObject({ decision, waiting: { since: T(30), change: false }, working: null });
      expect(s(request("picked", 30, 31))).toMatchObject({ decision, waiting: null, working: { change: false } });
      const no = s(request("declined", 30, 31, { note: "No footage" }));
      expect(no).toMatchObject({ decision, declined: { note: "No footage", file: true }, open: null });
      expect(no.needs).toBe(assetStatus(facts(base)).needs + 1);
      expect(s(request("invalid", 30, 31))).toMatchObject({ decision, unreadable: true, waiting: null, working: null });
      expect(assetStatus(facts({ ...base, requests: null }))).toMatchObject({ decision, unreadable: true });
    });
  }
  it("the oldest request not taken gives the age", () => {
    expect(assetStatus(facts({ requests: [request("pending", 40), request("pending", 30), request("picked", 10, 11)] }))).toMatchObject({ waiting: { since: T(30) }, working: { change: false } });
  });
  it("a declined request goes away once seen, after asking again, or when a round arrives", () => {
    const no = request("declined", 30, 31, { note: "No" });
    expect(assetStatus(facts({ requests: [no], answersSeenAt: T(32) })).declined).toBeNull();
    expect(assetStatus(facts({ requests: [request("pending", 40), no] })).declined).toBeNull();
    expect(assetStatus(facts({ requests: [no], rounds: [round(1, 50)] })).declined).toBeNull();
    // one asked before the refusal was known does not hide it
    expect(assetStatus(facts({ requests: [request("pending", 30.5), no] })).declined).not.toBeNull();
  });
  it("done: the new round is the news; without one, the agent's note is", () => {
    const done = request("done", 30, 60, { note: "Nothing to change" });
    expect(assetStatus(facts({ requests: [done], rounds: [round(1, 59, { seen: false })] }))).toMatchObject({ answered: null, news: { version: 1 } });
    expect(assetStatus(facts({ requests: [done], rounds: [round(1, 59)] }))).toMatchObject({ answered: null, news: null });
    expect(assetStatus(facts({ requests: [done], rounds: [round(1, 0, { choice: ["a", 5] })] }))).toMatchObject({ answered: { note: "Nothing to change" }, needs: 1, open: null });
    expect(assetStatus(facts({ requests: [done], answersSeenAt: T(61) })).answered).toBeNull();
  });
});

describe("comments and requests are counted once", () => {
  it("the notice of a request file is not a second request", () => {
    const notice = comment({ request: { kind: "redo", artifact: "cover-9x16", from: "scratch", requestId: "2026-12-01T100000_redo" } });
    expect(assetStatus(facts({ rounds: [round(1, 0, { comments: [notice] })] }))).toMatchObject({ waiting: null, working: null });
  });
  it("`redo from the comments` speaks for the comments it was made from, not for later ones", () => {
    const redo = request("picked", 30, 31, { asset: { kind: "redo", from: "version", artifact: "cover-9x16", basedOn: stem(1, "b"), reviewId: "r_v01" } });
    expect(assetStatus(facts({ requests: [redo], rounds: [round(1, 0, { comments: [comment({ at: 20 })] })] }))).toMatchObject({ waiting: null, working: { change: true } });
    expect(assetStatus(facts({ requests: [redo], rounds: [round(1, 0, { comments: [comment({ at: 40 })] })] }))).toMatchObject({ waiting: { since: T(40) }, working: { change: true } });
  });
  it("comments of an older round stop counting when the next round arrives; later ones count, once", () => {
    const two = (o: Parameters<typeof round>[2], c: AssetComment) => assetStatus(facts({ rounds: [round(2, 60, o), round(1, 0, { choice: ["b", 5], comments: [c] })] }));
    expect(two({}, comment({ at: 20 })).waiting).toBeNull();
    expect(two({}, comment({ at: 70 })).waiting).toMatchObject({ since: T(70) });
    const carried = comment({ at: 80, carriedFrom: { review: "r_v01", id: "c-0001" }, agent: { status: "in_progress" } });
    expect(two({ comments: [carried] }, comment({ at: 70 }))).toMatchObject({ waiting: null, working: { change: true } });
  });
  it("to verify, to answer, declined by comment, closed, applied, edited after the agent acted", () => {
    const s = (c: AssetComment) => assetStatus(facts({ rounds: [round(1, 0, { choice: ["b", 5], comments: [c] })] }));
    expect(s(comment({ carriedFrom: { review: "r_v00", id: "c-0001" }, agent: { status: "applied" } }))).toMatchObject({ toVerify: 1, needs: 1, waiting: null });
    expect(s(comment({ agent: { status: "needs_info" } }))).toMatchObject({ toAnswer: 1, needs: 1, working: null });
    expect(s(comment({ agent: { status: "declined", reply: "Off brand" } }))).toMatchObject({ declined: { note: "Off brand", file: false }, needs: 1, open: { rid: "rid1" } });
    expect(s(comment({ human: { status: "resolved_by_human" } }))).toMatchObject({ waiting: null, needs: 0 });
    expect(s(comment({ agent: { status: "applied", seenRevision: 1 } }))).toMatchObject({ waiting: null, working: null });
    expect(s(comment({ agent: { status: "applied", seenRevision: 1 }, human: { revision: 2 } }))).toMatchObject({ waiting: { change: true } });
    expect(s(comment({ openedBy: "agent" }))).toMatchObject({ waiting: null });
    // BL-158: an instruction left on a message of the agent waits on it, and so does the answer to its question, which may be one; a closed one does not
    const said = (asks: boolean, o: object = {}) => comment({ openedBy: "agent", agent: { status: "applied" }, thread: [{ author: "agent", at: T(60), text: "x", asks }, { author: "human", at: T(70), text: "y" }], ...o });
    expect(s(said(false))).toMatchObject({ waiting: { since: T(70), change: true } });
    expect(s(said(true))).toMatchObject({ waiting: { since: T(70), change: true }, toAnswer: 0 });
    expect(s(said(false, { human: { status: "resolved_by_human" } }))).toMatchObject({ waiting: null });
  });
  it("a request for a cover or a text is never work on the video", () => {
    const notice = { ...comment({ request: { kind: "generate", artifact: "post", requestId: "2026-12-01T100000_generate" } }) };
    const cover = { ...comment({ request: { kind: "cover", artifact: "cover-9x16", basedOn: stem(1, "b") } }) };
    expect(tallyComments([notice], "reviewing")).toEqual({ total: 0, open: 0, resolved: 0, toVerify: 0, toAnswer: 0, toProcess: 0, needsSince: null });
    expect(tallyComments([notice, cover], "reviewing")).toMatchObject({ total: 1, toProcess: 1 }); // the video is re-rendered
    expect(tallyComments([{ ...notice, agent: { status: "needs_info" } }], "reviewing")).toMatchObject({ toAnswer: 1 });
  });
});

describe("what cannot be read is unknown, never done", () => {
  it("an unreadable review may hold the choice", () => {
    expect(assetStatus(facts({ rounds: [round(1, 0, { review: "unreadable" })] }))).toMatchObject({ decision: "unknown", why: "A review cannot be read", thumb: { option: true } });
    expect(assetStatus(facts({ rounds: [round(2, 60, { review: "unreadable" }), round(1, 0, { choice: ["b", 5] })] })).decision).toBe("unknown");
    expect(assetStatus(facts({ rounds: [round(2, 60, { choice: ["a", 70] }), round(1, 0, { review: "unreadable" })] })).decision).toBe("chosen");
  });
  it("the chosen or final file is gone", () => {
    expect(assetStatus(facts({ rounds: [round(1, 0, { variants: ["a"], choice: ["b", 5] })] }))).toMatchObject({ decision: "unknown", why: "The chosen file is missing" });
    expect(assetStatus(facts({ rounds: [round(1, 0)], final: { ...final(1, "b", 9), file: null } }))).toMatchObject({ decision: "unknown", why: "The final file is missing" });
  });
  it("a final copied by hand: a round that arrived later and was not opened is news", () => {
    const byHand = { ...final(1, "b", 9), stem: null, version: null };
    expect(assetStatus(facts({ rounds: [round(2, 60, { seen: false })], final: byHand }))).toMatchObject({ decision: "final", version: null, news: { version: 2 } });
    expect(assetStatus(facts({ rounds: [round(1, 0, { seen: false })], final: byHand }))).toMatchObject({ decision: "final", news: null, needs: 0 });
  });
});

describe("post text", () => {
  it("none, to review, change requested, final", () => {
    expect(assetStatus(post())).toMatchObject({ decision: "none", needs: 0 });
    expect(assetStatus(post({ rounds: [pr(1, 0, { seen: false })] }))).toMatchObject({ decision: "review", news: { version: 1 }, needs: 1, thumb: null });
    expect(assetStatus(post({ rounds: [pr(1, 0)] }))).toMatchObject({ decision: "review", news: null, needs: 1 });
    expect(assetStatus(post({ rounds: [pr(1, 0, { comments: [comment()] })] }))).toMatchObject({ decision: "review", waiting: { change: true }, needs: 0 });
    expect(assetStatus(post({ rounds: [pr(1, 0)], final: final(1, null, 9, "post") }))).toMatchObject({ decision: "final", needs: 0 });
  });
  it("a new version after the final, and a change asked on the final", () => {
    expect(assetStatus(post({ rounds: [pr(2, 60, { seen: false }), pr(1, 0)], final: final(1, null, 9, "post") }))).toMatchObject({ decision: "final", news: { version: 2 }, needs: 1 });
    expect(assetStatus(post({ rounds: [pr(1, 0, { comments: [comment()] })], final: final(1, null, 9, "post") }))).toMatchObject({ decision: "final", waiting: { change: true } });
  });
});

describe("BL-141: an informative comment is not a change in progress", () => {
  const work = (agent: Partial<Comment["agent"]>, thread: Comment["thread"] = []) =>
    assetStatus(facts({ rounds: [round(1, 0, { choice: ["b", 5], comments: [comment({ agent, thread })] })] })).working;
  const said = [{ author: "agent", at: T(30), text: "Noted, thanks", asks: false }] as Comment["thread"];
  it("read and answered: nothing is pending", () => {
    expect(work({ status: "acknowledged", reply: "Noted" })).toBeNull();
    expect(work({ status: "acknowledged" }, said)).toBeNull();
  });
  it("taken, planned or in progress: the agent is on it", () => {
    expect(work({ status: "acknowledged" })).toEqual({ change: true });
    expect(work({ status: "acknowledged", plan: "Warmer background", reply: "On it" })).toEqual({ change: true });
    expect(work({ status: "in_progress", reply: "On it" }, said)).toEqual({ change: true });
    expect(work({ status: "prepared", reply: "Ready" }, said)).toEqual({ change: true });
    expect(work({ status: "acknowledged" }, [...said, { author: "human", at: T(31), text: "Then do it" }] as Comment["thread"])).toEqual({ change: true });
  });
});
