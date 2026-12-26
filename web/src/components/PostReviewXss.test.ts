import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePost } from "@core/post";
import { findTokens, pieces } from "../lib/postReview";

/** The hostile fixture: the view renders each piece as a React text node, so what must hold is that pieces are the text, byte for byte. */
describe("post text with HTML / JS (BL-060)", () => {
  const raw = readFileSync(new URL("../../../src/core/__fixtures__/assets/attacks/ia_charla_reel-1-hook_post_v01.md", import.meta.url), "utf8");
  const r = parsePost(raw);
  it("keeps every character of every block as text", () => {
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (const b of r.blocks) expect(pieces(b.text, findTokens(b.text), []).map((p) => p.text).join("")).toBe(b.text);
    expect(r.blocks[0].text).toContain('<script>alert("xss")</script>');
    expect(r.blocks[1].heading).toBe("<b>TikTok</b>");
  });
});
