/**
 * Publishing asset reviews on the server (EP-004 P2, BL-058; PROTOCOL §10). Opening/creating the review of an artifact +
 * version (variants detected by name, own version counter, carry-over from the previous version of the same artifact),
 * the `ReviewBundle.asset` view, and the media + choice routes.
 *
 * Security (PROTOCOL §10.6): every file path comes from the review manifest, never from the client, and is resolved
 * inside the project the review dir belongs to (or the review's folder for a loose asset) with `safeResolve` (no `..`,
 * no symlink escape), then opened with O_NOFOLLOW and re-checked (`openedInside`). Images are served only when the
 * extension is `jpg|jpeg|png|webp` AND the magic bytes agree (svg never: 415); the post text only as
 * `text/plain; charset=utf-8`. Sizes are bounded (40 MB per image, 64 KB per post). `nosniff` and a sandboxing CSP always.
 */
import { promises as fs, constants as fsc, createReadStream } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream";
import express, { type Express, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import {
  IMAGE_CONTENT_TYPES,
  MAX_ASSET_IMAGE_BYTES,
  POST_LIMITS,
  SCHEMA_VERSION,
  artifactBaseOf,
  carryComments,
  chainContext,
  createAssetReview,
  fingerprintVideo,
  imageSize,
  imageTypeOfExt,
  parseAssetName,
  parsePost,
  readOwnerEdit,
  readReview,
  relToReview,
  reviewDirForVideo,
  reviewExists,
  reviewableAssetName,
  safeResolve,
  sameVideo,
  setChoice,
  sniffImage,
  subjectKindOf,
  updateAssetSubject,
  validateAssetAnchor,
  validateChoice,
  validateCommentRequest,
  variantIdOf,
  type Anchor,
  type AssetName,
  type AssetView,
  type CommentRequest,
  type ImageVariant,
  type PostBlock,
  type Review,
  type ReviewBundle,
  type ReviewSubject,
  type VideoFingerprint,
} from "../core/index.js";
import { openedInside } from "./files.js";
import { InvalidVideoError, VideoChangedError, type PrepareOptions, type PreparedReview } from "./prepare.js";
import type { Registry, RegistryEntry } from "./registry.js";
import { sendWritten } from "./seq.js";

/** Bytes read from the start of an image to sniff its type and size. */
const HEAD_BYTES = 64 * 1024;

/** An asset problem the routes answer with (status + stable code). */
export class AssetHttpError extends Error {
  constructor(public status: number, message: string, public code: string) {
    super(message);
  }
}

// ------------------------------------------------------------------ confinement --

/**
 * Root the files of an asset review must stay in: the project of the folder the review dir hangs from
 * (`<files>/review/<stem>/`; manifest or template, `chainContext`), else that folder itself (a loose asset). Derived
 * from the review dir, never from a path stored in the manifest.
 */
export async function assetRootOf(reviewDir: string): Promise<string | null> {
  const filesDir = path.dirname(path.dirname(path.resolve(reviewDir)));
  const ctx = await chainContext(path.join(filesDir, "_"));
  if (ctx) return ctx.root;
  return fs.realpath(filesDir).catch(() => null);
}

export type StoredFile = { ok: true; abs: string; root: string } | { ok: false; status: 403 | 404; reason: string };

/** A path stored in the review manifest (relative to the review dir), confined to `assetRootOf`. */
export async function resolveStoredFile(reviewDir: string, rel: string): Promise<StoredFile> {
  const root = await assetRootOf(reviewDir);
  if (!root) return { ok: false, status: 404, reason: "not found" };
  if (typeof rel !== "string" || rel.includes("\0") || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.includes("\\")) {
    return { ok: false, status: 403, reason: "outside the project" };
  }
  const realDir = await fs.realpath(reviewDir).catch(() => null);
  if (!realDir) return { ok: false, status: 404, reason: "not found" };
  const abs = path.resolve(realDir, rel);
  const inRoot = path.relative(root, abs);
  if (!inRoot || inRoot.startsWith("..") || path.isAbsolute(inRoot)) return { ok: false, status: 403, reason: "outside the project" };
  const r = await safeResolve(root, inRoot.split(path.sep).join("/"));
  if (!r.ok) return { ok: false, status: r.status === 403 ? 403 : 404, reason: r.status === 403 ? "outside the project" : "not found" };
  return { ok: true, abs: r.abs, root };
}

type Probe = { ok: true; size: number; type: keyof typeof IMAGE_CONTENT_TYPES; width: number | null; height: number | null } | { ok: false; status: 404 | 413 | 415; reason: string };

/** Is this (already confined) file an image we serve? Extension AND magic bytes, size ≤ 40 MB. */
async function probeImage(abs: string): Promise<Probe> {
  const promised = imageTypeOfExt(path.extname(abs).slice(1));
  if (!promised) return { ok: false, status: 415, reason: "only jpg, jpeg, png and webp images are shown (never svg)" };
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(abs, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0));
  } catch {
    return { ok: false, status: 404, reason: "not found" };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, status: 404, reason: "not found" };
    if (st.size > MAX_ASSET_IMAGE_BYTES) return { ok: false, status: 413, reason: "image larger than 40 MB" };
    const buf = Buffer.alloc(Math.min(HEAD_BYTES, st.size));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead);
    if (sniffImage(head) !== promised) return { ok: false, status: 415, reason: `not a real ${path.extname(abs).slice(1)} image` };
    const size = imageSize(head);
    return { ok: true, size: st.size, type: promised, width: size?.width ?? null, height: size?.height ?? null };
  } finally {
    await fh.close().catch(() => {});
  }
}

