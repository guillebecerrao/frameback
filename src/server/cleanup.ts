/**
 * EP-009 (BL-146): free the space of a finished piece. With an approved final, the versions BEFORE the approved one
 * (videos, covers, texts) go to the Trash after the owner's OK.
 *
 * The rule when something is not certain: it stays, and the screen says why. The manifest alone decides nothing: the final and
 * the version it came from must be on the disk, be of this piece and be equal.
 *
 * Always kept, whatever happens: the finals; the version each final came from and everything newer; any version that was
 * ever approved (its review, or the project log); a round where the owner chose a variant after the approval; files a link of
 * the project leads to, directly or through a folder;
 * and, because they are never candidates, sidecars, subtitles, reviews, comments, history, publishing records and any file
 * whose name does not follow the convention. An artifact without an approved final keeps every version.
 */
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import type { Express } from "express";
import { z } from "zod";
import {
  ARTIFACT_KEYS,
  FRAMEBACK_DIR,
  FREED_FILE,
  PIECE_RE,
  classify,
  pieceSearchDirs,
  readFreed,
  readReview,
  reviewDirForVideo,
  type ArtifactKey,
  type AssetName,
  type CleanupFile,
  type CleanupPlan,
  type CleanupResult,
  type DiscoveredProject,
  type FinalPointer,
  type FreedFile,
} from "../core/index.js";
import { blockersOf, type BusyDeps } from "./busy.js";
import { currentSource } from "./final-state.js";
import { hashFile } from "./hash-file.js";
import { FinalError, PROJECT_LOG, appendLog, lstatOrNull, plainDir, withFreshManifest, withProjectLock, writeFileSynced } from "./finals.js";
import { baseOf, pieceBaseOf } from "./piece-base.js";
import { resolveProject, type ProjectIndex } from "./projects.js";
import { parseBody, spaceRoute } from "./space-guard.js";
import { discard, stage, type StageItem, type Trash } from "./trash.js";
import { idOf, walk } from "./walk.js";

export type Removable = CleanupFile & { ino: number; mtimeMs: number; nlink: number };
/** An approved final and the version it was copied from, as found on the disk. */
export interface FinalPair {
  final: string;
  source: string;
  version: number;
  sig: string;
}
export interface PieceVersions {
  finals: ArtifactKey[];
  pairs: FinalPair[];
  noFinal: ArtifactKey[];
  remove: Removable[];
  keep: { file: string; why: string }[];
}

const KIND_OF = (a: ArtifactKey) => (a === "video" ? "video" : a === "post" ? "text" : "image");

/**
 * What the symlinks of the project lead to, by identity: a file, or a folder and so everything under it. `unreadable`: a link
 * Frameback could not follow (not a broken one, which leads to nothing), so it cannot tell what depends on it.
 */
export interface Linked {
  ids: Set<string>;
  unreadable: string | null;
}
export async function linkedFiles(projectReal: string): Promise<Linked> {
  const out: Linked = { ids: new Set(), unreadable: null };
  for (const w of await walk(projectReal)) {
    if (w.kind !== "link") continue;
    try {
      out.ids.add(idOf(await fsp.stat(path.join(projectReal, w.rel))));
    } catch (e) {
      if (!["ENOENT", "ENOTDIR", "ELOOP"].includes((e as NodeJS.ErrnoException).code ?? "")) out.unreadable ??= w.rel;
    }
  }
  return out;
}

/** Why the links of the project keep `file`; null = none leads to it nor to a folder above it. */
async function linkKeeps(projectReal: string, file: string, linked: Linked): Promise<string | null> {
  if (linked.unreadable) return `a link of the project cannot be read (${linked.unreadable}), so it may need it`;
  const segs = file.split("/");
  // up to the top of the disk: a link to a folder that contains the project reaches its files too
  for (let at = path.join(projectReal, ...segs), self = true; ; at = path.dirname(at), self = false) {
    if (linked.ids.has(idOf(await fsp.lstat(at)))) return self ? "another file of the project links to it" : "a link of the project leads to its folder";
    if (at === path.dirname(at)) return null;
  }
}

