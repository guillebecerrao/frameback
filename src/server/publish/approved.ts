/**
 * The only files that can be published: the current approved final of a piece, proven by its SHA-256 (PROTOCOL §10.11).
 *
 * The expected hash is the one the approval wrote in the manifest; a final approved before BL-132 has none and is compared
 * with the version it was copied from. The file is held open from the check to the end of the upload and hashed again
 * while it is read, so what leaves is what was approved, also if the name or the content changes meanwhile.
 */
import { createHash } from "node:crypto";
import { constants as FS, promises as fsp } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { FINAL_REOPENED_FILE, REVIEW_DIR_NAME, checkRelPath, classify, parseManifest, pieceSearchDirs, readEvents, readFinalReopened, readReview, type ArtifactKey, type DiscoveredProject, type FinalPointer } from "../../core/index.js";
import { currentSource } from "../final-state.js";
import { openedInside } from "../files.js";
import { lstatOrNull, plainDir, readManifestRaw } from "../finals.js";
import type { MediaFile } from "./provider.js";
import { draftStateOf } from "../drafts.js";

export class PublishError extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

/** The provider refused what was asked, not the connection: another question may be answered. */
export class RequestRefused extends PublishError {}
/** No clear answer: an outage, or something that the provider cannot digest in what was asked. */
export class NoClearAnswer extends PublishError {}

const CHUNK = 1024 * 1024;
const MAX_CACHED = 200;

/** Hashes by file identity (the change time cannot be set back by writing), so a check and its confirmation hash once. */
export class HashCache {
  private map = new Map<string, string>();

  private static async key(fh: FileHandle): Promise<string> {
    const st = await fh.stat({ bigint: true });
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
  }

  /** null: `cachedOnly` and not hashed before, or the file changed while it was read. */
  async of(fh: FileHandle, cachedOnly = false): Promise<string | null> {
    const key = await HashCache.key(fh);
    const hit = this.map.get(key);
    if (hit || cachedOnly) return hit ?? null;
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(CHUNK);
    for (let pos = 0; ; ) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos);
      if (!bytesRead) break;
      hash.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    if ((await HashCache.key(fh)) !== key) return null;
    const sha = hash.digest("hex");
    if (this.map.size >= MAX_CACHED) this.map.delete(this.map.keys().next().value!);
    this.map.set(key, sha);
    return sha;
  }
}

export interface ApprovedFile extends MediaFile {
  /** project-relative */
  rel: string;
  abs: string;
  /** the approved version */
  from: string;
  approvedAt: string;
  /** the bytes read by `open()` were not the approved ones */
  changed: boolean;
  close(): Promise<void>;
}

