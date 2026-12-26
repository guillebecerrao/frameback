import { describe, expect, it } from "vitest";
import type { AssetStatus, PieceSummary, ReviewableVideo } from "@core/api";
import { assetHref, assetLabel, canKeep, decisionText, thumbUrl, workChips } from "./assetStatus";
import { statusText } from "./publishPackage";
import { groupByPiece, inFilter, pieceView, piecesWithAssets } from "./reviewList";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const st = (o: Partial<AssetStatus> = {}): AssetStatus => ({
  artifact: "cover-9x16", decision: "none", version: null, variant: null, options: 0, why: null, news: null, waiting: null, working: null,
  declined: null, answered: null, unreadable: false, toVerify: 0, toAnswer: 0, final: null, since: null, inVideo: null, thumb: null, open: null, needs: 0, ...o,
});
const texts = (a: AssetStatus) => workChips(a, NOW).map((c) => c.text);
const CHOSEN = "Not approved as final"; // next to "Chosen B v01"
const chosen = (o: Partial<AssetStatus> = {}) => st({ decision: "chosen", version: 1, variant: "b", options: 3, ...o });

describe("what a row says (BL-136)", () => {
  it("the decision", () => {
    expect(decisionText(st())).toBe("No cover");
    expect(decisionText(st({ artifact: "thumb-16x9" }))).toBe("No thumbnail");
    expect(decisionText(st({ artifact: "post" }))).toBe("No text");
    expect(decisionText(st({ decision: "options", options: 3, version: 1 }))).toBe("Choose a cover");
    expect(decisionText(chosen())).toBe("Chosen B v01");
    expect(decisionText(st({ decision: "final", version: 2 }))).toBe("Final v02");
    expect(decisionText(st({ artifact: "post", decision: "review", version: 2 }))).toBe("To review v02");
    expect(decisionText(st({ decision: "unknown", why: "A review cannot be read" }))).toBe("Unknown");
    expect([assetLabel(st()), assetLabel(st(), true), assetLabel(st({ artifact: "thumb-16x9" })), assetLabel(st({ artifact: "post" }))]).toEqual(["Cover", "Cover 9:16", "Thumbnail", "Text"]);
  });
  it("the work, apart from the decision; a request not taken warns at 10 minutes", () => {
    expect(texts(chosen({ waiting: { since: ago(3), change: true } }))).toEqual(["Change requested", CHOSEN]);
    expect(workChips(chosen({ waiting: { since: ago(10), change: true } }), NOW)[0]).toMatchObject({ text: "Not taken 10 min", tone: "late", title: "Change requested 10 min ago. No agent has taken it yet" });
    expect(texts(chosen({ working: { change: true } }))).toEqual(["Agent on your change", CHOSEN]);
    expect(texts(chosen({ news: { version: 2, count: 3, seen: false } }))).toEqual(["3 new options", CHOSEN]);
    expect(texts(chosen({ news: { version: 2, count: 3, seen: true }, inVideo: "next" }))).toEqual(["3 new options, not decided", CHOSEN, "In next version"]);
    expect(texts(st({ decision: "options", options: 1 }))).toEqual(["1 option"]);
    expect(texts(st({ declined: { note: "No footage", file: true } }))).toEqual(["Declined: No footage"]);
    expect(texts(st({ decision: "unknown", why: "A review cannot be read", unreadable: true }))).toEqual(["A review cannot be read", "Request status unknown"]);
    expect(texts(chosen({ inVideo: "carried" }))).toEqual([CHOSEN]); // BL-156: approving it is still missing
  });
  it("BL-139: another cover chosen after the final says both, with the words Publish uses", () => {
    const a = chosen({ version: 2, final: { version: 1, variant: "a" } });
    expect([decisionText(a), ...texts(a)]).toEqual(["Final A v01", "B v02 chosen"]);
    expect(statusText({ status: "final", version: 2, chosenAfter: { variant: "b", version: 2, file: null } })).toBe("final · B v02 chosen");
  });
  it("keeping what there was is offered once the new round was opened", () => {
    expect(canKeep(chosen({ news: { version: 2, count: 3, seen: false } }))).toBe(false);
    expect(canKeep(chosen({ news: { version: 2, count: 3, seen: true } }))).toBe(true);
    expect(canKeep(st({ decision: "options", news: { version: 2, count: 3, seen: true } }))).toBe(false);
  });
  it("leads to that element in Publish", () => {
    expect(assetHref("a/b", "reel", st(), null)).toBe("/p/a/b/publish/reel");
    expect(assetHref("a/b", "reel", st(), "r 1")).toBe("/p/a/b/publish/reel/covers?r=r%201");
    expect(assetHref("a/b", "reel", st({ artifact: "post" }), "r1")).toBe("/p/a/b/publish/reel?r=r1");
    expect(thumbUrl("a/b", { file: "x/y.png", at: 12 }, 480)).toBe("/media/project/thumb?path=a%2Fb&file=x%2Fy.png&size=480&v=12");
  });
});

