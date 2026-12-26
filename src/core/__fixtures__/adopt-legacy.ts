/**
 * Synthetic legacy project layouts for the adopt planner (EP-006 N10). Shape only: tiny placeholder bytes, fixed mtimes
 * (so `planHash` is reproducible), nothing copied from a real project. Built into a temp dir by the caller.
 */
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

const EPOCH = new Date("2026-11-01T12:00:00Z");

/** write a file (creating parents) with a fixed mtime */
export function put(root: string, rel: string, body: string | object = "x"): string {
  const abs = path.join(root, ...rel.split("/"));
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  utimesSync(abs, EPOCH, EPOCH);
  return abs;
}

export function review(root: string, dir: string, stem: string, extra: Record<string, unknown> = {}, comments = 0): void {
  put(root, `${dir}/review/${stem}/review.json`, {
    schemaVersion: 1,
    id: `rv-${stem}`,
    video: { file: `../../${stem}.mp4` },
    timeline: { file: "timeline.json", origin: "edl", sourceFile: "../../edl.json" },
    state: "open",
    round: 1,
    createdAt: "2026-11-01T12:00:00.000Z",
    updatedAt: "2026-11-01T12:00:00.000Z",
    ...extra,
  });
  put(root, `${dir}/review/${stem}/timeline.json`, { tracks: [] });
  for (let i = 1; i <= comments; i++) put(root, `${dir}/review/${stem}/comments/c${i}.json`, { id: `c${i}`, body: "comment" });
}

/**
 * Layout A (flat edit/): RAW/, edit/reel_v1..v3 with srt/timeline sidecars, review/<stem>/ for each, _reemplazados/,
 * a thumbnail/ subfolder with versioned covers and loose workshop files.
 */
export function buildFlatReel(parent: string, folder = "2026-11-10_ia_reel-demo"): string {
  const root = path.join(parent, folder);
  put(root, "brief.md", "# brief");
  put(root, "RAW/cam-a-001.mp4");
  put(root, "RAW/cam-b-001.mp4");
  put(root, "RAW/audio/voz-001.wav");
  put(root, "RAW/.DS_Store");
  for (const v of [1, 2, 3]) put(root, `edit/reel_v${v}.mp4`, `video ${v}`);
  put(root, "edit/reel_v2.srt", "1");
  put(root, "edit/reel_v3.srt", "1");
  put(root, "edit/reel_v3.timeline.json", { tracks: [] });
  review(root, "edit", "reel_v1", { nextVideo: "../../reel_v2.mp4" }, 1);
  review(root, "edit", "reel_v2", { previous: "rv-reel_v1", nextVideo: "../../reel_v3.mp4" }, 2);
  review(root, "edit", "reel_v3", { previous: "rv-reel_v2" }, 0);
  put(root, "edit/_reemplazados/reel_v0.mp4");
  put(root, "edit/thumbnail/cover_A_v1.png");
  put(root, "edit/thumbnail/cover_A_v1.json", {});
  put(root, "edit/edl.json", {});
  put(root, "edit/cut_energy.py", "print()");
  put(root, "edit/notes.txt", "n");
  put(root, "edit/voice.wav");
  put(root, "edit/.DS_Store");
  return root;
}

/** Layout B (`edit/` with a preview + EDL/timeline sidecars, a final candidate and a loose cover). */
export function buildPreviewMadre(parent: string, folder = "2026-11-12_marca-personal_charla"): string {
  const root = path.join(parent, folder);
  put(root, "brief.md");
  put(root, "RAW/cam-a-001.mp4");
  put(root, "edit/preview_madre_v2.mp4");
  put(root, "edit/preview_madre_v3.mp4");
  put(root, "edit/preview_madre_v3.srt");
  put(root, "edit/preview_madre_v3.timeline.json", { tracks: [] });
  put(root, "edit/edl.json", {});
  put(root, "edit/edl/part1.json", {});
  put(root, "edit/transcript.json", {});
  put(root, "edit/final_charla_v4.mp4");
  put(root, "edit/cover_charla_v2.png");
  put(root, "edit/cover_charla_v2.json", {});
  put(root, "edit/check_frames.sh", "#!/bin/sh");
  review(root, "edit", "preview_madre_v3", {}, 3);
  return root;
}

export { symlinkSync };

// ------------------------------------------------------------------------------------------------------------------
// BL-053: in-progress layouts with REAL reviews (created through the store, ids = stems, comments, events, chain
// fields), shaped like the two projects the owner will migrate. Synthetic: names and bytes are made up.

import * as S from "../store.js";
import { writeCursorFile } from "../presence.js";