async function openPlain(projectReal: string, rel: string): Promise<FileHandle | null> {
  const dir = await plainDir(projectReal, path.posix.dirname(rel), false);
  if (!dir) return null;
  const abs = path.join(dir, path.posix.basename(rel));
  let fh: FileHandle;
  try {
    fh = await fsp.open(abs, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new PublishError(403, "outside_root", code === "ELOOP" ? "the final must not be a symlink" : "the final is not readable");
  }
  const st = await fh.stat();
  if (st.isFile() && (await openedInside(fh.fd, st, projectReal, abs))) return fh;
  await fh.close();
  throw new PublishError(403, "outside_root", "the final is not a plain file of the project");
}

/**
 * Refuses a final that was reopened for changes (§9.9.1), and one that may have been: the mark lives in the review folder of
 * the approved version, so without a readable review there is no way to know. Stricter than `readFinalState` on purpose,
 * which reads a missing or damaged mark as "not reopened" for the other screens. Every place the review can be is
 * looked at: a video moved to the archive may have left its review, mark included, where it was.
 */
async function assertNotReopened(projectReal: string, dp: DiscoveredProject, piece: string, pointer: FinalPointer): Promise<void> {
  const reopened = new PublishError(409, "final_reopened", "this final was reopened for changes: approve a version again before publishing");
  const unknown = (why: string) => new PublishError(409, "final_unverifiable", `cannot tell whether this final was reopened for changes: ${why}. Put its review folder back next to the video (or open the video in Review if it never had one), or approve a new version`);
  const stem = path.posix.basename(pointer.from, path.posix.extname(pointer.from));
  let found = false;
  for (const dir of new Set([path.posix.dirname(pointer.from), ...pieceSearchDirs(dp.layout, piece, "video")])) {
    const abs = await plainDir(projectReal, path.posix.join(dir, REVIEW_DIR_NAME, stem), false).catch(() => {
      throw unknown("its review is not a plain folder");
    });
    if (!abs) continue;
    found = true;
    await readReview(abs).catch(() => {
      throw unknown("its review cannot be read");
    });
    const mark = await readFinalReopened(abs);
    if (mark?.approvedAt === pointer.at) throw reopened;
    if (!mark && (await lstatOrNull(path.join(abs, FINAL_REOPENED_FILE)))) throw unknown("the mark in its review is damaged");
    // the mark may have been lost; the events of the review tell the same story
    const last = (await readEvents(abs)).filter((e) => (e.type === "review.final_reopened" || e.type === "review.final_kept") && e.data?.approvedAt === pointer.at).at(-1);
    if (last?.type === "review.final_reopened") throw reopened;
  }
  if (!found) throw unknown("its review folder is missing");
}

/** SHA-256 of the version a final was copied from; null when there is none to trust (gone, or the final itself). */
async function sourceHash(projectReal: string, dp: DiscoveredProject, piece: string, artifact: ArtifactKey, from: string, final: FileHandle, hashes: HashCache, cachedOnly: boolean): Promise<string | null> {
  const rel = await currentSource(projectReal, dp, piece, from, artifact);
  const { class: cls, asset } = classify(rel, { layout: dp.layout, template: dp.template });
  if ((cls !== "current" && cls !== "previous") || asset?.piece !== piece || asset.artifact !== artifact) return null;
  const src = await openPlain(projectReal, rel).catch(() => null);
  if (!src) return null;
  try {
    const [a, b] = [await src.stat(), await final.stat()];
    return a.dev === b.dev && a.ino === b.ino ? null : await hashes.of(src, cachedOnly);
  } finally {
    await src.close();
  }
}

/** BL-157: the approved videos of a project, under the names they may be uploaded with (the final, or the version it is a copy of). Not verified: only to compare. */
export async function approvedVideos(projectReal: string, dp: DiscoveredProject): Promise<{ piece: string; names: string[]; size: number }[]> {
  if (!dp.manifestFile) return [];
  const parsed = parseManifest((await readManifestRaw(path.join(projectReal, dp.manifestFile))).text);
  const out: { piece: string; names: string[]; size: number }[] = [];
  for (const [piece, finals] of Object.entries((parsed.ok && parsed.manifest.finals) || {})) {
    const video = finals.video;
    const lex = video ? checkRelPath(video.file) : null;
    const fh = lex?.ok ? await openPlain(projectReal, lex.rel).catch(() => null) : null;
    if (!fh) continue;
    try {
      out.push({ piece, names: [video!.file, video!.from].map((f) => path.posix.basename(f)), size: (await fh.stat()).size });
    } finally {
      await fh.close();
    }
  }
  return out;
}

/**
 * Opens the approved final of `artifact`, or throws why it cannot be published. `cachedOnly`: for the second check, under
 * the project lock: a file that was not hashed just before counts as changed instead of being read again.
 */
export async function openApproved(projectAbs: string, dp: DiscoveredProject, piece: string, artifact: ArtifactKey, hashes: HashCache, cachedOnly = false): Promise<ApprovedFile> {
  const what = artifact === "video" ? "video" : "cover";
  if (!dp.manifestFile) throw new PublishError(409, "template_required", "this project has no manifest, so nothing is approved as final");
  const projectReal = await fsp.realpath(projectAbs);
  const parsed = parseManifest((await readManifestRaw(path.join(projectReal, dp.manifestFile))).text);
  if (!parsed.ok) throw new PublishError(409, "invalid_manifest", "the project manifest is invalid, fix it first");
  const fresh: DiscoveredProject = { ...dp, manifest: parsed.manifest };
  const finals = parsed.manifest.finals;
  const pointer = finals && Object.hasOwn(finals, piece) ? (finals[piece] as Partial<Record<ArtifactKey, FinalPointer>>)[artifact] : undefined;
  if (!pointer) throw new PublishError(409, "no_final", `the ${what} of this piece is not approved as final`);
  const lex = checkRelPath(pointer.file);
  const cls = lex.ok ? classify(lex.rel, { layout: dp.layout, template: dp.template }) : null;
  if (!lex.ok || cls?.class !== "final" || cls.asset?.piece !== piece || cls.asset.artifact !== artifact || cls.asset.sidecar)
    throw new PublishError(409, "no_final", `the manifest does not point to a final ${what} of this piece`);
  if (artifact === "video") await assertNotReopened(projectReal, dp, piece, pointer);
  // BL-164: a final copied from a draft (forged, or approved before drafts existed) is never published
  const from = artifact === "video" ? checkRelPath(pointer.from) : null;
  if (from?.ok && from.rel && (await draftStateOf(path.join(projectReal, ...from.segments))).draft)
    throw new PublishError(409, "draft_final", "this final comes from a draft (low resolution): approve its full-quality render");

  const opened = await openPlain(projectReal, lex.rel);
  if (!opened) throw new PublishError(409, "no_final", `the approved ${what} is missing from the final folder`);
  const fh: FileHandle = opened;
  try {
    const { size } = await fh.stat();
    const sha256 = await hashes.of(fh, cachedOnly);
    let expected = pointer.sha256 ?? null;
    if (!expected) {
      expected = await sourceHash(projectReal, fresh, piece, artifact, pointer.from, fh, hashes, cachedOnly);
      if (!expected) throw new PublishError(409, "final_unverifiable", `this ${what} was approved before Frameback kept its fingerprint and cannot be compared with the version it came from: approve a new version`);
    }
    if (!sha256 || sha256 !== expected) throw new PublishError(409, "final_changed", `the ${what} in the final folder is not the one that was approved: approve a version again`);

    const file: ApprovedFile = {
      rel: lex.rel,
      abs: path.join(projectReal, ...lex.segments),
      name: path.posix.basename(lex.rel),
      size,
      sha256,
      from: pointer.from,
      approvedAt: pointer.at,
      changed: false,
      close: () => fh.close().catch(() => undefined),
      open: () => Readable.from(verified(), { objectMode: false }),
    };
    /** One chunk is held back until the whole content is proven, so a changed file never arrives complete. */
    async function* verified(): AsyncGenerator<Buffer> {
      const hash = createHash("sha256");
      let held: Buffer | null = null;
      for (let pos = 0; pos < size; ) {
        const { bytesRead, buffer } = await fh.read(Buffer.allocUnsafe(Math.min(CHUNK, size - pos)), 0, undefined, pos);
        if (!bytesRead) break;
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        pos += bytesRead;
        if (held) yield held;
        held = chunk;
      }
      if (hash.digest("hex") !== sha256 || (await fh.stat()).size !== size) {
        file.changed = true;
        throw new Error("the file is not the approved one");
      }
      if (held) yield held;
    }
    return file;
  } catch (e) {
    await fh.close().catch(() => undefined);
    throw e;
  }
}
