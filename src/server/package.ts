/**
 * Publishing package of a piece (EP-004 P5, BL-061; SPEC §4 and §6). What is ready to publish, per element, and the
 * zip of the piece's finals.
 *
 *   GET /api/project/package?path=[&piece=]   -> PackageResponse (one piece with its post blocks, or every piece)
 *   GET /media/project/package?path=&piece=   -> application/zip (store, streamed; 409 `no_finals`)
 *
 * Capability `publish.package` (local and owner; the reviewer gets 403 from the app middleware and again here).
 *
 * Status per element (video, subtitles, thumb 16:9, cover 9:16, cover 4:5, post text): `final` when a `_final` file of
 * that artifact sits in `final/<piece>/`; else `chosen` when the review of the current version has a chosen variant;
 * else `in-review` when a current version sits in `entregas/<piece>/`; else `missing`. Read only: approving a final is
 * BL-051's route (`POST /api/project/final`), the UI calls it with `approve`.
 *
 * Security
 * - Folders are read only when every segment is a plain directory inside the project (no symlink anywhere); entries
 *   that are symlinks, dot-files, `.previous/`, temps or anything not classified `final` of this piece are skipped.
 * - The zip holds ONLY files of `final/<piece>/`. Each one is opened with O_NOFOLLOW, checked with fstat (regular file)
 *   and `openedInside` (still inside the project) BEFORE the first byte is sent; sizes come from those open handles.
 * - Names inside the zip are a bare file name of `[A-Za-z0-9._-]` (`zipEntryName`): no folders, no `..`, no absolute
 *   or drive paths, no backslashes, no leading dot, no control characters, unique. Zip slip is impossible by
 *   construction (and tested with the hostile names of the asset fixtures).
 * - Streaming with backpressure; nothing is buffered beyond one read chunk. A file that shrinks while it is read
 *   aborts the response (the declared length cannot be honoured); one that grows is cut at its opened size.
 */
import { constants as fsc, promises as fsp } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import type { Express, Request, RequestHandler, Response } from "express";
import {
  isCoverDone,
  PACKAGE_ELEMENTS,
  PIECE_RE,
  POST_LIMITS,
  assetReviewStem,
  legacyVersionOf,
  classify,
  listShowcaseDirs,
  flatDirs,
  REVIEW_DIR_NAME,
  parseAssetName,
  type AssetArtifact,
  mediaKindOf,
  parsePost,
  parseProjectFolderName,
  pieceDirs,
  publicationDirs,
  ARTIFACTS,
  readOwnerEdit,
  readReview,
  listComments,
  probeVideo,
  variantIdOf,
  type AssetName,
  type Comment,
  type DiscoveredProject,
  type PackageElement,
  type PackageElementKey,
  type PackageFile,
  type PackageResponse,
  type PackageZipEntry,
  type PiecePackage,
  type Review,
  type FinalPointer,
} from "../core/index.js";
import { can } from "./capabilities.js";
import { baseOf, pieceBaseOf } from "./piece-base.js";
import { readFinalState } from "./final-state.js";
import { carriedCoverOf, coverArtifactForVideo, openCoverComment, readPendingState, type CoverArtifactName, type PendingRead } from "./cover-state.js";
import { framebackHome } from "./devices.js";
import { contentDisposition, openedInside } from "./files.js";
import { writePrivateJson } from "./home-file.js";
import { principalOf, resolveProject, sendError, type ProjectIndex } from "./projects.js";
import type { Registry } from "./registry.js";

/** A piece with more finals than this is refused (protects the server's file descriptors). */
export const MAX_ZIP_ENTRIES = 256;
const READ_CHUNK = 1024 * 1024;

// --------------------------------------------------------------- zip names ----

/**
 * A file name that is safe inside a zip and on any file system that extracts it: the last path segment (both `/` and
 * `\` separate), NFC, every character outside `[A-Za-z0-9._-]` replaced by `_`, leading dots removed, at most 200
 * characters (keeping the extension); empty → `file`. Pure.
 */
export function zipEntryName(raw: string): string {
  const base = String(raw).normalize("NFC").split(/[\\/]/).pop() ?? "";
  let n = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  if (n.length > 200) {
    const dot = n.lastIndexOf(".");
    const ext = dot > 0 && n.length - dot <= 16 ? n.slice(dot) : "";
    n = n.slice(0, 200 - ext.length) + ext;
  }
  if (!n || /^[._-]*$/.test(n)) return "file";
  return n;
}

/** `zipEntryName` for every name, made unique (`name-2.ext`, `name-3.ext`…, case-insensitive). Pure. */
export function uniqueZipNames(names: readonly string[]): string[] {
  const used = new Set<string>();
  return names.map((raw) => {
    const n = zipEntryName(raw);
    const dot = n.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [n.slice(0, dot), n.slice(dot)] : [n, ""];
    let out = n;
    for (let i = 2; used.has(out.toLowerCase()); i++) out = `${stem}-${i}${ext}`;
    used.add(out.toLowerCase());
    return out;
  });
}

