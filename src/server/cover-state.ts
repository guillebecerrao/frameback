/** BL-105: pure helpers shared by the package scan and the cover routes (kept apart from cover.ts to avoid an import cycle). */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { framebackDirIsPlain, writeFramebackJson } from "./frameback-dir.js";
import { COVER_ARTIFACTS, Timeline, parseAssetName, ratioOfSize, type AspectRatio, type Comment } from "../core/index.js";

export type CoverArtifactName = (typeof COVER_ARTIFACTS)[number];
const OPEN = new Set(["open", "reopened"]);
/**
 * Which artifact is the cover of a video: by its DISPLAYED aspect ratio (2 % tolerance), never by the piece id (BL-105):
 * 9:16 → cover-9x16, 16:9 → thumb-16x9, 4:5 → cover-4x5. Any other ratio (or an unknown size): null, no cover suggested.
 */
export function coverArtifactForSize(width: number | null | undefined, height: number | null | undefined): CoverArtifactName | null {
  return coverArtifactForRatio(ratioOfSize(width, height));
}

/** 9x16 → cover-9x16, 16x9 → thumb-16x9, 4x5 → cover-4x5; 1x1 (or none): no cover. */
export function coverArtifactForRatio(ratio: AspectRatio | null): CoverArtifactName | null {
  return ratio === "9x16" ? "cover-9x16" : ratio === "16x9" ? "thumb-16x9" : ratio === "4x5" ? "cover-4x5" : null;
}

/**
 * BL-109: the cover of a video. The MEASURED ratio wins (the cover frame must fit the real video), also when the name
 * declares another one (that mismatch is warned in the review, `checkAspect`). The name's ratio is used only when the size
 * is unknown (not probed yet).
 */
export function coverArtifactForVideo(name: string, width: number | null | undefined, height: number | null | undefined): CoverArtifactName | null {
  if (width && height && width > 0 && height > 0) return coverArtifactForSize(width, height);
  const parsed = parseAssetName(name);
  return parsed.ok && parsed.asset.ratio ? coverArtifactForRatio(parsed.asset.ratio) : null;
}

/** The open cover request of an artifact on a video review's comments (at most one: a new choice replaces it). */
export function openCoverComment(comments: readonly Comment[], artifact: string): Comment | null {
  return comments.find((c) => c.request?.kind === "cover" && OPEN.has(c.human.status) && (c.request.artifact ?? artifact) === artifact) ?? null;
}

type CarriedCover = { cover: string | null; coverFrames: number } | null;
const carriedCache = new Map<string, { sig: string; value: CarriedCover }>();

/** `readCarriedCover`, reused while the sidecar keeps its mtime and size: the Review list asks for every piece (BL-136). */
export async function carriedCoverOf(videoAbs: string): Promise<CarriedCover> {
  const st = await fsp.lstat(`${videoAbs.slice(0, videoAbs.length - path.extname(videoAbs).length)}.timeline.json`).catch(() => null);
  if (!st) return null;
  const sig = `${st.mtimeMs}:${st.size}`;
  const hit = carriedCache.get(videoAbs);
  if (hit?.sig === sig) return hit.value;
  const value = await readCarriedCover(videoAbs);
  if (carriedCache.size >= 1000) carriedCache.clear();
  carriedCache.set(videoAbs, { sig, value });
  return value;
}

/** The cover a video carries, from its timeline sidecar (`cover`, `coverFrames`): null without a sidecar. Read only. */
export async function readCarriedCover(videoAbs: string): Promise<{ cover: string | null; coverFrames: number } | null> {
  const sidecar = path.join(path.dirname(videoAbs), `${path.basename(videoAbs, path.extname(videoAbs))}.timeline.json`);
  try {
    const st = await fsp.lstat(sidecar);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 64 * 1024 * 1024) return null;
    const parsed = Timeline.safeParse(JSON.parse(await fsp.readFile(sidecar, "utf8")));
    if (!parsed.success) return null;
    return { cover: parsed.data.cover ?? null, coverFrames: parsed.data.coverFrames ?? (parsed.data.cover ? 1 : 0) };
  } catch {
    return null;
  }
}


// ----------------------------------------------------------- queued change --

