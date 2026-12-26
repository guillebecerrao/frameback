/** Create (or reopen) the review for a video: probe, resolve + freeze the timeline, auto-carry comments. */
import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import {
  carryComments,
  findBinary,
  adoptVideo,
  checkVideo,
  openReview,
  probeVideo,
  resolveTimeline,
  reviewDirForVideo,
  readReview,
  readTimeline,
  resolveScript,
  fingerprintVideo,
  findPreviousReviewByName,
  findPreviousReviewBySeries,
  completeTracks,
  reviewExists,
  sidecarsStatus,
  type Review,
  type Timeline,
} from "../core/index.js";

export const VIDEO_EXTENSIONS = [".mp4", ".mov", ".m4v", ".webm", ".mkv"] as const;

export interface PrepareOptions {
  timelinePath?: string;
  edlPath?: string;
  /** explicit script sidecar (`--script`): also re-freezes the script of an existing review */
  scriptPath?: string;
  /** `--no-script`: do not look for or freeze a script */
  noScript?: boolean;
  /** carry comments over from the previous version when this review is new (default true) */
  carry?: boolean;
  /** accept a video that changed since it was opened for review (`frameback open --force`) */
  force?: boolean;
  /** review dir to carry from (e.g. the review whose `nextVideo` is this video); default: auto-detected */
  carryFrom?: string;
  /**
   * BL-169: the "video" is a round folder. Its facts and a timeline come from the manifest; the sidecars beside it are
   * the ones a video of the same name would have, and they win
   */
  round?: { duration: number; fps: number; width: number; height: number; manifest: string; timeline: Timeline };
}

export interface PreparedReview {
  dir: string;
  review: Review;
  created: boolean;
  /** number of comments carried over from the previous version */
  carried: number;
  /** timeline warnings plus anything else worth telling the user */
  warnings: string[];
}

export class InvalidVideoError extends Error {}

/** The file under an open review was replaced: its comments point at a cut that no longer exists. */
export class VideoChangedError extends Error {}

/** `final` -> `final_v2`, `final_v3` -> `final_v4` */
export function nextVersionName(file: string): string {
  const ext = path.extname(file);
  const stem = path.basename(file, ext);
  const v = splitVersion(stem);
  return v ? `${v.base}_v${v.n + 1}${ext}` : `${stem}_v2${ext}`;
}

/** `final_v3` -> { base: "final", n: 3 } */
export function splitVersion(stem: string): { base: string; n: number } | null {
  const m = /^(.+)_v(\d+)$/.exec(stem);
  return m ? { base: m[1], n: parseInt(m[2], 10) } : null;
}

