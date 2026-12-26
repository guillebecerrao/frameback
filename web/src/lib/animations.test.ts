import { describe, expect, it } from "vitest";
import type { Comment, Script } from "@core/schema";
import { animationsAt, layoutAnimRows, animationBlocks, animationCommentCounts, animEnd, animKindLabel, knownAnimKind } from "./animations";

const script = {
  animations: [
    { id: "a2", kind: "zoom", label: "Zoom", start: 9 },
    { id: "a1", kind: "lower_third", label: "Name", start: 2, end: 5 },
    { id: "a3", kind: "weird-kind", label: "X", start: 2, end: 2 },
  ],
} as unknown as Script;

describe("animations row (BL-079)", () => {
  it("orders blocks by start, ties keep script order; no script or no animations: no row", () => {
    expect(animationBlocks(script).map((a) => a.id)).toEqual(["a1", "a3", "a2"]);
    expect(animationBlocks(null)).toEqual([]);
    expect(animationBlocks({ animations: [] } as unknown as Script)).toEqual([]);
  });
  it("a block without a real end is a point", () => {
    expect(animEnd(script.animations[0])).toBeNull();
    expect(animEnd(script.animations[1])).toBe(5);
    expect(animEnd(script.animations[2])).toBeNull();
  });
  it("labels and unknown kinds", () => {
    expect(animKindLabel("lower_third")).toBe("Lower third");
    expect(animKindLabel("weird-kind")).toBe("Weird kind");
    expect(knownAnimKind("weird-kind")).toBe("other");
  });
  it("counts comments per animation, ignoring other targets and missing ones", () => {
    const c = (id: string, t: unknown) => ({ id, anchor: { target: t } }) as unknown as Comment;
    const n = animationCommentCounts([
      c("c-1", { kind: "animation", id: "a1" }), c("c-2", { kind: "animation", id: "a1" }), c("c-3", { kind: "animation", id: "a2", missing: true }),
      c("c-4", { kind: "section", id: "a1" }), c("c-5", undefined),
    ]);
    expect(n.get("a1")).toBe(2);
    expect(n.has("a2")).toBe(false);
  });
});

describe("animation sub-rows (BL-091)", () => {
  const spans = [{ start: 0, end: 5 }, { start: 1, end: 6 }, { start: 2, end: 7 }, { start: 3, end: 8 }, { start: 9, end: 10 }];
  it("one row per overlap level; no overlap keeps one row", () => {
    expect(layoutAnimRows([{ start: 0, end: 1 }, { start: 2, end: 3 }], 3, false)).toMatchObject({ shown: 1, total: 1, hidden: [] });
    expect(layoutAnimRows(spans.slice(0, 3), 3, false)).toMatchObject({ rows: [0, 1, 2], shown: 3, total: 3, hidden: [] });
  });
  it("caps rows with the rest hidden until expanded", () => {
    const c = layoutAnimRows(spans, 3, false);
    expect(c).toMatchObject({ shown: 3, total: 4, hidden: [3] });
    expect(layoutAnimRows(spans, 3, true)).toMatchObject({ shown: 4, hidden: [] });
  });
  it("lists the animations present at a moment", () => {
    const as = [
      { id: "a", kind: "card", label: "A", start: 0, end: 5 }, { id: "b", kind: "zoom", label: "B", start: 1 },
      { id: "c", kind: "card", label: "C", start: 4, end: 6 },
    ] as unknown as import("@core/schema").ScriptAnimation[];
    expect(animationsAt(as, 4.5).map((a) => a.id)).toEqual(["a", "c"]);
    expect(animationsAt(as, 1, 0).map((a) => a.id)).toEqual(["a", "b"]);
    expect(animationsAt(as, 7)).toEqual([]);
  });
});
