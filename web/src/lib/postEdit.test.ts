/** BL-137: drafts kept on the device and the rules of the post text editor. */
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parsePost, type PostBlock } from "@core/post";
import type { Comment } from "@core/schema";
import { BlockField } from "../components/PostEditor";
import { blockProblem, cleanInput, liveBlock, loadDraft, sameBase, sortTexts, storeDraft, versionOfName } from "./postEdit";
import { withMissing } from "./postReview";

const blocks = (raw: string): PostBlock[] => {
  const r = parsePost(raw);
  if (!r.ok) throw new Error(r.reason);
  return r.blocks;
};
const B = blocks("## Instagram\nold\n\n## TikTok\ntik\n");
const base = { name: "x_post_v01.md", version: 1, hash: "h" };
const memory = () => {
  const m = new Map<string, string>();
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

describe("drafts on the device", () => {
  it("survive a reload, one per text, and go away when nothing is left", () => {
    const s = memory();
    expect(storeDraft(s, "k", { base, texts: { instagram: "new" } })).toBe(true);
    expect(loadDraft(s, "k")).toEqual({ base, texts: { instagram: "new" } });
    expect(loadDraft(s, "other")).toBeNull();
    storeDraft(s, "k", { base, texts: {} });
    expect(s.m.size).toBe(0);
  });

  it("a broken draft, a blocked or a full storage never break the editor", () => {
    const s = memory();
    for (const bad of ["{", "null", "[]", '{"base":{}}', '{"base":{"name":"a","version":1,"hash":"h"},"texts":{"a":1}}']) {
      s.m.set("frameback.post-draft.k", bad);
      expect(loadDraft(s, "k")).toBeNull();
    }
    expect(loadDraft(null, "k")).toBeNull();
    expect(storeDraft(null, "k", { base, texts: { a: "b" } })).toBe(false);
    expect(storeDraft({ ...s, setItem: () => { throw new Error("quota"); } }, "k", { base, texts: { a: "b" } })).toBe(false);
  });

  it("over another version: what differs stays, what it already says is dropped, a block it lacks is never lost", () => {
    expect(sortTexts({ instagram: "mine", tiktok: "tik\n", facebook: "fb", linkedin: " " }, B)).toEqual({ changed: { instagram: "mine" }, orphans: { facebook: "fb" } });
    expect(sameBase(base, { ...base })).toBe(true);
    expect(sameBase(base, { ...base, hash: "other" })).toBe(false);
  });
});

describe("what can be written", () => {
  it("names the line that would start another platform; refuses to empty a text without heading", () => {
    expect(blockProblem(B[0], "a\n## Offer")).toMatch(/^Line 2 starts with “## ”/);
    expect(blockProblem(B[0], "a\n##offer\n### x")).toBeNull();
    expect(blockProblem(B[0], "")).toBeNull();
    expect(blockProblem({ heading: null }, " \n")).toMatch(/cannot be empty/);
  });

  it("drops invisible control characters from a paste, keeps emoji, tabs and line breaks", () => {
    expect(cleanInput("a\u0000b\u001b\tc\r\nd\re🎬\u0085")).toBe("ab\tc\nd\ne🎬");
    expect(liveBlock(B[0], "🎬a\n\n").chars).toBe(2);
    expect([versionOfName("x_post_v12.md"), versionOfName("x.md")]).toEqual([12, null]);
  });

  it("hostile text is only ever the value of the field or a text node", () => {
    const evil = '</textarea><script>alert(1)</script><img src=x onerror=alert(1)>"';
    const html = renderToStaticMarkup(createElement(BlockField, { block: { ...B[0], heading: "<b>x</b>", text: evil }, text: evil, theirs: { label: "v02", text: evil }, disabled: false, onChange: () => {} }));
    expect(html).not.toMatch(/<(script|img|b)[ >]/);
    expect(html.match(/<\/textarea>/g)).toHaveLength(1);
  });
});

describe("comments after an edit", () => {
  const c = (id: string, quote: string) => ({ id: quote, anchor: { target: { kind: "copy", id, quote } }, human: { status: "open" } }) as unknown as Comment;
  it("stay, and say so when their text is gone", () => {
    const out = withMissing(B, [c("instagram", "old"), c("instagram", "gone"), c("facebook", "x"), { anchor: { scope: "video" } } as unknown as Comment]);
    expect(out.map((x) => x.anchor.target?.missing ?? false)).toEqual([false, true, true, false]);
  });
});