/** The lines of the project log that name an approved final (or cannot be read): a version they name was approved once. Throws if the log cannot be read. */
async function approvalsOf(projectReal: string): Promise<string[]> {
  const file = path.join(projectReal, FRAMEBACK_DIR, PROJECT_LOG);
  if (!(await lstatOrNull(file))) return [];
  return (await fsp.readFile(file, "utf8")).split("\n").filter((line) => {
    try {
      return String((JSON.parse(line) as { action?: unknown }).action).startsWith("final");
    } catch {
      return line !== "";
    }
  });
}

/**
 * The approved final and the version it came from, checked against the disk and the names: a manifest that was edited, or is
 * old, decides nothing. Returns the reason when something does not add up.
 */
async function approvedOf(projectReal: string, dp: DiscoveredProject, piece: string, artifact: ArtifactKey, base: string | null, pointer: FinalPointer): Promise<FinalPair | string> {
  const opts = { layout: dp.layout, template: dp.template };
  const plain = async (rel: string) => {
    if (!(await plainDir(projectReal, path.posix.dirname(rel), false).catch(() => null))) return null;
    const st = await lstatOrNull(path.join(projectReal, ...rel.split("/")));
    return st?.isFile() ? st : null;
  };
  const mine = (a: AssetName | null | undefined) => !!a && !a.sidecar && a.piece === piece && a.artifact === artifact && a.mediaKind === KIND_OF(artifact) && (!base || baseOf(a) === base);

  const final = classify(pointer.file, opts);
  if (final.class !== "final" || !mine(final.asset) || !final.asset!.final) return "the project manifest does not point to a final file of this piece";
  const copy = await plain(pointer.file);
  if (!copy?.size) return "its approved final is missing from the final folder";
  const from = await currentSource(projectReal, dp, piece, pointer.from, artifact);
  const source = classify(from, opts);
  if ((source.class !== "current" && source.class !== "previous") || !mine(source.asset) || source.asset!.version === null) return "the project manifest says the final came from something that is not a version of it";
  const original = await plain(from);
  if (!original) return "the version the final came from is not in the project, so Frameback cannot tell which ones are older";
  if (original.size !== copy.size) return "the final is not equal to the version the project manifest says it came from";
  const sig = (st: { size: number; mtimeMs: number; ino: number }) => [st.size, st.mtimeMs, st.ino].join(":");
  return { final: pointer.file, source: from, version: source.asset!.version, sig: `${sig(copy)}|${sig(original)}` };
}

