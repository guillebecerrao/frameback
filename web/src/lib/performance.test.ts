/** EP-010 (BL-150): the numbers of the performance panel, and what they must not say. */
import { describe, expect, it } from "vitest";
import type { BoardMetric, BoardPiece, BoardResponse } from "@core/board";
import { mergeTags } from "@core/tags";
import { readFilters } from "./dashboard";
import { behind, compare, median, oldestRead, performanceFilters, resultsOf, statOf, totalViews, valueText, viewsOf } from "./performance";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
const piece = (id: string, topic: string[] = [], project = "demo") => ({ project, id, tags: mergeTags({ topic }, {}), publications: [] }) as unknown as BoardPiece;
const post = (id: string, views: number | null, o: Partial<BoardMetric> = {}): BoardMetric => ({
  project: "demo", piece: id, publication: `pub-${id}`, network: "instagram", at: ago(0), publishedAt: ago(10),
  numbers: { views, likes: null, comments: null, shares: null, saves: null, averageWatch: 5 }, ...o,
});
const data = (pieces: BoardPiece[], metrics: BoardMetric[] | null) => ({ projects: [{ path: "demo", name: "Demo" }], pieces, metrics }) as unknown as BoardResponse;
const all = readFilters(new URLSearchParams());

it("median", () => {
  expect([median([]), median([5]), median([9, 1, 5]), median([1, 2, 4, 100])]).toEqual([null, 5, 5, 3]);
});

it("a number nobody has is not a zero: it counts as a video, not in the median nor in the total", () => {
  const d = data(["a", "b", "c", "d"].map((x) => piece(x)), [post("a", 100), post("b", 0), post("c", null), post("d", 1, { numbers: null })]);
  const s = statOf(resultsOf(d, all), "views", NOW);
  expect(s).toMatchObject({ videos: 4, known: 2, median: 50, total: 100, few: true, days: 10 });
  expect(behind(s)).toBe("2 of 4 videos with data");
  expect(valueText(null, "views")).toBe("No data");
});

it("the same video posted twice on a network is one video", () => {
  const d = data([piece("a")], [post("a", 10), post("a", 5, { publication: "pub-2", publishedAt: ago(3) })]);
  const r = resultsOf(d, all);
  expect(r).toHaveLength(1);
  expect(r[0]).toMatchObject({ numbers: { views: 15, averageWatch: null }, publishedAt: ago(10) });
});

it("compares by the first tag in use; while there are none, by network; a choice wins", () => {
  const by = (q: string, p: BoardPiece) => performanceFilters(new URLSearchParams(q), resultsOf(data([p], [post("a", 1)]), all)).by;
  expect([by("", piece("a", ["ai"])), by("", piece("a")), by("by=project", piece("a")), by("by=nonsense", piece("a"))]).toEqual(["topic", "network", "project", "network"]);
});

describe("compare", () => {
  const ids = ["a", "b", "c", "d"];
  const d = data([...ids.map((x) => piece(x, ["editing"])), piece("e", ["ai", "editing"]), piece("f")], [
    ...ids.map((x, i) => post(x, 10 * (i + 1))), post("e", 9000), post("f", 1),
    ...ids.map((x) => post(x, 7, { network: "tiktok" })),
  ]);
  it("a panel per network, never mixed; few videos go last and are marked, whatever their number", () => {
    const panels = compare(resultsOf(d, all), "topic", "views", NOW, d.projects);
    expect(panels.map((p) => [p.network, p.groups.map((g) => [g.label, g.known, g.median, g.few])])).toEqual([
      ["instagram", [["editing", 5, 30, false], ["ai", 1, 9000, true], ["No topic yet", 1, 1, true]]],
      ["tiktok", [["editing", 4, 7, false]]],
    ]);
  });
  it("networks side by side keep a median each; only the total views add them up", () => {
    const r = resultsOf(d, all);
    expect(compare(r, "network", "views", NOW, d.projects)[0].groups.map((g) => [g.label, g.median])).toEqual([["Instagram", 25], ["TikTok", 7]]);
    expect(totalViews(r)).toEqual({ total: 100 + 9000 + 1 + 28, videos: 6, known: 6 });
  });
  it("an average watch time has no total", () => expect(statOf(resultsOf(d, all), "averageWatch", NOW).total).toBeNull());
  it("the filters of the page apply", () => {
    expect(resultsOf(d, readFilters(new URLSearchParams("topic=AI")))).toHaveLength(1);
    expect(resultsOf(d, readFilters(new URLSearchParams("network=tiktok")))).toHaveLength(4);
  });
});

it("views of a card: what is known by network; nothing without metrics", () => {
  const p = piece("a");
  const v = viewsOf(data([p], [post("a", 12), post("a", null, { network: "tiktok" })]), p)!;
  expect([v.total, [...v.by]]).toEqual([12, [["instagram", 12], ["tiktok", null]]]);
  expect(viewsOf(data([p], null), p)).toBeNull();
  expect(viewsOf(data([p], []), p)).toBeNull();
});

it("the date shown is the one of the oldest numbers, not of those still missing", () => {
  expect(oldestRead(data([], [post("a", 1, { at: ago(1) }), post("b", 1), post("c", null, { at: ago(9), numbers: null })]))).toBe(ago(1));
});