// ------------------------------------------------------------------- open/create --

interface ScannedVariant {
  id: string;
  abs: string;
  fingerprint: VideoFingerprint | null;
  width: number | null;
  height: number | null;
  problem: string | null;
}

/** The variants of one artifact + version in `filesDir`, by name (PROTOCOL §10.1). */
async function scanVariants(filesDir: string, cur: AssetName, warnings: string[]): Promise<ScannedVariant[]> {
  const base = artifactBaseOf(cur);
  const names = (await fs.readdir(filesDir).catch(() => [] as string[])).sort();
  const out = new Map<string, ScannedVariant>();
  for (const name of names) {
    const parsed = parseAssetName(name);
    if (!parsed.ok || artifactBaseOf(parsed.asset) !== base || parsed.asset.version !== cur.version || parsed.asset.final) continue;
    const asset = reviewableAssetName(name);
    if (!asset) {
      warnings.push(`${name}: only jpg, jpeg, png and webp images can be reviewed (never svg); it is not part of the set`);
      continue;
    }
    const id = variantIdOf(asset)!;
    if (out.has(id)) {
      throw new InvalidVideoError(`${name} and ${path.basename(out.get(id)!.abs)} are both variant '${id}': do not mix a lettered and an unlettered file in one artifact + version`);
    }
    const abs = path.join(filesDir, name);
    const st = await fs.lstat(abs).catch(() => null);
    if (!st?.isFile()) continue; // symlinks and folders are never variants
    const probe = await probeImage(abs);
    out.set(id, {
      id,
      abs,
      fingerprint: await fingerprintVideo(abs).catch(() => null),
      width: probe.ok ? probe.width : null,
      height: probe.ok ? probe.height : null,
      problem: probe.ok ? null : `${name}: ${probe.reason}; it will show as a missing file`,
    });
  }
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Review dir of the previous version of this artifact (own counter): `review/<artifact>_vMM` with the highest MM < NN in the piece's folders. */
async function findPreviousAssetReviewDir(file: string, cur: AssetName): Promise<string | null> {
  const ctx = await chainContext(file);
  if (!ctx || cur.version == null) return null;
  const base = artifactBaseOf(cur);
  const re = /^(.+)_v([0-9]{2,})$/;
  let best: { n: number; dirs: string[] } | null = null;
  for (const dirRel of ctx.dirs) {
    const r = dirRel === "" ? { ok: true as const, abs: ctx.root } : await safeResolve(ctx.root, dirRel);
    if (!r.ok) continue;
    const reviewsRoot = path.join(r.abs, "review");
    const names = await fs.readdir(reviewsRoot).catch(() => [] as string[]);
    for (const name of names) {
      const m = re.exec(name);
      if (!m || m[1] !== base) continue;
      const n = Number(m[2]);
      if (n >= cur.version) continue;
      const dir = path.join(reviewsRoot, name);
      if (!(await reviewExists(dir))) continue;
      const real = await fs.realpath(dir).catch(() => "");
      if (!real.startsWith(ctx.root + path.sep)) continue;
      if (!best || n > best.n) best = { n, dirs: [dir] };
      else if (n === best.n && !best.dirs.includes(dir)) best.dirs.push(dir);
    }
  }
  return best && best.dirs.length === 1 ? best.dirs[0] : null; // the same version in two folders: never guess
}

/**
 * Open (or create) the review of a publishing asset: the image-set of its artifact + version (every variant found by
 * name) or the post text. A new review carries the open comments of the previous version of the same artifact. On an
 * existing review, variants that appeared are added and files that were missing get their fingerprint; a variant that
 * CHANGED under review is refused (`VideoChangedError`, 409) unless `force` re-adopts it (`review.video_adopted`).
 */
export async function prepareAssetReview(file: string, opts: PrepareOptions = {}): Promise<PreparedReview> {
  const abs = path.resolve(file);
  const st = await fs.stat(abs).catch(() => null);
  if (!st?.isFile()) throw new InvalidVideoError(`asset not found: ${abs}`);
  const asset = reviewableAssetName(path.basename(abs));
  if (!asset) throw new InvalidVideoError(`${path.basename(abs)} is not a reviewable asset (a versioned cover/thumb jpg, jpeg, png or webp, or a _post_vNN.md)`);
  const dir = reviewDirForVideo(abs);
  const filesDir = path.dirname(abs);
  const warnings: string[] = [];

  let subject: ReviewSubject;
  let primary: { file: string; fingerprint: VideoFingerprint | null; width: number | null; height: number | null };
  if (asset.artifact === "post") {
    if (st.size > POST_LIMITS.maxBytes) warnings.push(`${path.basename(abs)} is larger than 64 KB: it cannot be shown`);
    const fp = await fingerprintVideo(abs).catch(() => null);
    subject = { kind: "post", file: relToReview(dir, abs), fingerprint: fp };
    primary = { file: subject.file, fingerprint: fp, width: null, height: null };
  } else {
    const scanned = await scanVariants(filesDir, asset, warnings);
    if (!scanned.length) throw new InvalidVideoError(`${path.basename(abs)}: no image of this artifact + version can be reviewed`);
    if (scanned.every((v) => v.problem)) throw new InvalidVideoError(`${path.basename(abs)}: none of its variants is a real jpg, png or webp image`);
    for (const v of scanned) if (v.problem) warnings.push(v.problem);
    const variants: ImageVariant[] = scanned.map((v) => ({ id: v.id, file: relToReview(dir, v.abs), fingerprint: v.fingerprint, width: v.width, height: v.height }));
    subject = { kind: "image-set", artifact: asset.artifact as Extract<ReviewSubject, { kind: "image-set" }>["artifact"], variants };
    const first = scanned.find((v) => !v.problem) ?? scanned[0];
    primary = { file: relToReview(dir, first.abs), fingerprint: first.fingerprint, width: first.width, height: first.height };
  }

  const t = new Date().toISOString();
  const draft: Review = {
    schemaVersion: SCHEMA_VERSION,
    id: path.basename(dir),
    video: { file: primary.file, fingerprint: primary.fingerprint, duration: null, fps: null, width: primary.width, height: primary.height },
    subject,
    choice: null,
    timeline: null,
    script: null,
    state: "reviewing",
    round: 1,
    previous: null,
    nextVideo: null,
    createdAt: t,
    submittedAt: null,
    updatedAt: t,
  };
  let { review, created } = await createAssetReview(dir, draft);
  if (!created) review = await refreshSubject(dir, review, subject, !!opts.force, warnings);

  let carried = 0;
  if (created && opts.carry !== false) {
    const prev = opts.carryFrom && path.resolve(opts.carryFrom) !== dir ? opts.carryFrom : await findPreviousAssetReviewDir(abs, asset);
    if (prev && (await reviewExists(prev))) {
      carried = (await carryComments(prev, dir)).length;
      review = await readReview(dir);
    }
  }
  return { dir, review, created, carried, warnings };
}

/** Merge what is on disk now into an existing asset review (see `prepareAssetReview`). */
async function refreshSubject(dir: string, review: Review, found: ReviewSubject, force: boolean, warnings: string[]): Promise<Review> {
  const stored = review.subject;
  if (!stored || stored.kind === "video" || stored.kind !== found.kind) throw new InvalidVideoError(`${review.id} is not a ${found.kind} review`);
  const changed: string[] = [];
  const adopted: unknown[] = [];
  const fresh = async (rel: string, old: VideoFingerprint | null | undefined): Promise<VideoFingerprint | null | undefined> => {
    const r = await resolveStoredFile(dir, rel);
    const now = r.ok ? await fingerprintVideo(r.abs).catch(() => null) : null;
    if (!now) return old ?? null; // a missing (or unreachable) file is not a change
    if (!old) return now;
    if (sameVideo(old, now)) return old;
    changed.push(path.basename(rel));
    if (!force) return old;
    adopted.push({ file: rel, previous: old, current: now });
    return now;
  };
  let next: ReviewSubject;
  if (stored.kind === "post") {
    next = { ...stored, fingerprint: await fresh(stored.file, stored.fingerprint) };
  } else {
    const variants: ImageVariant[] = [];
    for (const v of stored.variants) variants.push({ ...v, fingerprint: await fresh(v.file, v.fingerprint) });
    const known = new Set(variants.map((v) => v.id));
    const files = new Set(variants.map((v) => v.file));
    for (const v of (found as Extract<ReviewSubject, { kind: "image-set" }>).variants) {
      if (known.has(v.id) || files.has(v.file)) continue;
      variants.push(v);
      warnings.push(`variant ${v.id} (${path.basename(v.file)}) appeared and was added to the review`);
    }
    next = { ...stored, variants: variants.sort((a, b) => a.id.localeCompare(b.id)) };
  }
  if (changed.length && !force) {
    throw new VideoChangedError(
      `${changed.join(", ")} changed after it was opened for review, so its comments may no longer match. ` +
        `Deliver the new version as the next vNN instead, or re-run with --force to keep reviewing the files as they are now.`,
    );
  }
  if (adopted.length) warnings.push(`${changed.join(", ")} changed since it was opened; re-adopted the current file(s) (--force). Existing comments may not match.`);
  const subject = next;
  return updateAssetSubject(dir, (r) => {
    const primaryFp = subject.kind === "post" ? subject.fingerprint : subject.kind === "image-set" ? subject.variants.find((v) => v.file === r.video.file)?.fingerprint : null;
    return { subject, video: { ...r.video, fingerprint: primaryFp ?? r.video.fingerprint ?? null }, adopted };
  });
}

// ------------------------------------------------------------------------ views --

/** The parsed post text of a post review, or null when it cannot be read. */
export async function readPostOf(reviewDir: string, review: Review): Promise<{ blocks: PostBlock[]; warnings: string[] } | { error: NonNullable<Extract<AssetView, { kind: "post" }>["error"]> }> {
  if (review.subject?.kind !== "post") return { error: { code: "missing", reason: "not a post review" } };
  const r = await resolveStoredFile(reviewDir, review.subject.file);
  if (!r.ok || path.extname(r.abs).toLowerCase() !== ".md") return { error: { code: "missing", reason: "the post file is missing" } };
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(r.abs, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0));
  } catch {
    return { error: { code: "missing", reason: "the post file is missing" } };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { error: { code: "missing", reason: "the post file is missing" } };
    if (st.size > POST_LIMITS.maxBytes) return { error: { code: "too_large", reason: "the post text is larger than 64 KB" } };
    const parsed = parsePost(await fh.readFile());
    if (!parsed.ok) return { error: { code: parsed.code, reason: parsed.reason } };
    return { blocks: parsed.blocks, warnings: parsed.warnings };
  } finally {
    await fh.close().catch(() => {});
  }
}