/** Which versions of the piece could go and which stay, from the disk. `dp` with a fresh manifest. */
export async function pieceVersions(projectReal: string, dp: DiscoveredProject, piece: string, linked: Linked): Promise<PieceVersions> {
  const out: PieceVersions = { finals: [], pairs: [], noFinal: [], remove: [], keep: [] };
  if (dp.template !== "v1" || dp.manifestError) return out;
  const base = await pieceBaseOf(projectReal, dp, piece);
  const pointers = (dp.manifest?.finals?.[piece] ?? {}) as Partial<Record<ArtifactKey, FinalPointer>>;

  const approvals = await approvalsOf(projectReal).catch(() => null);

  for (const artifact of ARTIFACT_KEYS) {
    const versions: Removable[] = [];
    for (const dir of new Set(pieceSearchDirs(dp.layout, piece, artifact))) {
      const abs = await plainDir(projectReal, dir, false).catch(() => null);
      for (const name of abs ? await fsp.readdir(abs) : []) {
        const file = `${dir}/${name}`;
        const { class: cls, asset } = classify(file, { layout: dp.layout, template: dp.template });
        if ((cls !== "current" && cls !== "previous") || !asset || asset.sidecar || asset.final || asset.version === null) continue;
        if (asset.piece !== piece || asset.artifact !== artifact || asset.mediaKind !== KIND_OF(artifact) || (base && baseOf(asset) !== base)) continue;
        const st = await lstatOrNull(path.join(abs!, name));
        if (st?.isFile()) versions.push({ file, artifact, version: asset.version, size: st.size, ino: st.ino, mtimeMs: st.mtimeMs, nlink: st.nlink });
      }
    }
    const pointer = pointers[artifact];
    if (!pointer?.from) {
      if (versions.length) out.noFinal.push(artifact);
      continue;
    }
    const approved = await approvedOf(projectReal, dp, piece, artifact, base, pointer);
    if (typeof approved === "string") {
      out.keep.push(...versions.map((v) => ({ file: v.file, why: approved })));
      continue;
    }
    out.pairs.push(approved);
    out.finals.push(artifact);
    for (const v of versions.sort((a, b) => a.version - b.version || (a.file < b.file ? -1 : 1))) {
      const why =
        v.file === approved.source ? "the final came from it"
        : v.version === approved.version ? "it is of the same round as the one the final came from"
        : v.version > approved.version ? "it is newer than the final"
        : approvals === null ? "the project log cannot be read, so it may have been a final before"
        : approvals.some((line) => line.includes(path.posix.basename(v.file))) ? "it was approved as final before"
        : v.nlink > 1 ? "it shares its data with another file, so removing it frees nothing"
        : ((await linkKeeps(projectReal, v.file, linked)) ?? (await reviewKeeps(projectReal, v.file, pointer)));
      if (why) out.keep.push({ file: v.file, why });
      else out.remove.push(v);
    }
  }
  return out;
}

/** What the version's own review says about keeping it; null = nothing. */
async function reviewKeeps(projectReal: string, file: string, pointer: FinalPointer): Promise<string | null> {
  const dir = reviewDirForVideo(path.join(projectReal, ...file.split("/")));
  if (!(await lstatOrNull(path.join(dir, "review.json")))) return null;
  const review = await readReview(dir).catch(() => null);
  if (!review) return "its review cannot be read";
  if (review.approvedFinal) return "it was approved as final before";
  if (review.choice && review.choice.at > pointer.at) return "you chose a variant of it after approving the final";
  return null;
}

const hashOf = (files: Removable[], pointers: unknown, pairs: FinalPair[]) => createHash("sha256").update(JSON.stringify([files.map((f) => [f.file, f.size, f.mtimeMs, f.ino]), pointers ?? null, pairs])).digest("hex");

export const toItem = (f: Removable): StageItem => ({ rel: f.file, ino: f.ino, size: f.size, mtimeMs: f.mtimeMs });

/** `ia_calle – freed by Frameback 2026-12-20 10.15.07` (names a person finds in the Trash; no `/` nor `:`). */
export function trashNameOf(dp: DiscoveredProject, now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const day = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  return `${path.posix.basename(dp.path).slice(0, 80)} – freed by Frameback ${day} ${p(now.getHours())}.${p(now.getMinutes())}.${p(now.getSeconds())}`;
}

export interface CleanupDeps extends BusyDeps {
  trash: Trash;
}

async function planOf(projectReal: string, dp: DiscoveredProject, piece: string, linked: Linked) {
  const fresh = await withFreshManifest(projectReal, dp);
  const v = await pieceVersions(projectReal, fresh, piece, linked);
  return { ...v, planHash: hashOf(v.remove, fresh.manifest?.finals?.[piece], v.pairs) };
}

export async function cleanupPlan(abs: string, dp: DiscoveredProject, piece: string, deps: CleanupDeps): Promise<CleanupPlan> {
  const projectReal = await fsp.realpath(abs);
  const [unavailable, blockers, v] = await Promise.all([deps.trash.unavailable(), blockersOf(abs, dp, deps, piece), linkedFiles(projectReal).then((l) => planOf(projectReal, dp, piece, l))]);
  return {
    piece,
    unavailable,
    blockers,
    finals: v.finals,
    remove: v.remove.map(({ file, artifact, version, size }) => ({ file, artifact, version, size })),
    bytes: v.remove.reduce((n, f) => n + f.size, 0),
    keep: v.keep,
    noFinal: v.noFinal,
    planHash: v.planHash,
  };
}