// ---------------------------------------------------------------- zip writer ----

let CRC_TABLE: Uint32Array | null = null;
function crc32Fallback(buf: Uint8Array, prev = 0): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const nativeCrc = (zlib as unknown as { crc32?: (d: Uint8Array, v?: number) => number }).crc32;
/** CRC-32 (zip), incremental. Node's native one when available (≥ 20.15 / 22.2). */
export const crc32 = (buf: Uint8Array, prev = 0): number => (nativeCrc ? nativeCrc(buf, prev) >>> 0 : crc32Fallback(buf, prev));
export const crc32Portable = crc32Fallback;

export interface ZipItem {
  /** already sanitized (see `uniqueZipNames`) */
  name: string;
  size: number;
  mtime: Date;
}

interface PlannedEntry extends ZipItem {
  nameBuf: Buffer;
  offset: number;
  /** sizes need zip64 fields */
  big: boolean;
  local: Buffer;
  descriptorLen: number;
}

export interface ZipPlan {
  entries: PlannedEntry[];
  centralOffset: number;
  centralSize: number;
  /** zip64 end records are written */
  zip64End: boolean;
  /** exact length of the archive in bytes (Content-Length) */
  total: number;
}

const U32 = 0xffffffff;
const FLAGS = 0x0008 | 0x0800; // sizes/crc in a data descriptor · UTF-8 names

function dosDateTime(d: Date): { time: number; date: number } {
  const y = d.getFullYear();
  if (Number.isNaN(y) || y < 1980) return { time: 0, date: (0 << 9) | (1 << 5) | 1 };
  const yy = Math.min(y, 2107) - 1980;
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2), date: (yy << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}

function localHeader(e: { nameBuf: Buffer; size: number; mtime: Date; big: boolean }): Buffer {
  const extra = e.big ? Buffer.alloc(20) : Buffer.alloc(0);
  if (e.big) {
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(16, 2);
    extra.writeBigUInt64LE(BigInt(e.size), 4);
    extra.writeBigUInt64LE(BigInt(e.size), 12);
  }
  const h = Buffer.alloc(30);
  const { time, date } = dosDateTime(e.mtime);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(e.big ? 45 : 20, 4);
  h.writeUInt16LE(FLAGS, 6);
  h.writeUInt16LE(0, 8); // store
  h.writeUInt16LE(time, 10);
  h.writeUInt16LE(date, 12);
  h.writeUInt32LE(0, 14); // crc: in the descriptor
  // sizes are known up front: written here too, so streaming readers find the end of stored data
  h.writeUInt32LE(e.big ? U32 : e.size, 18);
  h.writeUInt32LE(e.big ? U32 : e.size, 22);
  h.writeUInt16LE(e.nameBuf.length, 26);
  h.writeUInt16LE(extra.length, 28);
  return Buffer.concat([h, e.nameBuf, extra]);
}

function descriptor(e: { size: number; big: boolean }, crc: number): Buffer {
  const d = Buffer.alloc(e.big ? 24 : 16);
  d.writeUInt32LE(0x08074b50, 0);
  d.writeUInt32LE(crc >>> 0, 4);
  if (e.big) {
    d.writeBigUInt64LE(BigInt(e.size), 8);
    d.writeBigUInt64LE(BigInt(e.size), 16);
  } else {
    d.writeUInt32LE(e.size, 8);
    d.writeUInt32LE(e.size, 12);
  }
  return d;
}

function centralFields(e: PlannedEntry, force64: boolean) {
  const sizes64 = e.big;
  const off64 = force64 || e.offset >= U32;
  const n = (sizes64 ? 2 : 0) + (off64 ? 1 : 0);
  return { sizes64, off64, extraLen: n ? 4 + n * 8 : 0 };
}

function centralHeader(e: PlannedEntry, crc: number, force64: boolean): Buffer {
  const { sizes64, off64, extraLen } = centralFields(e, force64);
  const h = Buffer.alloc(46 + e.nameBuf.length + extraLen);
  const { time, date } = dosDateTime(e.mtime);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE((3 << 8) | 45, 4); // made by: unix, 4.5
  h.writeUInt16LE(sizes64 || off64 ? 45 : 20, 6);
  h.writeUInt16LE(FLAGS, 8);
  h.writeUInt16LE(0, 10);
  h.writeUInt16LE(time, 12);
  h.writeUInt16LE(date, 14);
  h.writeUInt32LE(crc >>> 0, 16);
  h.writeUInt32LE(sizes64 ? U32 : e.size, 20);
  h.writeUInt32LE(sizes64 ? U32 : e.size, 24);
  h.writeUInt16LE(e.nameBuf.length, 28);
  h.writeUInt16LE(extraLen, 30);
  h.writeUInt16LE(0, 32); // comment
  h.writeUInt16LE(0, 34); // disk
  h.writeUInt16LE(0, 36); // internal attrs
  h.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file, rw-r--r--
  h.writeUInt32LE(off64 ? U32 : e.offset, 42);
  e.nameBuf.copy(h, 46);
  if (extraLen) {
    let o = 46 + e.nameBuf.length;
    h.writeUInt16LE(0x0001, o);
    h.writeUInt16LE(extraLen - 4, o + 2);
    o += 4;
    if (sizes64) {
      h.writeBigUInt64LE(BigInt(e.size), o);
      h.writeBigUInt64LE(BigInt(e.size), o + 8);
      o += 16;
    }
    if (off64) h.writeBigUInt64LE(BigInt(e.offset), o);
  }
  return h;
}

