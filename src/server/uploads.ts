/**
 * Resumable upload into a project's `raw/` (EP-006 N7, SPEC §8.1) or `contexto/` (EP-005 R4: voice notes, PDFs…).
 * Uploads come from a phone over the network, so this file is security-critical: every rule below is tested in
 * uploads.test.ts.
 *
 *  POST   /api/project/uploads {path, dest:"raw"|"context", name, size, lastModified} -> 201 UploadSession (200 when it resumes the
 *         caller's open session for the same file: same project, name, size and lastModified)
 *  PUT    /api/uploads/:id  Upload-Offset: <n>, Content-Type: application/octet-stream, body ≤ 8 MiB -> UploadProgress
 *  GET    /api/uploads/:id  -> UploadProgress (the offset to resume from)
 *  DELETE /api/uploads/:id  -> UploadProgress (aborts: removes only the session's `.part` and `.part.json`)
 *
 * Rules
 * - `dest` is a layout key: `raw` (capability `upload.raw`) or `context` (also `context.write`). Each destination has
 *   its own extension allowlist (`DEST_EXTENSIONS`; EP-005 §5: `context` accepts the same list as `raw`).
 * - Bytes go to `<dest>/.<finalName>.<uploadId>.part` (a dot-file: never listed, classified `hidden`), with a sibling
 *   `.part.json` holding the session (so a restarted server rebuilds it; the offset is the `.part` size). When `size`
 *   bytes are stored: fsync, then `link()` to the final name (atomic and fails if the name exists, so it **never
 *   overwrites**; on EEXIST the next `-2`, `-3`… is tried) and the `.part` is removed. On file systems without hard
 *   links (exFAT…) the fallback is lstat + rename, re-checked right before.
 * - Names: NFC, separators/control/bidi characters → `_`, runs of dots collapsed, no leading dot or space, ≤ 120 bytes
 *   UTF-8 (the stem is cut), extension in the allowlist (else 415). The original name is kept otherwise.
 * - Limits: size ≤ `--max-upload-gb` (413); free space after this upload and every other open one on the same disk ≥ 2 GiB (507); ≤ 4 open sessions per principal
 *   and 16 in total (429); ≤ 30 session creations per principal per minute (429); a session idle 24 h is discarded.
 * - One PUT at a time per session (in-memory lock). BL-111: a new PUT or DELETE of the same session (only its own
 *   principal reaches it) **supersedes** the one in flight: that request is cut, the bytes it stored are kept, and the
 *   new one goes on from the real offset. A PUT whose body sends nothing for `BODY_IDLE_MS` is cut the same way. Before,
 *   a phone connection that went silent mid-chunk (Wi-Fi or tunnel hiccup, screen lock) held the lock until Node's
 *   5-minute request timeout, and every retry got 409 `upload_busy`. `upload_busy` remains only if the cut request does
 *   not let go within `TAKEOVER_WAIT_MS`. A wrong `Upload-Offset` → 409 `offset_mismatch` with the real offset (body
 *   `offset` and header `Upload-Offset`).
 * - Sessions belong to the principal that created them: another principal gets 404, exactly like an unknown id. Ids
 *   are 128 random bits.
 * - Confinement: the project path goes through `safeResolve`; the destination folder must be a real directory inside the
 *   project with no symlink anywhere on its path (403), re-checked before every write and before the final link.
 *   `.part` files are created with O_EXCL|O_NOFOLLOW, reopened with O_NOFOLLOW and their inode must not change.
 */
