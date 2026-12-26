import { describe, expect, it } from "vitest";
import type { Comment, Timeline } from "@core/schema";
import { buildAnchor, objectTarget, selectionTarget, sourceAt, suggestCategory, targetChipText, textOffsetIn, transcriptFor, transcriptSelection, type NodeLike } from "./anchor";
import { resolveTargetTime } from "@core/script";
import type { Script } from "@core/schema";
import { FILTERS, filterCounts, hasUnansweredQuestion, isStale, matchesFilter, needsVerification, upsertComment } from "./comments";

const timeline: Timeline = {
  schemaVersion: 1,
  tracks: [
    {
      id: "cuts", label: "Cuts", kind: "segments",
      items: [
        { id: "range:0", type: "range", start: 0, end: 5, source: { name: "cam_a", start: 10, end: 15 } },
        { id: "range:1", type: "range", start: 5, end: 9, source: { name: "cam_b", start: 2, end: 6 } },
      ],
    },
    {
      id: "words", label: "Words", kind: "segments",
      items: [
        { id: "w0", type: "word", start: 0.1, end: 0.4, label: "Hello" },
        { id: "w1", type: "word", start: 0.5, end: 0.9, label: "there" },
        { id: "w2", type: "word", start: 6, end: 6.4, label: "later" },
      ],
    },
  ],
};

describe("anchors", () => {
  it("collects words inside a range", () => {
    expect(transcriptFor(timeline, 0, 1)).toBe("Hello there");
    expect(transcriptFor(timeline, 5.5, 7)).toBe("later");
  });
  it("uses a small context window for points and nothing without a words track", () => {
    expect(transcriptFor(timeline, 0.5, null)).toBe("Hello there");
    expect(transcriptFor({ ...timeline, tracks: [] }, 0, 1)).toBeUndefined();
    expect(transcriptFor(null, 0, 1)).toBeUndefined();
  });
  it("maps output time to source time", () => {
    expect(sourceAt(timeline, 6)).toEqual({ name: "cam_b", time: 3 });
    expect(sourceAt(timeline, 50)).toBeUndefined();
  });
  it("builds a point anchor with frame, source and transcript", () => {
    const a = buildAnchor({ start: 0.5, end: null, region: { shape: "point", x: 0.5, y: 0.5 }, entity: null }, 24, timeline);
    expect(a).toMatchObject({ time: { start: 0.5, end: null }, frame: 12, source: { name: "cam_a", time: 10.5 }, transcript: "Hello there" });
    expect(a.region).toEqual({ shape: "point", x: 0.5, y: 0.5 });
  });
  it("treats an empty or inverted end as a point", () => {
    expect(buildAnchor({ start: 2, end: 2, region: null, entity: null }, 24, null).time?.end).toBeNull();
  });
  it("suggests categories from the entity", () => {
    const base = { start: 0, end: null, region: null };
    expect(suggestCategory({ ...base, entity: { track: "cuts", id: "r", type: "range" } })).toBe("cut");
    expect(suggestCategory({ ...base, entity: null })).toBe("other");
    expect(suggestCategory({ ...base, entity: null, region: { shape: "point", x: 0, y: 0 } })).toBe("framing");
  });
});

const comment = (over: Partial<Comment> & { agent?: Partial<Comment["agent"]> }): Comment => ({
  schemaVersion: 1, id: "c-0001", createdAt: "", updatedAt: "",
  anchor: { time: { start: 1 } }, category: "other", priority: "should", body: "x",
  human: { status: "open", revision: 1 }, thread: [], carriedFrom: null,
  ...over,
  agent: { status: "pending", seenRevision: 1, ...over.agent },
});