describe("filters (BL-136)", () => {
  const video = (o: Partial<ReviewableVideo> = {}, state: NonNullable<ReviewableVideo["review"]>["state"] = "reviewing"): ReviewableVideo => ({
    file: "entregas/reel/v.mp4", name: "v.mp4", dir: "entregas/reel", size: 1, mtime: null, version: 1, piece: "reel", rid: null, missing: false, openable: true, activityAt: null,
    review: { state, round: 1, counts: { total: 0, open: 0 }, seenAt: ago(5) }, ...o,
  });
  const view = (v: ReviewableVideo[], ...assets: AssetStatus[]) => pieceView({ piece: "reel", rows: v }, NOW, assets);
  const text = st({ artifact: "post", decision: "final" });

  it("needs you: also with the video final, and a video never opened", () => {
    const final = video({ isFinal: true });
    expect(inFilter(view([final], chosen(), text), "needs")).toBe(false);
    const v = view([final], st({ decision: "options", options: 2, needs: 1 }), text);
    expect([v.done, v.needsYou, inFilter(v, "needs")]).toEqual([true, 1, true]);
    expect(inFilter(view([video({ review: null })], chosen(), text), "needs")).toBe(true);
  });
  it("with the agent: the video, or the cover or text asked for", () => {
    expect(inFilter(view([video()], chosen(), text), "agent")).toBe(false);
    expect(inFilter(view([video({}, "processing")], chosen(), text), "agent")).toBe(true);
    expect(inFilter(view([video()], chosen({ working: { change: true } }), text), "agent")).toBe(true);
  });
  it("no cover never includes a piece with options to choose, nor one that cannot be read", () => {
    expect(inFilter(view([video()], st()), "no-cover")).toBe(true);
    for (const a of [st({ decision: "options" }), chosen(), st({ decision: "unknown" })]) expect(inFilter(view([video()], a), "no-cover")).toBe(false);
    expect(inFilter(view([video()], st(), st({ artifact: "cover-4x5", decision: "options" })), "no-cover")).toBe(false);
    expect(inFilter(view([video()], st({ decision: "options" })), "choose-cover")).toBe(true);
    expect(inFilter(view([video()], st({ artifact: "post" })), "no-text")).toBe(true);
    expect(inFilter(view([video()], text), "no-text")).toBe(false);
  });
  it("a piece without a video is listed when it has a cover or a request; a bare declared one is not", () => {
    const piece = (id: string, ...assets: AssetStatus[]): PieceSummary => ({ id, format: "reel", declared: true, artifacts: [], assets });
    const also = piecesWithAssets([piece("reel", st()), piece("reel-2-hook", st({ waiting: { since: ago(1), change: false } }))]);
    expect(also).toEqual(["reel-2-hook"]);
    const [g] = groupByPiece([], ["reel", "reel-2-hook"], also);
    expect(pieceView(g, NOW, [st({ needs: 1 })])).toMatchObject({ piece: "reel-2-hook", current: null, shown: [], done: false, needsYou: 1 });
  });
});