/**
 * Lays the archive out (offsets, header bytes, exact total length) from names and sizes alone, so the response can
 * carry a Content-Length before any file byte is read. `zip64: "always"` forces the zip64 records (tests).
 */
export function planZip(items: readonly ZipItem[], opts: { zip64?: "auto" | "always" } = {}): ZipPlan {
  const force = opts.zip64 === "always";
  let offset = 0;
  const entries: PlannedEntry[] = items.map((it) => {
    const nameBuf = Buffer.from(it.name, "utf8");
    const big = force || it.size >= U32;
    const e: PlannedEntry = { ...it, nameBuf, offset, big, local: Buffer.alloc(0) as Buffer, descriptorLen: big ? 24 : 16 };
    e.local = localHeader(e);
    offset += e.local.length + it.size + e.descriptorLen;
    return e;
  });
  const centralOffset = offset;
  const centralSize = entries.reduce((n, e) => n + 46 + e.nameBuf.length + centralFields(e, force).extraLen, 0);
  const zip64End = force || entries.length >= 0xffff || centralOffset >= U32 || centralSize >= U32 || entries.some((e) => e.big || e.offset >= U32);
  const total = centralOffset + centralSize + (zip64End ? 56 + 20 : 0) + 22;
  return { entries, centralOffset, centralSize, zip64End, total };
}