/** `ReviewBundle.asset` for an image-set or post review; null for a video review. */
export async function buildAssetView(rid: string, reviewDir: string, review: Review): Promise<AssetView | null> {
  const subject = review.subject;
  const base = `/media/${encodeURIComponent(rid)}/asset`;
  if (!subject || subject.kind === "video") return null;
  if (subject.kind === "image-set") {
    const variants = await Promise.all(
      subject.variants.map(async (v) => {
        const r = await resolveStoredFile(reviewDir, v.file);
        const probe = r.ok ? await probeImage(r.abs) : null;
        return {
          id: v.id,
          name: path.posix.basename(v.file.split("\\").join("/")),
          url: `${base}/${v.id}`,
          missing: !probe?.ok,
          width: v.width ?? (probe?.ok ? probe.width : null),
          height: v.height ?? (probe?.ok ? probe.height : null),
        };
      }),
    );
    return { kind: "image-set", artifact: subject.artifact, variants, choice: review.choice ?? null };
  }
  const post = await readPostOf(reviewDir, review);
  return {
    kind: "post",
    name: path.posix.basename(subject.file.split("\\").join("/")),
    url: `${base}/post`,
    blocks: "blocks" in post ? post.blocks : [],
    warnings: "blocks" in post ? post.warnings : [],
    edited: await readOwnerEdit(reviewDir),
    error: "error" in post ? post.error : null,
  };
}

