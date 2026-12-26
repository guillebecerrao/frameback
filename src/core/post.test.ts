/** BL-057: post text of a piece (`_post_vNN.md`, PROTOCOL §10.4). */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { countChars, editPost, headingLineOf, parsePost, postBlockId, POST_LIMITS, validateCopyTarget, type PostBlock } from "./post.js";
import { ScriptTarget } from "./schema.js";
import { ASSET_ATTACK_FILES, ASSET_FILES } from "./__fixtures__/assets/index.js";

const ok = (input: string | Uint8Array) => {
  const r = parsePost(input);
  if (!r.ok) throw new Error(`expected ok, got ${r.code}: ${r.reason}`);
  return r;
};

describe("parsePost", () => {
  it("splits one block per ## heading and keeps the body as plain text", () => {
    const r = ok(readFileSync(ASSET_FILES.post));
    expect(r.blocks.map((b) => [b.id, b.heading, b.line])).toEqual([
      ["instagram", "Instagram", 1],
      ["tiktok", "TikTok", 8],
      ["youtube-title", "YouTube title", 12],
    ]);
    expect(r.blocks[0].text).toBe("¿Cuántas rondas de revisión te cuesta un reel? 🎬\nNosotros bajamos de tres a una.\n\n#edicion #ia #reels");
    expect(r.blocks[0].limit).toBe(2200);
    expect(r.blocks[2].limit).toBe(100);
    expect(r.warnings).toEqual([]);
  });

  it("never interprets Markdown or HTML: bodies are returned exactly as written", () => {
    const r = ok(readFileSync(ASSET_ATTACK_FILES.postXss));
    expect(r.blocks[0].text).toBe('<script>alert("xss")</script> <img src=x onerror=alert(1)> [click](javascript:alert(1)) **not bold**');
    expect(r.blocks[1].id).toBe("b-tiktok-b"); // a heading is slugged, never rendered
    expect(r.blocks[1].text).toContain("&lt;b&gt;");
  });

  it("keeps ### and inline # as body text; accepts closing hashes on a heading", () => {
    const r = ok("## Instagram ##\n### not a heading\n#hashtag\n##nospace\n");
    expect(r.blocks).toHaveLength(1);
    expect(r.blocks[0]).toMatchObject({ id: "instagram", heading: "Instagram", text: "### not a heading\n#hashtag\n##nospace" });
  });

  it("text before the first heading (or a file without headings) is the `post` block", () => {
    expect(ok("Just one caption\n\n").blocks).toEqual([{ id: "post", heading: null, text: "Just one caption", line: 1, chars: 16, limit: null }]);
    const r = ok("\n\nIntro line\n\n## TikTok\nhi");
    expect(r.blocks.map((b) => [b.id, b.line])).toEqual([["post", 3], ["tiktok", 5]]);
    expect(ok("").blocks).toEqual([]);
    expect(ok("\n  \n").blocks).toEqual([]);
  });

  it("normalizes CRLF and a BOM, trims only blank edge lines", () => {
    const r = ok("﻿## Instagram\r\n\r\n  indented\r\n\r\nend  \r\n\r\n");
    expect(r.blocks[0].text).toBe("  indented\n\nend  ");
  });

  it("warns (does not fail) on empty blocks and on texts over a known platform limit", () => {
    const r = ok(`## YouTube title\n${"x".repeat(101)}\n## TikTok\n\n## Threads\n${"y".repeat(9000)}`);
    expect(r.blocks.map((b) => [b.id, b.chars, b.limit])).toEqual([["youtube-title", 101, 100], ["tiktok", 0, 2200], ["threads", 9000, null]]);
    expect(r.warnings).toEqual(['block "youtube-title": 101 characters, over the 100 limit of the platform', 'block "tiktok" is empty']);
  });

  it("rejects files over 64 KB (bytes, before decoding) and accepts exactly 64 KB", () => {
    const max = POST_LIMITS.maxBytes;
    expect(parsePost("a".repeat(max)).ok).toBe(true);
    expect(parsePost("a".repeat(max + 1))).toMatchObject({ ok: false, code: "too_large" });
    expect(parsePost(new Uint8Array(max + 1).fill(0x61))).toMatchObject({ ok: false, code: "too_large" });
    // multi-byte characters count in bytes, not characters
    expect(parsePost("é".repeat(max / 2 + 1))).toMatchObject({ ok: false, code: "too_large" });
  });

  it("rejects invalid UTF-8, control characters, duplicate blocks and headings without an id", () => {
    expect(parsePost(readFileSync(ASSET_ATTACK_FILES.postInvalidUtf8))).toMatchObject({ ok: false, code: "invalid_utf8" });
    expect(parsePost(readFileSync(ASSET_ATTACK_FILES.postControlChars))).toMatchObject({ ok: false, code: "control_chars", line: 3 });
    expect(parsePost(readFileSync(ASSET_ATTACK_FILES.postDuplicate))).toMatchObject({ ok: false, code: "duplicate_block", line: 5 });
    expect(parsePost("intro\n## Post\nmore")).toMatchObject({ ok: false, code: "duplicate_block" });
    expect(parsePost("## !!!\nx")).toMatchObject({ ok: false, code: "bad_heading", line: 1 });
    expect(parsePost(`## ${"a".repeat(41)}\nx`)).toMatchObject({ ok: false, code: "bad_heading" });
    expect(parsePost("## a\u0000b\nx")).toMatchObject({ ok: false, code: "control_chars" });
  });

  it("caps the number of blocks", () => {
    const many = Array.from({ length: POST_LIMITS.blocks + 1 }, (_, i) => `## b${i}\nx`).join("\n");
    expect(parsePost(many)).toMatchObject({ ok: false, code: "too_many_blocks" });
  });
});