async function chain(root: string, dir: string, stems: string[], comments: number[], timelineSource?: string): Promise<void> {
  let prev: string | null = null;
  for (const [i, stem] of stems.entries()) {
    const video = path.join(root, ...dir.split("/"), `${stem}.mp4`);
    const { dir: rd } = await S.openReview(video, {
      previous: prev,
      timeline: timelineSource ? { timeline: { schemaVersion: 1, duration: 10, fps: 30, tracks: [] } as never, origin: "edl", sourceFile: path.join(root, ...timelineSource.split("/")) } : null,
    });
    for (let c = 0; c < comments[i]; c++) await S.createComment(rd, { anchor: { time: { start: c + 0.5 } }, category: "cut", body: `${stem} comment ${c + 1}` });
    if (i < stems.length - 1) {
      await S.submitReview(rd);
      await S.setReviewState(rd, "delivered", { nextVideo: path.join(root, ...dir.split("/"), `${stems[i + 1]}.mp4`) });
    }
    prev = stem;
  }
}

/**
 * Shape of the project "in review with RAW/" (interview-like): uppercase RAW/ with camera subfolders, a flat edit/ with
 * reel_v1..v4 and their reviews (timeline frozen from edit/edl.json), covers, _reemplazados/, a thumbnail/ subfolder,
 * a final-looking render and workshop files.
 */
export async function buildInterviewLike(parent: string, folder = "2026-11-05_oficina_entrevista-larga"): Promise<string> {
  const root = path.join(parent, folder);
  put(root, "brief.md", "# brief");
  put(root, "guion.md", "# guion");
  put(root, "RAW/A-cam/A001.mov", "a1");
  put(root, "RAW/A-cam/A002.mov", "a2");
  put(root, "RAW/B-cam/B001.mov", "b1");
  put(root, "RAW/audio/zoom-001.wav", "w");
  put(root, "RAW/.DS_Store", "ds");
  put(root, "edit/edl.json", { ranges: [] });
  for (const v of [1, 2, 3, 4]) put(root, `edit/reel_v${v}.mp4`, `reel video ${v}`.repeat(v));
  put(root, "edit/reel_v3.srt", "1\n00:00:00,000 --> 00:00:01,000\nhola\n");
  put(root, "edit/reel_v4.srt", "1\n00:00:00,000 --> 00:00:01,000\nhola!\n");
  put(root, "edit/reel_v4.timeline.json", { tracks: [] });
  put(root, "edit/cover_reel_v1.png", "png1");
  put(root, "edit/cover_reel_v2.png", "png2");
  put(root, "edit/final_reel_v4.mp4", "final");
  put(root, "edit/_reemplazados/reel_v0.mp4", "old");
  put(root, "edit/thumbnail/cover_A_v1.png", "t");
  put(root, "edit/cut.py", "print()");
  put(root, "edit/.DS_Store", "ds");
  await chain(root, "edit", ["reel_v1", "reel_v2", "reel_v3", "reel_v4"], [2, 3, 1, 2], "edit/edl.json");
  return root;
}

/**
 * Shape of the project "edit/ with review/, no brief" (HelloWorld-like, BL-085): lowercase raw/, edit/ with
 * yt_hello-world_v1..v3 and their reviews (one with a stopped agent cursor), a subfolder of animations and workshop files.
 */
export async function buildHelloWorldLike(parent: string, folder = "HelloWorld-Frameback"): Promise<string> {
  const root = path.join(parent, folder);
  put(root, "raw/clip-001.mov", "c1");
  put(root, "raw/clip-002.mov", "c2");
  put(root, "edit/yt_hello-world_v1.mp4", "hw1");
  put(root, "edit/yt_hello-world_v2.mp4", "hw2 longer");
  put(root, "edit/yt_hello-world_v3.mp4", "hw3 even longer");
  put(root, "edit/yt_hello-world_v3.srt", "1\n");
  put(root, "edit/yt_hello-world_v2.timeline.json", { tracks: [] });
  put(root, "edit/animations/lower-third_v2.mp4", "anim");
  put(root, "edit/transcripts/raw.json", {});
  put(root, "edit/master.srt", "1\n");
  await chain(root, "edit", ["yt_hello-world_v1", "yt_hello-world_v2", "yt_hello-world_v3"], [1, 2, 1]);
  const rd3 = path.join(root, "edit", "review", "yt_hello-world_v3");
  await writeCursorFile(rd3, "watch", { seq: 3, kind: "watch", heartbeatAt: "2026-11-01T12:00:00.000Z", ttlMs: 20_000, startedAt: "2026-11-01T11:00:00.000Z", stoppedAt: "2026-11-01T12:00:01.000Z" });
  return root;
}
