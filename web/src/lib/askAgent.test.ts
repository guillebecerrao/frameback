import { describe, expect, it } from "vitest";
import { CommentRequest } from "@core/schema";
import {
  askBase, baseVideoLabel, buildRequest, describeRequest, fileAsks, initialForm, shouldNotify, variantStem, type AskForm,
} from "./askAgent";

const form = (over: Partial<AskForm> = {}): AskForm => ({ kind: "generate", artifact: "cover-9x16", count: 3, from: "scratch", basedOn: "", reviewId: null, ...over });

describe("buildRequest", () => {
  it("builds requests the contract accepts", () => {
    const cases = [
      form(),
      form({ kind: "variants", count: 99 }),
      form({ kind: "variants", count: 2, basedOn: "x_cover-9x16_b_v03", reviewId: "x_cover-9x16_v03" }),
      form({ kind: "redo" }),
      form({ kind: "redo", from: "version", basedOn: "x_cover-9x16_a_v03" }),
      form({ kind: "variants", artifact: "post", count: 2 }),
    ];
    for (const c of cases) expect(CommentRequest.safeParse(buildRequest(c)).success, JSON.stringify(c)).toBe(true);
    expect(buildRequest(form({ kind: "variants", count: 99 }))).toMatchObject({ kind: "variants", count: 6 });
  });
  it("redo on top needs something to build on", () => {
    expect(() => buildRequest(form({ kind: "redo", from: "version" }))).toThrow();
  });
});

describe("stems and base", () => {
  it("variantStem keeps the version and swaps the letter", () => {
    expect(variantStem("ia_x_reel-1_cover-9x16_a_v03.jpg", "b")).toBe("ia_x_reel-1_cover-9x16_b_v03");
    expect(variantStem("ia_x_reel-1_thumb-16x9_v02.png", "a")).toBe("ia_x_reel-1_thumb-16x9_v02");
  });
  it("askBase lists one stem per variant of the current version; nothing when not produced", () => {
    const el = { key: "cover-9x16" as const, version: 3, status: "in-review" as const, file: { path: "entregas/p/ia_x_p_cover-9x16_a_v03.jpg", name: "ia_x_p_cover-9x16_a_v03.jpg", size: 1, mtime: null, media: "image" as const }, variants: ["a", "b"] };
    expect(askBase(el).stems.map((s) => s.stem)).toEqual(["ia_x_p_cover-9x16_a_v03", "ia_x_p_cover-9x16_b_v03"]);
    expect(askBase({ ...el, status: "missing", version: null, file: null }).stems).toEqual([]);
    expect(initialForm({ ...el, status: "missing", version: null }).kind).toBe("generate");
    expect(initialForm(el).kind).toBe("variants");
  });
  it("says which video the assets start from", () => {
    const file = { path: "x", name: "x", size: 1, mtime: null, media: "video" as const };
    expect(baseVideoLabel({ status: "in-review", version: 3, file })).toBe("the latest video (v03, not final)");
    expect(baseVideoLabel({ status: "final", version: 3, file })).toBe("the final video");
    expect(baseVideoLabel(undefined)).toBe("");
  });
});

describe("transport and state", () => {
  it("a live notice only when the video review takes comments and somebody listens", () => {
    const r = { rid: "r1", state: "reviewing" as const };
    expect(shouldNotify(r, { status: "listening" })).toBe(true);
    expect(shouldNotify(r, { status: "none" })).toBe(false);
    expect(shouldNotify(r, { status: "unknown" })).toBe(false);
    expect(shouldNotify({ rid: "r1", state: "submitted" }, { status: "listening" })).toBe(false);
    expect(shouldNotify({ rid: null, state: null }, { status: "listening" })).toBe(false);
    expect(shouldNotify(null, null)).toBe(false);
  });
  it("describes the ask in words", () => {
    expect(describeRequest({ kind: "generate", artifact: "cover-9x16" }, "the latest video (v03, not final)")).toBe("Generate cover 9:16 from the latest video (v03, not final).");
    expect(describeRequest({ kind: "variants", count: 1, artifact: "post" }, "")).toBe("1 variant of post text.");
  });
  it("lists only the requests of this piece and artifact", () => {
    const mk = (id: string, artifact: string, pieces: string[]) => ({ id, pieces, asset: { kind: "generate", artifact } }) as never;
    expect(fileAsks([mk("a", "post", ["p1"]), mk("b", "post", ["p2"]), mk("c", "cover-4x5", ["p1"])], "p1", "post").map((r) => r.id)).toEqual(["a"]);
  });
});