describe("helpers", () => {
  it("postBlockId slugs headings", () => {
    expect(postBlockId("Instagram")).toBe("instagram");
    expect(postBlockId("  YouTube   title ")).toBe("youtube-title");
    expect(postBlockId("YouTube — Descripción")).toBe("youtube-descripcion");
    expect(postBlockId("TikTok 🎵")).toBe("tiktok");
    expect(postBlockId("🎵")).toBeNull();
  });

  it("countChars counts code points", () => {
    expect(countChars("abc")).toBe(3);
    expect(countChars("🎬")).toBe(1); // 2 UTF-16 units
    expect(countChars("á")).toBe(1);
  });
});

describe("validateCopyTarget", () => {
  const blocks: PostBlock[] = ok(readFileSync(ASSET_FILES.post)).blocks;
  const ig = blocks[0].text;
  const t = (x: Record<string, unknown>) => ScriptTarget.parse({ kind: "copy", ...x });

  it("accepts a quote with exact UTF-16 offsets (after an emoji) and a quote without offsets", () => {
    const quote = "bajamos de tres a una";
    const start = ig.indexOf(quote);
    expect(start).toBe(59); // the emoji counts 2 UTF-16 units
    expect(validateCopyTarget(blocks, t({ id: "instagram", quote, offsets: { start, end: start + quote.length } }))).toBeNull();
    expect(validateCopyTarget(blocks, t({ id: "tiktok", quote: "con un agente" }))).toBeNull();
  });

  it("rejects unknown blocks, offsets outside the block, offsets that do not hold the quote and absent quotes", () => {
    expect(validateCopyTarget(blocks, t({ id: "youtube-description", quote: "x" }))).toMatch(/does not exist/);
    expect(validateCopyTarget(blocks, t({ id: "instagram", quote: "x", offsets: { start: 0, end: 999 } }))).toMatch(/outside/);
    expect(validateCopyTarget(blocks, t({ id: "instagram", quote: "bajamos", offsets: { start: 0, end: 7 } }))).toMatch(/not the quote/);
    expect(validateCopyTarget(blocks, t({ id: "instagram", quote: "not there" }))).toMatch(/does not occur/);
  });

  it("accepts a long selection whose quote was cut to 500 characters", () => {
    const long = ok(`## Instagram\n${"w ".repeat(400)}`).blocks;
    const text = long[0].text;
    const quote = `${text.slice(0, 499)}…`;
    expect(validateCopyTarget(long, t({ id: "instagram", quote, offsets: { start: 0, end: text.length } }))).toBeNull();
  });
});