describe("comment helpers", () => {
  it("detects stale comments", () => {
    expect(isStale(comment({ human: { status: "open", revision: 2 } }))).toBe(true);
    expect(isStale(comment({}))).toBe(false);
  });
  it("filters", () => {
    const list = [
      comment({ id: "c-0001" }),
      comment({ id: "c-0002", agent: { status: "prepared" } }),
      comment({ id: "c-0003", agent: { status: "applied" }, carriedFrom: { review: "v1", id: "c-0001" } }),
      comment({ id: "c-0004", agent: { status: "needs_info" } }),
      comment({ id: "c-0005", agent: { status: "prepared" }, human: { status: "open", revision: 3 } }),
    ];
    const counts = filterCounts(list);
    expect(counts).toMatchObject({ all: 5, needs_action: 3, prepared: 2, applied: 1, needs_info: 1, to_verify: 1 });
    expect(FILTERS.map((f) => f.id)).toContain("to_verify");
    expect(matchesFilter(list[2], "to_verify")).toBe(true);
    expect(needsVerification(comment({ carriedFrom: { review: "v1", id: "c-0001" }, human: { status: "verified", revision: 1 } }))).toBe(false);
  });
  it("detects unanswered agent questions", () => {
    expect(hasUnansweredQuestion(comment({ agent: { status: "needs_info" } }))).toBe(true);
    // BL-073: only an explicit question (asks: true) or needs_info; a legacy message without `asks` is informative
    expect(hasUnansweredQuestion(comment({ thread: [{ author: "agent", at: "", text: "Cut or zoom?", asks: true }], agent: { status: "in_progress" } }))).toBe(true);
    expect(hasUnansweredQuestion(comment({ thread: [{ author: "agent", at: "", text: "Done, cut." }], agent: { status: "in_progress" } }))).toBe(false);
    expect(hasUnansweredQuestion(comment({ thread: [{ author: "agent", at: "", text: "q" }, { author: "human", at: "", text: "a" }] }))).toBe(false);
  });
  it("upserts and drops deleted comments", () => {
    const a = comment({ id: "c-0001" });
    const list = upsertComment([], a);
    expect(upsertComment(list, { ...a, body: "y" })[0].body).toBe("y");
    expect(upsertComment(list, { ...a, human: { status: "deleted", revision: 1 } })).toEqual([]);
  });
});

// ---- script targets (BL-038): plain-object DOM doubles ----
let uid = 0;
function text(t: string): NodeLike { return { nodeType: 3, textContent: t, parentNode: null, childNodes: [], dataset: undefined, __id: ++uid } as NodeLike; }
function el(dataset: Record<string, string>, kids: NodeLike[]): NodeLike {
  const n: NodeLike = { nodeType: 1, dataset, parentNode: null, childNodes: kids, get textContent() { return kids.map((k) => k.textContent ?? "").join(""); } } as NodeLike;
  kids.forEach((k, i) => { k.parentNode = n; k.previousSibling = kids[i - 1] ?? null; k.nextSibling = kids[i + 1] ?? null; });
  return n;
}
const script = {
  version: 3, title: "T",
  sections: [{ id: "s-hook", title: "Hook" }, { id: "s-b", title: "B" }],
  animations: [{ id: "a-1", kind: "lower_third", label: "Name + role" }],
  decisions: [{ id: "d-1", text: "Open on the face" }], guidelines: [], directions: [],
} as unknown as Script;

