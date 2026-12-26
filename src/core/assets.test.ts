/** BL-057: publishing asset review contract (Review.subject/choice, image/copy targets, Comment.request; PROTOCOL §10). */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  Anchor,
  Comment,
  CommentPatch,
  CommentRequest,
  Event,
  IMAGE_ARTIFACTS,
  NewComment,
  ProposalInput,
  Review,
  ScriptTarget,
  subjectKindOf,
} from "./schema.js";
import { ARTIFACTS, parseAssetName } from "./project.js";
import { assetReviewStem, imageSize, isReviewableAsset, reviewableAssetName, sniffImage, validateAssetAnchor, validateChoice, validateCommentRequest, variantIdOf } from "./assets.js";
import { ASSET_ATTACK_FILES, ASSET_PIECE_DIR } from "./__fixtures__/assets/index.js";
import { parsePost } from "./post.js";
import { formatRequest, formatTarget } from "./export.js";
import { ASSET_ATTACK_FILES, ASSET_FILES, ASSET_REVIEWS } from "./__fixtures__/assets/index.js";

const json = (f: string) => JSON.parse(readFileSync(f, "utf8"));
const issues = (r: { success: boolean; error?: { issues: unknown[] } }) => JSON.stringify(r.error?.issues ?? []);
const review = (dir: string) => Review.parse(json(path.join(dir, "review.json")));
const comments = (dir: string) => readdirSync(path.join(dir, "comments")).map((f) => Comment.parse(json(path.join(dir, "comments", f))));
const events = (dir: string) => readFileSync(path.join(dir, "events.ndjson"), "utf8").trim().split("\n").map((l) => Event.parse(JSON.parse(l)));

const legacyReview = {
  schemaVersion: 1, id: "final_v2", video: { file: "../../final_v2.mp4", duration: 12 }, timeline: null, state: "reviewing", round: 1,
  previous: null, nextVideo: null, createdAt: "2026-11-09T03:00:00.000Z", submittedAt: null, updatedAt: "2026-11-09T03:00:00.000Z",
};
const imageSet = {
  ...legacyReview, id: "x_y_reel_cover-9x16_v02", video: { file: "../../x_y_reel_cover-9x16_a_v02.jpg" },
  subject: { kind: "image-set", artifact: "cover-9x16", variants: [{ id: "a", file: "../../x_y_reel_cover-9x16_a_v02.jpg" }, { id: "b", file: "../../x_y_reel_cover-9x16_b_v02.jpg" }] },
};
const post = { ...legacyReview, id: "x_y_reel_post_v01", video: { file: "../../x_y_reel_post_v01.md" }, subject: { kind: "post", file: "../../x_y_reel_post_v01.md" } };

