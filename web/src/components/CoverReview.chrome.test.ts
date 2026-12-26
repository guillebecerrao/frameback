// BL-105 r2 (real use): the cover-variants view (opened from Publish) never renders the video review's top bar nor any of
// its controls: no Process review / Submit round, no review state, no video version switcher. It keeps its own controls only:
// back to Publish, ★ choose and Approve as final. A ★ choice is sent from the piece's video review (its cover change).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const src = readFileSync(new URL("./CoverReview.tsx", import.meta.url), "utf8");

describe("cover-variants view chrome", () => {
  it("does not render the review top bar or its send controls", () => {
    expect(src).not.toMatch(/<TopBar\b/);
    expect(src).not.toMatch(/ProcessDialog/);
    expect(src).not.toMatch(/api\.submit\(/);
    expect(src).not.toMatch(/Submit round|Process review"|>\s*Process review/);
  });
  it("keeps its own controls: back to Publish, choose and Approve as final", () => {
    expect(src).toMatch(/<CoverHeader\b/);
    expect(src).toMatch(/formatRoute\(project, "publish"/);
    expect(src).toMatch(/<ApproveFinalButton\b/);
    expect(src).toMatch(/data-choose=/);
  });
});