/** Throws the first reason why not. */
export async function assertFree(abs: string, dp: DiscoveredProject, deps: CleanupDeps, piece?: string): Promise<void> {
  const unavailable = await deps.trash.unavailable();
  if (unavailable) throw new FinalError(501, "unavailable", unavailable);
  const blockers = await blockersOf(abs, dp, deps, piece);
  if (blockers.length) throw new FinalError(409, "busy", blockers[0].message, { blockers });
}

export async function cleanup(abs: string, dp: DiscoveredProject, input: { piece: string; planHash: string; principal: string }, deps: CleanupDeps): Promise<CleanupResult> {
  const projectReal = await fsp.realpath(abs);
  await assertFree(abs, dp, deps, input.piece);
  const linked = await linkedFiles(projectReal); // reads every folder: not under the lock
  const now = new Date();
  const at = now.toISOString();
  // the bytes, not only the sizes: the version the final came from decides everything else
  for (const p of (await planOf(projectReal, dp, input.piece, linked)).pairs) {
    const [a, b] = await Promise.all([p.final, p.source].map((f) => hashFile(path.join(projectReal, ...f.split("/")))));
    if (a !== b) throw new FinalError(409, "final_differs", `nothing was moved: ${path.posix.basename(p.final)} is not equal to ${path.posix.basename(p.source)}, the version the project says it came from. Approve the final again first`);
  }
  const { staged, files } = await withProjectLock(projectReal, async () => {
    await assertFree(abs, dp, deps, input.piece); // again: a round may have been sent while waiting for the lock
    const plan = await planOf(projectReal, dp, input.piece, linked);
    if (plan.planHash !== input.planHash) throw new FinalError(409, "plan_stale", "the files changed since you looked: nothing was moved. Look at the list again");
    if (!plan.remove.length) throw new FinalError(409, "nothing_to_free", "there is nothing to free in this piece");
    const files = plan.remove.map((f) => f.file);
    const log = { at, actor: "human", principal: input.principal, action: "cleanup", piece: input.piece, removed: files, bytes: plan.remove.reduce((n, f) => n + f.size, 0) };
    return { staged: await stage(projectReal, trashNameOf(dp, now), plan.remove.map(toItem), { by: "cleanup", at, named: files, log }), files: plan.remove };
  });
  const { recorded } = await discard(staged, deps.trash);
  const removed = files.map((f) => f.file);
  const bytes = files.reduce((n, f) => n + f.size, 0);
  return { piece: input.piece, removed, bytes, trashName: staged.name, recorded };
}

const Body = z.object({ path: z.string().min(1).max(4096), piece: z.string().regex(PIECE_RE), planHash: z.string().regex(/^[0-9a-f]{64}$/), confirm: z.literal(true) }).strict();

export function mountCleanupRoutes(app: Express, deps: CleanupDeps & { index: ProjectIndex | null }): void {
  spaceRoute(app, "get", "/api/project/cleanup", async (req, res) => {
    const piece = String(req.query.piece ?? "");
    if (!PIECE_RE.test(piece)) throw new FinalError(400, "invalid_request", "piece: invalid");
    const found = await resolveProject(deps.index, res, req.query.path);
    if (found) return cleanupPlan(found.abs, found.dp, piece, deps);
  });
  spaceRoute(app, "post", "/api/project/cleanup", async (req, res) => {
    const body = parseBody(Body, req.body);
    const found = await resolveProject(deps.index, res, body.path);
    if (found) return cleanup(found.abs, found.dp, { piece: body.piece, planHash: body.planHash, principal: String(res.locals.principal) }, deps);
  });
}