describe("Review.subject and Review.choice", () => {
  it("a review without subject is a video review (every review before EP-004)", () => {
    const r = Review.parse(legacyReview);
    expect(r.subject).toBeUndefined();
    expect(subjectKindOf(r)).toBe("video");
    expect(Review.parse({ ...legacyReview, subject: { kind: "video" } }).subject).toEqual({ kind: "video" });
  });

  it("accepts image-set and post subjects", () => {
    expect(subjectKindOf(Review.parse(imageSet))).toBe("image-set");
    expect(subjectKindOf(Review.parse(post))).toBe("post");
    expect(Review.parse({ ...imageSet, choice: { variant: "b", at: "2026-11-22T10:00:00.000Z" } }).choice?.variant).toBe("b");
    expect(Review.parse({ ...imageSet, choice: null }).choice).toBeNull();
  });

  it("validates variants: letters, unique ids and files, 1..26, image artifacts only", () => {
    const vs = (variants: unknown) => Review.safeParse({ ...imageSet, subject: { ...imageSet.subject, variants } });
    expect(issues(vs([]))).toContain("too_small");
    expect(issues(vs([{ id: "A", file: imageSet.video.file }]))).toContain("one lowercase letter");
    expect(issues(vs([{ id: "ab", file: imageSet.video.file }]))).toContain("one lowercase letter");
    expect(issues(vs([{ id: "a", file: imageSet.video.file }, { id: "a", file: "../../other.jpg" }]))).toContain('duplicate variant \\"a\\"');
    expect(issues(vs([{ id: "a", file: imageSet.video.file }, { id: "b", file: imageSet.video.file }]))).toContain("repeats a file");
    expect(Review.safeParse({ ...imageSet, subject: { ...imageSet.subject, artifact: "post" } }).success).toBe(false);
    expect(Review.safeParse({ ...imageSet, subject: { kind: "gif" } }).success).toBe(false);
  });

  it("keeps video.file on the primary file so older readers still parse the manifest", () => {
    expect(issues(Review.safeParse({ ...imageSet, video: { file: "../../elsewhere.jpg" } }))).toContain("one of the variants");
    expect(issues(Review.safeParse({ ...post, video: { file: "../../other.md" } }))).toContain("the post file");
  });

  it("rejects a choice outside an image-set or of an unknown variant, and video fields on assets", () => {
    const at = "2026-11-22T10:00:00.000Z";
    expect(issues(Review.safeParse({ ...legacyReview, choice: { variant: "a", at } }))).toContain("only allowed in an image-set");
    expect(issues(Review.safeParse({ ...post, choice: { variant: "a", at } }))).toContain("only allowed in an image-set");
    expect(issues(Review.safeParse({ ...imageSet, choice: { variant: "z", at } }))).toContain('unknown variant \\"z\\"');
    expect(issues(Review.safeParse({ ...imageSet, timeline: { file: "timeline.json", origin: "sidecar" } }))).toContain("has no timeline");
    expect(issues(Review.safeParse({ ...post, script: { file: "script.json", status: "ok" } }))).toContain("has no script");
  });

  it("IMAGE_ARTIFACTS are the artifacts of project.ts minus post", () => {
    expect([...IMAGE_ARTIFACTS]).toEqual(ARTIFACTS.filter((a) => a !== "post"));
  });
});

describe("ScriptTarget kinds image and copy (same type, no second anchor)", () => {
  it("image: id is an image artifact, variant required; no quote, field, offsets or scriptVersion", () => {
    expect(ScriptTarget.safeParse({ kind: "image", id: "cover-9x16", variant: "b" }).success).toBe(true);
    expect(issues(ScriptTarget.safeParse({ kind: "image", id: "cover-9x16" }))).toContain("kind=image requires variant");
    expect(issues(ScriptTarget.safeParse({ kind: "image", id: "post", variant: "a" }))).toContain("image artifact");
    expect(issues(ScriptTarget.safeParse({ kind: "image", id: "cover-9x16", variant: "a", quote: "x" }))).toContain("quote is only allowed");
    expect(issues(ScriptTarget.safeParse({ kind: "image", id: "cover-9x16", variant: "a", offsets: { start: 0, end: 1 } }))).toContain("offsets are only allowed");
    expect(issues(ScriptTarget.safeParse({ kind: "image", id: "cover-9x16", variant: "a", field: "text" }))).toContain("field is only allowed");
    expect(issues(ScriptTarget.safeParse({ kind: "image", id: "cover-9x16", variant: "a", scriptVersion: 2 }))).toContain("scriptVersion is not allowed");
  });

  it("copy: block id, quote required, offsets optional; no variant or field", () => {
    expect(ScriptTarget.safeParse({ kind: "copy", id: "instagram", quote: "hola" }).success).toBe(true);
    expect(ScriptTarget.safeParse({ kind: "copy", id: "youtube-title", quote: "hola", offsets: { start: 0, end: 4 } }).success).toBe(true);
    expect(issues(ScriptTarget.safeParse({ kind: "copy", id: "instagram" }))).toContain("kind=copy requires quote");
    expect(issues(ScriptTarget.safeParse({ kind: "copy", id: "instagram", quote: "x", variant: "a" }))).toContain("variant is only allowed for kind=image");
    expect(issues(ScriptTarget.safeParse({ kind: "copy", id: "instagram", quote: "x", field: "text" }))).toContain("field is only allowed");
    expect(issues(ScriptTarget.safeParse({ kind: "copy", id: "insta.gram", quote: "x" }))).toContain("post block id");
    expect(issues(ScriptTarget.safeParse({ kind: "copy", id: "instagram", quote: "x", offsets: { start: 3, end: 3 } }))).toContain("offsets.end must be greater");
  });

  it("script kinds are unchanged: variant is refused on them, offsets still only on text", () => {
    expect(issues(ScriptTarget.safeParse({ kind: "section", id: "s-hook", variant: "a" }))).toContain("variant is only allowed");
    expect(issues(ScriptTarget.safeParse({ kind: "transcript", id: "s-hook", quote: "x", offsets: { start: 0, end: 1 } }))).toContain("offsets are only allowed");
    expect(ScriptTarget.safeParse({ kind: "text", id: "s-hook", field: "text", quote: "x", offsets: { start: 0, end: 1 } }).success).toBe(true);
  });

  it("proposals stay script-only", () => {
    expect(ProposalInput.safeParse({ target: { kind: "copy", id: "instagram" }, before: "a", after: "b" }).success).toBe(false);
    expect(ProposalInput.safeParse({ target: { kind: "image", id: "cover-9x16" }, before: "a", after: "b" }).success).toBe(false);
  });
});