describe("script targets", () => {
  const written = text("Every review round costs you a day.");
  const field = el({ targetKind: "text", targetId: "s-hook", targetField: "text" }, [written]);
  const other = el({ targetKind: "text", targetId: "s-hook", targetField: "purpose" }, [text("Stop the scroll")]);
  const W = { text: ["Every", "review", "round", "costs"], start: [0, 0.5, 1, 1.5], end: [0.4, 0.9, 1.4, 1.9] };

  it("computes UTF-16 offsets across marks", () => {
    const a = text("Every "), m = text("review"), z = text(" round");
    const f = el({}, [a, el({}, [m]), z]);
    expect(textOffsetIn(f, m, 2)).toBe(8);
    expect(textOffsetIn(f, z, 3)).toBe(15);
  });
  it("text fragment: field, quote and offsets, trimmed", () => {
    const r = selectionTarget({ startContainer: written, startOffset: 5, endContainer: written, endOffset: 18 }, W, script, false)!;
    expect(r.target).toEqual({ kind: "text", id: "s-hook", field: "text", quote: "review round", offsets: { start: 6, end: 18 }, label: "Hook", scriptVersion: 3 });
    expect(r.clipped).toBe(false);
  });
  it("clips a selection that crosses fields to where it started", () => {
    const r = selectionTarget({ startContainer: written, startOffset: 29, endContainer: other.childNodes[0], endOffset: 4 }, W, script, true)!;
    expect(r.target).toMatchObject({ quote: "a day.", offsets: { start: 29, end: 35 }, scriptVersion: null });
    expect(r.clipped).toBe(true);
  });
  it("ignores selections outside commentable text and whitespace-only ones", () => {
    const deco = el({ targetKind: "decision", targetId: "d-1" }, [text("Open")]);
    expect(selectionTarget({ startContainer: deco.childNodes[0], startOffset: 0, endContainer: deco.childNodes[0], endOffset: 4 }, W, script, false)).toBeNull();
    expect(selectionTarget({ startContainer: written, startOffset: 5, endContainer: written, endOffset: 6 }, W, script, false)).toBeNull();
  });
  it("transcript: whole words, quote and time span", () => {
    const spans = W.text.map((t, i) => el({ w: String(i) }, [text(t)]));
    const kids: NodeLike[] = []; spans.forEach((sp, i) => { kids.push(sp); if (i < 3) kids.push(text(" ")); });
    const para = el({ targetKind: "transcript", targetId: "s-hook" }, kids);
    const r = selectionTarget({ startContainer: spans[1].childNodes[0], startOffset: 2, endContainer: spans[2].childNodes[0], endOffset: 3 }, W, script, false)!;
    expect(r.target).toEqual({ kind: "transcript", id: "s-hook", quote: "review round", label: "Hook", scriptVersion: 3 });
    expect(r.selection).toEqual({ start: 0.5, end: 1.4 });
    // boundary on the paragraph itself (between words)
    const r2 = selectionTarget({ startContainer: para, startOffset: 2, endContainer: para, endOffset: 5 }, W, script, false)!;
    expect(r2.target.quote).toBe("review round");
  });
  it("object targets carry label and chip text", () => {
    expect(objectTarget(script, "animation", "a-1", false).label).toBe("Lower third · Name + role");
    expect(objectTarget(script, "decision", "d-1", true)).toMatchObject({ scriptVersion: null, label: "Open on the face" });
    expect(targetChipText({ kind: "text", id: "s-hook", label: "Hook", quote: "a day" })).toBe("§ Hook · “a day”");
    expect(targetChipText(objectTarget(script, "section", "s-hook", false))).toBe("§ Hook");
  });
  it("derives no time and no frame for a timeless draft", () => {
    const a = buildAnchor({ start: 0, end: null, region: null, entity: null, timeless: true, target: { kind: "decision", id: "d-1" } }, 24, null);
    expect(a).toEqual({ target: { kind: "decision", id: "d-1" } });
  });
});

