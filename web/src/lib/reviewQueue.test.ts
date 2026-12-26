import { describe, expect, it } from "vitest";
import type { AssetStatus, PieceSummary, ReviewableVideo } from "@core/api";
import { around, onlySocial, passes, hiddenNote, networkState, cellPhrase, matches, ordered, pictureHeight, queueItems, shortAge, shortNames, visibleItems } from "./reviewQueue";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
type Rev = NonNullable<ReviewableVideo["review"]>;
const asset = (o: Partial<AssetStatus> = {}): AssetStatus => ({
  artifact: "cover-9x16", decision: "none", version: null, variant: null, final: null, options: 0, why: null, news: null, waiting: null, working: null,
  declined: null, answered: null, unreadable: false, toVerify: 0, toAnswer: 0, inVideo: null, thumb: null, open: null, needs: 0, since: null, ...o,
});
const video = (piece: string | null, o: Partial<ReviewableVideo> = {}, review: Partial<Rev> | null = {}): ReviewableVideo => ({
  file: `entregas/${piece}/x_${piece}_v01.mp4`, name: `x_${piece}_v01.mp4`, dir: `entregas/${piece}`, size: 1, mtime: ago(60), version: 1, piece, rid: null, missing: false, openable: true, activityAt: null,
  review: review && { state: "reviewing", round: 1, counts: { total: 0, open: 0 }, seenAt: ago(5), ...review }, ...o,
});
const piece = (id: string, ...assets: AssetStatus[]): PieceSummary => ({ id, format: id.split("-")[0] as PieceSummary["format"], declared: true, artifacts: [], assets });
const post = (o: Partial<AssetStatus> = {}) => asset({ artifact: "post", ...o });

describe("short names", () => {
  const names = (...ids: string[]) => [...shortNames(ids.map((id) => ({ id }))).values()].map((x) => `${x.num}|${x.name}`);
  it("drops the words every piece starts with, also from the long video", () => {
    expect(names("yt-1-studio-talk-full", "reel-1-studio-talk-one-take", "reel-12-studio-talk-first-frame")).toEqual(["YT1|Full", "1|One take", "12|First frame"]);
  });
  it("never leaves a name empty, and changes nothing when nothing is shared", () => {
    expect(names("reel-1-studio-talk", "reel-2-studio-talk-two")).toEqual(["1|Talk", "2|Talk two"]);
    expect(names("reel-1-hook", "reel-2-backstage")).toEqual(["1|Hook", "2|Backstage"]);
    expect(names("reel-1-studio-talk")).toEqual(["1|Studio talk"]);
    expect(names("yt", "reel")).toEqual(["|YouTube", "|Reel"]);
  });
  it("BL-142: a piece without a number says so next to numbered ones, unless it has a label", () => {
    expect(names("reel", "reel-1-hook", "yt")).toEqual(["|Reel (no number)", "1|Hook", "YT|YouTube"]);
    expect(shortNames([{ id: "reel", label: "Teaser" }, { id: "reel-1-hook" }]).get("reel")).toEqual({ num: "", name: "Teaser" });
  });
  it("keeps a label, and an id of another shape", () => {
    expect([...shortNames([{ id: "reel-1-a", label: "My reel" }, { id: "weird_name" }]).values()]).toEqual([{ num: "1", name: "My reel" }, { num: "", name: "weird_name" }]);
  });
});

