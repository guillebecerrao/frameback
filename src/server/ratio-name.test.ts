/**
 * BL-109: the aspect ratio in the video's name (`…_<piece>_<ratio>_vNN.mp4`). One counter per piece with or without the
 * ratio; the cover by the name's ratio; a warning when the name and the file disagree.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as S from "../core/store.js";
import type { ReviewBundle } from "../core/api.js";
import { checkAspect, finalNameOf, parseAssetName, ratioOfSize, type ProjectManifest } from "../core/project.js";
import { startServer, type RunningServer } from "./index.js";
import { resolveBaseVideo } from "./base-video.js";
import { coverArtifactForVideo } from "./cover-state.js";
import { currentVideoOf } from "./cover.js";
import { DEFAULT_LAYOUT } from "../core/project.js";

describe("parseAssetName · ratio segment", () => {
  it.each([
    ["ia_calle_reel_9x16_v04.mp4", "9x16", "ia_calle_reel"],
    ["ia_calle_feed_4x5_v01.mp4", "4x5", "ia_calle_feed"],
    ["ia_calle_yt_16x9_final.mp4", "16x9", "ia_calle_yt"],
    ["ia_calle_reel-2-square_1x1_b_v03.mp4", "1x1", "ia_calle_reel-2-square_b"],
    ["ia_calle_reel_9x16_v04.srt", "9x16", "ia_calle_reel"],
    ["ia_calle_reel_9x16_v04.timeline.json", "9x16", "ia_calle_reel"],
    ["ia_calle_reel_v03.mp4", null, "ia_calle_reel"],
  ])("accepts %s", (name, ratio, base) => {
    const p = parseAssetName(name);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.asset.ratio).toBe(ratio);
    expect(p.asset.base).toBe(base);
    expect(p.asset.stem).toBe(name.slice(0, name.indexOf(".")));
    expect(p.asset.artifact).toBe("video");
  });

  it.each([
    ["ia_calle_reel_9x16_cover-9x16_v01.jpg", "ratio_with_artifact"],
    ["ia_calle_reel_cover-4x5_4x5_a_v01.jpg", "ratio_with_artifact"],
    ["ia_calle_reel_9x16_cover-9x16_a_v01.jpg", "ratio_with_artifact"],
    ["ia_calle_reel_b_9x16_v01.mp4", "bad_part"],
    ["ia_calle_reel_9x16_9x16_v01.mp4", "bad_part"],
    ["ia_calle_reel_3x4_v01.mp4", "unknown_artifact"],
  ])("rejects %s (%s)", (name, code) => {
    expect(parseAssetName(name)).toMatchObject({ ok: false, code });
  });

  it("the final keeps the ratio", () => {
    const p = parseAssetName("ia_calle_reel_9x16_v04.mp4");
    if (!p.ok) throw new Error(p.reason);
    expect(finalNameOf(p.asset)).toBe("ia_calle_reel_9x16_final.mp4");
  });

  it("measures with 2 % tolerance", () => {
    expect(ratioOfSize(540, 960)).toBe("9x16");
    expect(ratioOfSize(720, 1280)).toBe("9x16");
    expect(ratioOfSize(1080, 1350)).toBe("4x5");
    expect(ratioOfSize(1920, 1080)).toBe("16x9");
    expect(ratioOfSize(1080, 1080)).toBe("1x1");
    expect(ratioOfSize(1000, 700)).toBeNull();
  });
});

describe("checkAspect · warnings", () => {
  it("name vs measured", () => {
    expect(checkAspect("ia_calle_reel_9x16_v04.mp4", 1080, 1920)).toEqual({ declared: "9x16", measured: "9x16", warnings: [] });
    const w = checkAspect("ia_calle_feed_4x5_v02.mp4", 1080, 1920);
    expect(w.measured).toBe("9x16");
    expect(w.warnings).toHaveLength(1);
    expect(w.warnings[0]).toMatch(/says 4x5 but the file measures 1080x1920 \(9x16\)/);
    expect(checkAspect("ia_calle_reel_v03.mp4", 1080, 1920)).toEqual({ declared: null, measured: "9x16", warnings: [] });
  });
  it("a ratio change between versions only warns", () => {
    expect(checkAspect("ia_calle_reel_4x5_v05.mp4", 1080, 1350, "ia_calle_reel_9x16_v04.mp4").warnings[0]).toMatch(/changed from 9x16/);
    expect(checkAspect("ia_calle_reel_9x16_v04.mp4", 1080, 1920, "ia_calle_reel_v03.mp4").warnings).toEqual([]);
  });
});

describe("cover by the name's ratio (BL-105 + BL-109)", () => {
  it("the measured ratio wins on a mismatch; the name only while the size is unknown; 1x1 has no cover", () => {
    expect(coverArtifactForVideo("ia_calle_reel_9x16_v02.mp4", 1080, 1920)).toBe("cover-9x16");
    expect(coverArtifactForVideo("ia_calle_reel_4x5_v02.mp4", 1080, 1920)).toBe("cover-9x16");
    expect(checkAspect("ia_calle_reel_4x5_v02.mp4", 1080, 1920).warnings).toHaveLength(1);
    expect(coverArtifactForVideo("ia_calle_feed_9x16_v02.mp4", 1080, 1350)).toBe("cover-4x5");
    expect(coverArtifactForVideo("ia_calle_yt_16x9_v02.mp4", null, null)).toBe("thumb-16x9");
    expect(coverArtifactForVideo("ia_calle_reel_1x1_v02.mp4", null, null)).toBeNull();
    expect(coverArtifactForVideo("ia_calle_reel_1x1_v02.mp4", 1080, 1080)).toBeNull();
    expect(coverArtifactForVideo("ia_calle_feed_v02.mp4", 1080, 1350)).toBe("cover-4x5");
    expect(coverArtifactForVideo("ia_calle_feed_v02.mp4", 1080, 1080)).toBeNull();
  });
});

describe("mixed series: v03 without the ratio, v04 with it", () => {
  const V3 = "ia_entrevista-calle_reel_v03.mp4";
  const V4 = "ia_entrevista-calle_reel_9x16_v04.mp4";
  let tmp: string;
  let server: RunningServer;
  beforeAll(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-ratio-")));
    server = await startServer({ port: 0, serveWeb: false });
  });
  afterAll(async () => {
    await server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const post = (p: string, json: unknown) => fetch(`${server.url}${p}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(json) });

  it("current video, previous, comment carry-over, versions and baseVideo compare by (piece, version)", async () => {
    const root = path.join(tmp, "2026-11-22_ia_entrevista-calle");
    const ent = path.join(root, "entregas", "reel");
    await fs.mkdir(ent, { recursive: true });
    await fs.writeFile(path.join(root, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project" }));
    const v3 = path.join(ent, V3), v4 = path.join(ent, V4);
    await fs.writeFile(v3, Buffer.alloc(2000, 3));
    const r3 = ((await (await post("/api/reviews", { video: v3 })).json()) as { rid: string }).rid;
    const dir3 = path.join(ent, "review", "ia_entrevista-calle_reel_v03");
    await S.createComment(dir3, { anchor: { scope: "video" }, category: "other", body: "keep the hook" } as never);
    await fs.writeFile(v4, Buffer.alloc(2000, 4));
    // no nextVideo pointer: the previous review is found by (piece, version), not by the literal stem
    const reg = (await (await post("/api/reviews", { video: v4, carry: true })).json()) as { rid: string; carried: number };
    expect(reg.carried).toBe(1);
    expect(r3).not.toBe(reg.rid);

    const b = (await (await fetch(`${server.url}/api/reviews/${reg.rid}`)).json()) as ReviewBundle;
    expect(b.previous?.name).toBe(V3);
    expect(b.versions.map((v) => v.name)).toEqual([V3, V4]);
    expect(b.aspect?.declared).toBe("9x16");

    const dp = { layout: DEFAULT_LAYOUT, template: "v1", path: root } as never;
    expect((await currentVideoOf(root, dp, "reel"))?.rel).toBe(`entregas/reel/${V4}`);
    expect(await resolveBaseVideo(root, null, "reel", `entregas/reel/${V4}`)).toBe("ia_entrevista-calle_reel_9x16_v04");

    // final with the ratio, pointer to the ratio-less v03 (or missing): still the same series
    const FINAL = "final/reel/ia_entrevista-calle_reel_9x16_final.mp4";
    const man = (from?: string) => ({ schemaVersion: 1, kind: "frameback.project", finals: from ? { reel: { video: { file: FINAL, from, at: "x" } } } : undefined }) as unknown as ProjectManifest;
    expect(await resolveBaseVideo(root, man(`entregas/reel/${V3}`), "reel", FINAL)).toBe("ia_entrevista-calle_reel_v03");
    expect(await resolveBaseVideo(root, man(), "reel", FINAL)).toBe("ia_entrevista-calle_reel_9x16_v04");
  });
});