/**
 * Versions of the artifact (one row per version: its primary file), oldest first. BL-096: the whole chain, i.e. the
 * folder of the review plus its `anteriores/` (or, for a review of an archived version, the folder above); a version
 * present in both counts once, the one next to the review first.
 */
export async function assetVersions(entry: RegistryEntry, registry: Registry): Promise<ReviewBundle["versions"]> {
  const cur = reviewableAssetName(path.basename(entry.videoPath));
  if (!cur) return [];
  const dir = path.dirname(entry.videoPath);
  const base = artifactBaseOf(cur);
  // the folder of the review first, then the rest of the chain: next to the video / its anteriores/ (old layout) and
  // publicacion/<artifact>/ + anteriores/publicacion/<artifact>/ (BL-104)
  const archive = path.basename(dir) === "anteriores";
  const dirs = [dir, archive ? path.dirname(dir) : path.join(dir, "anteriores")];
  const ctx = await chainContext(entry.videoPath);
  if (ctx) for (const rel of ctx.dirs) if (rel !== "") dirs.push(path.join(ctx.root, ...rel.split("/")));
  const byVersion = new Map<number, string>(); // version -> absolute path
  for (const d of dirs) {
    for (const name of (await fs.readdir(d).catch(() => [] as string[])).sort()) {
      const a = reviewableAssetName(name);
      if (!a || artifactBaseOf(a) !== base || a.version == null) continue;
      if (!byVersion.has(a.version)) byVersion.set(a.version, path.join(d, name));
    }
  }
  if (cur.version != null && !byVersion.has(cur.version)) byVersion.set(cur.version, entry.videoPath); // EP-009: its files were freed
  const currentDir = entry.reviewDir;
  return Promise.all(
    [...byVersion.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(async ([, abs]) => ({
        name: path.basename(abs),
        rid: registry.byVideo(abs)?.rid ?? null,
        isCurrent: reviewDirForVideo(abs) === currentDir,
        ...(cur.artifact === "post" && (await readOwnerEdit(reviewDirForVideo(abs))) ? { edited: true } : {}),
      })),
  );
}

// ------------------------------------------------------------------- validation --

/**
 * Does a new or changed anchor / request fit the subject of the review (PROTOCOL §10.3, §10.5)? Throws
 * `AssetHttpError(400, invalid_target | invalid_request)`. `anchor`/`request` undefined = not part of this change.
 */
export async function assertFitsSubject(reviewDir: string, review: Review, anchor: Anchor | undefined, request: CommentRequest | null | undefined): Promise<void> {
  if (anchor) {
    const needsPost = review.subject?.kind === "post" && anchor.target?.kind === "copy";
    const post = needsPost ? await readPostOf(reviewDir, review) : null;
    const problem = validateAssetAnchor(review, anchor, post && "blocks" in post ? post.blocks : null);
    if (problem) throw new AssetHttpError(400, problem.reason, problem.code);
  }
  if (request !== undefined) {
    const problem = validateCommentRequest(review, request);
    if (problem) throw new AssetHttpError(400, problem.reason, problem.code);
  }
}

export const isAssetReview = (review: Pick<Review, "subject">): boolean => subjectKindOf(review) !== "video";

// ----------------------------------------------------------------------- routes --

const ChoiceBody = z.object({ variant: z.string().max(16).nullable() });
const VARIANT_PARAM = /^[a-z]$/;

export interface AssetRouteOptions {
  /** BL-105: after an owner / local choice of a variant (never a reviewer's): the cover of the video follows. Best effort. */
  onChoice?: (entry: RegistryEntry, review: Review) => Promise<void>;
  /** the registered review of `:rid` if this principal may reach it (the app's `entryOf`: 404 out of a reviewer's scope) */
  entryOf: (req: Request) => RegistryEntry;
}

/** Mounts `POST /api/reviews/:rid/choice` and `GET /media/:rid/asset/:variant|post`. Before the `/api` and `/media` catch-alls. */
export function mountAssetRoutes(app: Express, opts: AssetRouteOptions): void {
  const route =
    (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    (req, res, next) => {
      fn(req, res).catch(next);
    };

  app.post(
    "/api/reviews/:rid/choice",
    express.json({ limit: "4kb" }),
    route(async (req, res) => {
      const entry = opts.entryOf(req);
      const body = ChoiceBody.safeParse(req.body);
      if (!body.success) throw new AssetHttpError(400, "expected {variant: <letter> | null}", "invalid_choice");
      const review = await readReview(entry.reviewDir);
      const problem = validateChoice(review, body.data.variant);
      if (problem) throw new AssetHttpError(400, problem.reason, problem.code);
      const updated = await setChoice(entry.reviewDir, body.data.variant);
      // BL-105: a reviewer link may choose (as before) but never marks a pending change on the video
      if (opts.onChoice && body.data.variant && (res.locals.principal ?? "reviewer") !== "reviewer") await opts.onChoice(entry, updated).catch(() => undefined);
      await sendWritten(res, entry.reviewDir, updated);
    }),
  );

  app.get(
    "/media/:rid/asset/:variant",
    route(async (req, res) => {
      const entry = opts.entryOf(req);
      const which = String(req.params.variant);
      res.setHeader("X-Content-Type-Options", "nosniff");
      const review = await readReview(entry.reviewDir);
      const subject = review.subject;
      if (which === "post") {
        if (subject?.kind !== "post") throw new AssetHttpError(404, "this review has no post text", "not_found");
        return sendStoredPost(req, res, entry.reviewDir, subject.file);
      }
      if (!VARIANT_PARAM.test(which) || subject?.kind !== "image-set") throw new AssetHttpError(404, `no variant '${which}' in this review`, "not_found");
      const variant = subject.variants.find((v) => v.id === which);
      if (!variant) throw new AssetHttpError(404, `no variant '${which}' in this review`, "not_found");
      return sendStoredImage(req, res, entry.reviewDir, variant.file);
    }),
  );
}

function cacheControlOf(res: Response): string {
  return String(res.getHeader("Cache-Control") ?? "private, no-cache"); // share mode sets no-store for remotes
}

function safeFilename(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "file";
}

async function openConfined(reviewDir: string, rel: string): Promise<{ fh: fs.FileHandle; abs: string; size: number }> {
  const r = await resolveStoredFile(reviewDir, rel);
  if (!r.ok) throw new AssetHttpError(r.status, r.status === 403 ? "outside the project" : "file not found", r.status === 403 ? "outside_root" : "not_found");
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(r.abs, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new AssetHttpError(403, "symlinks are not followed", "outside_root");
    throw new AssetHttpError(404, "file not found", "not_found");
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new AssetHttpError(404, "file not found", "not_found");
    if (!(await openedInside(fh.fd, st, r.root, r.abs))) throw new AssetHttpError(403, "the file moved while it was opened", "outside_root");
    return { fh, abs: r.abs, size: st.size };
  } catch (e) {
    await fh.close().catch(() => {});
    throw e;
  }
}

async function sendStoredImage(req: Request, res: Response, reviewDir: string, rel: string): Promise<void> {
  const promised = imageTypeOfExt(path.extname(rel).slice(1));
  if (!promised) throw new AssetHttpError(415, "only jpg, jpeg, png and webp images are shown (never svg)", "unsupported_media");
  const { fh, abs, size } = await openConfined(reviewDir, rel);
  let handedOff = false;
  try {
    // the extension of the real file (after symlinks inside the project) must promise an image too
    if (imageTypeOfExt(path.extname(abs).slice(1)) !== promised) throw new AssetHttpError(415, "only jpg, jpeg, png and webp images are shown (never svg)", "unsupported_media");
    if (size > MAX_ASSET_IMAGE_BYTES) throw new AssetHttpError(413, "image larger than 40 MB", "too_large");
    const head = Buffer.alloc(Math.min(16, size));
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    if (sniffImage(head.subarray(0, bytesRead)) !== promised) throw new AssetHttpError(415, `not a real ${path.extname(rel).slice(1)} image`, "unsupported_media");
    res.setHeader("Content-Type", IMAGE_CONTENT_TYPES[promised]);
    res.setHeader("Content-Length", String(size));
    res.setHeader("Content-Disposition", `inline; filename="${safeFilename(path.basename(abs))}"`);
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader("Cache-Control", cacheControlOf(res));
    if (req.method === "HEAD" || size === 0) return void res.end();
    if (res.destroyed || req.socket.destroyed) return;
    const stream = createReadStream("", { fd: fh, start: 0, end: size - 1, autoClose: true });
    handedOff = true;
    pipeline(stream, res, () => undefined);
  } finally {
    if (!handedOff) await fh.close().catch(() => {});
  }
}

async function sendStoredPost(req: Request, res: Response, reviewDir: string, rel: string): Promise<void> {
  if (path.extname(rel).toLowerCase() !== ".md") throw new AssetHttpError(415, "the post text must be a .md file", "unsupported_media");
  const { fh, abs, size } = await openConfined(reviewDir, rel);
  try {
    if (path.extname(abs).toLowerCase() !== ".md") throw new AssetHttpError(415, "the post text must be a .md file", "unsupported_media");
    if (size > POST_LIMITS.maxBytes) throw new AssetHttpError(413, "the post text is larger than 64 KB", "too_large");
    const body = await fh.readFile();
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `inline; filename="${safeFilename(path.basename(abs))}"`);
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader("Cache-Control", cacheControlOf(res));
    res.setHeader("Content-Length", String(body.length));
    if (req.method === "HEAD") return void res.end();
    res.end(body);
  } finally {
    await fh.close().catch(() => {});
  }
}
