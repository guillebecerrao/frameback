import { describe, expect, it } from "vitest";
import type { ReviewableVideo } from "@core/api";
import { Anchor, NewComment } from "@core/schema";
import { targetChipText } from "./anchor";
import type { Comment } from "@core/schema";
import {
  artifactOfName, canCommentOn, clampCount, commentsOn, formatChoices, imageAnchor, isLatestVersion, latestVersion, presetBody, publishGroups,
  requestText, rowHeight, variantOf, variantRatio, variantsRequest, versionLabel,
} from "./coverReview";

describe("same-height row", () => {
  it("fits every variant side by side at one height", () => {
    const ratios = [9 / 16, 9 / 16, 9 / 16, 9 / 16];
    const h = rowHeight(ratios, 1000, 900, 12);
    const widths = ratios.map((r) => r * h);
    expect(widths.reduce((s, w) => s + w, 0) + 12 * 3).toBeLessThanOrEqual(1000);
    expect(h).toBeLessThanOrEqual(900);
  });
  it("is capped by the available height and floored at minH (then the row scrolls)", () => {
    expect(rowHeight([9 / 16], 2000, 500)).toBe(500);
    expect(rowHeight(Array(6).fill(16 / 9), 300, 900, 12, 160)).toBe(160);
    expect(rowHeight([], 800, 600, 12, 160)).toBe(160);
  });
  it("variantRatio: pixels when known, the artifact ratio for a missing file", () => {
    expect(variantRatio({ width: 1080, height: 1920 }, "cover-9x16")).toBeCloseTo(0.5625);
    expect(variantRatio({ width: null, height: null, missing: true }, "thumb-16x9")).toBeCloseTo(16 / 9);
    expect(variantRatio({ width: 100, height: 100, missing: true }, "cover-4x5")).toBeCloseTo(0.8);
  });
});

describe("anchors and requests (PROTOCOL §10.3 / §10.5)", () => {
  it("a region on variant b: image target + region, no time; valid for the schema", () => {
    const a = imageAnchor("cover-9x16", "b", { shape: "rect", x: 0.1, y: 0.6, w: 0.5, h: 0.2 });
    expect(a).toEqual({ target: { kind: "image", id: "cover-9x16", variant: "b", label: "Cover 9:16 · B" }, region: { shape: "rect", x: 0.1, y: 0.6, w: 0.5, h: 0.2 } });
    expect(a.time).toBeUndefined();
    expect(Anchor.safeParse(a).success).toBe(true);
  });
  it("chip text names the variant once (label already says B, or only the artifact id)", () => {
    expect(targetChipText(imageAnchor("cover-9x16", "b").target!)).toBe("Cover 9:16 · B");
    expect(targetChipText({ kind: "image", id: "cover-9x16", variant: "b" })).toBe("cover-9x16 · B");
  });
  it("a tap = point region; no region = the whole variant; no variant = general comment", () => {
    expect(Anchor.safeParse(imageAnchor("thumb-16x9", "a", { shape: "point", x: 0.5, y: 0.5 })).success).toBe(true);
    expect(imageAnchor("cover-4x5", "c")).toEqual({ target: { kind: "image", id: "cover-4x5", variant: "c", label: "Cover 4:5 · C" } });
    expect(imageAnchor("cover-4x5", null)).toEqual({ scope: "video" });
  });
  it("variants request: count clamped 1–6, optional basedOn; passes NewComment", () => {
    expect(variantsRequest(3, "b")).toEqual({ kind: "variants", count: 3, basedOn: "b" });
    expect(variantsRequest(9)).toEqual({ kind: "variants", count: 6 });
    expect(variantsRequest(0)).toEqual({ kind: "variants", count: 1 });
    expect(clampCount(Number.NaN)).toBe(3);
    const body = { anchor: imageAnchor("cover-9x16", "b"), category: "other", priority: "should", body: "more", request: variantsRequest(3, "b") };
    expect(NewComment.safeParse(body).success).toBe(true);
  });
  it("request text and preset body", () => {
    expect(requestText({ kind: "variants", count: 3, basedOn: "b" })).toBe("3 more variants · based on B");
    expect(requestText({ kind: "variants", count: 1 })).toBe("1 more variant");
    expect(requestText(null)).toBeNull();
    expect(presetBody(3, "b")).toBe("3 more variants based on B: ");
    expect(presetBody(1, null)).toBe("1 more variant: ");
  });
  it("variantOf / commentsOn skip general, other targets and deleted comments", () => {
    const mk = (id: string, anchor: Comment["anchor"], status = "open") => ({ id, anchor, human: { status } }) as unknown as Comment;
    const list = [
      mk("c-1", imageAnchor("cover-9x16", "b")),
      mk("c-2", { scope: "video" }),
      mk("c-3", imageAnchor("cover-9x16", "b"), "deleted"),
      mk("c-4", imageAnchor("cover-9x16", "a")),
    ];
    expect(variantOf(list[0])).toBe("b");
    expect(variantOf(list[1])).toBeNull();
    expect(commentsOn(list, "b").map((c) => c.id)).toEqual(["c-1"]);
  });
});

