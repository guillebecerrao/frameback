import { describe, expect, it } from "vitest";
import { parsePost } from "@core/post";
import { validateCopyTarget } from "@core/post";
import type { Comment } from "@core/schema";
import { blockCount, blockTarget, clipQuote, commentsByBlock, findTokens, fragmentTarget, locateFragment, pieces, trimSelection } from "./postReview";

const parse = (s: string) => { const r = parsePost(s); if (!r.ok) throw new Error(r.reason); return r.blocks; };
const POST = "## Instagram\n\nNos bajó de 3 a 1 🎬 ronda.\n\n#edicion #ia @gbo.video\n\n## YouTube title\n\nRevisar videos con IA";

describe("blockCount", () => {
  it("levels against the platform limit", () => {
    expect(blockCount({ chars: 10, limit: 100 })).toMatchObject({ level: "ok", left: 90 });
    expect(blockCount({ chars: 90, limit: 100 }).level).toBe("near");
    expect(blockCount({ chars: 100, limit: 100 }).level).toBe("near");
    expect(blockCount({ chars: 101, limit: 100 })).toMatchObject({ level: "over", left: -1 });
    expect(blockCount({ chars: 5, limit: null }).level).toBe("none");
  });
  it("matches the parser limits (IG/TikTok 2200, YT title 100, description 5000)", () => {
    const blocks = parse(`## Instagram\n${"a".repeat(2201)}\n## TikTok\n${"a".repeat(2200)}\n## YouTube title\n${"a".repeat(101)}\n## YouTube description\n${"a".repeat(5001)}`);
    expect(blocks.map((b) => blockCount(b).level)).toEqual(["over", "near", "over", "over"]);
  });
});

describe("findTokens", () => {
  it("finds hashtags and mentions, never inside words, urls or entities", () => {
    const t = "go #edicion, @gbo.video. a#b mail@x.com &#39; #1 #ñandú";
    const found = findTokens(t).map((x) => t.slice(x.start, x.end));
    expect(found).toEqual(["#edicion", "@gbo.video", "#ñandú"]);
  });
});

describe("pieces", () => {
  it("concatenates back to the text and layers marks over tokens", () => {
    const text = "hola #tag mundo";
    const out = pieces(text, findTokens(text), [{ start: 2, end: 8, kind: "comment" }, { start: 5, end: 8, kind: "draft" }]);
    expect(out.map((p) => p.text).join("")).toBe(text);
    expect(out.filter((p) => p.token === "tag").map((p) => p.text).join("")).toBe("#tag");
    expect(out.find((p) => p.start === 5)?.mark).toBe("draft");
    expect(out.find((p) => p.start === 2)?.mark).toBe("comment");
  });
});

describe("anchors", () => {
  const blocks = parse(POST);
  const ig = blocks[0];
  it("fragmentTarget gives a copy target the server accepts (quote + offsets, emoji = 2 UTF-16 units)", () => {
    const start = ig.text.indexOf("3 a 1 🎬");
    const t = fragmentTarget(ig, start - 1, start + 8)!; // surrounding spaces are trimmed
    expect(t).toMatchObject({ kind: "copy", id: "instagram", quote: "3 a 1 🎬", label: "Instagram" });
    expect(ig.text.slice(t.offsets!.start, t.offsets!.end)).toBe("3 a 1 🎬");
    expect(validateCopyTarget(blocks, t)).toBeNull();
  });
  it("blockTarget quotes the block; empty text has none", () => {
    expect(validateCopyTarget(blocks, blockTarget(blocks[1])!)).toBeNull();
    expect(blockTarget({ id: "x", heading: "X", text: "" })).toBeNull();
    expect(trimSelection("  \n ", 0, 4)).toBeNull();
  });
  it("a long selection keeps a clipped quote the server still accepts", () => {
    const long = parse(`## Instagram\n${"palabra ".repeat(120).trim()}`);
    const t = fragmentTarget(long[0], 0, long[0].text.length)!;
    expect(t.quote!.length).toBeLessThanOrEqual(500);
    expect(t.quote!.endsWith("…")).toBe(true);
    expect(clipQuote("abc")).toBe("abc");
    expect(validateCopyTarget(long, t)).toBeNull();
  });
  it("locateFragment follows offsets, falls back to the quote, and gives up when the text is gone", () => {
    const text = "uno dos tres dos";
    expect(locateFragment(text, { kind: "copy", id: "p", quote: "dos", offsets: { start: 13, end: 16 } })).toEqual({ start: 13, end: 16 });
    expect(locateFragment(text, { kind: "copy", id: "p", quote: "dos", offsets: { start: 0, end: 3 } })).toEqual({ start: 4, end: 7 });
    expect(locateFragment(text, { kind: "copy", id: "p", quote: "dos" })).toEqual({ start: 4, end: 7 });
    expect(locateFragment(text, { kind: "copy", id: "p", quote: "nada" })).toBeNull();
  });
  it("commentsByBlock indexes copy comments, skipping deleted and other blocks", () => {
    const mk = (id: string, target: object, status = "open") => ({ id, anchor: { target }, human: { status } }) as unknown as Comment;
    const idx = commentsByBlock(blocks, [
      mk("c-1", { kind: "copy", id: "instagram", quote: "ronda" }),
      mk("c-2", { kind: "copy", id: "instagram", quote: "ronda" }, "deleted"),
      mk("c-3", { kind: "copy", id: "nope", quote: "x" }),
      { id: "c-4", anchor: { scope: "video" }, human: { status: "open" } } as unknown as Comment,
    ]);
    expect([...idx.keys()]).toEqual(["instagram"]);
    expect(idx.get("instagram")).toHaveLength(1);
  });
});
