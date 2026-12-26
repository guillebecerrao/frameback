/** EP-010: filters in the URL and the words of the dashboard. Made-up names only. */
import { describe, expect, it } from "vitest";
import { place, type BoardPiece, type BoardPublication, type BoardResponse } from "@core/board";
import { mergeTags } from "@core/tags";
import { UNTAGGED, proposedOf, settledOf, dashHref, latestSends, linesOf, pieceKey, pieceNames, placedPieces, readFilters } from "./dashboard";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const pub = (states: [BoardPublication["targets"][number]["network"], BoardPublication["targets"][number]["state"]][], p: Partial<BoardPublication> = {}): BoardPublication => ({
  id: "pub-1", createdAt: "2026-12-18T12:00:00.000Z", updatedAt: "2026-12-18T12:00:00.000Z", when: null, version: 1, current: true, foreign: false,
  targets: states.map(([network, state]) => ({ network, accountName: "@brand", state, url: null, error: state === "failed" ? "the network refused it" : null })), ...p,
});
const piece = (p: Partial<BoardPiece> = {}): BoardPiece => ({ project: "demo", id: "reel-1-talk-hook", thumb: null, final: { version: 1, at: "2026-12-17T12:00:00.000Z" }, reopened: false, cover: "final", text: "final", settle: { cover: null, text: null }, tags: mergeTags({}, {}), publications: [], ...p });
const data = (pieces: BoardPiece[]): BoardResponse => ({ root: { configured: true }, truncated: false, projects: [{ path: "demo", name: "Demo", pieces: [{ id: "reel-1-talk-hook" }, { id: "reel-2-talk-end" }], inReview: 0, problem: null }], pieces, tagValues: { topic: [], format: [], style: [] }, metrics: null, gathering: { asking: false, error: null } });

describe("filters", () => {
  it("go to the URL and back, combined; what the URL cannot mean is ignored", () => {
    const href = dashHref(new URLSearchParams("project=a%2Fb"), { network: "tiktok", show: "ready" });
    expect(href).toBe("/dashboard?project=a%2Fb&network=tiktok&show=ready");
    expect(readFilters(new URL(href, "http://x").searchParams)).toMatchObject({ project: "a/b", network: "tiktok", show: "ready" });
    expect(readFilters(new URLSearchParams("network=myspace&show=all"))).toMatchObject({ project: null, network: null, show: null });
    expect(dashHref(new URLSearchParams("network=tiktok"), { network: null })).toBe("/dashboard");
  });
  it("project and network apply together", () => {
    const d = data([piece({ publications: [pub([["tiktok", "published"]])] }), piece({ project: "other", publications: [pub([["tiktok", "published"]])] }), piece({ id: "b", publications: [pub([["instagram", "published"]])] })]);
    expect(placedPieces(d, readFilters(new URLSearchParams("project=demo&network=tiktok")), NOW).map((x) => pieceKey(x.piece))).toEqual(["demo\nreel-1-talk-hook"]);
  });
});

describe("tags", () => {
  const tags = mergeTags({ topic: ["Edición"], format: ["talk"] }, { style: ["fast"] });
  it("filter with project and network, whatever the case or accents; untagged is a filter too", () => {
    const d = data([piece({ tags }), piece({ id: "b" })]);
    const ids = (q: string) => placedPieces(d, readFilters(new URLSearchParams(q)), NOW).map((x) => x.piece.id);
    expect(ids("topic=edicion&style=FAST&project=demo")).toEqual(["reel-1-talk-hook"]);
    expect(ids("topic=edicion&style=slow")).toEqual([]);
    expect(ids(`topic=${encodeURIComponent(UNTAGGED)}`)).toEqual(["b"]);
  });
  it("confirming settles only what was proposed; saving, also what changed, and leaves the empty fields open", () => {
    expect(proposedOf(tags)).toEqual({ topic: ["Edición"], format: ["talk"] });
    expect(settledOf(tags, { topic: ["Edición"], format: [], style: ["fast"] })).toEqual({ topic: ["Edición"], format: [] });
    expect(settledOf(mergeTags({}, {}), { topic: [], format: [], style: ["slow"] })).toEqual({ style: ["slow"] });
  });
});

it("past its date: \"Checking…\" while the server asks; then it says that it is not confirmed", () => {
  const due = (since: string) => { const x = placedPieces(data([piece({ publications: [pub([["tiktok", "scheduled"]], { when: "2026-12-20T09:00:00.000Z", confirming: { since, asking: false } })] })]), readFilters(new URLSearchParams()), NOW)[0]; return [x.sections, linesOf(x, x.sections[0], NOW)[0].text] as const; };
  expect(due("2026-12-20T11:59:00.000Z")).toEqual([["scheduled"], expect.stringMatching(/^Checking… It was due today/)]);
  expect(due("2026-12-20T11:40:00.000Z")).toEqual([["attention"], expect.stringMatching(/^TikTok: was due .* is not confirmed/)]);
});

it("pieces are named as in their project's Review list", () => {
  expect(pieceNames(data([])).get("demo\nreel-1-talk-hook")).toEqual({ name: "1 · Hook", project: "Demo" });
});

describe("what a card says", () => {
  const say = (p: BoardPiece, section: Parameters<typeof linesOf>[1]) => linesOf(place(p, NOW), section, NOW).map((l) => l.text);
  it("failed, in doubt and not confirmed are three different things", () => {
    expect(say(piece({ publications: [pub([["tiktok", "failed"], ["youtube", "checking"]])] }), "attention")).toEqual(["TikTok failed: The network refused it.", "Not sure it went out on YouTube."]);
    const due = say(piece({ publications: [pub([["tiktok", "scheduled"], ["instagram", "scheduled"]], { when: "2026-12-20T09:00:00.000Z" })] }), "attention");
    expect(due).toHaveLength(1);
    expect(due[0]).toMatch(/^TikTok and Instagram: was due .* and is not confirmed\. Open it to check\.$/);
  });
  it("ready: complete, or what it lacks", () => {
    expect(say(piece(), "ready")).toEqual(["✓ Cover and text ready"]);
    expect(say(piece({ cover: "none", text: "none" }), "ready")).toEqual(["No cover and no text"]);
  });
  it("an account is listed once even with two versions published there", () => {
    const x = place(piece({ publications: [pub([["tiktok", "published"]], { id: "pub-2" }), pub([["tiktok", "published"]])] }), NOW);
    expect(latestSends(x.sends).map((s) => s.publication.id)).toEqual(["pub-2"]);
  });
});