/** Absolute, symlink-resolved path (falls back to the plain absolute path when it cannot be resolved). */
export function realPathSync(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

export async function assertVideoFile(videoPath: string): Promise<string> {
  const abs = path.resolve(videoPath);
  const st = await fs.stat(abs).catch(() => null);
  if (!st?.isFile()) throw new InvalidVideoError(`video not found: ${abs}`);
  if (!VIDEO_EXTENSIONS.includes(path.extname(abs).toLowerCase() as (typeof VIDEO_EXTENSIONS)[number])) {
    throw new InvalidVideoError(`unsupported video type '${path.extname(abs)}' (expected ${VIDEO_EXTENSIONS.join(", ")})`);
  }
  return abs;
}

/**
 * Where do this video's comments come from? 1) a sibling review whose `nextVideo` points at this video
 * (the explicit link the agent wrote on delivery), 2) the highest lower version of the same base
 * (`promo_v2` <- `promo_v1` <- `promo`).
 */
async function findPreviousReviewDir(dir: string, video: string): Promise<string | null> {
  const reviewsRoot = path.dirname(dir);
  const names = await fs.readdir(reviewsRoot).catch(() => [] as string[]);
  const me = path.basename(dir);
  const target = realPathSync(video);
  for (const name of names.sort()) {
    const other = path.join(reviewsRoot, name);
    if (name === me || !(await reviewExists(other))) continue;
    try {
      const r = await readReview(other);
      if (r.nextVideo && realPathSync(path.resolve(other, r.nextVideo)) === target) return other;
    } catch {
      /* unreadable review: ignore */
    }
  }
  // BL-169: a round follows videos and rounds alike, and a video follows the round that came before it
  const bySeries = await findPreviousReviewBySeries(video);
  if (bySeries && (video.endsWith(".round") || (await readReview(bySeries).then((r) => r.video.file.endsWith(".round"), () => false)))) return bySeries;
  if (video.endsWith(".round")) return null;
  const version = splitVersion(me);
  if (!version) return findPreviousReviewByName(video);
  for (let n = version.n - 1; n >= 0; n--) {
    const candidate = path.join(reviewsRoot, n === 0 ? version.base : `${version.base}_v${n}`);
    if (await reviewExists(candidate)) return candidate;
  }
  // BL-074: the previous version may have been archived (entregas/<piece>/anteriores/) with its review dir
  return findPreviousReviewByName(video);
}

export async function prepareReview(videoPath: string, opts: PrepareOptions = {}): Promise<PreparedReview> {
  const round = opts.round;
  const video = round ? path.resolve(videoPath) : await assertVideoFile(videoPath);
  const probed = round ? { duration: round.duration, fps: round.fps, width: round.width, height: round.height } : await probeVideo(video);
  const videoInfo = probed ?? undefined;
  const extra: string[] = [];
  if (!probed && (await findBinary("ffprobe"))) {
    extra.push(`ffprobe found no video stream in ${path.basename(video)}; is it really a video?`);
  }
  const existing = await reviewExists(reviewDirForVideo(video));
  const explicitTimeline = Boolean(opts.timelinePath || opts.edlPath);
  // an explicit --edl/--timeline always wins (and re-freezes the timeline of an existing review);
  // otherwise the timeline is auto-detected when the review is created only
  // BL-169: a round review that still shows the manifest's timeline takes the sidecars that have arrived since
  const before = existing && round ? await readReview(reviewDirForVideo(video)).catch(() => null) : null;
  const fromManifestOnly = before?.timeline?.origin === "round";
  let timeline =
    existing && !explicitTimeline && !fromManifestOnly
      ? null
      : await resolveTimeline(video, { timelinePath: opts.timelinePath, edlPath: opts.edlPath, videoDuration: videoInfo?.duration });
  if (round && (!existing || fromManifestOnly)) {
    timeline = timeline
      ? { ...timeline, timeline: completeTracks(timeline.timeline, round.timeline) }
      : { timeline: round.timeline, origin: "round", sourceFile: round.manifest };
  }

  // script: explicit --script always (re-)freezes; otherwise only when the review is created
  const explicitScript = Boolean(opts.scriptPath) && !opts.noScript;
  let script: Awaited<ReturnType<typeof resolveScript>> = { frozen: null, warnings: [] };
  const lateScript = fromManifestOnly && !before?.script;
  if (!opts.noScript && (!existing || explicitScript || lateScript)) {
    const timelineForScript = timeline?.timeline ?? (existing ? await readTimeline(reviewDirForVideo(video)).catch(() => null) : null);
    const hash = (await fingerprintVideo(video).catch(() => null))?.hash ?? null;
    script = await resolveScript(video, {
      scriptPath: opts.scriptPath,
      timeline: timelineForScript,
      videoDuration: videoInfo?.duration ?? null,
      videoHash: hash,
    });
  }

  const { dir, review, created } = await openReview(video, {
    videoInfo,
    timeline,
    refreshTimeline: explicitTimeline || fromManifestOnly,
    script: script.frozen,
    refreshScript: explicitScript || (lateScript && !!script.frozen),
  });
  let current = review;
  const warnings: string[] = [];
  if (!created) {
    const status = await checkVideo(dir);
    if (status.changed) {
      if (!opts.force) {
        throw new VideoChangedError(
          `${path.basename(video)} changed after it was opened for review, so its comments may no longer match the video. ` +
            `Render the new cut as ${nextVersionName(video)} and open that instead, or re-run with --force to keep reviewing this file as it is now.`,
        );
      }
      current = await adoptVideo(dir);
      warnings.push(`${path.basename(video)} changed since it was opened; re-adopted the current file (--force). Existing comments may not match the new cut.`);
    }
  }
  if (!created && !explicitTimeline && !explicitScript) {
    // BL-119: sidecars written (or rewritten) after the review was created are not frozen by a plain `open`
    const late = await sidecarsStatus(dir).catch(() => null);
    for (const sc of late ? [late.timeline, late.script] : []) {
      if (sc.state === "new" || sc.state === "changed") {
        warnings.push(`${sc.file} is ${sc.state === "new" ? "new" : "newer"} than what this review froze: load it from the Script panel ("Load it"), which keeps the comments' anchors`);
      }
    }
  }
  let carried = 0;
  if (created && opts.carry !== false) {
    const previousDir =
      opts.carryFrom && path.resolve(opts.carryFrom) !== dir ? opts.carryFrom : await findPreviousReviewDir(dir, video);
    if (previousDir && (await reviewExists(previousDir))) {
      carried = (await carryComments(previousDir, dir)).length;
      current = await readReview(dir); // carryComments records `previous`
    }
  }
  return { dir, review: current, created, carried, warnings: [...(current.timeline?.warnings ?? []), ...script.warnings, ...extra, ...warnings] };
}
