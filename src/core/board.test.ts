/** EP-010 (BL-148): the sections of the dashboard. Made-up names only. */
import { describe, expect, it } from "vitest";
import { inSection, missingOf, place, sendsOf, type BoardPiece, type BoardPublication, type BoardTarget } from "./board.js";
import { mergeTags } from "./tags.js";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const at = (h: number) => new Date(NOW + h * 3_600_000).toISOString();
const target = (network: BoardTarget["network"], state: BoardTarget["state"], accountName = "@brand"): BoardTarget => ({ network, accountName, state, url: null, error: null });
let n = 0;
const pub = (targets: BoardTarget[], p: Partial<BoardPublication> = {}): BoardPublication => ({ id: `pub-${++n}`, createdAt: at(-48), updatedAt: at(-48), when: null, version: 1, current: true, foreign: false, targets, ...p });
const piece = (publications: BoardPublication[] = [], p: Partial<BoardPiece> = {}): BoardPiece => ({ project: "a/demo", id: "reel", thumb: null, final: { version: 1, at: at(-72) }, reopened: false, cover: "final", text: "final", settle: { cover: null, text: null }, tags: mergeTags({}, {}), publications, ...p });
const sections = (p: BoardPiece, network: BoardTarget["network"] | null = null) => place(p, NOW, network).sections;

describe("sections of a piece", () => {
  it("a final with nothing sent is ready; reopened or without a final it is nowhere", () => {
    expect(sections(piece())).toEqual(["ready"]);
    expect(sections(piece([], { final: null, reopened: true }))).toEqual([]);
  });

  it("published on one network and failed on another: in both, and both sends are told", () => {
    const x = place(piece([pub([target("instagram", "published"), target("tiktok", "failed")])]), NOW);
    expect(x.sections).toEqual(["attention", "published"]);
    expect(x.sends.map((s) => [s.network, s.kind])).toEqual([["instagram", "published"], ["tiktok", "failed"]]);
  });

  it("with a network, only what happens there decides", () => {
    const p = piece([pub([target("instagram", "published"), target("tiktok", "failed")])]);
    expect(sections(p, "instagram")).toEqual(["published"]);
    expect(sections(p, "tiktok")).toEqual(["attention"]);
    expect(sections(p, "youtube")).toEqual([]);
  });

  it("a ready piece follows the networks declared for it, if there are any", () => {
    expect(sections(piece([], { platforms: ["instagram"] }), "tiktok")).toEqual([]);
    expect(sections(piece([], { platforms: ["instagram"] }), "instagram")).toEqual(["ready"]);
    expect(sections(piece(), "tiktok")).toEqual(["ready"]);
  });

  it("in doubt asks for a look; so does a date that passed and nobody confirmed", () => {
    expect(sections(piece([pub([target("tiktok", "checking")])]))).toEqual(["attention"]);
    const due = (h: number) => sections(piece([pub([target("tiktok", "scheduled")], { when: at(h) })]));
    expect(due(2)).toEqual(["scheduled"]);
    expect(due(-0.1)).toEqual(["scheduled"]);
    expect(due(-2)).toEqual(["attention"]);
  });

  it("past its date while the server asks: checking, not yet attention; 15 minutes without an answer, it is", () => {
    const due = (hours: number, since: number, state: "scheduled" | "publishing" = "scheduled") => {
      const x = place(piece([pub([target("tiktok", state)], { when: at(hours), confirming: { since: at(since), asking: true } })]), NOW);
      return [x.sends[0].kind, ...x.sections];
    };
    expect(due(-30, 0)).toEqual(["checking", "scheduled"]);
    expect(due(-30, -0.2)).toEqual(["checking", "scheduled"]);
    expect(due(-30, -0.3)).toEqual(["due", "attention"]);
    expect(due(-0.2, -0.2)).toEqual(["checking", "scheduled"]);
    expect(due(-30, 0, "publishing")).toEqual(["going", "scheduled"]);
  });

  it("a state this version does not know is a doubt, never hidden", () => {
    expect(sections(piece([pub([target("tiktok", "paused" as never)])]))).toEqual(["attention"]);
  });

  it("a failure sent again is settled; one on another account is not", () => {
    const failed = pub([target("tiktok", "failed")]);
    expect(sections(piece([pub([target("tiktok", "published")], { createdAt: at(-1) }), failed]))).toEqual(["published"]);
    expect(sections(piece([pub([target("tiktok", "published", "@other")], { createdAt: at(-1) }), failed]))).toEqual(["attention", "published"]);
    expect(sections(piece([pub([target("tiktok", "published")], { createdAt: at(-90) }), failed]))).toEqual(["attention", "published"]);
  });

  it("a post made elsewhere settles an earlier failure there only if it is known to be later", () => {
    const failed = pub([target("tiktok", "failed")]);
    const link = (o: object) => pub([target("tiktok", "published")], { linked: true, createdAt: at(-1), when: at(-1), ...o });
    expect(sections(piece([link({}), failed]))).toEqual(["published"]);
    expect(sections(piece([link({ when: null }), failed]))).toEqual(["attention", "published"]);
    expect(sections(piece([link({ foreign: true }), failed]))).toEqual(["attention", "published"]);
  });

  it("cancelled: it is ready again", () => expect(sections(piece([pub([target("tiktok", "cancelled")], { when: at(5) })]))).toEqual(["ready"]));

  it("a new final after an earlier version was published is ready, and the history stays", () => {
    expect(sections(piece([pub([target("instagram", "published")], { current: false })]))).toEqual(["ready", "published"]);
  });

  it("a record made elsewhere tells its history, but its failures are not believed", () => {
    expect(sections(piece([pub([target("instagram", "published"), target("tiktok", "failed")], { foreign: true })]))).toEqual(["published"]);
  });

  it("order: the next to go out first, the last published first", () => {
    const of = (id: string, state: "scheduled" | "published", h: number) => place(piece([pub([target("tiktok", state)], { when: at(h) })], { id }), NOW);
    expect(inSection([of("b", "scheduled", 30), of("a", "scheduled", 3)], "scheduled").map((x) => x.piece.id)).toEqual(["a", "b"]);
    expect(inSection([of("old", "published", -90), of("new", "published", -3)], "published").map((x) => x.piece.id)).toEqual(["new", "old"]);
  });
});

it("sent at once, its date is when it was sent", () => expect(sendsOf(piece([pub([target("tiktok", "published")])]), NOW)[0].at).toBe(at(-48)));

it("what a ready piece lacks", () => {
  expect(missingOf({ cover: "final", text: "final" })).toEqual([]);
  expect(missingOf({ cover: null, text: "final" })).toEqual([]);
  expect(missingOf({ cover: "none", text: "none" })).toEqual(["no cover", "no text"]);
  expect(missingOf({ cover: "options", text: "review" })).toEqual(["cover to choose", "text not approved as final"]);
  expect(missingOf({ cover: "chosen", text: "final" })).toEqual(["cover chosen but not approved as final"]); // BL-156: both steps
});
