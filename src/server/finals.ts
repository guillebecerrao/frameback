/**
 * "Approve as final" (EP-006 N9, SPEC §8.2, PROTOCOL §9.9). The human declares a versioned file final; Frameback
 * COPIES it into the piece's final folder, `final/<piece>/` (BL-090). Security-critical (reachable by the owner over the network): every rule
 * below is tested in finals.test.ts.
 *
 *  POST /api/project/final {path, file, acknowledgeOpen?, dryRun?, seen?, choice?}
 *       -> ApproveFinalResponse (200) | ApproveFinalPreview (dryRun, nothing written)
 *  POST /api/project/final/reopen {path, file}   (BL-127, PROTOCOL §9.9.1; same capability) -> FinalReopenResponse
 *  POST /api/project/final/keep   {path, file}   the undo; neither writes in `final/` nor in the manifest
 *
 * Rules
 * - Only projects of the template (valid `proyecto.json`, `template: v1`). A legacy project (no manifest) answers 409
 *   `template_required` ("Adopt the template first"): approving never creates a manifest, adoption (N10/N11) does; an
 *   invalid manifest answers 409 `invalid_manifest`.
 * - `file` must be classified `current` or `previous` with a `_vNN` name (not a sidecar): else 400 `not_versioned`.
 * - Its review (`<dir>/review/<stem>/`) with open comments → 409 `open_comments` {open} unless `acknowledgeOpen`.
 * - `seen` (the token that the dryRun gave of what was shown, seen-file.ts): the bytes that are COPIED must be those, else 409
 *   `file_changed`. `choice` (the chosen variant it gave): another one chosen meanwhile → 409 `choice_changed`. Both optional.
 * - Name: `finalNameOf` — the version becomes `final` and the variant letter is dropped. The `.srt` with the same stem
 *   is copied alongside as `<final stem>.srt`.
 * - Never overwrites, never deletes: whatever already sits under the final name (and the file the manifest pointer
 *   named, if different; and a pre BL-090 flat `final/<name>` of the same artifact) is MOVED to
 *   `final/<piece>/.previous/<iso>/` (`:` → `-` in the folder name) before the new copy is linked in. The source is
 *   never touched.
 * - Atomic: bytes are copied into hidden temp files in `final/<piece>/` (O_EXCL|O_NOFOLLOW, fsync) BEFORE the lock; the commit
 *   (move previous → link temp to the final name → manifest → log) runs under the project lock
 *   (`.frameback/.lock`, the store's mkdir lock) plus an in-process mutex, so it lasts milliseconds and two approvals
 *   are serialized. `link()` fails on an existing name; without hard links: lstat + rename.
 * - No space: free space is checked first (507 `no_space`); an ENOSPC at any step rolls back (temps removed, moved
 *   finals restored, manifest bytes restored): no partial effects.
 * - Confinement: paths go through `safeResolve`; source, sidecar and manifest must be regular files (not symlinks);
 *   `final/`, `final/<piece>/`, `final/<piece>/.previous/` and `.frameback/` must be plain directories inside the project with no symlink on any
 *   segment (403), re-checked right before the commit.
 * - Temp copies left by a crash mid-copy (`final/<piece>/.<name>.<16 hex>.tmp`) are swept on the next approval once older
 *   than 24 h.
 * - Log: one line per approval in `.frameback/project.log.ndjson`
 *   `{at, actor:"human", principal, action:"final", from, to, srt, replaced, moved}`.
 */
import { constants as FS, promises as fsp } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import express, { type Express, type Request, type Response } from "express";
import { z } from "zod";
import {
  FRAMEBACK_DIR,
  MAX_MANIFEST_BYTES,
  checkRelPath,
  classify,
  finalNameOf,
  isOpenComment,
  listComments,
  markApprovedFinal,
  markFinalReopened,
  clearFinalReopened,
  StoreError,
  reviewExists,
  locateShowcaseDir,
  parseManifest,
  pieceDirs,
  safeResolve,
  withLock,
  REVIEW_DIR_NAME,
  assetReviewStem,
  readReview,
  variantIdOf,
  type ApproveFinalPreview,
  type ApproveFinalResponse,
  type ArtifactKey,
  type AssetName,
  type DiscoveredProject,
  type FinalPointer,
  type FinalReopenResponse,
  type ScheduledOfPiece,
  type FinalState,
  type ApproveDraftResponse,
  montageOf,
  qualityWarning,
  probeVideo,
  appendDraftEvent,
  optionValue,
  readOptionsState,
  readVolumesState,
  volumeValue,
  carryComments,
  setReviewState,
  markDraft,
  parseAssetName,
  MANIFEST_FILES,
  projectAt,
  pieceSearchDirs,
} from "../core/index.js";
import { primaryCuts } from "../core/remap.js";
import type { Timeline } from "../core/schema.js";
import { newestVersion, readFinalState, reviewDirOf } from "./final-state.js";
import { baseOf, pieceBaseOf } from "./piece-base.js";
import { HashCache } from "./publish/approved.js";
import { SEEN_HASH_MAX, contentToken, seenToken, statToken } from "./seen-file.js";
import { can, type Principal } from "./capabilities.js";
import { ROUND_FOLDER, loadRound, montageOfRound, readRound, withOptions, withVolumes } from "./live.js";
import { declarationDiffers, declarationOf } from "./live-audio.js";
import { draftStateOf, isOpenRequest, readDraftsState, writeDraftsState, type DraftRequest } from "./drafts.js";
import { resolveProject, type ProjectIndex } from "./projects.js";

/** Free space that must remain after the copy (besides its own bytes). */
export const FINAL_FREE_MARGIN = 64 * 1024 ** 2;
export const PROJECT_LOG = "project.log.ndjson";
export const PREVIOUS_DIR = ".previous";

export class FinalError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface FinalOptions {
  /** free bytes of the file system holding `dir` (tests inject; default statfs) */
  freeBytes?: (dir: string) => Promise<number>;
  now?: () => Date;
  /** BL-169 C4: live versions are played here, so one can be approved */
  live?: boolean;
  /** hard-link support (tests can force the rename fallback) */
  link?: (from: string, to: string) => Promise<void>;
  /** BL-164: how a video is measured when its full-quality render is delivered (tests inject; default ffprobe) */
  probe?: (abs: string) => Promise<{ duration?: number | null; width?: number | null; height?: number | null } | null>;
  /** tests: fault injection points (throw to simulate e.g. ENOSPC) */
  faults?: {
    copy?: (kind: "main" | "srt") => Promise<void> | void;
    beforeManifest?: () => Promise<void> | void;
    /** after the review is marked, before the manifest is written (BL-107) */
    afterReview?: () => Promise<void> | void;
  };
}

export const NO_LINK = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"]);
const errno = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? "";

async function statfsFree(dir: string): Promise<number> {
  const st = await fsp.statfs(dir);
  return Number(st.bavail) * Number(st.bsize);
}