describe("whose turn, and since when", () => {
  const item = (r: ReviewableVideo | null, ...assets: AssetStatus[]) => queueItems(r ? [r] : [], [piece("reel", ...assets)], NOW)[0];

  it("your turn: the oldest wait of what is yours; what the server does not know stays empty", () => {
    const x = item(video("reel", {}, { counts: { total: 3, open: 3, toAnswer: 1, toProcess: 2, needsSince: ago(90) } }), asset({ decision: "options", options: 2, needs: 1, since: ago(300) }), post());
    expect([x.turn, x.next, x.since]).toEqual(["you", "video", ago(300)]);
    expect(x.video.chips.map((c) => c.text)).toEqual(["1 to answer", "2 comments to send"]);
    expect(cellPhrase(x.video)).toBe("Video: 1 to answer");
    expect(cellPhrase(x.cover!)).toBe("Choose a cover · 2 options");
    expect(item(video("reel", {}, { counts: { total: 1, open: 1, toAnswer: 1 } }), post()).since).toBeNull();
  });
  it("a version nobody opened is yours since it arrived, and is new; a final or an archived one is not", () => {
    const x = item(video("reel", {}, null), post());
    expect([x.turn, x.fresh, x.video.main, x.since]).toEqual(["you", true, "Not opened", ago(60)]);
    expect(item(video("reel", { isFinal: true }, null), post())).toMatchObject({ turn: "quiet", fresh: false, video: { main: "Final", mainTone: "ok" } });
    expect(item(video("reel", { dir: "entregas/reel/anteriores" }, null), post()).turn).toBe("quiet");
  });
  it("with the agent: sent, not taken, working; a piece that also needs you is yours", () => {
    const agent = (min: number) => ({ presence: "none" as const, listeners: [], notTakenSince: ago(min) });
    expect(item(video("reel", {}, { state: "submitted", agent: agent(3) }), post())).toMatchObject({ turn: "agent", late: false, since: ago(3) });
    const late = item(video("reel", {}, { state: "submitted", agent: agent(14) }), post());
    expect([late.late, late.video.chips[0].text]).toEqual([true, "Not taken 14 min"]);
    expect(item(video("reel", {}, { state: "processing" }), post())).toMatchObject({ turn: "agent", since: null });
    expect(item(video("reel", {}, { state: "processing" }), post({ decision: "review", needs: 1, since: ago(9) }))).toMatchObject({ turn: "you", next: "text", since: ago(9) });
  });
  it("two kinds of cover: the cell speaks of the one that needs something", () => {
    const x = item(video("reel"), asset({ decision: "chosen", variant: "a", version: 1 }), asset({ artifact: "cover-4x5", decision: "options", options: 3, needs: 1 }), post());
    expect([x.cover!.label, x.next]).toEqual(["Cover 4:5", "cover"]);
  });
  it("videos without a piece: one row each, with their file name and no cover or text", () => {
    const xs = queueItems([video(null, { file: "edit/cut v2.mp4", name: "cut v2.mp4", dir: "edit" }), video(null, { file: "other.mov", name: "other.mov", dir: "" })], [], NOW);
    expect(xs.map((x) => [x.key, x.num, x.name, x.cover, x.text])).toEqual([["edit/cut v2.mp4", "", "cut v2", null, null], ["other.mov", "", "other", null, null]]);
  });
});

describe("order, filters, search, previous and next", () => {
  const sent = (min: number) => ({ state: "submitted" as const, agent: { presence: "none" as const, listeners: [], notTakenSince: ago(min) } });
  const rows = [
    video("reel-1-talk-hook"),
    video("reel-2-talk-take", {}, { counts: { total: 1, open: 1, toAnswer: 1, needsSince: ago(20) } }),
    video("reel-3-talk-desk", {}, sent(2)),
    video("reel-10-talk-light", {}, { counts: { total: 1, open: 1, toAnswer: 1, needsSince: ago(500) } }),
    video("reel-11-talk-end", {}, sent(30)),
    video("reel-12-talk-unknown", {}, { counts: { total: 1, open: 1, toAnswer: 1 } }),
    video("yt"),
  ];
  const items = queueItems(rows, rows.map((r) => piece(r.piece!, post())), NOW);
  const nums = (xs: typeof items) => xs.map((x) => x.num);

  it("by turn: longest wait first and unknown last; not taken first; by number: 2 before 10", () => {
    expect(nums(ordered(items, "turn"))).toEqual(["10", "2", "12", "11", "3", "YT", "1"]);
    expect(nums(ordered(items, "number"))).toEqual(["YT", "1", "2", "3", "10", "11", "12"]);
  });
  it("a number finds by its start, a word by name or id", () => {
    expect(nums(items.filter((x) => matches(x, "1")))).toEqual(expect.arrayContaining(["1", "10", "11", "12"]));
    expect(items.filter((x) => matches(x, "1"))).toHaveLength(4);
    expect(nums(items.filter((x) => matches(x, " DESK ")))).toEqual(["3"]);
    expect(nums(visibleItems(items, { filter: "needs", q: "1", order: "number" }))).toEqual(["10", "12"]);
  });
  it("previous and next follow the list as it was left; a piece outside it follows the whole list", () => {
    const shown = ["reel-10-talk-light", "reel-2-talk-take", "gone"];
    const at = around(items, "reel-2-talk-take", shown)!;
    expect([at.index, at.total, at.prev?.num, at.next]).toEqual([1, 2, "10", null]);
    expect(around(items, "yt", shown)).toMatchObject({ index: 5, total: 7 });
    expect(around(items, "nope", shown)).toBeNull();
  });
});