/**
 * A cover change made while the piece's video review was sent / being processed: kept here, owned by Frameback, until the
 * review that can take it opens (PROTOCOL §10.10). `.frameback/cover-pending.json` = `{ "<piece>": {basedOn, artifact, at} }`;
 * the last choice replaces the previous one (one entry per piece). Producers never write it.
 */
export interface PendingCover {
  basedOn: string | null;
  artifact: CoverArtifactName;
  at: string;
  /** set when the change could no longer be applied (file gone, other ratio): kept so the UI can say so, never retried */
  dropped?: string;
}
export const COVER_PENDING_FILE = "cover-pending.json";
const FRAMEBACK = ".frameback";
const MAX_PENDING_BYTES = 64 * 1024;
const queue = new Map<string, Promise<unknown>>();

/** The queue cannot be written (a `.frameback` that is not a plain folder). Typed so routes answer 4xx, not 500. */
export class PendingStoreError extends Error {
  readonly status = 403;
  readonly code = "frameback_dir_unsafe";
}

const pendingPath = (projectReal: string) => path.join(projectReal, FRAMEBACK, COVER_PENDING_FILE);
const warned = new Set<string>();

export interface PendingRead {
  pending: Record<string, PendingCover>;
  /** why the file could not be read (a queued change may have been lost); null = fine or absent */
  problem: string | null;
}

/** Reads the queue. A file that exists but cannot be read is reported in `problem` (and logged once), never thrown. */
export async function readPendingState(projectReal: string): Promise<PendingRead> {
  const bad = (problem: string): PendingRead => {
    const key = `${projectReal}|${problem}`;
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(`[frameback] a project's ${FRAMEBACK}/${COVER_PENDING_FILE} could not be read (${problem}); a queued cover change may be lost`);
    }
    return { pending: {}, problem: "a pending cover change could not be read; choose the cover again" };
  };
  try {
    const dir = await fsp.lstat(path.join(projectReal, FRAMEBACK)).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : Promise.reject(e)));
    if (!dir) return { pending: {}, problem: null };
    if (!dir.isDirectory() || dir.isSymbolicLink()) return bad("the folder is not a plain folder");
    const st = await fsp.lstat(pendingPath(projectReal)).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : Promise.reject(e)));
    if (!st) return { pending: {}, problem: null };
    if (!st.isFile() || st.isSymbolicLink()) return bad("not a regular file");
    if (st.size > MAX_PENDING_BYTES) return bad("larger than 64 KB");
    let raw: unknown;
    try {
      raw = JSON.parse(await fsp.readFile(pendingPath(projectReal), "utf8"));
    } catch {
      return bad("not valid JSON");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("not an object");
    const out: Record<string, PendingCover> = {};
    for (const [piece, v] of Object.entries(raw as Record<string, PendingCover>)) {
      if (/^[a-z0-9-]{1,80}$/.test(piece) && v && typeof v === "object" && (v.basedOn === null || typeof v.basedOn === "string") && (COVER_ARTIFACTS as readonly string[]).includes(v.artifact))
        out[piece] = { basedOn: v.basedOn, artifact: v.artifact, at: String(v.at ?? ""), ...(typeof v.dropped === "string" ? { dropped: v.dropped.slice(0, 200) } : {}) };
    }
    return { pending: out, problem: null };
  } catch {
    return bad("unreadable");
  }
}

export async function readPendingCovers(projectReal: string): Promise<Record<string, PendingCover>> {
  return (await readPendingState(projectReal)).pending;
}

/** Sets (or, with null, clears) the queued change of a piece. Serialized per project; atomic write. Throws `PendingStoreError`. */
export function setPendingCover(projectReal: string, piece: string, value: PendingCover | null): Promise<void> {
  const run = (queue.get(projectReal) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    if (!(await framebackDirIsPlain(projectReal))) throw new PendingStoreError("the project's .frameback is not a plain folder: nothing was written");
    const all = await readPendingCovers(projectReal);
    if (value) all[piece] = value;
    else delete all[piece];
    await writeFramebackJson(projectReal, COVER_PENDING_FILE, all);
  });
  queue.set(projectReal, run);
  return run;
}