// ---- BL-038 r2: selection -> highlight, time range and anchor ----
describe("script selection -> highlight, time range and anchor", () => {
  const W = { text: ["Every", "review", "round", "costs", "a", "day"], start: [0, 0.5, 1, 1.5, 2, 2.2], end: [0.4, 0.9, 1.4, 1.9, 2.1, 2.7] };
  const placed = {
    version: 3, title: "T",
    sections: [{ id: "s-hook", title: "Hook", ranges: [{ start: 0, end: 3 }, { start: 5, end: 6 }] }],
    animations: [], decisions: [], guidelines: [], directions: [],
  } as unknown as Script;

  it("maps words to the time they cover: first word start to last word end", () => {
    const r = transcriptSelection(W, placed, false, "s-hook", 1, 3)!;
    expect(r.selection).toEqual({ start: 0.5, end: 1.9 });
    expect(r.target).toEqual({ kind: "transcript", id: "s-hook", quote: "review round costs", label: "Hook", scriptVersion: 3 });
    expect(r.highlight).toEqual({ kind: "transcript", id: "s-hook", g0: 1, g1: 3 });
    expect(r.clipped).toBe(false);
  });
  it("a single word is a range (its own duration), not a point", () => {
    expect(transcriptSelection(W, placed, false, "s-hook", 2, 2)!.selection).toEqual({ start: 1, end: 1.4 });
  });
  it("auto-script selections carry no script version; invalid or inverted runs are rejected", () => {
    expect(transcriptSelection(W, placed, true, "s-hook", 0, 1)!.target.scriptVersion).toBeNull();
    expect(transcriptSelection(W, placed, false, "s-hook", 3, 1)).toBeNull();
    expect(transcriptSelection(W, placed, false, "s-hook", 0, 99)).toBeNull();
    expect(transcriptSelection(W, placed, false, "s-hook", -1, 2)).toBeNull();
  });
  it("highlight stops where the quote cap cuts the run", () => {
    const long = { text: Array.from({ length: 200 }, () => "wordword"), start: Array.from({ length: 200 }, (_, i) => i), end: Array.from({ length: 200 }, (_, i) => i + 0.5) };
    const r = transcriptSelection(long, placed, false, "s-hook", 0, 199)!;
    expect(r.target.quote!.length).toBeLessThanOrEqual(500);
    expect(r.highlight.kind === "transcript" && r.highlight.g1).toBeLessThan(199);
    expect(r.selection!.end).toBe(r.highlight.kind === "transcript" ? r.highlight.g1 + 0.5 : -1);
  });
  it("a DOM selection of words gives the same highlight, span and target", () => {
    const spans = W.text.map((t, i) => el({ w: String(i) }, [text(t)]));
    const kids: NodeLike[] = []; spans.forEach((sp, i) => { kids.push(sp); if (i < 5) kids.push(text(" ")); });
    el({ targetKind: "transcript", targetId: "s-hook" }, kids);
    const r = selectionTarget({ startContainer: spans[1].childNodes[0], startOffset: 1, endContainer: spans[3].childNodes[0], endOffset: 2 }, W, placed, false)!;
    expect(r.highlight).toEqual({ kind: "transcript", id: "s-hook", g0: 1, g1: 3 });
    expect(r.selection).toEqual({ start: 0.5, end: 1.9 });
  });
  it("text selections highlight the trimmed offsets", () => {
    const written = text("Every review round costs you a day.");
    el({ targetKind: "text", targetId: "s-hook", targetField: "text" }, [written]);
    const r = selectionTarget({ startContainer: written, startOffset: 5, endContainer: written, endOffset: 18 }, W, placed, false)!;
    expect(r.highlight).toEqual({ kind: "text", id: "s-hook", field: "text", start: 6, end: 18 });
    expect(r.selection).toBeUndefined();
  });
  it("time of a text fragment is its section's first placed range (non-transcript text)", () => {
    const r = selectionTarget({ startContainer: text("x"), startOffset: 0, endContainer: text("x"), endOffset: 1 }, W, placed, false);
    expect(r).toBeNull(); // detached node: no target, nothing to time
    const target = { kind: "text" as const, id: "s-hook", field: "text" as const, quote: "review round", offsets: { start: 6, end: 18 } };
    expect(resolveTargetTime(placed, target)).toEqual({ start: 0, end: 3 });
  });
  it("the comment carries BOTH the time of the selected words and the target (rule: time || target)", () => {
    const sel = transcriptSelection(W, placed, false, "s-hook", 1, 3)!;
    const a = buildAnchor({ start: sel.selection!.start, end: sel.selection!.end ?? null, region: null, entity: null, target: sel.target }, 24, timeline);
    expect(a.time).toEqual({ start: 0.5, end: 1.9 });
    expect(a.target).toMatchObject({ kind: "transcript", id: "s-hook", quote: "review round costs" });
    expect(a.frame).toBe(12);
  });
  it("a text fragment's comment carries the section range and no transcript excerpt", () => {
    const target = { kind: "text" as const, id: "s-hook", field: "text" as const, quote: "review round", offsets: { start: 6, end: 18 } };
    const span = resolveTargetTime(placed, target)!;
    const a = buildAnchor({ start: span.start, end: span.end ?? null, region: null, entity: null, target }, 24, timeline);
    expect(a.time).toEqual({ start: 0, end: 3 });
    expect(a.target?.kind).toBe("text");
    expect(a.transcript).toBeUndefined();
  });
});


describe("general comment anchor (BL-080)", () => {
  it("a whole-video draft builds just {scope: video}, ignoring time, region and entity", () => {
    const a = buildAnchor({ start: 3, end: 5, region: { shape: "point", x: 0.5, y: 0.5 }, entity: null, scope: "video", timeless: true }, 24, null);
    expect(a).toEqual({ scope: "video" });
    expect(suggestCategory({ start: 0, end: null, region: null, entity: null, scope: "video", timeless: true })).toBe("other");
  });
});