export async function fsyncDir(dir: string): Promise<void> {
  let fh: FileHandle | undefined;
  try {
    fh = await fsp.open(dir, FS.O_RDONLY);
    await fh.sync();
  } catch {
    /* not supported everywhere */
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

export async function lstatOrNull(p: string) {
  try {
    return await fsp.lstat(p);
  } catch (e) {
    if (errno(e) === "ENOENT" || errno(e) === "ENOTDIR") return null;
    throw e;
  }
}

/** `rel` (inside the project) as a plain directory: no symlink on any segment. Creates missing segments if asked. */
export async function plainDir(projectReal: string, rel: string, create: boolean): Promise<string | null> {
  let cur = projectReal;
  for (const seg of rel.split("/")) {
    cur = path.join(cur, seg);
    let st = await lstatOrNull(cur);
    if (!st) {
      if (!create) return null;
      try {
        await fsp.mkdir(cur);
      } catch (e) {
        if (errno(e) !== "EEXIST") throw e;
      }
      st = await fsp.lstat(cur);
    }
    if (st.isSymbolicLink()) throw new FinalError(403, "outside_root", `'${rel}' must not be a symlink`);
    if (!st.isDirectory()) throw new FinalError(403, "outside_root", `'${rel}' is not a folder`);
  }
  return cur;
}

const POSIX = (p: string) => p.split(path.sep).join("/");

// ------------------------------------------------------------------- plan ----

interface Plan {
  projectReal: string;
  dp: DiscoveredProject;
  manifestAbs: string;
  asset: AssetName;
  piece: string;
  artifact: ArtifactKey;
  fromRel: string;
  srcAbs: string;
  srcStat: { ino: number; size: number; mtimeMs: number };
  srtSrcAbs: string | null;
  srtSize: number;
  finalDirRel: string;
  toRel: string;
  srtRel: string | null;
  /**
   * project-relative files the commit moves to `<finalDir>/.previous/<iso>/<as>` (current final, its .srt, the old
   * pointer's files, a flat legacy final of the same artifact)
   */
  displaced: { rel: string; as: string }[];
  /** the main file among `displaced` (for `replaced`) */
  replaces: { rel: string; as: string } | null;
  openComments: number;
  /** BL-107: the review of `file` (absolute), when it has one: approving marks it */
  reviewAbs: string | null;
  /** of a set of covers: the letter of `file`, and the one the owner chose in its review */
  variant: string | null;
  choice: string | null;
  /** BL-169 C4: the file is a live version (a `…_vNN.round` folder): a draft by nature, never copied */
  round?: true;
}

/** Validates the request against the disk. Writes nothing. */
async function makePlan(projectAbs: string, dp: DiscoveredProject, file: string, live = false): Promise<Plan> {
  if (dp.manifestError) throw new FinalError(409, "invalid_manifest", `the project manifest is invalid, fix it first (${dp.manifestError})`);
  if (dp.template !== "v1" || !dp.manifestFile)
    throw new FinalError(409, "template_required", "Adopt the template first: this project has no proyecto.json (run `frameback adopt <dir>`)");
  const projectReal = await fsp.realpath(projectAbs);
  const layout = dp.layout;

  const lex = checkRelPath(file);
  if (!lex.ok || lex.rel === "") throw new FinalError(400, "invalid_path", lex.ok ? "file is required" : lex.reason);
  const cls = classify(lex.rel, { layout, template: dp.template });
  let asset = cls.asset;
  if ((cls.class !== "current" && cls.class !== "previous") || !asset || asset.final || asset.version == null || asset.sidecar)
    throw new FinalError(400, "not_versioned", "only a current or previous versioned file (`…_vNN`) can be approved as final");
  const base = await pieceBaseOf(projectReal, dp, asset.piece);
  if (base && baseOf(asset) !== base)
    throw new FinalError(400, "foreign_base", `this file does not belong to piece ${asset.piece}: its base is '${baseOf(asset)}', the piece's is '${base}'`);
  const r = await safeResolve(projectReal, lex.rel);
  if (!r.ok) throw new FinalError(r.status, r.code === "outside_root" ? "outside_root" : r.status === 404 ? "not_found" : "invalid_path", r.reason);
  // the lexical path itself (not its realpath) must be a regular file: no symlink to some other file of the project
  const srcAbs = path.join(projectReal, ...lex.segments);
  const st = await lstatOrNull(srcAbs);
  if (!st) throw new FinalError(404, "not_found", "not found");
  if (st.isSymbolicLink()) throw new FinalError(403, "outside_root", "the file must not be a symlink");
  const round = st.isDirectory() && ROUND_FOLDER.test(path.posix.basename(lex.rel));
  if (round && !live) throw new FinalError(400, "not_versioned", "a live version is approved only where live versions are played (--live-trial)");
  if (!round && !st.isFile()) throw new FinalError(400, "not_versioned", "not a file");
  // what would reach final/ is its render, an MP4
  if (round) asset = { ...asset, artifact: "video", mediaKind: "video", ext: "mp4" };

  const srcDir = path.dirname(srcAbs);
  const srtCandidate = path.join(srcDir, `${asset.stem}.srt`);
  const srtSt = asset.artifact === "video" && !round ? await lstatOrNull(srtCandidate) : null;
  const hasSrt = !!srtSt && srtSt.isFile() && !srtSt.isSymbolicLink();

  const finalName = finalNameOf(asset);
  const finalStem = finalName.slice(0, finalName.length - asset.ext.length - 1);
  const finalDirRel = pieceDirs(layout, asset.piece).final;
  const toRel = `${finalDirRel}/${finalName}`;
  const srtRel = hasSrt ? `${finalDirRel}/${finalStem}.srt` : null;

  // what currently occupies the final names, what the manifest pointer named, and a flat (pre BL-090) final of the
  // same artifact: a file directly in `final/<piece>/` or in the flat `final/`, nothing else
  const displaced: { rel: string; as: string }[] = [];
  let replaces: { rel: string; as: string } | null = null;
  const pointer = (dp.manifest?.finals?.[asset.piece] as Record<string, FinalPointer | undefined> | undefined)?.[asset.artifact];
  const inFinal = (rel: string | undefined): string | null => {
    if (!rel || !checkRelPath(rel).ok) return null;
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    const loc = locateShowcaseDir(dir, layout);
    return loc && loc.area === "final" && (loc.piece === null || loc.piece === asset.piece) ? rel : null;
  };
  if (await plainDir(projectReal, layout.final, false)) {
    const consider = async (rel: string | null, main: boolean) => {
      if (!rel || path.posix.basename(rel).startsWith(".") || displaced.some((d) => d.rel === rel)) return;
      const parent = rel.slice(0, rel.lastIndexOf("/"));
      if (!(await plainDir(projectReal, parent, false))) return;
      const s = await lstatOrNull(path.join(projectReal, ...rel.split("/")));
      if (!s || s.isDirectory()) return;
      // two displaced files may share a name (flat `final/x` and `final/<piece>/x`): never let one rename replace another
      let as = path.posix.basename(rel);
      while (displaced.some((d) => d.as === as)) as = `legacy-${as}`;
      const d = { rel, as };
      displaced.push(d);
      if (main && !replaces) replaces = d;
    };
    await consider(toRel, true);
    await consider(inFinal(pointer?.file), true);
    await consider(`${layout.final}/${finalName}`, true);
    await consider(`${finalDirRel}/${finalStem}.srt`, false);
    await consider(inFinal(pointer?.srt), false);
    await consider(`${layout.final}/${finalStem}.srt`, false);
  }

  let openComments = 0;
  let reviewAbs: string | null = null;
  if (asset.artifact === "video") {
    const reviewRel = `${POSIX(path.relative(projectReal, srcDir)) || "."}/${REVIEW_DIR_NAME}/${asset.stem}`.replace(/^\.\//, "");
    const rd = await safeResolve(projectReal, reviewRel);
    if (rd.ok) {
      const lst = await lstatOrNull(path.join(projectReal, ...reviewRel.split("/")));
      if (lst?.isDirectory() && !lst.isSymbolicLink()) {
        if (await reviewExists(rd.abs)) reviewAbs = rd.abs;
        const comments = await listComments(rd.abs);
        openComments = comments.filter(isOpenComment).length;
      }
    }
  }

  const setStem = asset.artifact === "video" || asset.artifact === "post" ? null : assetReviewStem(asset);
  const set = setStem ? await safeResolve(projectReal, POSIX(path.relative(projectReal, path.join(srcDir, REVIEW_DIR_NAME, setStem)))) : null;
  const setReview = set?.ok && (await reviewExists(set.abs)) ? await readReview(set.abs).catch(() => null) : null;

  return {
    projectReal,
    dp,
    variant: setStem ? variantIdOf(asset) : null,
    choice: setReview?.subject?.kind === "image-set" ? setReview.choice?.variant ?? null : null,
    manifestAbs: path.join(projectReal, dp.manifestFile),
    asset,
    piece: asset.piece,
    artifact: asset.artifact,
    fromRel: lex.rel,
    srcAbs,
    srcStat: { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs },
    srtSrcAbs: hasSrt ? srtCandidate : null,
    srtSize: hasSrt ? srtSt!.size : 0,
    finalDirRel,
    toRel,
    srtRel,
    displaced,
    replaces,
    openComments,
    reviewAbs,
    ...(round ? { round: true as const } : {}),
  };
}

const fileChanged = () => new FinalError(409, "file_changed", "the file changed after you looked at it: nothing was approved, look at it again");
const checkChoice = (plan: Plan, choice: string | null | undefined): void => {
  if (choice !== undefined && plan.choice !== choice)
    throw new FinalError(409, "choice_changed", plan.choice ? `another cover was chosen meanwhile (${plan.choice.toUpperCase()}): nothing was approved` : "the cover is no longer chosen: nothing was approved", { choice: plan.choice });
};

/** The token of what `abs` holds now. */
async function seenNow(abs: string): Promise<string> {
  const fh = await fsp.open(abs, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  try {
    return (await seenToken(fh)).token;
  } finally {
    await fh.close();
  }
}

const hashes = new HashCache();
async function hashOf(abs: string): Promise<string | null> {
  const fh = await fsp.open(abs, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  try {
    return await hashes.of(fh);
  } finally {
    await fh.close();
  }
}

/** Does the version still hold what was approved? A large one that nobody touched since is not read. */
async function sameAsFinal(plan: Plan, final: FinalPointer, finalAbs: string): Promise<boolean> {
  const src = await fsp.stat(plan.srcAbs);
  if (src.size > SEEN_HASH_MAX && src.ctimeMs < Date.parse(final.at)) return true;
  return (await hashOf(plan.srcAbs)) === (final.sha256 ?? (await hashOf(finalAbs)));
}

// ----------------------------------------------------------------- commit ----

/** Copies `src` into a new hidden temp file in `dir` (O_EXCL|O_NOFOLLOW), fsynced. Returns its path and the SHA-256 of the bytes copied. `seen`: those bytes must be the ones of that token. */
async function copyToTemp(src: string, dir: string, name: string, expect: { ino: number; size: number } | null, fault?: () => Promise<void> | void, seen?: string): Promise<{ tmp: string; sha256: string }> {
  const tmp = path.join(dir, `.${name}.${randomBytes(8).toString("hex")}.tmp`);
  const input = await fsp.open(src, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  let out: FileHandle | undefined;
  try {
    const st = await input.stat();
    const before = await statToken(input);
    if (seen?.startsWith("stat:") && seen !== before) throw fileChanged();
    if (!st.isFile() || (expect && (st.ino !== expect.ino || st.size !== expect.size))) throw new FinalError(409, "conflict", "the file changed while approving; try again");
    out = await fsp.open(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o644);
    const buf = Buffer.allocUnsafe(1024 * 1024);
    const hash = createHash("sha256");
    let pos = 0;
    for (;;) {
      const { bytesRead } = await input.read(buf, 0, buf.length, pos);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
      let off = 0;
      while (off < bytesRead) off += (await out.write(buf, off, bytesRead - off, pos + off)).bytesWritten;
      pos += bytesRead;
    }
    await fault?.();
    const sha256 = hash.digest("hex");
    if (seen && (seen.startsWith("stat:") ? seen !== (await statToken(input)) : seen !== `sha256:${sha256}`)) throw fileChanged();
    if (pos !== st.size) throw new FinalError(409, "conflict", "the file changed while approving; try again");
    await out.sync();
    await out.close();
    out = undefined;
    return { tmp, sha256 };
  } catch (e) {
    await out?.close().catch(() => undefined);
    await fsp.unlink(tmp).catch(() => undefined);
    throw e;
  } finally {
    await input.close().catch(() => undefined);
  }
}

/** Links `tmp` to `target` without ever replacing an existing name. */
async function linkNoReplace(tmp: string, target: string, linkFn: (a: string, b: string) => Promise<void>): Promise<void> {
  try {
    await linkFn(tmp, target);
    await fsp.unlink(tmp).catch(() => undefined);
    return;
  } catch (e) {
    if (errno(e) === "EEXIST") throw new FinalError(409, "conflict", "a file appeared under the final name meanwhile; try again");
    if (!NO_LINK.has(errno(e))) throw e;
  }
  if (await lstatOrNull(target)) throw new FinalError(409, "conflict", "a file appeared under the final name meanwhile; try again");
  await fsp.rename(tmp, target);
}

export async function writeFileSynced(file: string, data: string): Promise<void> {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  const fh = await fsp.open(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o644);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } catch (e) {
    await fh.close().catch(() => undefined);
    await fsp.unlink(tmp).catch(() => undefined);
    throw e;
  }
  await fh.close();
  try {
    await fsp.rename(tmp, file);
  } catch (e) {
    await fsp.unlink(tmp).catch(() => undefined);
    throw e;
  }
}

/** Reads the manifest under the lock (fresh, not the index's copy). Regular file only. */
export async function readManifestRaw(file: string): Promise<{ text: string; raw: Record<string, unknown> }> {
  const st = await lstatOrNull(file);
  if (!st || st.isSymbolicLink() || !st.isFile()) throw new FinalError(409, "template_required", "Adopt the template first: the project manifest is missing");
  if (st.size > MAX_MANIFEST_BYTES) throw new FinalError(409, "invalid_manifest", "the project manifest is too large");
  const fh = await fsp.open(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  let text: string;
  try {
    text = await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
  const parsed = parseManifest(text);
  if (!parsed.ok) throw new FinalError(409, "invalid_manifest", `the project manifest is invalid, fix it first (${parsed.reason})`);
  return { text, raw: JSON.parse(text.replace(/^﻿/, "")) as Record<string, unknown> };
}

/** Our own temp names (`.<name>.<16 hex>.tmp`) left behind by a crash mid-copy; removed once older than this. */
export const STALE_TEMP_MS = 24 * 3_600_000;
const TEMP_RE = /^\..+\.[0-9a-f]{16}\.tmp$/;

/** Best effort: removes stale temp copies of earlier approvals that crashed (regular files only, never symlinks). */
async function sweepStaleTemps(dir: string, nowMs: number): Promise<void> {
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (!TEMP_RE.test(n)) continue;
    const p = path.join(dir, n);
    const st = await lstatOrNull(p).catch(() => null);
    if (st?.isFile() && nowMs - st.mtimeMs > STALE_TEMP_MS) await fsp.unlink(p).catch(() => undefined);
  }
}

const isoDirName = (d: Date) => d.toISOString().replace(/:/g, "-");

/** In-process serialization per project (the file lock covers other processes). */
const mutexes = new Map<string, Promise<unknown>>();
async function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = mutexes.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  mutexes.set(key, tail);
  try {
    return await run;
  } finally {
    if (mutexes.get(key) === tail) mutexes.delete(key);
  }
}

/** Runs `fn` holding the project lock (the one approving a final takes). Keep it short: a lock older than 10 s is stolen. */
export async function withProjectLock<T>(projectReal: string, fn: (fbDir: string) => Promise<T>): Promise<T> {
  const fbDir = (await plainDir(projectReal, FRAMEBACK_DIR, true))!;
  return serialize(projectReal, () => withLock(fbDir, () => fn(fbDir)));
}

export interface ApproveInput {
  file: string;
  acknowledgeOpen?: boolean;
  dryRun?: boolean;
  /** what was on screen, as the dryRun said it; absent (the CLI, other clients): not checked */
  seen?: string;
  choice?: string | null;
  principal: Principal;
}

/** Responses of BL-107's idempotent re-approval (nothing written): hooks after an approval skip them. */
const noopApprovals = new WeakSet<object>();

/** Approve `file` of the project `dp` (real dir `projectAbs`). Throws FinalError. */
export async function approveFinal(projectAbs: string, dp: DiscoveredProject, input: ApproveInput, opts: FinalOptions = {}): Promise<ApproveFinalResponse | ApproveFinalPreview | ApproveDraftResponse> {
  const plan0 = await makePlan(projectAbs, dp, input.file, opts.live);
  // a live version is a folder: what was looked at is read along with what gets frozen (approveDraft)
  const seen = !plan0.round && (input.dryRun || input.seen) ? await seenNow(plan0.srcAbs) : undefined;
  if (!input.dryRun) {
    if (!plan0.round && input.seen && input.seen !== seen) throw fileChanged();
    checkChoice(plan0, input.choice);
  }
  // BL-164: a draft is never copied: approving it asks the agent for the full-quality render of the same montage
  let smaller: ApproveFinalPreview["smallerThan"] = null;
  let qualityNote: string | null = null;
  let renderReady: ApproveFinalPreview["renderReady"] = null;
  if (plan0.round) return approveDraft(plan0, await draftStateOf(plan0.srcAbs, plan0.projectReal, plan0.fromRel), input, undefined, opts);
  if (plan0.artifact === "video") {
    const ds = await draftStateOf(plan0.srcAbs, plan0.projectReal, plan0.fromRel);
    if (ds.unrecorded) await recordDraft(plan0, ds.reviewAbs);
    if (ds.draft) return approveDraft(plan0, ds, input, seen, opts);
    renderReady = await readyRender(plan0, input, seen);
    if (input.dryRun) smaller = await smallerThanBefore(plan0, opts);
    if (input.dryRun) qualityNote = await qualityNoteOf(plan0.srcAbs);
  }
  // BL-107: approving the version that already is this piece's final is idempotent: nothing is written
  const current = (dp.manifest?.finals?.[plan0.piece] as Record<string, FinalPointer | undefined> | undefined)?.[plan0.artifact];
  const finalAbs = path.join(plan0.projectReal, ...plan0.toRel.split("/"));
  const isFinal = !!current && current.from === plan0.fromRel && current.file === plan0.toRel && !!(await lstatOrNull(finalAbs))?.isFile();
  // its file may have changed since under the same name: then the final is the earlier one, and this is another approval
  const alreadyFinal = isFinal && (await sameAsFinal(plan0, current, finalAbs));
  // BL-127: unless it was reopened: approving it again ends the reopening (final/ and the pointer stay as they are)
  const reopened = alreadyFinal && plan0.artifact === "video" && !!(await readFinalState(plan0.projectReal, dp, plan0.piece))?.reopened;
  if (!input.dryRun && alreadyFinal && reopened && (plan0.openComments === 0 || input.acknowledgeOpen)) await keepFinal(projectAbs, dp, { file: input.file, principal: input.principal }, { evenIfNewer: true });
  if (!input.dryRun && alreadyFinal && (!reopened || plan0.openComments === 0 || input.acknowledgeOpen))
  {
    const noop = { piece: plan0.piece, artifact: plan0.artifact, final: current, replaced: null } satisfies ApproveFinalResponse;
    noopApprovals.add(noop); // BL-105: the route must not run its cover hook for a no-op
    return noop;
  }
  if (plan0.openComments > 0 && !input.acknowledgeOpen && !input.dryRun)
    throw new FinalError(409, "open_comments", `this version still has ${plan0.openComments} open comment${plan0.openComments === 1 ? "" : "s"}`, { open: plan0.openComments });
  if (input.dryRun) {
    return {
      dryRun: true,
      piece: plan0.piece,
      artifact: plan0.artifact,
      from: plan0.fromRel,
      to: plan0.toRel,
      srt: plan0.srtRel,
      replaces: alreadyFinal ? null : plan0.replaces?.rel ?? null,
      ...(alreadyFinal ? { alreadyFinal: true } : isFinal ? { changedSinceFinal: true } : {}),
      openComments: plan0.openComments,
      seen: seen!,
      variant: plan0.variant,
      choice: plan0.choice,
      ...(smaller ? { smallerThan: smaller } : {}),
      ...(qualityNote ? { qualityWarning: qualityNote } : {}),
      ...(renderReady ? { renderReady } : {}),
    };
  }

  const { projectReal } = plan0;
  const freeBytes = opts.freeBytes ?? statfsFree;
  const linkFn = opts.link ?? ((a: string, b: string) => fsp.link(a, b));
  const now = opts.now ?? (() => new Date());

  // space first: nothing is created when it cannot fit
  const needed = plan0.srcStat.size + plan0.srtSize;
  const free = await freeBytes(projectReal);
  if (free - needed < FINAL_FREE_MARGIN) throw new FinalError(507, "no_space", "not enough free space on the computer to copy this file to final/");

  const finalDir = (await plainDir(projectReal, plan0.finalDirRel, true))!;
  const fbDir = (await plainDir(projectReal, FRAMEBACK_DIR, true))!;
  await sweepStaleTemps(finalDir, Date.now()); // file mtimes are wall-clock, not the injected `now`
  const temps: string[] = [];
  try {
    // copy outside the lock (temps are private, hidden names): the lock is held only for the commit
    const { tmp: mainTmp, sha256 } = await copyToTemp(plan0.srcAbs, finalDir, path.basename(plan0.toRel), plan0.srcStat, () => opts.faults?.copy?.("main"), input.seen);
    temps.push(mainTmp);
    const srtTmp = plan0.srtSrcAbs ? (await copyToTemp(plan0.srtSrcAbs, finalDir, path.basename(plan0.srtRel!), null, () => opts.faults?.copy?.("srt"))).tmp : null;
    if (srtTmp) temps.push(srtTmp);

    const box: { after?: () => Promise<void> } = {};
    const res = await serialize(projectReal, () =>
      withLock(fbDir, async () => {
        // re-plan under the lock: another approval may have committed meanwhile; the source must be the one we copied
        const fresh = await findFresh(projectAbs, dp, input.file);
        const plan = fresh;
        // BL-164: whatever happened meanwhile, a draft never reaches final/
        if (plan.artifact === "video" && (await draftStateOf(plan.srcAbs, plan.projectReal, plan.fromRel)).draft) throw new FinalError(409, "is_draft", "this version is a draft: it never becomes final");
        checkChoice(plan, input.choice);
        if (plan.srcStat.ino !== plan0.srcStat.ino || plan.srcStat.size !== plan0.srcStat.size || plan.srcStat.mtimeMs !== plan0.srcStat.mtimeMs)
          throw new FinalError(409, "conflict", "the file changed while approving; try again");
        if (plan.toRel !== plan0.toRel || plan.srtRel !== plan0.srtRel) throw new FinalError(409, "conflict", "the project changed while approving; try again");
        // TOCTOU: the folders are still plain directories inside the project
        await plainDir(projectReal, plan.finalDirRel, false);
        await plainDir(projectReal, FRAMEBACK_DIR, false);
        const manifest = await readManifestRaw(plan.manifestAbs);

        const at = now();
        const moved: { from: string; to: string }[] = [];
        const linked: string[] = [];
        let manifestWritten = false;
        let undoReview: (() => Promise<void>) | null = null;
        let prevDirAbs: string | null = null;
        try {
          // 1. displaced finals → final/.previous/<iso>/ (moved, never deleted)
          if (plan.displaced.length) {
            const prevRoot = (await plainDir(projectReal, `${plan.finalDirRel}/${PREVIOUS_DIR}`, true))!;
            const base = isoDirName(at);
            for (let n = 1; n < 1000 && !prevDirAbs; n++) {
              const cand = path.join(prevRoot, n === 1 ? base : `${base}-${n}`);
              try {
                await fsp.mkdir(cand);
                prevDirAbs = cand;
              } catch (e) {
                if (errno(e) !== "EEXIST") throw e;
              }
            }
            if (!prevDirAbs) throw new FinalError(409, "conflict", "cannot create a folder in final/.previous");
            for (const d of plan.displaced) {
              const from = path.join(projectReal, ...d.rel.split("/"));
              const to = path.join(prevDirAbs, d.as);
              if (await lstatOrNull(to)) throw new FinalError(409, "conflict", "cannot move the previous final aside; try again");
              await fsp.rename(from, to);
              moved.push({ from, to });
            }
          }
          // 2. the new copies under their final names (never over an existing name)
          await linkNoReplace(mainTmp, path.join(finalDir, path.basename(plan.toRel)), linkFn);
          linked.push(path.join(finalDir, path.basename(plan.toRel)));
          if (srtTmp && plan.srtRel) {
            await linkNoReplace(srtTmp, path.join(finalDir, path.basename(plan.srtRel)), linkFn);
            linked.push(path.join(finalDir, path.basename(plan.srtRel)));
          }
          await fsyncDir(finalDir);
          if (prevDirAbs) await fsyncDir(prevDirAbs);

          // 3. the manifest pointer (unknown keys kept)
          const pointer: FinalPointer = { file: plan.toRel, from: plan.fromRel, at: at.toISOString(), ...(plan.srtRel ? { srt: plan.srtRel } : {}), sha256 };
          const raw = manifest.raw;
          const finals = { ...((raw.finals as Record<string, Record<string, unknown>> | undefined) ?? {}) };
          finals[plan.piece] = { ...(finals[plan.piece] ?? {}), [plan.artifact]: pointer };
          const next = JSON.stringify({ ...raw, finals }, null, 2) + "\n";
          if (Buffer.byteLength(next) > MAX_MANIFEST_BYTES) throw new FinalError(409, "invalid_manifest", "the project manifest would become too large");
          await opts.faults?.beforeManifest?.();
          // BL-107: the review records the approval (review.json + event) in the same commit; undone if a later step fails
          if (plan.reviewAbs) undoReview = (await markApprovedFinal(plan.reviewAbs, { at: pointer.at, file: plan.toRel })).undo;
          await opts.faults?.afterReview?.();
          await writeFileSynced(plan.manifestAbs, next);
          manifestWritten = true;

          // 4. the project log
          const replaced = plan.replaces && prevDirAbs ? POSIX(path.relative(projectReal, path.join(prevDirAbs, plan.replaces.as))) : null;
          const line = {
            at: pointer.at,
            actor: "human",
            principal: input.principal,
            action: "final",
            from: plan.fromRel,
            to: plan.toRel,
            srt: plan.srtRel,
            replaced,
            moved: moved.map((m) => POSIX(path.relative(projectReal, m.to))),
          };
          await appendLog(fbDir, line);
          // BL-164: this approval ends the piece's open request: delivered when it is its render, else cancelled
          if (plan.artifact === "video") box.after = (await settleRequest(fbDir, plan, pointer.at, input.seen)) ?? undefined;
          return { piece: plan.piece, artifact: plan.artifact, final: pointer, replaced } satisfies ApproveFinalResponse;
        } catch (e) {
          // roll back: no partial effects
          if (manifestWritten) await writeFileSynced(plan.manifestAbs, manifest.text).catch(() => undefined);
          await undoReview?.().catch(() => undefined);
          for (const l of linked.reverse()) await fsp.unlink(l).catch(() => undefined);
          for (const m of moved.reverse()) await fsp.rename(m.to, m.from).catch(() => undefined);
          if (prevDirAbs) await fsp.rmdir(prevDirAbs).catch(() => undefined);
          throw e;
        }
      }),
    );
    await box.after?.().catch(() => undefined); // the event in the draft's review (its own lock)
    return res;
  } finally {
    for (const t of temps) await fsp.unlink(t).catch(() => undefined);
  }
}

/** The plan again, ignoring open comments (already checked) — used under the lock. */
/** BL-164: approving a full-quality render needs its review opened on that very file (the owner decided: never by itself). */
const notOpened = (plan: Plan) =>
  new FinalError(409, "not_opened", "open the review of this full-quality render and watch it before approving it as final", { piece: plan.piece, version: plan.asset.version ?? null, file: plan.fromRel });

/**
 * BL-164: when `file` is the piece's ready full-quality render, an approval needs the token the server recorded when the
 * owner loaded its own review (`noteRenderOpened`). Null for any other file.
 */
async function readyRender(plan: Plan, input: ApproveInput, seen: string | undefined): Promise<ApproveFinalPreview["renderReady"]> {
  const req = (await readDraftsState(plan.projectReal)).requests[plan.piece];
  if (req?.state !== "ready" || req.readyFile !== plan.fromRel) return null;
  const openedSeen = req.openedSeen ?? null;
  if (!input.dryRun && (!input.seen || openedSeen !== input.seen)) throw notOpened(plan);
  return { piece: plan.piece, version: plan.asset.version ?? null, draft: req.file, opened: !!seen && openedSeen === seen };
}

/**
 * BL-164: the owner loaded the review of `videoAbs` (the review bundle, owner capability). When it is the ready
 * full-quality render of its piece, record the token of what it holds now: approving it needs that very token. Never
 * throws; anything else is left alone.
 */
export async function noteRenderOpened(videoAbs: string): Promise<void> {
  try {
    const abs = await fsp.realpath(videoAbs);
    for (let dir = path.dirname(abs); ; dir = path.dirname(dir)) {
      const st = await lstatOrNull(path.join(dir, FRAMEBACK_DIR, "drafts.json"));
      if (st?.isFile()) {
        const rel = POSIX(path.relative(dir, abs));
        const state = await readDraftsState(dir);
        const piece = Object.keys(state.requests).find((k) => state.requests[k]?.state === "ready" && state.requests[k]?.readyFile === rel);
        if (!piece) return;
        const seen = await seenNow(abs);
        if (state.requests[piece]!.openedSeen === seen) return;
        await withProjectLock(dir, async (fbDir) => {
          const fresh = await readDraftsState(dir);
          const now = fresh.requests[piece];
          if (now?.state !== "ready" || now.readyFile !== rel) return;
          fresh.requests[piece] = { ...now, openedSeen: seen, openedAt: new Date().toISOString() };
          await writeDraftsState(fbDir, fresh);
          await appendLog(fbDir, { at: fresh.requests[piece]!.openedAt, actor: "human", action: "final_render_opened", file: rel });
        });
        return;
      }
      if (path.dirname(dir) === dir) return;
    }
  } catch {
    /* a review is shown whatever happens here */
  }
}

/** BL-164: remember for good that this version is a draft (project list + its review's mark). */
async function recordDraft(plan: Plan, reviewAbs: string | null): Promise<void> {
  await withProjectLock(plan.projectReal, async (fbDir) => {
    const state = await readDraftsState(plan.projectReal);
    if (state.seen[plan.fromRel]) return;
    state.seen[plan.fromRel] = new Date().toISOString();
    await writeDraftsState(fbDir, state);
    await appendLog(fbDir, { at: state.seen[plan.fromRel], actor: "system", action: "draft_seen", from: plan.fromRel });
  });
  if (reviewAbs) await markDraft(reviewAbs, "seen").catch(() => undefined);
}

/** BL-164: the warning about the sidecar's `quality`, read as the producer wrote it. */
async function qualityNoteOf(srcAbs: string): Promise<string | null> {
  const f = path.join(path.dirname(srcAbs), `${path.basename(srcAbs, path.extname(srcAbs))}.timeline.json`);
  const st = await lstatOrNull(f);
  if (!st?.isFile() || st.size > 64 * 1024 ** 2) return null;
  try {
    return qualityWarning((JSON.parse(await fsp.readFile(f, "utf8")) as { quality?: unknown })?.quality);
  } catch {
    return null;
  }
}

/** The review dir of a project-relative video (null when it has none). */
async function reviewOfRel(projectReal: string, rel: string): Promise<string | null> {
  const abs = path.join(projectReal, ...rel.split("/"));
  const rd = path.join(path.dirname(abs), REVIEW_DIR_NAME, path.basename(abs, path.extname(abs)));
  const st = await lstatOrNull(rd);
  return st?.isDirectory() && (await reviewExists(rd)) ? rd : null;
}

/** MUST hold the project lock. Ends the piece's open request; returns the event to append after the lock. */
async function settleRequest(fbDir: string, plan: Plan, at: string, seen: string | undefined): Promise<(() => Promise<void>) | null> {
  const state = await readDraftsState(plan.projectReal);
  const req = state.requests[plan.piece];
  if (!isOpenRequest(req)) return null;
  const isRender = req.state === "ready" && req.readyFile === plan.fromRel;
  // checked again under the lock: the render is approved only as it was opened
  if (isRender && (!seen || req.openedSeen !== seen)) throw notOpened(plan);
  const delivered = isRender;
  // BL-174: a settled request no longer needs the frozen tracks (the state file is read whole and bounded)
  const { audioTracks: _a, ...settled } = req;
  const next: DraftRequest = delivered
    ? { ...settled, state: "delivered", deliveredFile: plan.fromRel, deliveredAt: at }
    : { ...settled, state: "cancelled", cancelledAt: at, cancelledBy: plan.fromRel };
  state.requests[plan.piece] = next;
  await writeDraftsState(fbDir, state);
  await appendLog(fbDir, { at, actor: delivered ? "agent" : "human", action: delivered ? "final_delivered" : "final_request_cancelled", from: req.file, by: plan.fromRel });
  return async () => {
    const rd = await reviewOfRel(plan.projectReal, req.file);
    if (rd) await appendDraftEvent(rd, delivered ? "review.final_delivered" : "review.final_request_cancelled", delivered ? "agent" : "human", { draft: req.file, file: plan.fromRel, at });
  };
}

/**
 * BL-164: undeclared low resolution: this version has fewer pixels than the newest earlier version of the piece, or than
 * its current final. Only a warning (the dryRun); multicam sources are not compared.
 */
async function smallerThanBefore(plan: Plan, opts: FinalOptions): Promise<ApproveFinalPreview["smallerThan"]> {
  const probe = opts.probe ?? probeVideo;
  const me = await probe(plan.srcAbs).catch(() => null);
  if (!me?.width || !me.height) return null;
  const others: string[] = [];
  const v = plan.asset.version ?? 0;
  let best: { version: number; rel: string } | null = null;
  for (const dir of pieceSearchDirs(plan.dp.layout, plan.piece, "video")) {
    const entries = await fsp.readdir(path.join(plan.projectReal, ...dir.split("/")), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isFile()) continue;
      const { class: cls, asset } = classify(`${dir}/${e.name}`, { layout: plan.dp.layout, template: plan.dp.template });
      if ((cls !== "current" && cls !== "previous") || !asset || asset.sidecar || asset.artifact !== "video" || asset.piece !== plan.piece || asset.version == null) continue;
      if (asset.version < v && (!best || asset.version > best.version)) best = { version: asset.version, rel: `${dir}/${e.name}` };
    }
  }
  if (best) others.push(best.rel);
  const pointer = (plan.dp.manifest?.finals?.[plan.piece] as Record<string, FinalPointer | undefined> | undefined)?.video;
  if (pointer?.file && checkRelPath(pointer.file).ok) others.push(pointer.file);
  for (const rel of others) {
    const abs = path.join(plan.projectReal, ...rel.split("/"));
    const st = await lstatOrNull(abs);
    if (!st?.isFile()) continue;
    const o = await probe(abs).catch(() => null);
    if (o?.width && o.height && o.width * o.height > me.width * me.height) return { file: rel, width: o.width, height: o.height, thisWidth: me.width, thisHeight: me.height };
  }
  return null;
}

/**
 * A live version as it is now: its round, what was chosen on its page (an option never toggled has the manifest's default;
 * the volumes set), and the token of all of it. The token is of the very values an approval freezes: a manifest, a
 * checkbox or a volume changed since the dryRun is `file_changed`.
 */
async function liveVersionNow(dirAbs: string, reviewAbs: string) {
  const { round, sha256 } = await readRound(dirAbs);
  const chosen = round?.options ? (await readOptionsState(reviewAbs)).chosen : {};
  const options = round?.options ? Object.fromEntries(round.options.map((o) => [o.id, optionValue(chosen, o.id, o.default)])) : null;
  const set = round?.tracks ? (await readVolumesState(reviewAbs)).volumes : {};
  const volumes = round?.tracks?.map((t) => [t.id, volumeValue(set, t.id)]) ?? null;
  return { round, options, set, seen: contentToken(Buffer.from(JSON.stringify([sha256, options, volumes]))) };
}

/** BL-164: the owner approved a draft: record the request (project state + log + the draft's events). Nothing in final/. */
async function approveDraft(plan: Plan, ds: Awaited<ReturnType<typeof draftStateOf>>, input: ApproveInput, seen: string | undefined, opts: FinalOptions): Promise<ApproveFinalPreview | ApproveDraftResponse> {
  if (!ds.reviewAbs) throw new FinalError(409, "draft_not_reviewed", "this draft has no review: open it in Frameback first");
  const lv = plan.round ? await liveVersionNow(plan.srcAbs, ds.reviewAbs) : null;
  if (lv) {
    if (!input.dryRun && input.seen && input.seen !== lv.seen) throw fileChanged();
    seen = lv.seen;
  }
  const review = plan.round ? await readReview(ds.reviewAbs) : null;
  // `piece_v04.mp4` and `piece_v04.round` share a review folder name: it must be this one's
  if (review && path.basename(review.video.file) !== path.basename(plan.srcAbs)) throw new FinalError(409, "draft_not_reviewed", "this live version has no review: open it in Frameback first");
  // a live version may be reviewed without a sidecar (its timeline then comes from the manifest)
  const sidecar = !review || (!!review.timeline && review.timeline.origin !== "round");
  if (sidecar && (!ds.live || !ds.frozenHash || ds.live.sourceHash !== ds.frozenHash))
    throw new FinalError(409, "sidecar_changed", "the timeline of this draft changed after it was reviewed: load the changes and look at it again");
  if (plan.openComments > 0 && !input.acknowledgeOpen && !input.dryRun)
    throw new FinalError(409, "open_comments", `this version still has ${plan.openComments} open comment${plan.openComments === 1 ? "" : "s"}`, { open: plan.openComments });
  if (input.dryRun)
    return { dryRun: true, draft: true, piece: plan.piece, artifact: plan.artifact, from: plan.fromRel, to: plan.toRel, srt: plan.srtRel, replaces: null, openComments: plan.openComments, seen: seen!, variant: null, choice: null };
  // a live version says its size and length in its manifest; a draft is measured
  const round = lv?.round ?? null;
  if (plan.round && !round) throw new FinalError(409, "cannot_check", "the manifest of this live version does not validate: nothing was approved");
  const m = round ? { width: round.size[0], height: round.size[1], duration: round.duration } : await (opts.probe ?? probeVideo)(plan.srcAbs).catch(() => null);
  if (!m?.width || !m.height || !m.duration) throw new FinalError(409, "cannot_check", "cannot measure this draft (is ffprobe installed?): nothing was approved");
  const at = (opts.now ?? (() => new Date()))().toISOString();
  const montage = round ? montageOfRound(round) : montageOf(ds.live!.timeline);
  const cuts = round && sidecar ? cutList(ds.live!.timeline) : null;
  const options = lv?.options ?? null;
  // BL-174: the montage says nothing of the audio: what was approved of it is frozen here
  const set = lv?.set ?? {};
  const summed = round?.tracks ? withVolumes(withOptions(round, options), set) : null;
  const audioTracks = summed ? declarationOf(summed.tracks!, summed.master ?? 0) : null;
  // BL-176: told to the session that renders: every track of the version, on or off
  const volumes = round?.tracks ? Object.fromEntries(round.tracks.map((t) => [t.id, volumeValue(set, t.id)])) : null;
  const req: DraftRequest = { piece: plan.piece, file: plan.fromRel, at, montage, ...(cuts ? { cuts } : {}), ...(options ? { options } : {}), ...(audioTracks ? { audioTracks } : {}), principal: input.principal, draft: { width: m.width, height: m.height, duration: m.duration }, state: "requested" };
  const replaced = await withProjectLock(plan.projectReal, async (fbDir) => {
    const state = await readDraftsState(plan.projectReal);
    const prev = state.requests[plan.piece];
    state.requests[plan.piece] = req;
    state.seen[plan.fromRel] ??= at;
    await writeDraftsState(fbDir, state);
    if (isOpenRequest(prev)) await appendLog(fbDir, { at, actor: "human", action: "final_request_cancelled", from: prev.file, by: plan.fromRel });
    await appendLog(fbDir, { at, actor: "human", principal: input.principal, action: "final_requested", from: plan.fromRel, montage });
    return isOpenRequest(prev) ? prev : null;
  });
  if (replaced) {
    const rd = await reviewOfRel(plan.projectReal, replaced.file);
    if (rd) await appendDraftEvent(rd, "review.final_request_cancelled", "human", { draft: replaced.file, file: plan.fromRel, at }).catch(() => undefined);
  }
  await appendDraftEvent(ds.reviewAbs, "review.final_requested", "human", { file: plan.fromRel, montage, at, ...(options ? { options } : {}), ...(volumes ? { volumes } : {}) });
  return { requested: true, piece: plan.piece, artifact: plan.artifact, from: plan.fromRel, montage, at };
}

export interface DeliverResponse {
  piece: string;
  /** the draft whose request it fulfils */
  draft: string;
  /** checked: it waits for the owner, who approves it from its review */
  ready: true;
  /** the render, relative to the project, and the id of its review */
  file: string;
  review: string;
}

/**
 * BL-164: the agent delivers the full-quality render of an approved draft. Checked against the piece's open request (same
 * montage, as long, more pixels, newer version); then copied like "Approve as final" under the owner's approval, or left
 * waiting for the owner (`deliverMakesFinal`). Any failed check writes nothing and the request stays open.
 */
export async function deliverFullRender(projectAbs: string, dp: DiscoveredProject, input: { file: string }, opts: FinalOptions = {}): Promise<DeliverResponse> {
  const plan = await makePlan(projectAbs, dp, input.file);
  if (plan.artifact !== "video") throw new FinalError(400, "not_video", "only a video can be the full-quality render of a draft");
  const ds = await draftStateOf(plan.srcAbs, plan.projectReal, plan.fromRel);
  if (ds.draft) throw new FinalError(409, "is_draft", "this version is a draft itself: render it in full quality");
  const renderOf = ds.live?.timeline.renderOf;
  if (!renderOf) throw new FinalError(409, "no_render_of", "its timeline sidecar must name the approved draft in `renderOf`");
  if (renderOf.includes("\\") || renderOf.startsWith("/") || renderOf.split("/").some((seg) => seg === ".." || seg === "." || seg === ""))
    throw new FinalError(400, "invalid_path", "`renderOf` is the draft's file name");
  const req = (await readDraftsState(plan.projectReal)).requests[plan.piece];
  // the draft may have moved (e.g. to anteriores/): the request knows it by its name
  if (!isOpenRequest(req) || path.posix.basename(req.file) !== path.posix.basename(renderOf))
    throw new FinalError(409, "no_request", `${path.posix.basename(renderOf)} is not the approved draft of this piece waiting for its full-quality render`);
  if (!can(req.principal as Principal, "final.approve")) throw new FinalError(409, "no_request", "that request was not made by someone who may approve finals");
  const parsed = parseAssetName(path.posix.basename(req.file));
  const draftVersion = parsed.ok ? parsed.asset.version ?? Infinity : Infinity;
  if ((plan.asset.version ?? 0) <= draftVersion) throw new FinalError(409, "not_newer", "the full-quality render must be a newer version than the draft");
  // the approved file, wherever it is now (a live version may have moved to anteriores/ too)
  let approvedRel = req.file;
  if (ROUND_FOLDER.test(path.posix.basename(req.file))) {
    approvedRel = await whereRound(plan, req.file);
    const round = await loadRound(path.join(plan.projectReal, ...approvedRel.split("/")));
    if (!round || montageOfRound(round) !== req.montage) throw new FinalError(409, "montage_differs", "the live version changed (or is gone) since it was approved: approve it again; nothing was made final");
    const differs = req.cuts ? cutsDiffer(req.cuts, cutList(ds.live!.timeline)) : null;
    if (differs) throw new FinalError(409, "montage_differs", `its cuts are not the approved ones (${differs}): nothing was made final`);
  } else if (montageOf(ds.live!.timeline) !== req.montage) throw new FinalError(409, "montage_differs", "its timeline is not the montage that was approved: nothing was made final");
  // BL-170: Frameback compares what the render says it applied; it does not look at the picture
  const wrong = Object.entries(req.options ?? {}).filter(([id, value]) => !Object.hasOwn(ds.live!.timeline.options ?? {}, id) || ds.live!.timeline.options![id] !== value);
  if (wrong.length) throw new FinalError(409, "options_differ", `its sidecar must declare the approved options in "options": ${wrong.map(([id, value]) => `${id}=${value}`).join(", ")}; nothing was made final`);
  const heard = req.audioTracks ? declarationDiffers(req.audioTracks, ds.live!.timeline.audioTracks) : null;
  if (heard) throw new FinalError(409, "audio_tracks_differ", `its sidecar must declare the approved audio in "audioTracks": ${heard}; nothing was made final`);
  const seen = await seenNow(plan.srcAbs);
  const full = await (opts.probe ?? probeVideo)(plan.srcAbs).catch(() => null);
  if (!full?.duration || !full.width || !full.height) throw new FinalError(409, "cannot_check", "cannot measure the render (is ffprobe installed?): nothing was made final");
  const low = req.draft;
  if (Math.abs(full.duration - low.duration) > 0.1) throw new FinalError(409, "duration_differs", `it lasts ${full.duration.toFixed(2)} s and the draft ${low.duration.toFixed(2)} s: nothing was made final`);
  if (full.width * full.height <= low.width * low.height) throw new FinalError(409, "not_higher", `it is ${full.width}x${full.height}, not larger than the draft (${low.width}x${low.height}): nothing was made final`);
  await withProjectLock(plan.projectReal, async (fbDir) => {
    const state = await readDraftsState(plan.projectReal);
    const now = state.requests[plan.piece];
    // under the lock: an approval made while it was measured wins
    if (!isOpenRequest(now) || now.at !== req.at) throw new FinalError(409, "no_request", "another version of the piece was approved meanwhile: nothing was done");
    if (now.state === "ready" && now.readyFile === plan.fromRel) return;
    const { openedSeen: _o, openedAt: _a, ...rest } = now;
    state.requests[plan.piece] = { ...rest, state: "ready", readyFile: plan.fromRel };
    await writeDraftsState(fbDir, state);
    await appendLog(fbDir, { at: new Date().toISOString(), actor: "agent", action: "final_ready", from: req.file, file: plan.fromRel });
  });
  // it opens as the next review of the draft: the owner watches it there before approving it
  const draftReview = await reviewOfRel(plan.projectReal, approvedRel);
  const { prepareReview } = await import("./prepare.js");
  const prepared = await prepareReview(plan.srcAbs, { carry: false });
  if (draftReview) {
    // the same montage: the comments keep the state they had (closed ones stay closed, nothing re-opens)
    await carryComments(draftReview, prepared.dir, { keepState: true });
    const d = await readReview(draftReview);
    if (d.state !== "delivered" || !d.nextVideo) await setReviewState(draftReview, "delivered", { nextVideo: plan.srcAbs, force: true, actor: "agent" });
  }
  return { piece: plan.piece, draft: req.file, ready: true, file: plan.fromRel, review: prepared.review.id };
}

type CutList = NonNullable<DraftRequest["cuts"]>;

/** The cuts of a sidecar, contiguous pieces of one source joined; null when it has none. */
function cutList(tl: Timeline): CutList | null {
  const out: CutList = [];
  for (const c of primaryCuts(tl) ?? []) {
    const last = out[out.length - 1];
    if (last && last[0] === c.name && Math.abs(last[2] - c.start) < 0.05 && Math.abs(last[4] - c.srcStart) < 0.05) {
      last[2] = c.end;
      last[4] = c.srcEnd;
    } else out.push([c.name, c.start, c.end, c.srcStart, c.srcEnd]);
  }
  return out.length ? out : null;
}

/** Where two cut lists differ (0.1 s of tolerance), in words; null when they are the same montage. */
function cutsDiffer(approved: CutList, render: CutList | null): string | null {
  if (!render) return "its sidecar has no cuts";
  for (let i = 0; i < Math.max(approved.length, render.length); i++) {
    const a = approved[i], b = render[i];
    if (!a || !b || a[0] !== b[0] || [1, 2, 3, 4].some((k) => Math.abs((a[k] as number) - (b[k] as number)) > 0.1)) return `first difference at ${((a ?? b)![1]).toFixed(1)} s`;
  }
  return null;
}

/** The approved live version by its path, else by its name in the folders of the piece (e.g. anteriores/). */
async function whereRound(plan: Plan, rel: string): Promise<string> {
  const name = path.posix.basename(rel);
  for (const r of [rel, ...pieceSearchDirs(plan.dp.layout, plan.piece, "video").map((d) => `${d}/${name}`)]) {
    const real = await safeResolve(plan.projectReal, r);
    if (real.ok && (await lstatOrNull(path.join(plan.projectReal, ...r.split("/"))))?.isDirectory()) return r;
  }
  return rel;
}

async function findFresh(projectAbs: string, dp: DiscoveredProject, file: string): Promise<Plan> {
  // the manifest may have gained a pointer since the index read it: use the fresh one for `displaced`
  return makePlan(projectAbs, await withFreshManifest(await fsp.realpath(projectAbs), dp), file);
}

export async function withFreshManifest(projectReal: string, dp: DiscoveredProject): Promise<DiscoveredProject> {
  try {
    const st = await fsp.lstat(path.join(projectReal, dp.manifestFile!));
    if (st.isFile()) {
      const parsed = parseManifest(await fsp.readFile(path.join(projectReal, dp.manifestFile!)));
      if (parsed.ok) return { ...dp, manifest: parsed.manifest };
    }
  } catch {
    /* readManifestRaw reports it */
  }
  return dp;
}

// --------------------------------------------- reopen for changes (BL-127) ----

const vNN = (v: number | null) => (v == null ? "another version" : `v${String(v).padStart(2, "0")}`);

/**
 * Runs `fn` with the state of the final that `file` is, under the project lock (so an approval cannot change the pointer
 * meanwhile; the review lock is taken inside, the same order as approving). Writes nothing in `final/` nor in the manifest.
 */
async function withCurrentFinal(
  projectAbs: string,
  dp: DiscoveredProject,
  file: string,
  fn: (ctx: { projectReal: string; dp: DiscoveredProject; piece: string; state: FinalState; fbDir: string }) => Promise<FinalReopenResponse>,
): Promise<FinalReopenResponse> {
  if (dp.manifestError) throw new FinalError(409, "invalid_manifest", `the project manifest is invalid, fix it first (${dp.manifestError})`);
  if (dp.template !== "v1" || !dp.manifestFile) throw new FinalError(409, "template_required", "Adopt the template first: this project has no proyecto.json (run `frameback adopt <dir>`)");
  const lex = checkRelPath(file);
  if (!lex.ok || lex.rel === "") throw new FinalError(400, "invalid_path", lex.ok ? "file is required" : lex.reason);
  const { asset } = classify(lex.rel, { layout: dp.layout, template: dp.template });
  if (!asset || asset.artifact !== "video" || asset.sidecar || asset.version == null) throw new FinalError(400, "not_versioned", "only a versioned video (`…_vNN`) can be reopened");
  const projectReal = await fsp.realpath(projectAbs);
  const fbDir = (await plainDir(projectReal, FRAMEBACK_DIR, true))!;
  return serialize(projectReal, () =>
    withLock(fbDir, async () => {
      const fresh = await withFreshManifest(projectReal, dp);
      const state = await readFinalState(projectReal, fresh, asset.piece);
      if (!state || state.source !== lex.rel)
        throw new FinalError(409, "not_final", state ? `this version is no longer the final: ${vNN(state.version)} is` : "this version is not an approved final", { final: state?.source ?? null });
      return fn({ projectReal, dp: fresh, piece: asset.piece, state, fbDir });
    }),
  );
}

const storeConflict = (e: unknown): never => {
  if (e instanceof StoreError && e.code === "conflict") throw new FinalError(409, "newer_version", "a newer version was already delivered: comment on that one");
  throw e;
};

export async function appendLog(fbDir: string, line: Record<string, unknown>): Promise<void> {
  const log = await fsp.open(path.join(fbDir, PROJECT_LOG), FS.O_WRONLY | FS.O_APPEND | FS.O_CREAT | FS.O_NOFOLLOW, 0o644);
  try {
    await log.write(JSON.stringify(line) + "\n");
    await log.sync();
  } finally {
    await log.close();
  }
}

/** "Reopen for changes": the version that is the final goes back to review; the final copy stays the valid one. */
export async function reopenFinal(projectAbs: string, dp: DiscoveredProject, input: { file: string; principal: Principal }): Promise<FinalReopenResponse> {
  return withCurrentFinal(projectAbs, dp, input.file, async ({ projectReal, dp: fresh, piece, state, fbDir }) => {
    if (state.reopened) return { piece, final: state, changed: false };
    const reviewDir = await reviewDirOf(projectReal, state.source);
    if (!reviewDir) throw new FinalError(409, "review_missing", "this final has no review folder: open the video in Review first, then reopen it");
    const latest = Math.max(state.version ?? 0, (await newestVersion(projectReal, fresh, piece))?.version ?? 0);
    const { mark } = await markFinalReopened(reviewDir, { approvedAt: state.approvedAt, file: state.file, from: state.source, latest }).catch(storeConflict);
    // the log is a trace: the reopening already happened, so a full disk here does not undo it
    await appendLog(fbDir, { at: mark.at, actor: "human", principal: input.principal, action: "final-reopen", from: state.source, to: state.file }).catch(() => undefined);
    return { piece, final: { ...state, reopened: { at: mark.at, newer: null } }, changed: true };
  });
}

/** "Keep as final": ends the reopening. `evenIfNewer`: approving this same version again, which is an explicit choice. */
export async function keepFinal(projectAbs: string, dp: DiscoveredProject, input: { file: string; principal: Principal }, opts: { evenIfNewer?: boolean } = {}): Promise<FinalReopenResponse> {
  return withCurrentFinal(projectAbs, dp, input.file, async ({ projectReal, piece, state, fbDir }) => {
    if (!state.reopened) return { piece, final: state, changed: false };
    if (state.reopened.newer && !opts.evenIfNewer)
      throw new FinalError(409, "newer_version", `${state.reopened.newer} was delivered meanwhile: approve the version you want as final`, { newer: state.reopened.newer });
    const reviewDir = (await reviewDirOf(projectReal, state.source))!; // it holds the mark just read
    const { changed } = await clearFinalReopened(reviewDir, { file: state.file, from: state.source, approvedAt: state.approvedAt });
    await appendLog(fbDir, { at: new Date().toISOString(), actor: "human", principal: input.principal, action: "final-keep", from: state.source, to: state.file }).catch(() => undefined);
    return { piece, final: { ...state, reopened: null }, changed };
  });
}

// ------------------------------------------------------------------ routes ----

export interface FinalRoutesOptions extends FinalOptions {
  index: ProjectIndex | null;
  /** BL-105: called after a real (not dry-run) approval; failures are ignored (the approval is already done) */
  afterApprove?: (info: { abs: string; dp: DiscoveredProject; piece: string; artifact: string; from: string }) => Promise<void>;
  /** BL-127: the review of this video (absolute) is `reviewing` again (a cover change queued meanwhile is applied, BL-105) */
  afterReopen?: (videoAbs: string) => Promise<void>;
  /** BL-138: what the piece has scheduled on social networks, told when its final is reopened. Never throws */
  scheduledOf?: (project: { abs: string; dp: DiscoveredProject }, piece: string) => Promise<ScheduledOfPiece>;
}

const Body = z.object({
  path: z.string().min(1).max(4096),
  file: z.string().min(1).max(4096),
  acknowledgeOpen: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  seen: z.string().min(1).max(200).optional(),
  choice: z.string().max(20).nullable().optional(),
}).strict();

function send(res: Response, e: FinalError): void {
  res.status(e.status).json({ error: e.message, code: e.code, ...e.extra });
}

function fail(e: unknown, res: Response, next: (e: unknown) => void): void {
  if (res.headersSent) return;
  if (e instanceof FinalError) return send(res, e);
  const code = errno(e);
  if (code === "ENOSPC" || code === "EDQUOT") return send(res, new FinalError(507, "no_space", "the disk is full; nothing was changed"));
  if (code === "EACCES" || code === "EPERM" || code === "ELOOP" || code === "EROFS") return send(res, new FinalError(403, "forbidden", "the final folder is not writable"));
  next(e);
}

const ReopenBody = z.object({ path: z.string().min(1).max(4096), file: z.string().min(1).max(4096) }).strict();

/** Mounts POST /api/project/final, /final/reopen and /final/keep. Must be called before the `/api` catch-all; capabilities.ts maps it to `final.approve`. */
export function mountFinalRoutes(app: Express, opts: FinalRoutesOptions): void {
  app.post("/api/project/final", express.json({ limit: "16kb" }), (req: Request, res: Response, next) => {
    res.setHeader("Cache-Control", "no-store");
    const principal = (res.locals.principal as Principal | undefined) ?? "reviewer";
    // defense in depth: the app middleware already ran mayCall
    if (!can(principal, "final.approve")) return send(res, new FinalError(403, "forbidden", "not available for this access"));
    void (async () => {
      const body = Body.safeParse(req.body);
      if (!body.success) {
        const issue = body.error.issues[0];
        throw new FinalError(400, "invalid_path", `${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"}`);
      }
      const found = await resolveProject(opts.index, res, body.data.path);
      if (!found) return;
      const out = await approveFinal(found.abs, found.dp, { file: body.data.file, acknowledgeOpen: body.data.acknowledgeOpen, dryRun: body.data.dryRun, seen: body.data.seen, choice: body.data.choice, principal }, opts);
      if (opts.afterApprove && !("dryRun" in out) && !("requested" in out) && !noopApprovals.has(out) && (out.artifact === "cover-9x16" || out.artifact === "thumb-16x9" || out.artifact === "cover-4x5")) {
        await opts.afterApprove({ abs: found.abs, dp: found.dp, piece: out.piece, artifact: out.artifact, from: out.final.from }).catch(() => undefined);
      }
      res.json(out);
    })().catch((e) => fail(e, res, next));
  });

  for (const action of ["reopen", "keep"] as const) {
    app.post(`/api/project/final/${action}`, express.json({ limit: "16kb" }), (req: Request, res: Response, next) => {
      res.setHeader("Cache-Control", "no-store");
      const principal = (res.locals.principal as Principal | undefined) ?? "reviewer";
      if (!can(principal, "final.approve")) return send(res, new FinalError(403, "forbidden", "not available for this access"));
      void (async () => {
        const body = ReopenBody.safeParse(req.body);
        if (!body.success) throw new FinalError(400, "invalid_path", `${body.error.issues[0]?.path.join(".") || "body"}: ${body.error.issues[0]?.message ?? "invalid"}`);
        const found = await resolveProject(opts.index, res, body.data.path);
        if (!found) return;
        const out = await (action === "reopen" ? reopenFinal : keepFinal)(found.abs, found.dp, { file: body.data.file, principal });
        if (out.changed) await opts.afterReopen?.(path.join(found.abs, ...out.final.source.split("/"))).catch(() => undefined);
        res.json(action === "reopen" && opts.scheduledOf ? { ...out, scheduled: await opts.scheduledOf(found, out.piece) } : out);
      })().catch((e) => fail(e, res, next));
    });
  }
}

/**
 * BL-164: `frameback final deliver <file>` / MCP `frameback_deliver_final`: the project is the nearest folder up from the
 * file with a project manifest.
 */
export async function deliverFullRenderAt(fileAbs: string, opts: FinalOptions = {}): Promise<DeliverResponse> {
  const abs = path.resolve(fileAbs);
  for (let dir = path.dirname(abs); ; dir = path.dirname(dir)) {
    const names = await fsp.readdir(dir).catch(() => [] as string[]);
    if (MANIFEST_FILES.some((m) => names.includes(m))) {
      const dp = await projectAt(dir, path.basename(dir));
      if (!dp) break;
      return deliverFullRender(dir, dp, { file: POSIX(path.relative(dir, abs)) }, opts);
    }
    if (path.dirname(dir) === dir) break;
  }
  throw new FinalError(409, "template_required", "this file is not inside a project with a proyecto.json");
}
