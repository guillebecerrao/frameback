import { describe, expect, it } from "vitest";
import type { PackageElement, PiecePackage } from "@core/api";
import { asFileEntry, canApprove, chipTarget, downloadable, finalCount, packageUrl, packageZipUrl, statusGlyph, statusLong, statusText } from "./publishPackage";

const file = (p: string, media: "video" | "image" | "text" | "subtitle" = "video") => ({ path: p, name: p.slice(p.lastIndexOf("/") + 1), size: 10, mtime: null, media });
const E = (o: Partial<PackageElement> & Pick<PackageElement, "key" | "status">): PackageElement => ({ file: null, version: null, ...o });

const pkg: PiecePackage = {
  piece: "reel-1-hook",
  elements: [
    E({ key: "video", status: "final", file: file("final/reel-1-hook/x_reel-1-hook_final.mp4"), version: 2, review: { file: "entregas/reel-1-hook/x_reel-1-hook_v02.mp4", rid: "r1", state: "reviewing" } }),
    E({ key: "subtitles", status: "final", file: file("final/reel-1-hook/x_reel-1-hook_final.srt", "subtitle") }),
    E({ key: "thumb-16x9", status: "missing" }),
    E({ key: "cover-9x16", status: "chosen", chosen: "b", version: 2, file: file("entregas/reel-1-hook/x_cover-9x16_b_v02.jpg", "image"), approve: "entregas/reel-1-hook/x_cover-9x16_b_v02.jpg", review: { file: "entregas/reel-1-hook/x_cover-9x16_a_v02.jpg", rid: null, state: null } }),
    E({ key: "cover-4x5", status: "final", file: file("final/reel-1-hook/x_cover-4x5_final.jpg", "image") }),
    E({ key: "post", status: "in-review", version: 3, file: file("entregas/reel-1-hook/x_post_v03.md", "text"), approve: "entregas/reel-1-hook/x_post_v03.md", review: { file: "entregas/reel-1-hook/x_post_v03.md", rid: "p3", state: "reviewing" } }),
  ],
  zip: { name: "x_reel-1-hook_package.zip", entries: [], disabled: null },
};
const el = (k: string) => pkg.elements.find((e) => e.key === k)!;

describe("publishPackage helpers", () => {
  it("urls encode the project and piece", () => {
    expect(packageUrl("a b/2026", "reel")).toBe("/api/project/package?path=a+b%2F2026&piece=reel");
    expect(packageUrl("p")).toBe("/api/project/package?path=p");
    expect(packageZipUrl("p&x", "reel-1-hook")).toBe("/media/project/package?path=p%26x&piece=reel-1-hook");
  });
  it("glyphs and texts: ✓ final · ◐ in process · — missing", () => {
    expect(["final", "chosen", "in-review", "missing"].map((s) => statusGlyph(s as PackageElement["status"]))).toEqual(["✓", "◐", "◐", "—"]);
    expect(statusText(el("video"))).toBe("final");
    expect(statusText(el("cover-9x16"))).toBe("★ b · v02");
    expect(statusText(el("post"))).toBe("v03");
    expect(statusText(el("thumb-16x9"))).toBe("not produced");
    expect(statusLong(el("cover-9x16"))).toBe("Cover 9:16: variant b (v02) chosen but not approved as final");
    expect(finalCount(pkg).text).toBe("3 of 6 final");
  });
  it("chips lead to the review of the current version, subtitles to the video's, missing ones to the deliveries folder", () => {
    expect(chipTarget(pkg, el("video"))).toEqual({ kind: "review", file: "entregas/reel-1-hook/x_reel-1-hook_v02.mp4", rid: "r1" });
    expect(chipTarget(pkg, el("subtitles"))).toEqual({ kind: "review", file: "entregas/reel-1-hook/x_reel-1-hook_v02.mp4", rid: "r1" });
    expect(chipTarget(pkg, el("cover-9x16"))).toEqual({ kind: "review", file: "entregas/reel-1-hook/x_cover-9x16_a_v02.jpg", rid: null });
    expect(chipTarget(pkg, el("cover-4x5"))).toEqual({ kind: "files", dir: "final/reel-1-hook" });
    expect(chipTarget(pkg, el("thumb-16x9"), { deliveries: "deliveries", final: "final" })).toEqual({ kind: "files", dir: "deliveries/reel-1-hook" });
  });
  it("files for Save to phone; approve only on template projects and not on finals", () => {
    expect(asFileEntry(el("thumb-16x9"))).toBeNull();
    expect(asFileEntry(el("cover-4x5"))).toMatchObject({ name: "x_cover-4x5_final.jpg", type: "file", media: "image", class: "final" });
    expect(downloadable(pkg).map((e) => e.key)).toEqual(["video", "subtitles", "cover-9x16", "cover-4x5", "post"]);
    expect(canApprove(el("cover-9x16"), "v1")).toBe(true);
    expect(canApprove(el("cover-9x16"), "none")).toBe(false);
    expect(canApprove(el("video"), "v1")).toBe(false);
  });
});
