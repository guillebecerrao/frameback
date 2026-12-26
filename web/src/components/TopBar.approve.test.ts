// BL-096: "Approve as final" of a cover review approves the chosen variant, not the primary file.
import { describe, expect, it } from "vitest";
import type { ReviewBundle } from "@core/api";
import { approvalFileOf } from "./TopBar";

const set = (choice: string | null, missing = false) =>
  ({ asset: { kind: "image-set", artifact: "cover-9x16", choice: choice ? { variant: choice } : null, variants: [
    { id: "a", name: "p_cover-9x16_a_v02.jpg", missing: false },
    { id: "b", name: "p_cover-9x16_b_v02.png", missing },
  ] } }) as unknown as ReviewBundle;

describe("approvalFileOf", () => {
  const rf = "entregas/reel/p_cover-9x16_a_v02.jpg";
  it("takes the chosen variant from the folder of the primary file", () => {
    expect(approvalFileOf(rf, set("b"))).toEqual({ file: "entregas/reel/p_cover-9x16_b_v02.png", needsChoice: false });
  });
  it("without a choice (or a missing chosen file) it asks for one", () => {
    expect(approvalFileOf(rf, set(null)).needsChoice).toBe(true);
    expect(approvalFileOf(rf, set("b", true)).needsChoice).toBe(true);
  });
  it("a video review keeps its file", () => {
    expect(approvalFileOf("entregas/x_v01.mp4", { asset: null } as unknown as ReviewBundle)).toEqual({ file: "entregas/x_v01.mp4", needsChoice: false });
  });
});