describe("Anchor with an asset target", () => {
  const image = { kind: "image", id: "cover-9x16", variant: "b" };
  const copy = { kind: "copy", id: "instagram", quote: "hola" };

  it("an image target may carry a region without time (the only region without time)", () => {
    expect(Anchor.safeParse({ target: image, region: { shape: "rect", x: 0.1, y: 0.1, w: 0.5, h: 0.5 } }).success).toBe(true);
    expect(Anchor.safeParse({ target: image, region: { shape: "point", x: 0.5, y: 0.5 } }).success).toBe(true);
    expect(Anchor.safeParse({ target: image }).success).toBe(true);
    // still: a region without time and without an image target is refused
    expect(issues(Anchor.safeParse({ target: { kind: "section", id: "s-x" }, region: { shape: "point", x: 0.5, y: 0.5 } }))).toContain("region requires time");
  });

  it("asset targets have no place in the video: time, frame, entity, source, transcript refused", () => {
    const extras: Record<string, unknown> = {
      time: { start: 1 }, frame: 3, entity: { track: "cuts", id: "range:1", type: "range" }, source: { name: "cam", time: 1 }, transcript: "hi",
    };
    for (const target of [image, copy]) {
      for (const [k, v] of Object.entries(extras)) {
        expect(issues(Anchor.safeParse({ target, [k]: v }))).toContain(`${k} is not allowed with a ${target.kind} target`);
      }
    }
    expect(issues(Anchor.safeParse({ target: copy, region: { shape: "point", x: 0.5, y: 0.5 } }))).toContain("region is only allowed with an image target");
  });

  it("the rule time || target || scope is unchanged", () => {
    expect(issues(Anchor.safeParse({}))).toContain("anchor needs time, target or scope");
    expect(issues(Anchor.safeParse({ scope: "video", target: image }))).toContain('not allowed with scope \\"video\\"');
  });
});