describe("versions", () => {
  const v = (name: string, rid: string | null, isCurrent: boolean) => ({ name, rid, isCurrent });
  it("the newest version is commentable; earlier ones are read only", () => {
    expect(isLatestVersion([v("x_v01", "r1", false), v("x_v02", "r2", true)])).toBe(true);
    expect(isLatestVersion([v("x_v01", "r1", true), v("x_v02", "r2", false)])).toBe(false);
    expect(isLatestVersion([])).toBe(true);
    // archived in anteriores/: the folder lists only itself, but a next version was delivered
    expect(isLatestVersion([v("x_v01", "r1", true)], true)).toBe(false);
    expect(canCommentOn("reviewing", true)).toBe(true);
    expect(canCommentOn("reviewing", false)).toBe(false);
    expect(canCommentOn("submitted", true)).toBe(false);
  });
  it("latestVersion: the newest other version that can be opened", () => {
    expect(latestVersion([v("x_v01", "r1", true), v("x_v02", "r2", false)])).toEqual({ name: "x_v02", rid: "r2" });
    expect(latestVersion([v("x_v01", "r1", true), v("x_v02", null, false)])).toBeNull();
    expect(latestVersion([v("x_v01", "r1", false), v("x_v02", "r2", true)])).toBeNull();
  });
  it("labels", () => {
    expect(versionLabel("ia_charla_reel-1-hook_cover-9x16_b_v02.jpg")).toBe("v02");
    expect(versionLabel("ia_charla_reel-1-hook_cover-9x16_v12")).toBe("v12");
    expect(versionLabel("loose.jpg")).toBe("loose.jpg");
    expect(artifactOfName("ia_charla_reel-1-hook_cover-9x16_b_v02.jpg")).toBe("cover-9x16");
    expect(artifactOfName("ia_charla_reel-1-hook_thumb-16x9_v01.png")).toBe("thumb-16x9");
    expect(artifactOfName("ia_charla_reel-1-hook_v02.mp4")).toBeNull();
  });
});

describe("Publish rows", () => {
  const row = (name: string, piece: string | null, subject?: "image-set" | "post", version: number | null = null): ReviewableVideo => ({
    file: `entregas/${piece}/${name}`, name, dir: `entregas/${piece}`, size: 1, mtime: null, version, piece, rid: null, review: null,
    missing: false, openable: true, activityAt: null, ...(subject ? { subject } : {}),
  });
  const rows = [
    row("ia_x_yt_v01.mp4", "yt"),
    row("ia_x_reel_post_v01.md", "reel", "post", 1),
    row("ia_x_reel_cover-9x16_a_v01.jpg", "reel", "image-set", 1),
    row("ia_x_reel_cover-9x16_a_v02.jpg", "reel", "image-set", 2),
    row("ia_x_yt_thumb-16x9_v03.jpg", "yt", "image-set", 3),
    row("ia_x_reel_cover-4x5_v01.jpg", "reel", "image-set", 1),
  ];
  it("groups asset reviews by piece (project order), artifacts in order, newest first; videos left out", () => {
    const g = publishGroups(rows, ["yt", "reel"]);
    expect(g.map((x) => x.piece)).toEqual(["yt", "reel"]);
    expect(g[0].rows.map((r) => r.label)).toEqual(["Thumbnail 16:9"]);
    expect(g[1].rows.map((r) => `${r.artifact}@${r.version}`)).toEqual(["cover-9x16@2", "cover-9x16@1", "cover-4x5@1", "post@1"]);
  });
  it("formatChoices: the newest image-set per artifact of the piece", () => {
    const f = formatChoices(rows, "reel");
    expect(f["cover-9x16"]?.version).toBe(2);
    expect(f["cover-4x5"]?.name).toBe("ia_x_reel_cover-4x5_v01.jpg");
    expect(f["thumb-16x9"]).toBeUndefined();
  });
});
