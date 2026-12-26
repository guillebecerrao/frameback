/**
 * BL-127: the one place that says which version is the final of a piece's video and whether the owner reopened it for
 * changes (PROTOCOL §9.9.1). Read only.
 *
 * - The manifest pointer (`finals.<piece>.video`) decides what the final is (BL-107); a reopening never changes it.
 * - The reopening is a mark in the review dir of that version (`.final-reopened.json`, core/store.ts) and counts only
 *   while its `approvedAt` is the pointer's `at`: approving any version ends it by itself, whatever happens to the file.
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import {
  REVIEW_DIR_NAME,
  checkRelPath,
  classify,
  legacyVersionOf,
  pieceSearchDirs,
  readFinalReopened,
  reviewExists,
  safeResolve,
  type DiscoveredProject,
  type FinalPointer,
  type FinalState,
} from "../core/index.js";
import { baseOf, pieceBaseOf } from "./piece-base.js";

export function videoPointer(dp: DiscoveredProject, piece: string): FinalPointer | null {
  return (dp.manifest?.finals?.[piece] as Record<string, FinalPointer | undefined> | undefined)?.video ?? null;
}

const isPlainFile = async (abs: string) => !!(await fsp.lstat(abs).catch(() => null))?.isFile();

/** Where the approved version is now: the pointer's `from`, or the same name in another folder of the piece (archived). */
export async function currentSource(projectAbs: string, dp: DiscoveredProject, piece: string, from: string, artifact = "video"): Promise<string> {
  if (!checkRelPath(from).ok || (await isPlainFile(path.join(projectAbs, ...from.split("/"))))) return from;
  const name = path.posix.basename(from);
  for (const dir of pieceSearchDirs(dp.layout, piece, artifact)) {
    const rel = `${dir}/${name}`;
    if (await isPlainFile(path.join(projectAbs, ...rel.split("/")))) return rel;
  }
  return from;
}

/** The existing review folder of a project video (absolute), or null: missing, a symlink, or outside the project. */
export async function reviewDirOf(projectAbs: string, videoRel: string): Promise<string | null> {
  const name = path.posix.basename(videoRel);
  const rel = path.posix.join(path.posix.dirname(videoRel), REVIEW_DIR_NAME, name.slice(0, name.length - path.posix.extname(name).length));
  const r = await safeResolve(projectAbs, rel);
  if (!r.ok) return null;
  const st = await fsp.lstat(path.join(projectAbs, ...rel.split("/"))).catch(() => null);
  return st?.isDirectory() && (await reviewExists(r.abs)) ? r.abs : null;
}

/** The newest version of the piece's video in the deliveries, archived ones included. */
export async function newestVersion(projectAbs: string, dp: DiscoveredProject, piece: string): Promise<{ version: number; name: string } | null> {
  const base = await pieceBaseOf(projectAbs, dp, piece);
  let best: { version: number; name: string } | null = null;
  for (const dir of pieceSearchDirs(dp.layout, piece, "video")) {
    const entries = await fsp.readdir(path.join(projectAbs, ...dir.split("/")), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isFile()) continue;
      const { class: cls, asset } = classify(`${dir}/${e.name}`, { layout: dp.layout, template: dp.template });
      if ((cls !== "current" && cls !== "previous") || !asset || asset.sidecar || asset.artifact !== "video" || asset.piece !== piece || asset.version == null) continue;
      if (base && baseOf(asset) !== base) continue;
      if (!best || asset.version > best.version) best = { version: asset.version, name: e.name };
    }
  }
  return best;
}

/** null: the piece's video has no final pointer (or one that does not say which version it came from). */
export async function readFinalState(projectAbs: string, dp: DiscoveredProject, piece: string): Promise<FinalState | null> {
  const pointer = videoPointer(dp, piece);
  if (!pointer?.from) return null;
  const source = await currentSource(projectAbs, dp, piece, pointer.from);
  const reviewDir = await reviewDirOf(projectAbs, source);
  const mark = reviewDir ? await readFinalReopened(reviewDir) : null;
  let reopened: FinalState["reopened"] = null;
  if (mark && mark.approvedAt === pointer.at) {
    const newest = await newestVersion(projectAbs, dp, piece);
    reopened = { at: mark.at, newer: newest && newest.version > mark.latest ? newest.name : null };
  }
  return { file: pointer.file, source, version: legacyVersionOf(path.posix.basename(source)), approvedAt: pointer.at, reopened };
}
