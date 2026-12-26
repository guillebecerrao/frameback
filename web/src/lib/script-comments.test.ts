import { describe, expect, it } from "vitest";
import type { Comment } from "@core/schema";
import { indexScriptComments, mergeMarks, textMarks, wordComments } from "./script-comments";

const c = (id: string, anchor: Comment["anchor"]) => ({ id, anchor } as Comment);

describe("script comments index", () => {
  const list = [
    c("c-1", { target: { kind: "section", id: "s-a" } }),
    c("c-2", { time: { start: 1, end: 2 }, target: { kind: "transcript", id: "s-a", quote: "x" } }),
    c("c-3", { target: { kind: "decision", id: "d-1" } }),
    c("c-4", { target: { kind: "section", id: "s-gone", missing: true } }),
    c("c-5", { time: { start: 1, end: null } }),
  ];
  it("groups by object and by section (fragments count on their section)", () => {
    const ix = indexScriptComments(list);
    expect(ix.bySection.get("s-a")?.map((x) => x.id)).toEqual(["c-1", "c-2"]);
    expect(ix.byKey.get("decision:d-1")?.length).toBe(1);
    expect(ix.byKey.has("section:s-gone")).toBe(false);
  });
  it("marks fragments by offsets, falling back to the quote, and merges overlaps", () => {
    const t = "Every review round costs you a day.";
    const a = c("c-1", { target: { kind: "text", id: "s", field: "text", quote: "review round", offsets: { start: 6, end: 18 } } });
    const b = c("c-2", { target: { kind: "text", id: "s", field: "text", quote: "round costs", offsets: { start: 0, end: 5 } } }); // stale offsets
    expect(textMarks(t, [a, b], "text")).toEqual([{ start: 6, end: 24, ids: ["c-1", "c-2"] }]);
    expect(textMarks(t, [a], "purpose")).toEqual([]);
    expect(mergeMarks([{ start: 5, end: 9, ids: ["a"] }, { start: 1, end: 3, ids: ["b"] }]).length).toBe(2);
  });
  it("matches transcript words by the comment's time span", () => {
    const words = { start: [0, 0.5, 1, 1.5], end: [0.4, 0.9, 1.4, 1.9] };
    const m = wordComments([c("c-2", { time: { start: 0.5, end: 1.4 }, target: { kind: "transcript", id: "s", quote: "x" } })], words, 0, 4)!;
    expect([...m.keys()]).toEqual([1, 2]);
  });
});