function endRecords(plan: ZipPlan): Buffer {
  const n = plan.entries.length;
  const parts: Buffer[] = [];
  if (plan.zip64End) {
    const z = Buffer.alloc(56);
    z.writeUInt32LE(0x06064b50, 0);
    z.writeBigUInt64LE(44n, 4);
    z.writeUInt16LE((3 << 8) | 45, 12);
    z.writeUInt16LE(45, 14);
    z.writeUInt32LE(0, 16);
    z.writeUInt32LE(0, 20);
    z.writeBigUInt64LE(BigInt(n), 24);
    z.writeBigUInt64LE(BigInt(n), 32);
    z.writeBigUInt64LE(BigInt(plan.centralSize), 40);
    z.writeBigUInt64LE(BigInt(plan.centralOffset), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeUInt32LE(0, 4);
    loc.writeBigUInt64LE(BigInt(plan.centralOffset + plan.centralSize), 8);
    loc.writeUInt32LE(1, 16);
    parts.push(z, loc);
  }
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(0, 4);
  e.writeUInt16LE(0, 6);
  e.writeUInt16LE(plan.zip64End ? 0xffff : n, 8);
  e.writeUInt16LE(plan.zip64End ? 0xffff : n, 10);
  e.writeUInt32LE(plan.zip64End ? U32 : plan.centralSize, 12);
  e.writeUInt32LE(plan.zip64End ? U32 : plan.centralOffset, 16);
  e.writeUInt16LE(0, 20);
  parts.push(e);
  return Buffer.concat(parts);
}

/** Where the archive goes: `write` returns false when the consumer is full (then `drain`), `closed` when it went away. */
export interface ZipSink {
  write(chunk: Buffer): boolean | Promise<boolean>;
  drain(): Promise<void>;
  closed(): boolean;
}

export class ZipAbort extends Error {}

/**
 * Streams the archive laid out by `plan`, reading each entry's bytes from its open handle (exactly `size` bytes from
 * offset 0). Throws `ZipAbort` when the sink went away or a file ended early. Never closes the handles.
 */
export async function writeZip(plan: ZipPlan, handles: readonly FileHandle[], sink: ZipSink, opts: { zip64?: "auto" | "always" } = {}): Promise<void> {
  const put = async (b: Buffer) => {
    if (sink.closed()) throw new ZipAbort("client went away");
    if (!(await sink.write(b))) await sink.drain();
  };
  const crcs: number[] = [];
  const buf = Buffer.allocUnsafe(READ_CHUNK);
  for (const [i, e] of plan.entries.entries()) {
    await put(e.local);
    let crc = 0;
    let pos = 0;
    while (pos < e.size) {
      const want = Math.min(READ_CHUNK, e.size - pos);
      const { bytesRead } = await handles[i].read(buf, 0, want, pos);
      if (bytesRead === 0) throw new ZipAbort(`'${e.name}' got shorter while it was read`);
      const chunk = Buffer.from(buf.subarray(0, bytesRead)); // copy: the sink may keep it while we read on
      crc = crc32(chunk, crc);
      pos += bytesRead;
      await put(chunk);
    }
    crcs.push(crc);
    await put(descriptor(e, crc));
  }
  const force = opts.zip64 === "always";
  await put(Buffer.concat(plan.entries.map((e, i) => centralHeader(e, crcs[i], force))));
  await put(endRecords(plan));
}

// ----------------------------------------------------------------- scanning ----

const errno = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? "";
const iso = (ms: number | null | undefined) => (ms == null ? null : new Date(ms).toISOString());

/** `rel` as a plain directory inside the project (every segment a directory, none a symlink), or null. */
async function plainDir(projectReal: string, rel: string): Promise<string | null> {
  let cur = projectReal;
  for (const seg of rel.split("/")) {
    cur = path.join(cur, seg);
    try {
      const st = await fsp.lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } catch (e) {
      if (errno(e) === "ENOENT" || errno(e) === "ENOTDIR") return null;
      throw e;
    }
  }
  return cur;
}

interface Found {
  rel: string;
  abs: string;
  name: string;
  size: number;
  mtimeMs: number;
  asset: AssetName;
}

/** Regular, non-hidden files directly in `dirRel` that classify as `want` for this piece. */
async function filesIn(projectReal: string, dp: DiscoveredProject, dirRel: string, want: "final" | "current", piece: string): Promise<{ abs: string | null; files: Found[] }> {
  const abs = await plainDir(projectReal, dirRel);
  if (!abs) return { abs: null, files: [] };
  let dirents;
  try {
    dirents = await fsp.readdir(abs, { withFileTypes: true });
  } catch {
    return { abs, files: [] };
  }
  const out: Found[] = [];
  for (const d of dirents) {
    if (!d.isFile() || d.isSymbolicLink() || d.name.startsWith(".")) continue;
    const rel = `${dirRel}/${d.name}`;
    const cls = classify(rel, { layout: dp.layout, template: dp.template });
    if (cls.class !== want || !cls.asset || cls.asset.piece !== piece) continue;
    try {
      const st = await fsp.lstat(path.join(abs, d.name));
      if (!st.isFile()) continue;
      out.push({ rel, abs: path.join(abs, d.name), name: d.name, size: st.size, mtimeMs: st.mtimeMs, asset: cls.asset });
    } catch {
      /* vanished */
    }
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { abs, files: out };
}

const toFile = (f: Found): PackageFile => ({ path: f.rel, name: f.name, size: f.size, mtime: iso(f.mtimeMs), media: mediaKindOf(f.name) });

async function reviewAt(dir: string): Promise<Review | null> {
  try {
    const st = await fsp.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    return await readReview(dir);
  } catch {
    return null;
  }
}

async function readBlocks(f: Found): Promise<Pick<PackageElement, "blocks" | "postError">> {
  let fh: FileHandle | undefined;
  try {
    fh = await fsp.open(f.abs, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0));
    const st = await fh.stat();
    if (!st.isFile()) return { postError: "the post file is missing" };
    if (st.size > POST_LIMITS.maxBytes) return { postError: "the post text is larger than 64 KB" };
    const parsed = parsePost(await fh.readFile());
    return parsed.ok ? { blocks: parsed.blocks } : { postError: parsed.reason };
  } catch {
    return { postError: "the post file cannot be read" };
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** The pieces of a project: declared ones first (manifest order), then piece folders in deliveries/final. */
export async function piecesOf(projectReal: string, dp: DiscoveredProject): Promise<{ id: string; label?: string; platforms?: string[] }[]> {
  const out = new Map<string, { id: string; label?: string; platforms?: string[] }>();
  for (const p of dp.manifest?.pieces ?? []) out.set(p.id, { id: p.id, ...(p.label ? { label: p.label } : {}), ...(p.platforms ? { platforms: p.platforms } : {}) });
  const found = (await listShowcaseDirs(projectReal, dp.layout)).map((d) => d.piece).filter((p): p is string => !!p);
  // the flat folders (before BL-090): the piece is in the file names
  for (const dir of [flatDirs(dp.layout).deliveries, flatDirs(dp.layout).final]) {
    for (const name of await fsp.readdir(path.join(projectReal, ...dir.split("/"))).catch(() => [] as string[])) {
      const parsed = parseAssetName(name);
      if (parsed.ok) found.push(parsed.asset.piece);
    }
  }
  for (const id of [...new Set(found)].sort()) if (!out.has(id)) out.set(id, { id });
  return [...out.values()];
}

interface KnownSize { sig: string; size: { width: number; height: number } }
/** By path, and in `$FRAMEBACK_HOME/cache/video-sizes.json`, so a restart does not probe every video again. Only a cache: what is wrong there is probed. */
let sizes: Promise<Map<string, KnownSize>> | null = null;
let saving = false;
const MAX_SIZES = 5000;
const sizesFile = () => path.join(framebackHome(), "cache", "video-sizes.json");
const isKnownSize = (v: unknown): v is KnownSize => {
  const k = v as KnownSize | null;
  return typeof k?.sig === "string" && [k.size?.width, k.size?.height].every((n) => Number.isInteger(n) && n > 0);
};
const loadSizes = async () => new Map(Object.entries(JSON.parse(await fsp.readFile(sizesFile(), "utf8").catch(() => "{}")) as Record<string, unknown>).filter((e): e is [string, KnownSize] => isKnownSize(e[1])));

/** Together, a moment after the last probes; it never creates the home folder, and failing is fine. */
function saveSizes(known: Map<string, KnownSize>): void {
  if (saving) return;
  saving = true;
  setTimeout(() => {
    saving = false;
    const file = sizesFile();
    void fsp.mkdir(path.dirname(file), { mode: 0o700 }).catch(() => undefined).then(() => writePrivateJson(file, Object.fromEntries(known))).catch(() => undefined);
  }, 1000).unref();
}

/** The size of a video without a review, by ffprobe; kept while the file keeps its mtime and size (BL-136: asked per piece). */
async function probedSize(videoAbs: string): Promise<{ width: number; height: number } | null> {
  const st = await fsp.lstat(videoAbs).catch(() => null);
  if (!st) return null;
  const sig = `${st.mtimeMs}:${st.size}`;
  const known = await (sizes ??= loadSizes().catch(() => new Map<string, KnownSize>()));
  const hit = known.get(videoAbs);
  if (hit?.sig === sig) return hit.size;
  const i = await probeVideo(videoAbs);
  const size = i?.width && i.height ? { width: i.width, height: i.height } : null;
  if (size) { // a failed probe is tried again
    if (known.size >= MAX_SIZES) known.clear();
    known.set(videoAbs, { sig, size });
    saveSizes(known);
  }
  return size;
}

/**
 * BL-105: which cover fits a piece's current video, which one it carries, and whether a change is pending. Used by the
 * package and by the Review list (BL-136), so both say the same. `reviewed`: the video facts of its review, if it has one.
 */
export async function videoCoverOf(v: {
  piece: string;
  videoAbs: string;
  reviewed: { width?: number | null; height?: number | null } | null;
  comments: () => Promise<Comment[]>;
  queue: PendingRead;
  chosenStem: (artifact: CoverArtifactName) => string | null;
}): Promise<NonNullable<PackageElement["cover"]>> {
  const carried = await carriedCoverOf(v.videoAbs);
  // the cover that fits is decided by the video's aspect ratio (its review's probe, else ffprobe; the name's ratio only when neither has a size, BL-109)
  const size = v.reviewed?.width && v.reviewed.height ? { width: v.reviewed.width, height: v.reviewed.height } : await probedSize(v.videoAbs);
  const artifact = coverArtifactForVideo(path.basename(v.videoAbs), size?.width, size?.height); // BL-109: measured first, the name's when unknown
  const asked = v.reviewed && artifact ? openCoverComment(await v.comments(), artifact) : null;
  const open = asked && !isCoverDone(asked, carried?.cover ?? null) ? asked : null; // BL-141
  const entry = v.queue.pending[v.piece] ?? null;
  const queued = entry && !entry.dropped && entry.artifact === artifact ? entry : null;
  return {
    artifact,
    size,
    carries: carried?.cover ?? null,
    coverFrames: carried?.coverFrames ?? 0,
    wanted: artifact ? v.chosenStem(artifact) : null,
    pending: open ? { basedOn: (open.request as { basedOn: string | null }).basedOn, commentId: open.id } : null,
    queued: queued ? { basedOn: queued.basedOn } : null,
    queuedProblem: v.queue.problem ?? (entry?.dropped ? `The queued cover change was dropped (${entry.dropped}); choose the cover again.` : null),
  };
}

/**
 * BL-139: the cover the owner chose after approving another one as final, so Publish and the Review list say the same
 * (there: `AssetStatus.final`, core/asset-status.ts). The choice may be in a round already in `anteriores/`.
 */
async function chosenAfterFinal(projectReal: string, dp: DiscoveredProject, piece: string, artifact: AssetArtifact, current: Found[]): Promise<PackageElement["chosenAfter"]> {
  const pointer = (dp.manifest?.finals?.[piece] as Record<string, { from?: string; at?: string } | undefined> | undefined)?.[artifact];
  if (!pointer?.at) return null;
  const pub = publicationDirs(dp.layout, piece);
  const old = pieceDirs(dp.layout, piece);
  let last: { at: number; variant: string; stem: string } | null = null;
  for (const dir of [pub.current[artifact], pub.previous[artifact], old.deliveries, old.previous]) {
    const reviews = path.join(projectReal, ...dir.split("/"), REVIEW_DIR_NAME);
    for (const stem of await fsp.readdir(reviews).catch(() => [] as string[])) {
      if (!stem.includes(`_${piece}_${artifact}_v`)) continue;
      const review = await reviewAt(path.join(reviews, stem));
      const choice = review?.subject?.kind === "image-set" ? review.choice : null;
      const at = choice ? Date.parse(choice.at) : NaN;
      if (choice && at > Date.parse(pointer.at) && (!last || at > last.at)) last = { at, variant: choice.variant, stem };
    }
  }
  if (!last) return null;
  const version = legacyVersionOf(`${last.stem}.x`);
  const from = pointer.from ? parseAssetName(path.posix.basename(pointer.from)) : null;
  if (version === null || (from?.ok && from.asset.version === version && (from.asset.variant ?? "a") === last.variant)) return null;
  return { variant: last.variant, version, file: current.find((x) => x.asset.version === version && variantIdOf(x.asset) === last.variant)?.rel ?? null };
}

export interface ScanOptions {
  registry: Registry;
  /** include the post blocks (one piece asked for) */
  blocks?: boolean;
}

/** The package of one piece, from the disk. Read only. */
export async function scanPiece(projectReal: string, dp: DiscoveredProject, meta: { id: string; label?: string; platforms?: string[] }, opts: ScanOptions): Promise<PiecePackage & { finals: Found[] }> {
  const piece = meta.id;
  const dirs = pieceDirs(dp.layout, piece);
  const pub = publicationDirs(dp.layout, piece);
  const flat = flatDirs(dp.layout);
  // BL-104: current assets live in publicacion/<artifact>/; the piece folder (assets next to the video) and the flat
  // `entregas/` of before BL-090 (the piece is in the name) are still read. Newest layout first: it wins on the same name.
  const [fin, finFlat, cur, curFlat, ...pubs] = await Promise.all([
    filesIn(projectReal, dp, dirs.final, "final", piece),
    filesIn(projectReal, dp, flat.final, "final", piece),
    filesIn(projectReal, dp, dirs.deliveries, "current", piece),
    filesIn(projectReal, dp, flat.deliveries, "current", piece),
    ...ARTIFACTS.map((a) => filesIn(projectReal, dp, pub.current[a], "current", piece)),
  ]);
  const warnings: string[] = [];
  const newestWins = (lists: Found[][]): Found[] => {
    const seen = new Map<string, Found>();
    for (const f of lists.flat()) {
      const prior = seen.get(f.name);
      if (!prior) seen.set(f.name, f);
      else warnings.push(`${f.name} is in ${path.posix.dirname(prior.rel)}/ and in ${path.posix.dirname(f.rel)}/: the first one is used (newest layout)`);
    }
    return [...seen.values()];
  };
  // a file whose `<topic>_<situation>` is not the piece's (a foreign prefix) is not this piece's, whatever its piece part says
  const base = await pieceBaseOf(projectReal, dp, piece);
  const ours = (f: Found) => !base || baseOf(f.asset) === base;
  const finals = newestWins([fin.files, finFlat.files]).filter(ours);
  const current = newestWins([pubs.flatMap((x) => x.files), cur.files, curFlat.files]).filter(ours);

  const latestFinal = (artifact: string) =>
    finals.filter((f) => f.asset.artifact === artifact && !f.asset.sidecar).sort((a, b) => b.mtimeMs - a.mtimeMs)[0] ?? null;
  const currentOf = (artifact: string): Found[] => {
    const all = current.filter((f) => f.asset.artifact === artifact && !f.asset.sidecar && f.asset.version != null);
    const top = Math.max(-1, ...all.map((f) => f.asset.version!));
    return all.filter((f) => f.asset.version === top).sort((a, b) => (a.asset.variant ?? "").localeCompare(b.asset.variant ?? ""));
  };

  const elements: PackageElement[] = [];
  for (const key of PACKAGE_ELEMENTS) {
    if (key === "subtitles") {
      const fv = latestFinal("video");
      const fsrt = finals.find((f) => f.asset.sidecar === "srt" && f.asset.artifact === "video" && (!fv || f.asset.stem === fv.asset.stem)) ?? null;
      const cv = currentOf("video")[0] ?? null;
      const csrt = cv ? current.find((f) => f.asset.sidecar === "srt" && f.asset.stem === cv.asset.stem) ?? null : null;
      elements.push({
        key,
        status: fsrt ? "final" : csrt ? "in-review" : "missing",
        file: fsrt ? toFile(fsrt) : csrt ? toFile(csrt) : null,
        version: csrt ? cv!.asset.version : null,
      });
      continue;
    }
    const f = latestFinal(key);
    const c = currentOf(key);
    let review: Review | null = null;
    let reviewInfo: PackageElement["review"] = null;
    if (c.length) {
      const stem = key === "video" ? c[0].asset.stem : assetReviewStem(c[0].asset);
      // the review dir sits next to the files (PROTOCOL §1, §10.1): in publicacion/<artifact>/ or, old layout, beside the video
      if (stem) review = await reviewAt(path.join(path.dirname(c[0].abs), "review", stem));
      reviewInfo = { file: c[0].rel, rid: opts.registry.byVideo(c[0].abs)?.rid ?? null, state: review?.state ?? null };
    }
    const chosen = review?.subject?.kind === "image-set" ? review.choice?.variant ?? null : null;
    const chosenFile = chosen ? c.find((x) => variantIdOf(x.asset) === chosen) ?? null : null;
    const status = f ? "final" : chosenFile ? "chosen" : c.length ? "in-review" : "missing";
    const el: PackageElement = {
      key,
      status,
      file: f ? toFile(f) : chosenFile ? toFile(chosenFile) : c[0] ? toFile(c[0]) : null,
      version: c[0]?.asset.version ?? null,
      review: reviewInfo,
      approve: f ? null : chosenFile ? chosenFile.rel : c.length === 1 ? c[0].rel : null,
    };
    const pointer = f && (dp.manifest?.finals?.[piece] as Partial<Record<string, FinalPointer>> | undefined)?.[key];
    if (f && pointer && pointer.file === f.rel) {
      el.approved = { from: pointer.from, at: pointer.at };
      if (pointer.sha256) el.file!.sha256 = pointer.sha256;
    }
    if (key === "video" && f) el.finalState = await readFinalState(projectReal, dp, piece);
    if (key !== "video" && key !== "post") {
      el.variants = c.map((x) => variantIdOf(x.asset) ?? "a");
      el.chosen = chosen;
      el.chosenStem = chosenFile ? chosenFile.asset.stem : null;
    }
    if (key !== "video" && key !== "post" && f) el.chosenAfter = await chosenAfterFinal(projectReal, dp, piece, key, c);
    if (key === "post" && c[0]) {
      // BL-137: who wrote the current version, and whether it is newer than the final (which stays until another is approved)
      el.edited = await readOwnerEdit(path.join(path.dirname(c[0].abs), "review", c[0].asset.stem));
      const from = f ? (dp.manifest?.finals?.[piece] as Record<string, { from?: string } | undefined> | undefined)?.post?.from : null;
      const finalVersion = from ? legacyVersionOf(path.posix.basename(from)) : null;
      el.newer = finalVersion != null && c[0].asset.version! > finalVersion ? { file: c[0].rel, version: c[0].asset.version! } : null;
    }
    if (key === "post" && opts.blocks) {
      const src = f ?? c[0];
      if (src) Object.assign(el, await readBlocks(src));
    }
    elements.push(el);
  }

  // BL-105: which cover the current video carries, which one is wanted and whether a change is pending
  const video = elements.find((e) => e.key === "video");
  const curVideo = currentOf("video")[0];
  if (video && curVideo) {
    const vdir = path.join(path.dirname(curVideo.abs), "review", curVideo.asset.stem);
    const vrev = await reviewAt(vdir);
    video.cover = await videoCoverOf({
      piece,
      videoAbs: curVideo.abs,
      reviewed: vrev?.video ?? null,
      comments: () => listComments(vdir).catch(() => []),
      queue: await readPendingState(projectReal),
      chosenStem: (artifact) => elements.find((e) => e.key === artifact)?.chosenStem ?? null,
    });
  }

  const entries: PackageZipEntry[] = [];
  const names = uniqueZipNames(finals.map((f) => f.name));
  finals.forEach((f, i) => entries.push({ path: f.rel, entry: names[i], size: f.size }));
  const named = finals[0]?.asset ?? current[0]?.asset ?? null;
  const folder = parseProjectFolderName(path.posix.basename(dp.path));
  const prefix = named ? `${named.topic}_${named.situation}_` : folder.ok ? `${folder.topic}_${folder.situation}_` : "";
  return {
    piece,
    ...(warnings.length ? { warnings: [...new Set(warnings)] } : {}),
    ...(meta.label ? { label: meta.label } : {}),
    ...(meta.platforms ? { platforms: meta.platforms } : {}),
    elements,
    zip: {
      name: zipEntryName(`${prefix}${piece}_package.zip`),
      entries,
      disabled: entries.length === 0 ? "Nothing is final yet: approve the video, a cover or the text as final first." : entries.length > MAX_ZIP_ENTRIES ? `More than ${MAX_ZIP_ENTRIES} final files: download them one by one.` : null,
    },
    finals,
  };
}

// ------------------------------------------------------------------- routes ----

export interface PackageRoutesOptions {
  index: ProjectIndex | null;
  registry: Registry;
  /** tests: force zip64 records */
  zip64?: "auto" | "always";
}

/** Mounts the package routes. Must be called before the `/api` and `/media` catch-alls. */
export function mountPackageRoutes(app: Express, opts: PackageRoutesOptions): void {
  const { index, registry } = opts;
  const guard: RequestHandler = (req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    if (!can(principalOf(req, res), "publish.package")) return sendError(res, 403, "forbidden", "not available for this access");
    next();
  };
  const async_ =
    (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    (req, res, next) => {
      fn(req, res).catch(next);
    };

  /** The project + the asked piece (validated), or an error answer (null). */
  const target = async (req: Request, res: Response, required: boolean) => {
    const found = await resolveProject(index, res, req.query.path);
    if (!found) return null;
    const raw = req.query.piece;
    if (raw === undefined || raw === "") {
      if (required) return void sendError(res, 400, "invalid_path", "piece is required"), null;
      return { ...found, real: await fsp.realpath(found.abs), piece: null };
    }
    if (typeof raw !== "string" || !PIECE_RE.test(raw)) return void sendError(res, 400, "invalid_path", "piece must be reel|yt|feed or <format>-<N>-<slug>"), null;
    const real = await fsp.realpath(found.abs);
    const meta = (await piecesOf(real, found.dp)).find((p) => p.id === raw);
    if (!meta) return void sendError(res, 404, "not_found", "no such piece in this project"), null;
    return { ...found, real, piece: meta };
  };

  app.get(
    "/api/project/package",
    guard,
    async_(async (req, res) => {
      const t = await target(req, res, false);
      if (!t) return;
      const metas = t.piece ? [t.piece] : await piecesOf(t.real, t.dp);
      const pieces: PiecePackage[] = [];
      for (const m of metas) {
        const { finals: _f, ...p } = await scanPiece(t.real, t.dp, m, { registry, blocks: !!t.piece });
        pieces.push(p);
      }
      const body: PackageResponse = { path: t.dp.path, template: t.dp.template === "v1" ? "v1" : "none", layout: t.dp.layout, pieces };
      res.json(body);
    }),
  );

  app.get(
    "/media/project/package",
    guard,
    async_(async (req, res) => {
      const t = await target(req, res, true);
      if (!t || !t.piece) return;
      const pkg = await scanPiece(t.real, t.dp, t.piece, { registry });
      if (pkg.finals.length === 0) return sendError(res, 409, "no_finals", pkg.zip.disabled ?? "nothing is final yet");
      if (pkg.finals.length > MAX_ZIP_ENTRIES) return sendError(res, 413, "too_many_files", pkg.zip.disabled ?? "too many files");

      // open everything first: what is sent is what was checked (no symlink, a regular file, still inside the project)
      const handles: FileHandle[] = [];
      let sent = false;
      try {
        const items: ZipItem[] = [];
        for (const [i, f] of pkg.finals.entries()) {
          let fh: FileHandle;
          try {
            fh = await fsp.open(f.abs, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0));
          } catch (e) {
            const code = errno(e);
            if (code === "ELOOP") return sendError(res, 403, "outside_root", "symlinks are not followed");
            if (code === "ENOENT") return sendError(res, 409, "changed", "a final changed while the package was prepared; try again");
            return sendError(res, 403, "invalid_path", "a final is not readable");
          }
          handles.push(fh);
          const st = await fh.stat();
          if (!st.isFile()) return sendError(res, 403, "invalid_path", "a final is not a file");
          if (!(await openedInside(fh.fd, st, t.real, f.abs))) return sendError(res, 403, "outside_root", "a final moved while it was opened");
          items.push({ name: pkg.zip.entries[i].entry, size: st.size, mtime: st.mtime });
        }
        const plan = planZip(items, { zip64: opts.zip64 });
        res.status(200);
        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Disposition", contentDisposition("attachment", pkg.zip.name));
        res.setHeader("Content-Length", String(plan.total));
        res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'");
        if (req.method === "HEAD") return void res.end();
        if (res.destroyed || req.socket.destroyed) return;
        sent = true;
        let gone = false;
        res.on("close", () => (gone = true));
        const sink: ZipSink = {
          write: (b) => res.write(b),
          drain: () =>
            new Promise<void>((resolve) => {
              if (gone) return resolve();
              const done = () => (res.off("drain", done), res.off("close", done), resolve());
              res.on("drain", done);
              res.on("close", done);
            }),
          closed: () => gone || res.destroyed,
        };
        try {
          await writeZip(plan, handles, sink, { zip64: opts.zip64 });
          res.end();
        } catch {
          res.destroy(); // the declared length cannot be honoured: cut the connection, the client sees a failed download
        }
      } finally {
        await Promise.all(handles.map((h) => h.close().catch(() => {})));
        if (!sent && !res.headersSent) sendError(res, 500, "internal", "package failed");
      }
    }),
  );
}
