// BL-127: the state chip says only "Reopened" when the banner under the bar already names the final that stands.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReviewStateChip } from "./TopBar";

const html = (p: Parameters<typeof ReviewStateChip>[0]) => renderToStaticMarkup(createElement(ReviewStateChip, p));
const standing = "v01 is still the final";
const FULL = "Reopened · v01 is still the final";

describe("ReviewStateChip", () => {
  it("with the banner: short text, the full one as title and aria-label", () => {
    const h = html({ state: "reviewing", final: false, standing, banner: true });
    expect(h).toContain(`title="${FULL}"`);
    expect(h).toContain(`aria-label="${FULL}"`);
    expect(h).toMatch(/>Reopened<\/span>$/);
  });
  it("without the banner (another version, or the round was sent): the full text", () => {
    expect(html({ state: "reviewing", final: false, standing })).toContain(`>${FULL}<`);
    const sent = html({ state: "submitted", final: false, standing, banner: true });
    expect(sent).toContain(">Sent to agent<");
    expect(sent).toContain(`>${FULL}<`);
  });
  it("a closed final and a plain review are unchanged", () => {
    expect(html({ state: "reviewing", final: true, standing: null })).toContain("Final ✓");
    expect(html({ state: "reviewing", final: false, standing: null })).toContain(">Reviewing<");
  });
});