describe("Comment.request", () => {
  it("variants with count 1..6 and an optional basedOn", () => {
    expect(CommentRequest.safeParse({ kind: "variants", count: 1 }).success).toBe(true);
    expect(CommentRequest.safeParse({ kind: "variants", count: 6, basedOn: "b" }).success).toBe(true);
    expect(CommentRequest.safeParse({ kind: "variants", count: 3, basedOn: null }).success).toBe(true);
    for (const count of [0, 7, 2.5, "3"]) expect(CommentRequest.safeParse({ kind: "variants", count }).success).toBe(false);
    expect(CommentRequest.safeParse({ kind: "variants", count: 2, basedOn: "B" }).success).toBe(false);
    expect(CommentRequest.safeParse({ kind: "render", count: 2 }).success).toBe(false);
  });

  it("is optional on Comment, NewComment and CommentPatch (null removes it)", () => {
    const nc = NewComment.parse({ anchor: { target: { kind: "image", id: "cover-9x16", variant: "b" } }, category: "other", body: "3 more like B", request: { kind: "variants", count: 3, basedOn: "b" } });
    expect(nc.request).toEqual({ kind: "variants", count: 3, basedOn: "b" });
    expect(NewComment.parse({ anchor: { scope: "video" }, category: "other", body: "x" }).request).toBeUndefined();
    expect(CommentPatch.parse({ request: null }).request).toBeNull();
    expect(NewComment.safeParse({ anchor: { scope: "video" }, category: "other", body: "x", request: { kind: "variants", count: 9 } }).success).toBe(false);
  });
});