describe("editPost (BL-137)", () => {
  const edited = (raw: string, edits: { id: string; text: string }[]) => {
    const r = editPost(raw, edits);
    if (!r.ok) throw new Error(`${r.code}: ${r.reason}`);
    return r;
  };
  const raw = "intro  \n\n##  Instagram ##\n\n\nold *text* \n#tag\n\n## My network\nkeep  me\n\n\n## TikTok\n\n## YouTube title\nlast";

  it("replaces only the edited block: every other character stays, unknown platforms included", () => {
    expect(edited(raw, [{ id: "instagram", text: "new\nlines" }]).text).toBe(raw.replace("old *text* \n#tag", "new\nlines"));
    expect(edited(raw, [{ id: "my-network", text: "x" }]).text).toBe(raw.replace("keep  me", "x"));
    expect(edited(raw, [{ id: "post", text: "y" }]).text).toBe(raw.replace("intro  ", "y"));
    expect(edited(raw, [{ id: "youtube-title", text: "z" }]).text).toBe(raw.replace(/last$/, "z"));
    expect(edited(raw, [{ id: "youtube-title", text: "b" }, { id: "instagram", text: "a" }]).text).toBe(raw.replace("old *text* \n#tag", "a").replace(/last$/, "b"));
  });

  it("keeps CRLF and the BOM; fills an empty block; empties one without losing its heading", () => {
    const crlf = "\ufeff" + raw.replace(/\n/g, "\r\n");
    expect(edited(crlf, [{ id: "instagram", text: "a\nb" }]).text).toBe(crlf.replace("old *text* \r\n#tag", "a\r\nb"));
    expect(edited(raw, [{ id: "tiktok", text: "hi" }]).text).toBe(raw.replace("## TikTok\n\n", "## TikTok\n\nhi\n\n"));
    expect(edited("## TikTok", [{ id: "tiktok", text: "hi" }]).text).toBe("## TikTok\n\nhi\n");
    const empty = ok(edited(raw, [{ id: "instagram", text: " \n" }]).text).blocks;
    expect(empty.map((b) => b.id)).toEqual(ok(raw).blocks.map((b) => b.id));
    expect(empty[1].text).toBe("");
  });

  it("nothing different is not a change (also when only blank lines around it or line breaks differ)", () => {
    for (const edits of [[], [{ id: "instagram", text: "\n\nold *text* \r\n#tag\n" }]]) expect(edited(raw, edits)).toEqual({ ok: true, text: raw, changed: false });
  });

  it("a line that would open another block is refused with its line; near misses are plain text", () => {
    for (const bad of ["## Offer", "##\tx", "## ", "## TikTok"]) expect(editPost(raw, [{ id: "instagram", text: `one\n${bad}\ntwo` }])).toMatchObject({ ok: false, code: "heading_line", block: "instagram", line: 2 });
    for (const fine of ["##tag", " ## x", "### x", "# x", "a ## b"]) {
      expect(headingLineOf(fine)).toBeNull();
      expect(ok(edited(raw, [{ id: "instagram", text: `a\n${fine}` }]).text).blocks[1].text).toBe(`a\n${fine}`);
    }
  });

  it("refuses control characters, an unknown block, an empty block without heading and more than 64 KB", () => {
    expect(editPost(raw, [{ id: "instagram", text: "a\u0007" }])).toMatchObject({ code: "control_chars" });
    expect(editPost(raw, [{ id: "linkedin", text: "a" }])).toMatchObject({ code: "unknown_block" });
    expect(editPost(raw, [{ id: "post", text: "" }])).toMatchObject({ code: "empty_text" });
    expect(editPost(raw, [{ id: "instagram", text: "é".repeat(POST_LIMITS.maxBytes / 2) }])).toMatchObject({ code: "too_large" });
    expect(editPost("## A\n## A\n", [])).toMatchObject({ code: "duplicate_block" });
  });
});