import { constants as FS, promises as fsp } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import express, { type Express, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { checkRelPath, safeResolve, type DiscoveredProject, type UploadDest, type UploadProgress, type UploadSession } from "../core/index.js";
import { can, type Principal } from "./capabilities.js";
import type { ProjectIndex } from "./projects.js";

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;
export const DEFAULT_MAX_UPLOAD_GB = 8;
export const MAX_UPLOAD_GB_CAP = 50;
export const MAX_CHUNK_BYTES = 8 * MIB;
export const MIN_FREE_BYTES = 2 * GIB;
export const MAX_SESSIONS_PER_PRINCIPAL = 4;
export const MAX_SESSIONS_TOTAL = 16;
export const IDLE_MS = 24 * 3_600_000;
export const MAX_NAME_BYTES = 120;
export const CREATE_RATE = { max: 30, windowMs: 60_000 };
/** How long a finished session still answers GET/PUT with `done: true` (a lost response can be recovered). */
const DONE_TTL_MS = 24 * 3_600_000;
/** BL-111: a PUT whose body sends no byte for this long is cut (its bytes are kept; the client resumes). */
export const BODY_IDLE_MS = 15_000;
/** BL-111: how long a superseding PUT/DELETE waits for the request it cut to let go of the session. */
const TAKEOVER_WAIT_MS = 10_000;
const SWEEP_MS = 3_600_000;

export const UPLOAD_EXTENSIONS = [
  "mp4", "mov", "m4v", "webm", "mkv",
  "jpg", "jpeg", "png", "heic", "heif", "webp", "gif",
  "m4a", "mp3", "wav", "aac", "caf", "ogg", "opus",
  "pdf", "md", "txt", "srt", "vtt",
] as const;

export const UPLOAD_DESTS = ["raw", "context"] as const satisfies readonly UploadDest[];

/**
 * Extension allowlist per destination. EP-005 §5 / BL-068: `context` (voice notes, PDFs, screenshots, notes) takes the
 * same list and limits as `raw`; it is its own entry so either can be narrowed without touching the other.
 */
export const DEST_EXTENSIONS: Readonly<Record<UploadDest, readonly string[]>> = Object.freeze({
  raw: UPLOAD_EXTENSIONS,
  context: UPLOAD_EXTENSIONS,
});

const isDest = (v: unknown): v is UploadDest => typeof v === "string" && (UPLOAD_DESTS as readonly string[]).includes(v);

const UPLOAD_ID_RE = /^[0-9a-f]{32}$/;
const PART_RE = /^\.(.+)\.([0-9a-f]{32})\.part$/;
const PART_JSON_RE = /^\.(.+)\.([0-9a-f]{32})\.part\.json$/;

/** `--max-upload-gb`: a number in (0, 50]. */
export function parseMaxUploadGb(value: string | number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--max-upload-gb must be a positive number (got '${value}')`);
  if (n > MAX_UPLOAD_GB_CAP) throw new Error(`--max-upload-gb is capped at ${MAX_UPLOAD_GB_CAP}`);
  return n;
}

// ------------------------------------------------------------------- names ----

export type NameCheck = { ok: true; name: string } | { ok: false; status: 400 | 415; reason: string };

const utf8 = (s: string) => Buffer.byteLength(s, "utf8");

/** Cuts `stem` (by code points) so that `stem + tail` fits in MAX_NAME_BYTES. */
function fit(stem: string, tail: string): string {
  const budget = MAX_NAME_BYTES - utf8(tail);
  let out = "";
  for (const ch of stem) {
    if (utf8(out + ch) > budget) break;
    out += ch;
  }
  return out;
}

/**
 * The name the original file gets in `raw/` / `contexto/` (before collision suffixes). Pure. Rejects (400) names that
 * are empty after sanitising and (415) extensions outside the destination's allowlist.
 */
export function sanitizeUploadName(input: unknown, dest: UploadDest = "raw"): NameCheck {
  if (typeof input !== "string" || input.length === 0 || input.length > 1024) return { ok: false, status: 400, reason: "name is required (at most 1024 characters)" };
  let s = input.normalize("NFC");
  // separators, control characters (C0, DEL, C1), line/paragraph separators and bidi overrides become "_"
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[/\\\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, "_");
  s = s.replace(/\.{2,}/g, ".");
  s = s.replace(/^[\s.]+/, "").replace(/[\s.]+$/, "");
  const dot = s.lastIndexOf(".");
  if (dot <= 0) return { ok: false, status: s ? 415 : 400, reason: s ? "the file has no extension" : "name is empty after removing unsafe characters" };
  const ext = s.slice(dot + 1);
  if (!DEST_EXTENSIONS[dest].includes(ext.toLowerCase())) return { ok: false, status: 415, reason: `extension '.${ext.slice(0, 16)}' is not accepted` };
  const stem = fit(s.slice(0, dot).replace(/[\s.]+$/, ""), `.${ext}`);
  if (!stem) return { ok: false, status: 400, reason: "name is empty after removing unsafe characters" };
  return { ok: true, name: `${stem}.${ext}` };
}

/** `name` with the collision suffix `-n` (n ≥ 2) before the extension, still ≤ MAX_NAME_BYTES. */
export function suffixed(name: string, n: number): string {
  if (n <= 1) return name;
  const dot = name.lastIndexOf(".");
  const tail = `-${n}${name.slice(dot)}`;
  return fit(name.slice(0, dot), tail) + tail;
}

const nameKey = (name: string) => name.normalize("NFC").toLowerCase();

// ---------------------------------------------------------------- sessions ----

interface SessionDoc {
  v: 1;
  uploadId: string;
  principal: Principal;
  /** project path relative to the root */
  project: string;
  dest: UploadDest;
  finalName: string;
  originalName: string;
  size: number;
  lastModified: number;
  createdAt: string;
}

interface Session {
  doc: SessionDoc;
  /** real path of the project folder */
  projectDir: string;
  /** path of the destination folder, raw or context (inside projectDir, no symlinks) */
  destDir: string;
  part: string;
  json: string;
  ino: number;
  offset: number;
  lastActivity: number;
  busy: boolean;
  /** BL-111: the request writing now (`busy`): `cut` ends it, `settled` resolves once it let go of the session */
  inflight?: { cut: () => void; settled: Promise<void> };
  /** BL-111: receipt stats for the one-line log on completion (memory only) */
  stats?: { firstPutAt: number; puts: number; interrupted: number; bytes: number };
}

interface Finished {
  principal: Principal;
  size: number;
  finalName: string;
  at: number;
}

export class UploadError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
    public headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export interface UploadOptions {
  /** max file size in bytes (default 8 GiB) */
  maxUploadBytes?: number;
  /** free bytes of the file system holding `dir` (tests inject; default statfs) */
  freeBytes?: (dir: string) => Promise<number>;
  now?: () => number;
  /** hard-link support (tests can force the rename fallback) */
  link?: (from: string, to: string) => Promise<void>;
  /** BL-111: cut a PUT body silent for this long (default `BODY_IDLE_MS`; tests shorten it) */
  bodyIdleMs?: number;
  /** BL-111: one line per finished upload (size, time, rate; never a name or path). Default stderr; tests capture it. */
  log?: (line: string) => void;
}

async function statfsFree(dir: string): Promise<number> {
  const st = await fsp.statfs(dir);
  return Number(st.bavail) * Number(st.bsize);
}

const SessionDocSchema = z.object({
  v: z.literal(1),
  uploadId: z.string().regex(UPLOAD_ID_RE),
  principal: z.enum(["local", "owner", "reviewer"]),
  project: z.string().min(1).max(4096),
  dest: z.enum(UPLOAD_DESTS),
  finalName: z.string().min(1).max(512),
  originalName: z.string().max(4096),
  size: z.number().int().positive(),
  lastModified: z.number(),
  createdAt: z.string(),
});

const isEnoent = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";
const NO_LINK = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"]);

async function unlinkQuiet(p: string): Promise<void> {
  try {
    const st = await fsp.lstat(p);
    if (st.isFile()) await fsp.unlink(p);
  } catch {
    /* gone */
  }
}

const DEST_LABEL: Record<UploadDest, string> = { raw: "raw", context: "context" };

/**
 * The real destination folder (`raw` or `context`, from the project's layout) of a project, refusing symlinks anywhere
 * on its path. `create`: make it when missing. Projects without template that only have `RAW/` use it for `raw`.
 * Shared with context.ts (notes and links).
 */
export async function destDirOf(projectAbs: string, dp: DiscoveredProject, dest: UploadDest, create: boolean): Promise<string | null> {
  const projectReal = await fsp.realpath(projectAbs);
  const label = DEST_LABEL[dest];
  const rel = dp.layout[dest];
  const candidates = [rel];
  if (dest === "raw" && dp.template === "none" && rel === "raw") candidates.push("RAW");
  for (const c of candidates) {
    const expected = path.join(projectReal, ...c.split("/"));
    const r = await safeResolve(projectReal, c);
    if (!r.ok) {
      if (r.status === 403) throw new UploadError(403, "outside_root", `the ${label} folder leaves the project`);
      continue;
    }
    await assertPlainDir(projectReal, expected);
    return expected;
  }
  if (!create) return null;
  const r = await safeResolve(projectReal, rel, { mustExist: false });
  if (!r.ok) throw new UploadError(r.status === 403 ? 403 : 400, r.status === 403 ? "outside_root" : "invalid_path", r.reason);
  const expected = path.join(projectReal, ...rel.split("/"));
  await fsp.mkdir(expected, { recursive: true });
  await assertPlainDir(projectReal, expected);
  return expected;
}

/** `dir` must be a directory inside the project with no symlink on any segment below the (real) project folder. */
export async function assertPlainDir(projectReal: string, dir: string): Promise<void> {
  const rel = path.relative(projectReal, dir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new UploadError(403, "outside_root", "the destination folder leaves the project");
  let cur = projectReal;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = await fsp.lstat(cur);
    } catch {
      throw new UploadError(404, "not_found", "the destination folder is gone");
    }
    if (st.isSymbolicLink()) throw new UploadError(403, "outside_root", "the destination folder must not be a symlink");
    if (!st.isDirectory()) throw new UploadError(403, "outside_root", "the destination folder is not a directory");
  }
}

async function fsyncDir(dir: string): Promise<void> {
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

/** All upload sessions of one server. */
export class UploadManager {
  readonly maxUploadBytes: number;
  private readonly sessions = new Map<string, Session>();
  private readonly finished = new Map<string, Finished>();
  private readonly creates = new Map<Principal, number[]>();
  private readonly freeBytes: (dir: string) => Promise<number>;
  private readonly now: () => number;
  private readonly linkFn: (from: string, to: string) => Promise<void>;
  private readonly bodyIdleMs: number;
  private readonly log: (line: string) => void;
  private ready: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(readonly index: ProjectIndex | null, opts: UploadOptions = {}) {
    this.maxUploadBytes = opts.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_GB * GIB;
    this.freeBytes = opts.freeBytes ?? statfsFree;
    this.now = opts.now ?? (() => Date.now());
    this.linkFn = opts.link ?? ((a, b) => fsp.link(a, b));
    this.bodyIdleMs = opts.bodyIdleMs ?? BODY_IDLE_MS;
    this.log = opts.log ?? ((line) => process.stderr.write(`${line}\n`));
  }

  /**
   * BL-111: the session's lock, taking it over from a request in flight. That request is cut (its bytes stay on disk)
   * and we wait for it to let go, so a silent connection never blocks the retry. Same principal only (callers ran
   * `lookup`). False when it did not let go in time (→ 409 upload_busy).
   */
  private async takeOver(s: Session): Promise<boolean> {
    if (!s.busy) return true;
    const prev = s.inflight;
    if (!prev) return false;
    prev.cut();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([prev.settled, new Promise<void>((r) => (timer = setTimeout(r, TAKEOVER_WAIT_MS)))]);
    clearTimeout(timer);
    return !s.busy;
  }

  /** Rebuilds the sessions from the `.part` files of every indexed project (once), then sweeps idle ones. */
  init(): Promise<void> {
    if (!this.ready) {
      this.ready = this.rebuild().catch((e) => {
        process.stderr.write(`frameback: could not rebuild upload sessions: ${(e as Error).message}\n`);
      });
      if (!this.timer) {
        this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
        this.timer.unref();
      }
    }
    return this.ready!;
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** EP-009: is a file still arriving to this project? (an abandoned upload stops counting when its session expires) */
  async uploadingTo(projectPath: string): Promise<boolean> {
    await this.init();
    return [...this.sessions.values()].some((s) => s.doc.project === projectPath);
  }

  /** Open (unfinished) sessions, for tests and diagnostics. */
  get openCount(): number {
    return this.sessions.size;
  }

  private async rebuild(): Promise<void> {
    if (!this.index) return;
    const found = await this.index.get();
    const rootReal = await fsp.realpath(this.index.root).catch(() => null);
    if (!rootReal) return;
    for (const dp of found.projects) {
      const projectAbs = path.join(rootReal, ...dp.path.split("/"));
      for (const dest of UPLOAD_DESTS) {
        const dir = await destDirOf(projectAbs, dp, dest, false).catch(() => null);
        if (!dir) continue;
        let names: string[];
        try {
          names = await fsp.readdir(dir);
        } catch {
          continue;
        }
        for (const n of names) {
          const m = PART_JSON_RE.exec(n);
          if (!m) continue;
          await this.adopt(await fsp.realpath(projectAbs), dir, dest, dp.path, n, m[1], m[2]);
        }
      }
    }
    await this.sweep();
  }

  /** One `.part.json` found on disk → a session, when everything checks out. Anything odd is left untouched. */
  private async adopt(projectDir: string, dir: string, dest: UploadDest, project: string, jsonName: string, finalName: string, id: string): Promise<void> {
    if (this.sessions.has(id)) return;
    const json = path.join(dir, jsonName);
    const part = path.join(dir, `.${finalName}.${id}.part`);
    try {
      const jst = await fsp.lstat(json);
      if (!jst.isFile() || jst.size > 64 * 1024) return;
      const parsed = SessionDocSchema.safeParse(JSON.parse(await fsp.readFile(json, "utf8")));
      if (!parsed.success) return;
      const doc = parsed.data as SessionDoc;
      const name = sanitizeUploadName(doc.finalName, doc.dest);
      if (doc.uploadId !== id || doc.dest !== dest || doc.finalName !== finalName || doc.project !== project || !name.ok || name.name !== finalName) return;
      let pst;
      try {
        pst = await fsp.lstat(part);
      } catch (e) {
        if (isEnoent(e)) await unlinkQuiet(json); // orphan session file of ours: its bytes are gone
        return;
      }
      if (!pst.isFile() || pst.size > doc.size) return;
      this.sessions.set(id, { doc, projectDir, destDir: dir, part, json, ino: pst.ino, offset: pst.size, lastActivity: Math.max(pst.mtimeMs, jst.mtimeMs), busy: false });
    } catch {
      /* unreadable: leave it */
    }
  }

  /** Discards sessions idle for 24 h (only their `.part` and `.part.json`) and forgets old finished ones. */
  async sweep(): Promise<number> {
    const t = this.now();
    let n = 0;
    for (const [id, s] of this.sessions) {
      if (s.busy || t - s.lastActivity < IDLE_MS) continue;
      this.sessions.delete(id);
      await this.removeFiles(s);
      n++;
    }
    for (const [id, f] of this.finished) if (t - f.at > DONE_TTL_MS) this.finished.delete(id);
    return n;
  }

  private async removeFiles(s: Session): Promise<void> {
    // only our own files, and only if they are still the regular files we created
    try {
      const st = await fsp.lstat(s.part);
      if (st.isFile() && st.ino === s.ino) await fsp.unlink(s.part);
    } catch {
      /* gone */
    }
    await unlinkQuiet(s.json);
  }

  private countFor(principal: Principal): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.doc.principal === principal) n++;
    return n;
  }

  private rateLimited(principal: Principal): boolean {
    const t = this.now();
    const hits = (this.creates.get(principal) ?? []).filter((h) => t - h < CREATE_RATE.windowMs);
    this.creates.set(principal, hits);
    if (hits.length >= CREATE_RATE.max) return true;
    hits.push(t);
    return false;
  }

  /**
   * Free space after this upload AND every other open session on the same device finishes (L5): each session alone
   * could pass the check and still fill the disk together. `self` is the session being written (not counted twice).
   */
  private async assertSpace(dir: string, remaining: number, self?: Session): Promise<void> {
    let free: number;
    try {
      free = await this.freeBytes(dir);
    } catch {
      return; // unknown: the write itself reports ENOSPC
    }
    const dev = await fsp.stat(dir).then((st) => st.dev, () => null);
    let reserved = 0;
    for (const s of this.sessions.values()) {
      if (s === self) continue;
      const other = s.destDir === dir ? dev : await fsp.stat(s.destDir).then((st) => st.dev, () => null);
      // same device, or unknown (counted: better to refuse than to fill the disk)
      if (dev === null || other === null || other === dev) reserved += Math.max(0, s.doc.size - s.offset);
    }
    if (free - remaining - reserved < MIN_FREE_BYTES) throw new UploadError(507, "no_space", "not enough free space on the computer (at least 2 GiB must stay free after the upload)");
  }

  /** A free final name in `destDir`: not on disk (lstat, so a dangling symlink counts) and not reserved by a session. */
  private async freeName(destDir: string, name: string): Promise<string> {
    const reserved = new Set<string>();
    for (const s of this.sessions.values()) if (s.destDir === destDir) reserved.add(nameKey(s.doc.finalName));
    for (let n = 1; n <= 10_000; n++) {
      const candidate = suffixed(name, n);
      if (reserved.has(nameKey(candidate))) continue;
      try {
        await fsp.lstat(path.join(destDir, candidate));
      } catch (e) {
        if (isEnoent(e)) return candidate;
        throw e;
      }
    }
    throw new UploadError(409, "conflict", "too many files with this name");
  }

  async create(principal: Principal, dp: DiscoveredProject, projectAbs: string, body: { dest?: UploadDest; name: string; size: number; lastModified: number }): Promise<{ status: 200 | 201; session: UploadSession }> {
    await this.init();
    const dest: UploadDest = body.dest ?? "raw";
    const name = sanitizeUploadName(body.name, dest);
    if (!name.ok) throw new UploadError(name.status, "bad_name", name.reason);
    if (body.size > this.maxUploadBytes) throw new UploadError(413, "too_large", `the file is larger than the upload limit (${+(this.maxUploadBytes / GIB).toFixed(2)} GB)`);
    // resuming the same file: the caller's open session for the same project, name, size and lastModified
    for (const [id, s] of this.sessions) {
      const d = s.doc;
      if (d.principal === principal && d.project === dp.path && d.dest === dest && d.originalName === name.name && d.size === body.size && d.lastModified === body.lastModified) {
        s.lastActivity = Math.max(s.lastActivity, this.now());
        return { status: 200, session: { uploadId: id, offset: s.offset, finalName: d.finalName } };
      }
    }
    await this.sweep();
    if (this.sessions.size >= MAX_SESSIONS_TOTAL || this.countFor(principal) >= MAX_SESSIONS_PER_PRINCIPAL) {
      throw new UploadError(429, "too_many_uploads", "too many uploads in progress; finish or cancel one first", {}, { "Retry-After": "60" });
    }
    if (this.rateLimited(principal)) throw new UploadError(429, "too_many_uploads", "too many uploads started; wait a minute", {}, { "Retry-After": "60" });
    const destDir = await destDirOf(projectAbs, dp, dest, true);
    if (!destDir) throw new UploadError(404, "not_found", `the project has no ${DEST_LABEL[dest]} folder`);
    await this.assertSpace(destDir, body.size);
    const finalName = await this.freeName(destDir, name.name);
    const uploadId = randomBytes(16).toString("hex");
    const part = path.join(destDir, `.${finalName}.${uploadId}.part`);
    const json = `${part}.json`;
    const doc: SessionDoc = {
      v: 1,
      uploadId,
      principal,
      project: dp.path,
      dest,
      finalName,
      originalName: name.name,
      size: body.size,
      lastModified: body.lastModified,
      createdAt: new Date(this.now()).toISOString(),
    };
    const flags = FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW;
    let ino: number;
    const fh = await fsp.open(part, flags, 0o644);
    try {
      ino = (await fh.stat()).ino;
    } finally {
      await fh.close();
    }
    try {
      const jh = await fsp.open(json, flags, 0o644);
      try {
        await jh.writeFile(JSON.stringify(doc));
        await jh.sync();
      } finally {
        await jh.close();
      }
    } catch (e) {
      await unlinkQuiet(part);
      await unlinkQuiet(json);
      if ((e as NodeJS.ErrnoException).code === "ENOSPC") throw new UploadError(507, "no_space", "the disk is full");
      throw e;
    }
    this.sessions.set(uploadId, { doc, projectDir: await fsp.realpath(projectAbs), destDir, part, json, ino, offset: 0, lastActivity: this.now(), busy: false });
    return { status: 201, session: { uploadId, offset: 0, finalName } };
  }

  /** The caller's session (open or finished). Unknown ids and other principals' sessions look the same: 404. */
  private lookup(principal: Principal, id: string): { open?: Session; done?: Finished } {
    if (!UPLOAD_ID_RE.test(id)) throw new UploadError(404, "not_found", "unknown upload");
    const s = this.sessions.get(id);
    if (s && s.doc.principal === principal) return { open: s };
    const f = this.finished.get(id);
    if (f && f.principal === principal) return { done: f };
    throw new UploadError(404, "not_found", "unknown upload");
  }

  async status(principal: Principal, id: string): Promise<UploadProgress> {
    await this.init();
    const { open, done } = this.lookup(principal, id);
    if (done) return { offset: done.size, done: true, finalName: done.finalName };
    const s = open!;
    if (s.offset === s.doc.size && !s.busy) {
      // the bytes are all there but the server stopped before the final link: finish now
      s.busy = true;
      try {
        return await this.finish(id, s);
      } finally {
        s.busy = false;
      }
    }
    return { offset: s.offset, done: false };
  }

  async abort(principal: Principal, id: string): Promise<UploadProgress> {
    await this.init();
    const { open, done } = this.lookup(principal, id);
    if (done) throw new UploadError(409, "conflict", "this upload is already complete; it cannot be cancelled");
    const s = open!;
    if (!(await this.takeOver(s))) throw new UploadError(409, "upload_busy", "a chunk of this upload is being written");
    if (this.sessions.get(id) !== s) throw new UploadError(404, "not_found", "unknown upload");
    this.sessions.delete(id);
    await this.removeFiles(s);
    return { offset: 0, done: false };
  }

  /**
   * Writes one chunk read from `body` at `offset`. `cut` ends the request (the route destroys its socket): used when a
   * newer request supersedes this one or the body goes silent (BL-111).
   */
  async put(principal: Principal, id: string, offsetHeader: unknown, contentLength: number | null, body: AsyncIterable<Buffer>, cut: () => void = () => undefined): Promise<UploadProgress> {
    await this.init();
    let { open, done } = this.lookup(principal, id);
    const s0 = open;
    if (s0?.busy) {
      if (!(await this.takeOver(s0))) throw new UploadError(409, "upload_busy", "another chunk of this upload is being written");
      ({ open, done } = this.lookup(principal, id)); // the cut request may have finished the upload, or it was cancelled
    }
    if (done) {
      if (String(offsetHeader) === String(done.size) && !contentLength) return { offset: done.size, done: true, finalName: done.finalName };
      throw new UploadError(409, "offset_mismatch", "this upload is already complete", { offset: done.size }, { "Upload-Offset": String(done.size) });
    }
    const s = open!;
    if (s.busy) throw new UploadError(409, "upload_busy", "another chunk of this upload is being written");
    if (typeof offsetHeader !== "string" || !/^\d{1,16}$/.test(offsetHeader)) throw new UploadError(400, "invalid_path", "Upload-Offset header (a byte offset) is required");
    const offset = Number(offsetHeader);
    if (offset !== s.offset) throw new UploadError(409, "offset_mismatch", `expected offset ${s.offset}`, { offset: s.offset }, { "Upload-Offset": String(s.offset) });
    const remaining = s.doc.size - s.offset;
    const allowed = Math.min(MAX_CHUNK_BYTES, remaining);
    if (contentLength !== null && contentLength > MAX_CHUNK_BYTES) throw new UploadError(413, "too_large", "a chunk can be at most 8 MiB");
    if (contentLength !== null && contentLength > remaining) throw new UploadError(413, "too_large", "the chunk goes past the declared file size");

    s.busy = true;
    let release!: () => void;
    s.inflight = { cut, settled: new Promise<void>((r) => (release = r)) };
    const stats = (s.stats ??= { firstPutAt: this.now(), puts: 0, interrupted: 0, bytes: 0 });
    stats.puts++;
    // BL-111: a body that goes silent (the phone's connection vanished without closing) is cut instead of holding the
    // session for minutes; the bytes that arrived are kept and the client resumes from GET's offset
    let idle: NodeJS.Timeout | undefined;
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(cut, this.bodyIdleMs);
      idle.unref?.();
    };
    try {
      await assertPlainDir(s.projectDir, s.destDir).catch((e) => {
        throw e instanceof UploadError ? e : new UploadError(403, "outside_root", "the destination folder changed");
      });
      if (remaining > 0) await this.assertSpace(s.destDir, remaining, s);
      let fh: FileHandle;
      try {
        fh = await fsp.open(s.part, FS.O_WRONLY | FS.O_NOFOLLOW);
      } catch (e) {
        this.sessions.delete(id);
        await unlinkQuiet(s.json);
        throw new UploadError(410, "not_found", `the partial file is gone (${(e as NodeJS.ErrnoException).code ?? "error"}); start the upload again`);
      }
      let written = 0;
      let overflow = false;
      let failure: unknown = null;
      try {
        const st = await fh.stat();
        if (!st.isFile() || st.ino !== s.ino) throw new UploadError(409, "conflict", "the partial file was replaced; start the upload again");
        if (st.size !== s.offset) {
          // someone else touched it: trust the disk, but never past what we wrote
          s.offset = Math.min(st.size, s.doc.size);
          throw new UploadError(409, "offset_mismatch", `expected offset ${s.offset}`, { offset: s.offset }, { "Upload-Offset": String(s.offset) });
        }
        try {
          arm(); // only time spent waiting on the client counts, not our own checks above
          for await (const chunk of body) {
            arm();
            if (written + chunk.length > allowed) {
              overflow = true;
              break;
            }
            let pos = 0;
            while (pos < chunk.length) {
              const { bytesWritten } = await fh.write(chunk, pos, chunk.length - pos, offset + written);
              pos += bytesWritten;
              written += bytesWritten;
            }
          }
        } catch (e) {
          failure = e;
        }
        if (overflow) {
          // a client fault: the whole chunk is refused
          await fh.truncate(offset);
          written = 0;
        }
        clearTimeout(idle);
        const after = await fh.stat();
        s.offset = Math.min(after.size, s.doc.size);
        stats.bytes += Math.max(0, s.offset - offset);
        if (s.offset > offset) s.lastActivity = this.now();
      } finally {
        await fh.close().catch(() => undefined);
      }
      if (overflow) throw new UploadError(413, "too_large", contentLength === null ? "the chunk is larger than 8 MiB or goes past the declared size" : "the body is larger than its Content-Length");
      if (failure) {
        if ((failure as NodeJS.ErrnoException).code === "ENOSPC") throw new UploadError(507, "no_space", "the disk is full", { offset: s.offset }, { "Upload-Offset": String(s.offset) });
        if (failure instanceof UploadError) throw failure;
        // the connection dropped (or was cut): the bytes that arrived are kept; resume from GET's offset
        stats.interrupted++;
        throw new UploadError(400, "conflict", "the chunk was interrupted", { offset: s.offset }, { "Upload-Offset": String(s.offset) });
      }
      if (s.offset === s.doc.size) return await this.finish(id, s);
      return { offset: s.offset, done: false };
    } finally {
      clearTimeout(idle);
      s.busy = false;
      s.inflight = undefined;
      release();
    }
  }

  /** All bytes stored: fsync, link to a free final name (never overwrites), drop the `.part`. Caller holds the lock. */
  private async finish(id: string, s: Session): Promise<UploadProgress> {
    const fh = await fsp.open(s.part, FS.O_RDONLY | FS.O_NOFOLLOW);
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.ino !== s.ino || st.size !== s.doc.size) throw new UploadError(409, "conflict", "the partial file changed; start the upload again");
      await fh.sync();
    } finally {
      await fh.close();
    }
    // re-validate the folder right before the link (TOCTOU)
    await assertPlainDir(s.projectDir, s.destDir);
    let finalName: string | null = null;
    let useRename = false;
    for (let n = 1; n <= 10_000 && !finalName; n++) {
      const candidate = suffixed(s.doc.finalName, n);
      if (n > 1 && [...this.sessions.values()].some((o) => o !== s && o.destDir === s.destDir && nameKey(o.doc.finalName) === nameKey(candidate))) continue;
      const target = path.join(s.destDir, candidate);
      if (!useRename) {
        try {
          await this.linkFn(s.part, target);
          finalName = candidate;
          break;
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code ?? "";
          if (code === "EEXIST") continue;
          if (!NO_LINK.has(code)) throw e;
          useRename = true;
        }
      }
      // file systems without hard links: check, then rename (the only non-atomic step; never over an existing name)
      try {
        await fsp.lstat(target);
        continue;
      } catch (e) {
        if (!isEnoent(e)) throw e;
      }
      await fsp.rename(s.part, target);
      finalName = candidate;
    }
    if (!finalName) throw new UploadError(409, "conflict", "too many files with this name");
    if (!useRename) await fsp.unlink(s.part).catch(() => undefined);
    await unlinkQuiet(s.json);
    await fsyncDir(s.destDir);
    this.sessions.delete(id);
    this.finished.set(id, { principal: s.doc.principal, size: s.doc.size, finalName, at: this.now() });
    if (s.stats && s.doc.size >= MIB) {
      // BL-111: where the time goes, readable in the service log (no name, no path: only sizes and times; ≥ 1 MiB only)
      const secs = Math.max(0.001, (this.now() - s.stats.firstPutAt) / 1000);
      const mb = (n: number) => (n / MIB).toFixed(1);
      const perSec = s.stats.bytes / secs;
      // below 1 MiB/s in KiB/s: a slow phone upload (the case this line diagnoses) must not read "0.0 MiB/s"
      const rate = perSec >= MIB ? `${mb(perSec)} MiB/s` : `${Math.round(perSec / 1024)} KiB/s`;
      this.log(`frameback: upload received ${mb(s.stats.bytes)} MiB in ${secs.toFixed(1)} s (${rate}; ${s.stats.puts} request(s), ${s.stats.interrupted} interrupted)`);
    }
    return { offset: s.doc.size, done: true, finalName };
  }
}

// ------------------------------------------------------------------ routes ----

export interface UploadRoutesOptions extends UploadOptions {
  index: ProjectIndex | null;
}

const CreateBody = z.object({
  path: z.string().min(1).max(4096),
  dest: z.string(),
  name: z.string().min(1).max(1024),
  size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  lastModified: z.number().finite(),
});

function send(res: Response, e: UploadError): void {
  for (const [k, v] of Object.entries(e.headers)) res.setHeader(k, v);
  res.status(e.status).json({ error: e.message, code: e.code, ...e.extra });
}

/**
 * Mounts the upload routes. Must be called before the `/api` catch-all; capabilities.ts maps them to `upload.raw`, and a
 * `context` destination also needs `context.write`.
 */
export function mountUploadRoutes(app: Express, opts: UploadRoutesOptions): UploadManager {
  const manager = new UploadManager(opts.index, opts);
  const principalOf = (res: Response): Principal => (res.locals.principal as Principal | undefined) ?? "reviewer";
  const handle =
    (fn: (req: Request, res: Response, principal: Principal) => Promise<void>): RequestHandler =>
    (req, res, next) => {
      res.setHeader("Cache-Control", "no-store");
      const principal = principalOf(res);
      // defense in depth: the app middleware already ran mayCall
      if (!can(principal, "upload.raw")) return send(res, new UploadError(403, "forbidden", "not available for this access"));
      if (!opts.index) return send(res, new UploadError(404, "no_root", "no projects root is configured (start with `frameback serve --root <dir>`)"));
      fn(req, res, principal).catch((e) => {
        if (e instanceof UploadError) return res.headersSent ? res.end() : send(res, e);
        const code = (e as NodeJS.ErrnoException)?.code;
        if (code === "ENOSPC") return send(res, new UploadError(507, "no_space", "the disk is full"));
        if (code === "EACCES" || code === "EPERM" || code === "ELOOP") return send(res, new UploadError(403, "forbidden", "the destination folder is not writable"));
        next(e);
      });
    };

  app.post(
    "/api/project/uploads",
    express.json({ limit: "16kb" }),
    handle(async (req, res, principal) => {
      const parsed = CreateBody.safeParse(req.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new UploadError(400, "invalid_path", `${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"}`);
      }
      const body = parsed.data;
      if (!isDest(body.dest)) throw new UploadError(400, "invalid_path", "dest must be 'raw' or 'context'");
      if (body.dest === "context" && !can(principal, "context.write")) throw new UploadError(403, "forbidden", "not available for this access");
      const lex = checkRelPath(body.path);
      if (!lex.ok || lex.rel === "") throw new UploadError(400, "invalid_path", lex.ok ? "path is required" : lex.reason);
      const r = await safeResolve(opts.index!.root, lex.rel);
      if (!r.ok) throw new UploadError(r.status, r.code === "outside_root" ? "outside_root" : r.status === 404 ? "not_found" : "invalid_path", r.reason);
      const dp = await opts.index!.find(lex.rel);
      if (!dp) throw new UploadError(404, "not_found", "not a project");
      const { status, session } = await manager.create(principal, dp, r.abs, { ...body, dest: body.dest });
      res.status(status).json(session);
    }),
  );

  app.get(
    "/api/uploads/:id",
    handle(async (req, res, principal) => {
      const progress = await manager.status(principal, String(req.params.id));
      res.setHeader("Upload-Offset", String(progress.offset));
      res.json(progress);
    }),
  );

  app.put(
    "/api/uploads/:id",
    handle(async (req, res, principal) => {
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      // a non-safelisted type: a cross-site form cannot send it without a CORS preflight (which we never grant)
      if (type !== "application/octet-stream") throw new UploadError(415, "invalid_path", "Content-Type must be application/octet-stream");
      const cl = req.headers["content-length"];
      let contentLength: number | null = null;
      if (cl !== undefined) {
        if (!/^\d{1,16}$/.test(String(cl))) throw new UploadError(400, "invalid_path", "invalid Content-Length");
        contentLength = Number(cl);
      }
      // BL-111: `cut` ends this request when a newer one supersedes it or its body goes silent
      const cut = () => req.destroy(new Error("upload request cut"));
      const progress = await manager.put(principal, String(req.params.id), req.headers["upload-offset"], contentLength, req, cut);
      res.setHeader("Upload-Offset", String(progress.offset));
      res.json(progress);
    }),
  );

  app.delete(
    "/api/uploads/:id",
    handle(async (req, res, principal) => {
      res.json(await manager.abort(principal, String(req.params.id)));
    }),
  );

  return manager;
}