describe("validators against the subject", () => {
  const set = Review.parse(imageSet);
  const pst = Review.parse(post);
  const vid = Review.parse(legacyReview);
  const blocks = (() => {
    const r = parsePost("## Instagram\nhola mundo");
    if (!r.ok) throw new Error(r.reason);
    return r.blocks;
  })();
  const A = (a: unknown) => Anchor.parse(a);

  it("validateAssetAnchor", () => {
    const img = (variant: string, id = "cover-9x16") => A({ target: { kind: "image", id, variant } });
    expect(validateAssetAnchor(set, img("a"))).toBeNull();
    expect(validateAssetAnchor(set, A({ scope: "video" }))).toBeNull();
    expect(validateAssetAnchor(set, img("z"))?.reason).toMatch(/variant "z" does not exist/);
    expect(validateAssetAnchor(set, img("a", "thumb-16x9"))?.reason).toMatch(/about cover-9x16/);
    expect(validateAssetAnchor(set, A({ time: { start: 1 } }))?.code).toBe("invalid_target");
    expect(validateAssetAnchor(set, A({ target: { kind: "section", id: "s-x" } }))?.code).toBe("invalid_target");

    const cp = (quote: string, id = "instagram") => A({ target: { kind: "copy", id, quote } });
    expect(validateAssetAnchor(pst, cp("mundo"), blocks)).toBeNull();
    expect(validateAssetAnchor(pst, A({ scope: "video" }), blocks)).toBeNull();
    expect(validateAssetAnchor(pst, cp("mundo", "tiktok"), blocks)?.reason).toMatch(/does not exist/);
    expect(validateAssetAnchor(pst, cp("mundo"), null)?.reason).toMatch(/could not be read/);
    expect(validateAssetAnchor(pst, img("a"), blocks)?.code).toBe("invalid_target");

    expect(validateAssetAnchor(vid, img("a"))?.reason).toMatch(/only allowed in a image-set review/);
    expect(validateAssetAnchor(vid, cp("x"))?.reason).toMatch(/only allowed in a post review/);
    expect(validateAssetAnchor(vid, A({ time: { start: 1 } }))).toBeNull();
  });

  it("validateCommentRequest", () => {
    expect(validateCommentRequest(set, null)).toBeNull();
    expect(validateCommentRequest(set, { kind: "variants", count: 3, basedOn: "b" })).toBeNull();
    expect(validateCommentRequest(set, { kind: "variants", count: 3, basedOn: "q" })?.code).toBe("invalid_request");
    expect(validateCommentRequest(pst, { kind: "variants", count: 3 })?.code).toBe("invalid_request");
    expect(validateCommentRequest(vid, { kind: "variants", count: 3 })?.code).toBe("invalid_request");
  });

  it("BL-101: generate / variants / redo — shapes, ids and where they fit", () => {
    const art = "cover-9x16";
    // schema: additive, BL-057 requests stay valid; ids are identifiers, never paths
    expect(CommentRequest.safeParse({ kind: "generate", artifact: art, requestId: "2026-12-17T143005_generate", baseVideo: "ia_charla_reel-1-hook_v03" }).success).toBe(true);
    expect(CommentRequest.safeParse({ kind: "redo", artifact: art, from: "version", basedOn: "ia_charla_reel-1-hook_cover-9x16_b_v03" }).success).toBe(true);
    expect(CommentRequest.safeParse({ kind: "variants", count: 2, artifact: "post" }).success).toBe(true);
    for (const bad of [{ kind: "generate" }, { kind: "generate", artifact: "cover-1x1" }, { kind: "redo", from: "never" }, { kind: "redo", from: "version", basedOn: "../x" },
      { kind: "generate", artifact: art, reviewId: "a/b" }, { kind: "generate", artifact: art, requestId: "../../x" }, { kind: "generate", artifact: art, baseVideo: ".hidden" }]) {
      expect(CommentRequest.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    // redo shapes
    expect(validateCommentRequest(vid, { kind: "redo", artifact: art, from: "scratch" })).toBeNull();
    expect(validateCommentRequest(vid, { kind: "redo", artifact: art, from: "scratch", basedOn: "b" })?.code).toBe("invalid_request");
    expect(validateCommentRequest(vid, { kind: "redo", artifact: art, from: "version" })?.code).toBe("invalid_request");
    // video review: needs an artifact; generate and variants are for assets that may not exist
    expect(validateCommentRequest(vid, { kind: "generate", artifact: "thumb-16x9" })).toBeNull();
    expect(validateCommentRequest(vid, { kind: "variants", count: 2, artifact: "post" })).toBeNull();
    expect(validateCommentRequest(vid, { kind: "redo", from: "scratch" })?.code).toBe("invalid_request");
    // image-set: its own artifact, its variants or a stem of it; generate refused
    expect(validateCommentRequest(set, { kind: "generate", artifact: art })?.code).toBe("invalid_request");
    expect(validateCommentRequest(set, { kind: "redo", from: "version", basedOn: "b" })).toBeNull();
    expect(validateCommentRequest(set, { kind: "redo", from: "version", basedOn: "q" })?.code).toBe("invalid_request");
    expect(validateCommentRequest(set, { kind: "redo", from: "version", basedOn: "x_cover-9x16_b_v02" })).toBeNull();
    expect(validateCommentRequest(set, { kind: "redo", from: "version", basedOn: "x_thumb-16x9_b_v02" })?.code).toBe("invalid_request");
    expect(validateCommentRequest(set, { kind: "variants", count: 2, artifact: "cover-4x5" })?.code).toBe("invalid_request");
    // post review: redo, or variants that name the post
    expect(validateCommentRequest(pst, { kind: "redo", from: "scratch" })).toBeNull();
    expect(validateCommentRequest(pst, { kind: "variants", count: 2, artifact: "post" })).toBeNull();
    expect(validateCommentRequest(pst, { kind: "generate", artifact: "post" })?.code).toBe("invalid_request");
    expect(formatRequest({ kind: "redo", artifact: art, from: "version", basedOn: "s_b_v03", reviewId: "r_v03" })).toBe("redo cover-9x16 on top of s_b_v03 · comments of r_v03");
    expect(formatRequest({ kind: "generate", artifact: "post" })).toBe("generate post");
    expect(formatRequest({ kind: "variants", count: 3, basedOn: "b" })).toBe("variants x3 based on b");
  });

  it("validateChoice", () => {
    expect(validateChoice(set, "b")).toBeNull();
    expect(validateChoice(set, null)).toBeNull();
    expect(validateChoice(set, "q")?.code).toBe("invalid_choice");
    expect(validateChoice(pst, "a")?.reason).toMatch(/post review has no variants/);
    expect(validateChoice(vid, "a")?.reason).toMatch(/video review has no variants/);
  });

  it("assetReviewStem / variantIdOf follow the naming convention (PROTOCOL §9.3)", () => {
    const name = (n: string) => {
      const p = parseAssetName(n);
      if (!p.ok) throw new Error(p.reason);
      return p.asset;
    };
    expect(assetReviewStem(name("ia_charla_reel-1-hook_cover-9x16_b_v02.jpg"))).toBe("ia_charla_reel-1-hook_cover-9x16_v02");
    expect(assetReviewStem(name("ia_charla_reel-1-hook_cover-9x16_v02.jpg"))).toBe("ia_charla_reel-1-hook_cover-9x16_v02");
    expect(assetReviewStem(name("ia_charla_yt_thumb-16x9_c_v100.webp"))).toBe("ia_charla_yt_thumb-16x9_v100");
    expect(assetReviewStem(name("ia_charla_reel-1-hook_post_v01.md"))).toBe("ia_charla_reel-1-hook_post_v01");
    expect(assetReviewStem(name("ia_charla_reel-1-hook_v02.mp4"))).toBeNull();
    expect(assetReviewStem(name("ia_charla_reel-1-hook_cover-9x16_final.jpg"))).toBeNull();
    expect(variantIdOf(name("ia_charla_reel-1-hook_cover-9x16_b_v02.jpg"))).toBe("b");
    expect(variantIdOf(name("ia_charla_reel-1-hook_cover-4x5_v01.jpg"))).toBe("a");
    expect(variantIdOf(name("ia_charla_reel-1-hook_post_v01.md"))).toBeNull();
  });

  it("formatTarget renders asset targets for watch --text / list / show", () => {
    expect(formatTarget(ScriptTarget.parse({ kind: "image", id: "cover-9x16", variant: "b" }))).toBe("cover-9x16/b");
    expect(formatTarget(ScriptTarget.parse({ kind: "copy", id: "instagram", quote: "hola  mundo" }))).toBe('copy instagram "hola mundo"');
  });
});

describe("fixtures (P2–P7)", () => {
  it("every review, comment and event of the asset fixtures is valid", () => {
    for (const dir of Object.values(ASSET_REVIEWS)) {
      const r = review(dir);
      expect(r.id).toBe(path.basename(dir));
      expect(comments(dir).length).toBeGreaterThan(0);
      expect(events(dir).length).toBeGreaterThan(0);
    }
  });

  it("cover v01 → v02 chain, choice and request", () => {
    const v1 = review(ASSET_REVIEWS.coverV01);
    const v2 = review(ASSET_REVIEWS.coverV02);
    expect(v2.previous).toBe(v1.id);
    expect(v1.choice?.variant).toBe("b");
    expect(v2.choice).toBeNull();
    expect(v2.subject?.kind === "image-set" && v2.subject.variants.map((v) => [v.id, v.fingerprint == null])).toEqual([["a", false], ["b", false], ["c", false], ["d", true]]);
    expect(comments(ASSET_REVIEWS.coverV01).find((c) => c.request)?.request).toEqual({ kind: "variants", count: 3, basedOn: "b" });
    expect(events(ASSET_REVIEWS.coverV01).filter((e) => e.type === "choice.set").map((e) => e.data)).toEqual([{ variant: "b", previous: null }]);
    for (const dir of [ASSET_REVIEWS.coverV01, ASSET_REVIEWS.coverV02]) {
      const r = review(dir);
      for (const c of comments(dir)) {
        expect(validateAssetAnchor(r, c.anchor)).toBeNull();
        expect(validateCommentRequest(r, c.request)).toBeNull();
      }
    }
  });

  it("post review: every copy target fits the post text on disk", () => {
    const r = review(ASSET_REVIEWS.postV01);
    const parsed = parsePost(readFileSync(ASSET_FILES.post));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    for (const c of comments(ASSET_REVIEWS.postV01)) expect(validateAssetAnchor(r, c.anchor, parsed.blocks)).toBeNull();
  });

  it("the review dir is named after the stem without variant", () => {
    for (const dir of Object.values(ASSET_REVIEWS)) {
      const r = review(dir);
      const primary = path.basename(r.video.file);
      const p = parseAssetName(primary);
      expect(p.ok && assetReviewStem(p.asset)).toBe(r.id);
    }
  });

  it("the hostile manifest is schema-valid (confinement is the server's job, P2/P7)", () => {
    expect(Review.safeParse(json(ASSET_ATTACK_FILES.reviewVariantEscape)).success).toBe(true);
  });
});

describe("BL-058 · file helpers: which files are reviewable assets, magic bytes, sizes", () => {
  it("reviewableAssetName: versioned cover/thumb jpg|jpeg|png|webp and post .md only", () => {
    for (const ok of ["a_b_reel_cover-9x16_b_v02.jpg", "a_b_reel_thumb-16x9_v01.jpeg", "a_b_yt_thumb-16x9_c_v03.webp", "a_b_reel_cover-4x5_v01.png", "a_b_reel_post_v02.md"]) {
      expect(reviewableAssetName(ok), ok).not.toBeNull();
    }
    for (const bad of ["a_b_reel_cover-9x16_e_v02.svg", "a_b_reel_cover-9x16_final.jpg", "a_b_reel_v02.mp4", "a_b_reel_post_v02.txt", "a_b_reel_cover-9x16_v02.gif", "cover.jpg", "a_b_reel_v02.srt"]) {
      expect(reviewableAssetName(bad), bad).toBeNull();
    }
  });

  it("isReviewableAsset: current or previous showcase files only", () => {
    expect(isReviewableAsset("entregas/reel-1-hook/ia_charla_reel-1-hook_cover-9x16_b_v02.jpg")).toBe(true);
    expect(isReviewableAsset("entregas/reel-1-hook/anteriores/ia_charla_reel-1-hook_post_v01.md")).toBe(true);
    expect(isReviewableAsset("final/reel-1-hook/ia_charla_reel-1-hook_cover-9x16_final.jpg")).toBe(false);
    expect(isReviewableAsset("raw/ia_charla_reel-1-hook_cover-9x16_b_v02.jpg")).toBe(false);
    expect(isReviewableAsset("entregas/reel-1-hook/review/ia_charla_reel-1-hook_cover-9x16_b_v02.jpg")).toBe(false);
    expect(isReviewableAsset("entregas/reel-2-otro/ia_charla_reel-1-hook_cover-9x16_b_v02.jpg")).toBe(false);
  });

  it("sniffImage / imageSize: real fixtures, svg in disguise, truncated headers", () => {
    const jpg = readFileSync(path.join(ASSET_PIECE_DIR, "ia_charla_reel-1-hook_cover-9x16_a_v02.jpg"));
    const png = readFileSync(path.join(ASSET_PIECE_DIR, "ia_charla_reel-1-hook_cover-9x16_c_v02.png"));
    expect([sniffImage(jpg), imageSize(jpg)]).toEqual(["jpeg", { width: 90, height: 160 }]);
    expect([sniffImage(png), imageSize(png)]).toEqual(["png", { width: 90, height: 160 }]);
    expect(sniffImage(readFileSync(ASSET_ATTACK_FILES.svgAsJpg))).toBeNull();
    expect(sniffImage(readFileSync(ASSET_ATTACK_FILES.svg))).toBeNull();
    expect(sniffImage(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(imageSize(jpg.subarray(0, 20))).toBeNull();
    const webp = Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPVP8X", "latin1"), Buffer.alloc(8), Buffer.from([89, 0, 0, 159, 0, 0])]);
    expect([sniffImage(webp), imageSize(webp)]).toEqual(["webp", { width: 90, height: 160 }]);
  });
});
