/** BL-157: the notice before linking a post whose file is the approved video of another piece. Made-up names only. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { pieceTitles } from "../lib/reviewQueue";
import { OtherPiece } from "./PostNumbers";

const names = pieceTitles([{ id: "reel" }, { id: "reel-2-hook" }, { id: "reel-3-edit", label: "The edit" }]);
const notice = (...pieces: string[]) => renderToStaticMarkup(createElement(OtherPiece, { pieces, nameOf: (id) => names.get(id) ?? id, busy: false, onLink: () => {}, onAnyway: () => {} }));

describe("the post is of another piece", () => {
  it("one: it is named as in the Review list, and linking it there goes first", () => {
    const html = notice("reel-2-hook");
    expect(html).toContain("This looks like “2 · Hook”, not this piece.");
    expect(html).toMatch(/data-link-other.*Link it to “2 · Hook”.*data-link-anyway/);
    expect(html).not.toContain("reel-2-hook");
  });
  it("several: all are named and none is picked", () => {
    const html = notice("reel-2-hook", "reel-3-edit");
    expect(html).toContain("This may be another piece.");
    expect(html).toContain("“2 · Hook” and “3 · The edit”");
    expect(html).not.toContain("data-link-other");
    expect(html).toContain("data-link-anyway");
  });
});