describe("BL-142: what a filter hides", () => {
  const rows = [video("reel-1-hook", { isFinal: true }), video("reel-2-desk", {}, { counts: { total: 1, open: 1, toAnswer: 1 } })];
  const items = queueItems(rows, rows.map((r) => piece(r.piece!, post())), NOW);
  const shown = visibleItems(items, { filter: "needs", q: "", order: "turn" });
  it("says how many, and which one was just left", () => {
    expect(hiddenNote(items, shown, { filter: "needs", q: "" }, null)).toEqual({ text: "1 piece hidden by “Needs you”.", left: null });
    expect(hiddenNote(items, shown, { filter: "needs", q: "" }, "reel-1-hook")).toEqual({ text: "1 piece hidden by “Needs you”.", left: "1 Hook is no longer in “Needs you”. Now: final." });
    expect(hiddenNote(items, shown, { filter: "needs", q: "" }, "reel-2-desk")!.left).toBeNull(); // it is still there
    expect(hiddenNote(items, [], { filter: "needs", q: "zzz" }, null)!.text).toBe("2 pieces hidden by “Needs you” and the search.");
    expect(hiddenNote(items, items, { filter: null, q: "" }, "reel-1-hook")).toBeNull();
  });
});

describe("BL-144: social networks in the row", () => {
  type P = Parameters<typeof networkState>[0][number];
  const soon = new Date(NOW + 3 * 3_600_000).toISOString();
  const pub = (targets: [string, string, object?][], o: Partial<P> = {}): P => ({
    id: "pub-1", piece: "reel", createdAt: ago(30), when: null, foreign: false, retryOf: null, video: { from: "entregas/reel/x_reel_v01.mp4" },
    targets: targets.map(([network, state, more]) => ({ network, account: `a-${network}`, accountName: "@demo", state, error: null, url: null, ...more })), ...o,
  }) as unknown as P;
  const says = (...ps: P[]) => { const s = networkState(ps, NOW, "UTC"); return s && `${s.kind}|${s.text}`; };
  it("scheduled: for when; a date that passed without an answer is not “Scheduled”", () => {
    expect(says(pub([["instagram", "scheduled"]], { when: soon }))).toBe("scheduled|Scheduled · today 15:00");
    expect(says(pub([["instagram", "scheduled"]], { when: ago(60) }))).toBe("due|Unconfirmed · today 11:00");
    expect(says(pub([["instagram", "scheduled"]], { when: ago(60), confirming: { since: ago(5), asking: false } }))).toBe("checking|Checking…");
    expect(says(pub([["instagram", "scheduled"]], { when: ago(60), confirming: { since: ago(16), asking: true } }))).toBe("due|Unconfirmed · today 11:00");
    expect(says(pub([["tiktok", "scheduled"]], { when: new Date(NOW + 86_400_000).toISOString() }), pub([["instagram", "scheduled"]], { when: soon }))).toBe("scheduled|Scheduled · today 15:00");
  });
  it("what asks for attention goes first", () => {
    expect(says(pub([["instagram", "published"]]))).toBe("published|Published");
    expect(says(pub([["instagram", "published"], ["tiktok", "publishing"]]))).toBe("publishing|Publishing");
    expect(says(pub([["instagram", "published"], ["tiktok", "checking"]]))).toBe("doubt|Not sure · TikTok");
    expect(says(pub([["instagram", "scheduled"], ["tiktok", "failed"], ["youtube", "checking"]], { when: soon }))).toBe("failed|Failed · TikTok");
  });
  it("a failure sent again, or settled by the owner, stops counting; a cancelled or foreign record says nothing", () => {
    expect(says(pub([["instagram", "published"]], { id: "pub-2", createdAt: ago(5) }), pub([["instagram", "failed"]]))).toBe("published|Published");
    expect(says(pub([["instagram", "failed", { error: { code: "closed_by_owner", message: "x" } }]]))).toBeNull();
    expect(says(pub([["instagram", "cancelled"]]))).toBeNull();
    expect(says(pub([["instagram", "scheduled"]], { when: soon, foreign: true }))).toBeNull();
    expect(says()).toBeNull();
  });
  it("BL-145: a linked post is published, never failed nor in doubt, and only for its piece", () => {
    const link = (o: object = {}) => ({ id: "link-1", piece: "reel", foreign: false, connectionId: "con-1", createdAt: ago(1), publishedAt: ago(10), targets: [{ network: "instagram", account: "a-instagram", accountName: "@demo", url: null }], ...o }) as unknown as Parameters<typeof queueItems>[4] extends readonly (infer L)[] | undefined ? L : never;
    const list = (ps: P[], ...ls: ReturnType<typeof link>[]) => { const x = queueItems([video("reel", { isFinal: true })], [piece("reel", post())], NOW, ps, ls)[0]; return x.social && `${x.social.text}${x.social.needs ? " !" : ""}`; };
    expect(list([], link())).toBe("Published");
    expect(list([], link({ publishedAt: null }))).toBe("Published");
    expect(list([], link({ foreign: true }))).toBeNull();
    expect(list([], link({ piece: "reel-2" }))).toBeNull();
    for (const state of ["failed", "checking"]) {
      const bad = pub([["instagram", state]], { connectionId: "con-1" });
      expect(list([bad], link())).toBe("Published"); // it went out there afterwards
      for (const other of [{ publishedAt: ago(60) }, { publishedAt: null }, { connectionId: "con-2" }, { targets: [{ network: "tiktok", account: "a-tiktok", accountName: "@demo", url: null }] }])
        expect(list([bad], link(other))).toMatch(/^(Failed|Not sure) · Instagram !$/);
    }
    expect(list([pub([["instagram", "scheduled"]], { when: soon })], link())).toMatch(/^Scheduled/);
  });
  it("a failure or a doubt needs the owner, with its reason, until it is settled", () => {
    const list = (...ps: P[]) => queueItems([video("reel", { isFinal: true })], [piece("reel", post())], NOW, ps)[0];
    const refused = pub([["instagram", "failed", { error: { code: "rejected", message: "the video is too long" } }]]);
    const x = list(refused);
    expect(x).toMatchObject({ turn: "you", since: refused.createdAt, social: { needs: { why: "Instagram: The video is too long." } } });
    expect([passes(x, "needs"), onlySocial(x)]).toEqual([true, true]);
    const doubt = pub([["tiktok", "checking"]]);
    expect(list(doubt)).toMatchObject({ turn: "you", social: { kind: "doubt", needs: { why: expect.stringMatching(/^TikTok: Frameback lost the answer/) } } });
    const settled = [
      list(pub([["instagram", "failed", { error: { code: "closed_by_owner", message: "x" } }]])),
      list(refused, pub([["instagram", "published"]], { id: "pub-2", createdAt: ago(5) })), // published again
      list(doubt, pub([["tiktok", "scheduled"]], { id: "pub-2", createdAt: ago(5), retryOf: "pub-1", when: soon })), // retried
      list(pub([["instagram", "scheduled"]], { when: soon })),
    ];
    expect(settled.map((s) => [passes(s, "needs"), !!s.social?.needs])).toEqual(settled.map(() => [false, false]));
  });
  it("the list takes them by piece, and “Scheduled” is a filter", () => {
    const items = queueItems([video("reel"), video("yt")], [piece("reel", post()), piece("yt", post())], NOW, [pub([["instagram", "scheduled"]], { when: soon })]);
    expect(items.map((x) => [x.key, x.social?.kind ?? null])).toEqual(expect.arrayContaining([["reel", "scheduled"], ["yt", null]]));
    expect(visibleItems(items, { filter: "scheduled", q: "", order: "turn" }).map((x) => x.key)).toEqual(["reel"]);
  });
});

it("ages and sizes", () => {
  expect([5, 185, 60 * 24 * 2, 60 * 25].map((m) => shortAge(ago(m), NOW))).toEqual(["5 min", "3 h 05", "2 d", "1 d 1 h"]);
  expect([pictureHeight(0, false), pictureHeight(0, true), pictureHeight(10, false), pictureHeight(10, true)]).toEqual([30, 44, 160, 160]);
});
