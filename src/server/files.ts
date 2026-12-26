/**
 * Files of a project over HTTP (EP-006 §7, N6): list a directory, preview a file inline when that is safe, download it.
 *
 *   GET /api/project/files?path=&dir=&cursor=&sort=name|date  -> FilesListResponse (2000 entries per page)
 *   GET /media/project/file?path=&file=[&download=1]           -> the bytes (single Range; HEAD)
 *
 * Read only; capability `files.read` (local and owner; the reviewer gets 403 from the app middleware and again here).
 * Every path is relative to the project and goes through `safeResolve` (lexical checks + realpath confinement to the
 * project); the file is then opened with O_NOFOLLOW and checked with fstat, so a swap between the check and the open
 * cannot point it elsewhere. Responses and errors never carry absolute paths.
 *
 * Never listed nor served: `.frameback/` and every dot-file or dot-dir, `*.part`, `review/` dirs, `.timeline.json` and
 * `.script.json` sidecars (`classify` → `hidden`), and symlinks (listing only; a symlink opened by name is served only
 * when its real target stays inside the project).
 *
 * Inline only: video, audio, `jpg|jpeg|png|webp|gif`, and `md|txt|srt|vtt` as `text/plain` up to 1 MB. Everything
 * else — `svg|html|htm|xml|js…`, PDF, HEIC, unknown types — is always `Content-Disposition: attachment` with a type that
 * cannot render (`application/octet-stream`), plus `X-Content-Type-Options: nosniff` and a sandboxing CSP.
 */
import { constants as fsc, createReadStream, promises as fsp } from "node:fs";
import { pipeline, Readable } from "node:stream";
import path from "node:path";
import type { Express, Request, RequestHandler, Response } from "express";
import {
  checkRelPath,
  classify,
  listShowcaseDirs,
  isReviewableVideo,
  isReviewableAsset,
  mediaKindOf,
  safeResolve,
  type DiscoveredProject,
  type FileEntry,
  type FilesListResponse,
  type FilesShortcut,
  type FilesShortcutKey,
  type FilesSort,
} from "../core/index.js";
import { can } from "./capabilities.js";
import { principalOf, resolveProject, sendError, type ProjectIndex } from "./projects.js";
import type { Registry } from "./registry.js";
import { seenToken } from "./seen-file.js";

/**
 * L4: O_NOFOLLOW protects only the last path component, so a parent folder swapped for a symlink between `safeResolve`
 * and `open` could point the open outside the project. After opening, check that what was opened is still the file
 * that the path resolves to inside the project: on Linux the fd's own path (`/proc/self/fd`), everywhere a fresh
 * realpath of the same path that must be unchanged and inside the project, with the same device and inode as the fd.
 * A swap that is undone again inside that window is not detected (needs write access to the project; SECURITY.md).
 */
export async function openedInside(fd: number, st: { dev: number; ino: number }, projectAbs: string, abs: string): Promise<boolean> {
  try {
    const root = await fsp.realpath(projectAbs);
    const inside = (p: string) => p === root || p.startsWith(root + path.sep);
    if (process.platform === "linux") {
      const viaFd = await fsp.readlink(`/proc/self/fd/${fd}`).catch(() => null);
      if (viaFd !== null && !inside(viaFd)) return false;
    }
    const again = await fsp.realpath(abs);
    if (again !== abs || !inside(again)) return false;
    const now = await fsp.stat(again);
    return now.dev === st.dev && now.ino === st.ino;
  } catch {
    return false;
  }
}

/** Entries per page of `GET /api/project/files` (EP-006 §7: a directory with more is paged by cursor). */
export const FILES_PAGE = 2000;
/** Text files are previewed inline up to this size; bigger ones are downloads. */
export const TEXT_PREVIEW_MAX = 1024 * 1024;
/** A directory with more entries than this is listed partially (protects the server from pathological folders). */
export const MAX_DIR_ENTRIES = 200_000;

// ------------------------------------------------------------ content policy ----

export interface ContentPolicy {
  type: string;
  disposition: "inline" | "attachment";
}

const INLINE_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  aac: "audio/aac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
};
const TEXT_EXT = new Set(["md", "txt", "srt", "vtt"]);
/** Types a browser could execute or render as a document: never inline, whatever the request asks. */
export const NEVER_INLINE_EXT = new Set(["svg", "svgz", "html", "htm", "xhtml", "xht", "xml", "xsl", "xslt", "js", "mjs", "cjs", "css", "wasm", "swf"]);

const extOf = (name: string): string => {
  const lower = name.toLowerCase();
  const i = lower.lastIndexOf(".");
  return i > 0 ? lower.slice(i + 1) : "";
};

/**
 * Content type and disposition of a project file. Pure; the single decision point for what a browser may render.
 * `download` forces attachment (the type stays, so the phone's share sheet knows it is a video).
 */
export function contentPolicy(name: string, size: number, download = false): ContentPolicy {
  const ext = extOf(name);
  if (NEVER_INLINE_EXT.has(ext)) return { type: "application/octet-stream", disposition: "attachment" };
  const media = INLINE_TYPES[ext];
  if (media) return { type: media, disposition: download ? "attachment" : "inline" };
  if (TEXT_EXT.has(ext)) return { type: "text/plain; charset=utf-8", disposition: download || size > TEXT_PREVIEW_MAX ? "attachment" : "inline" };
  if (ext === "heic" || ext === "heif") return { type: `image/${ext}`, disposition: "attachment" };
  if (ext === "pdf") return { type: "application/pdf", disposition: "attachment" };
  return { type: "application/octet-stream", disposition: "attachment" };
}

/** RFC 6266 / 5987: an ASCII fallback plus the exact UTF-8 name. Quotes, backslashes and control chars never pass. */
export function contentDisposition(disposition: "inline" | "attachment", name: string): string {
  const nfc = name.normalize("NFC");
  // eslint-disable-next-line no-control-regex
  const ascii = nfc.replace(/[^\x20-\x7e]|["\\%;]/gu, "_") || "download";
  const star = encodeURIComponent(nfc).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${star}`;
}

export type ByteRange = { start: number; end: number };

/**
 * One `Range: bytes=` against a file of `size` bytes. null = ignore it and send the whole file (missing, not bytes,
 * several ranges, malformed); "unsatisfiable" = 416.
 */
export function parseRange(header: string | undefined, size: number): ByteRange | "unsatisfiable" | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, a, b] = m;
  if (a === "" && b === "") return null;
  if (a.length > 15 || b.length > 15) return null;
  if (a === "") {
    const n = Number(b);
    if (n === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  if (start >= size) return "unsatisfiable";
  const end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  if (end < start) return null;
  return { start, end };
}

// ----------------------------------------------------------------- listing ----

interface Listed {
  name: string;
  rel: string;
  dir: boolean;
  size: number | null;
  mtimeMs: number;
  abs: string;
}

type CursorKey = [dirFirst: 0 | 1, mtime: number, name: string];

const keyOf = (e: Listed, sort: FilesSort): CursorKey => [e.dir ? 0 : 1, sort === "date" ? e.mtimeMs : 0, e.name];

function cmpName(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la !== lb) return la < lb ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function cmpKey(a: CursorKey, b: CursorKey, sort: FilesSort): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (sort === "date" && a[1] !== b[1]) return b[1] - a[1]; // newest first
  return cmpName(a[2], b[2]);
}

export function encodeCursor(sort: FilesSort, key: CursorKey): string {
  return Buffer.from(JSON.stringify({ s: sort, k: key })).toString("base64url");
}

export function decodeCursor(raw: string, sort: FilesSort): CursorKey | null {
  if (raw.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { s?: unknown; k?: unknown };
    const k = v.k;
    if (v.s !== sort || !Array.isArray(k) || k.length !== 3) return null;
    if ((k[0] !== 0 && k[0] !== 1) || typeof k[1] !== "number" || !Number.isFinite(k[1]) || typeof k[2] !== "string") return null;
    return k as CursorKey;
  } catch {
    return null;
  }
}

/** Runs `fn` over `items` with at most `limit` in flight. */
async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

async function isDir(abs: string): Promise<boolean> {
  try {
    return (await fsp.stat(abs)).isDirectory();
  } catch {
    return false;
  }
}

/** The fixed accesses of the project, resolved against its layout (and `RAW/` in a legacy project). */
async function shortcutsOf(projectAbs: string, dp: DiscoveredProject): Promise<FilesShortcut[]> {
  const exists = async (rel: string) => {
    const r = await safeResolve(projectAbs, rel);
    return r.ok && (await isDir(r.abs));
  };
  const keys: [FilesShortcutKey, string][] = [
    ["final", dp.layout.final],
    ["deliveries", dp.layout.deliveries],
    ["raw", dp.layout.raw],
    ["context", dp.layout.context],
    ["workshop", dp.layout.workshop],
  ];
  const showcase = await listShowcaseDirs(projectAbs, dp.layout);
  const piecesOf = (area: "deliveries" | "final") =>
    showcase.filter((d) => d.area === area && d.piece !== null && !d.artifact && !d.publicationRoot).map((d) => ({ id: d.piece!, dir: d.dir }));
  return Promise.all(
    keys.map(async ([key, dir]) => {
      if (await exists(dir)) return { key, dir, exists: true, ...(key === "final" || key === "deliveries" ? { pieces: piecesOf(key) } : {}) };
      if (key === "raw" && dp.template === "none" && dir !== "RAW" && (await exists("RAW"))) return { key, dir: "RAW", exists: true };
      return { key, dir, exists: false };
    }),
  );
}

function toEntry(e: Listed, dp: DiscoveredProject, registry: Registry): FileEntry {
  const cls = classify(e.rel, { layout: dp.layout, template: dp.template });
  const media = e.dir ? "other" : mediaKindOf(e.name);
  const layoutOpts = { layout: dp.layout, template: dp.template };
  // EP-004 (BL-058): a current/previous cover, thumb or post text opens its asset review too
  const asset = !e.dir && isReviewableAsset(e.rel, layoutOpts);
  const reviewable = !e.dir && (isReviewableVideo(e.rel, layoutOpts) || asset);
  let rid: string | null | undefined;
  if (!e.dir && ((media === "video" && (cls.class === "current" || cls.class === "previous")) || reviewable)) rid = registry.byVideo(e.abs)?.rid ?? null;
  return {
    name: e.name,
    path: e.rel,
    type: e.dir ? "dir" : "file",
    size: e.size,
    mtime: new Date(e.mtimeMs).toISOString(),
    class: cls.class,
    media,
    ...(cls.asset ? { asset: cls.asset } : {}),
    ...(cls.reason ? { reason: cls.reason } : {}),
    ...(rid !== undefined ? { rid } : {}),
    ...(reviewable ? { reviewable } : {}),
  };
}

const isHidden = (rel: string, dp: DiscoveredProject) => classify(rel, { layout: dp.layout, template: dp.template }).class === "hidden";

/**
 * Streams a file already confined by `safeResolve` to `rootAbs`: O_NOFOLLOW open, fstat (regular file), the L4 re-check
 * (`openedInside`), the content policy of `contentPolicy` (inline only for safe media/text; nosniff; sandboxing CSP on
 * anything that is not media), single Range, HEAD. Shared by Files and the attachments of agent replies (BL-089).
 */
export async function sendConfinedFile(req: Request, res: Response, rootAbs: string, abs: string, name: string): Promise<void> {
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(abs, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return sendError(res, 404, "not_found", "not found");
    if (code === "ELOOP") return sendError(res, 403, "outside_root", "symlinks are not followed");
    if (code === "EISDIR") return sendError(res, 400, "invalid_path", "not a file");
    return sendError(res, 403, "invalid_path", "file is not readable");
  }
  let handedOff = false;
  try {
    const st = await fh.stat();
    if (!st.isFile()) return sendError(res, 400, "invalid_path", "not a file");
    if (!(await openedInside(fh.fd, st, rootAbs, abs))) return sendError(res, 403, "outside_root", "the file moved while it was opened");
    // `seen`: only the content that the token is of (approving shows exactly what it approves)
    const seen = typeof req.query.seen === "string" ? await seenToken(fh) : null;
    if (seen && seen.token !== req.query.seen) return sendError(res, 409, "file_changed", "the file changed");
    const download = req.query.download === "1" || req.query.download === "true";
    const policy = contentPolicy(name, st.size, download);
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;

    res.setHeader("Content-Type", policy.type);
    res.setHeader("Content-Disposition", contentDisposition(policy.disposition, name));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Last-Modified", st.mtime.toUTCString());
    res.setHeader("ETag", etag);
    if (policy.disposition === "attachment" || policy.type.startsWith("text/")) {
      // nothing served here may run: even if a browser renders it, it is a sandboxed document without scripts
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'");
    }

    const ifRange = req.headers["if-range"];
    const rangeHeader = ifRange && ifRange !== etag ? undefined : req.headers.range;
    const range = parseRange(rangeHeader, st.size);
    if (range === "unsatisfiable") {
      res.setHeader("Content-Range", `bytes */${st.size}`);
      // the error body is JSON: drop the media headers set for the file (a 416 must not claim video/mp4)
      res.removeHeader("Content-Type");
      res.removeHeader("Content-Disposition");
      return sendError(res, 416, "invalid_range", "range not satisfiable");
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : st.size - 1;
    if (range) {
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${st.size}`);
    }
    res.setHeader("Content-Length", String(st.size === 0 ? 0 : end - start + 1));
    if (req.method === "HEAD" || st.size === 0) return void res.end();

    // A client that went away during the awaits above already fired "close": streaming to it would leave the
    // FileHandle open until GC, which kills the process on Node ≥ 24. Then the `finally` closes the handle.
    if (res.destroyed || req.socket.destroyed) return;
    if (seen?.bytes) return void pipeline(Readable.from([seen.bytes.subarray(start, end + 1)]), res, () => undefined);
    const stream = createReadStream("", { fd: fh, start, end, autoClose: true });
    handedOff = true;
    // pipeline destroys the read stream (closing the handle) whenever the response closes or fails
    pipeline(stream, res, () => undefined);
  } finally {
    if (!handedOff) await fh.close().catch(() => {});
  }
}

// ------------------------------------------------------------------ routes ----

export interface FileRoutesOptions {
  index: ProjectIndex | null;
  registry: Registry;
}

/** Maps a `safeResolve` failure to the HTTP answer (never with an absolute path). */
function sendResolveError(res: Response, r: { code: string; status: number; reason: string }): void {
  const code = r.code === "outside_root" ? "outside_root" : r.status === 404 ? "not_found" : "invalid_path";
  sendError(res, r.status, code, r.reason);
}

/** Mounts the file routes on `app`. Must be called before the `/api` and `/media` catch-alls. */
export function mountFileRoutes(app: Express, opts: FileRoutesOptions): void {
  const { index, registry } = opts;
  const guard: RequestHandler = (req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!res.getHeader("Cache-Control")) res.setHeader("Cache-Control", "private, no-cache");
    if (!can(principalOf(req, res), "files.read")) return sendError(res, 403, "forbidden", "not available for this access");
    next();
  };
  const async_ =
    (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    (req, res, next) => {
      fn(req, res).catch(next);
    };

  app.get(
    "/api/project/files",
    guard,
    async_(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const found = await resolveProject(index, res, req.query.path);
      if (!found) return;
      const { dp, abs: projectAbs } = found;
      const dirRaw = req.query.dir ?? "";
      if (typeof dirRaw !== "string") return sendError(res, 400, "invalid_path", "dir must be a string");
      const lex = checkRelPath(dirRaw);
      if (!lex.ok) return sendError(res, 400, "invalid_path", lex.reason);
      if (lex.rel !== "" && isHidden(lex.rel, dp)) return sendError(res, 404, "not_found", "not found");
      const sortRaw = req.query.sort ?? "name";
      if (sortRaw !== "name" && sortRaw !== "date") return sendError(res, 400, "invalid_path", "sort must be 'name' or 'date'");
      const sort: FilesSort = sortRaw;
      let after: CursorKey | null = null;
      if (req.query.cursor !== undefined && req.query.cursor !== "") {
        if (typeof req.query.cursor !== "string" || !(after = decodeCursor(req.query.cursor, sort))) return sendError(res, 400, "invalid_path", "invalid cursor");
      }

      const r = await safeResolve(projectAbs, lex.rel);
      if (!r.ok) return sendResolveError(res, r);
      if (!(await isDir(r.abs))) return sendError(res, 400, "invalid_path", "not a directory");

      let dirents;
      try {
        dirents = await fsp.readdir(r.abs, { withFileTypes: true });
      } catch {
        return sendError(res, 403, "invalid_path", "directory is not readable");
      }
      const candidates = dirents
        .slice(0, MAX_DIR_ENTRIES)
        .filter((d) => !d.isSymbolicLink() && (d.isFile() || d.isDirectory()))
        .map((d) => ({ name: d.name, rel: lex.rel ? `${lex.rel}/${d.name}` : d.name, dir: d.isDirectory() }))
        .filter((d) => !isHidden(d.rel, dp));
      const listed = (
        await pool(candidates, 64, async (c): Promise<Listed | null> => {
          const abs = path.join(r.abs, c.name);
          try {
            const st = await fsp.lstat(abs);
            if (st.isSymbolicLink()) return null;
            return { ...c, abs, size: c.dir ? null : st.size, mtimeMs: st.mtimeMs };
          } catch {
            return null; // vanished
          }
        })
      ).filter((e): e is Listed => e !== null);

      listed.sort((a, b) => cmpKey(keyOf(a, sort), keyOf(b, sort), sort));
      const start = after ? listed.findIndex((e) => cmpKey(keyOf(e, sort), after!, sort) > 0) : 0;
      const page = start < 0 ? [] : listed.slice(start, start + FILES_PAGE);
      const more = start >= 0 && start + FILES_PAGE < listed.length;

      const body: FilesListResponse = {
        path: dp.path,
        dir: lex.rel,
        entries: page.map((e) => toEntry(e, dp, registry)),
        cursor: more ? encodeCursor(sort, keyOf(page[page.length - 1], sort)) : null,
        sort,
        total: listed.length,
        shortcuts: await shortcutsOf(projectAbs, dp),
      };
      res.json(body);
    }),
  );

  app.get(
    "/media/project/file",
    guard,
    async_(async (req, res) => {
      const found = await resolveProject(index, res, req.query.path);
      if (!found) return;
      const { dp, abs: projectAbs } = found;
      const fileRaw = req.query.file;
      if (typeof fileRaw !== "string" || fileRaw === "") return sendError(res, 400, "invalid_path", "file is required");
      const lex = checkRelPath(fileRaw);
      if (!lex.ok) return sendError(res, 400, "invalid_path", lex.reason);
      if (isHidden(lex.rel, dp)) return sendError(res, 404, "not_found", "not found");
      const r = await safeResolve(projectAbs, lex.rel);
      if (!r.ok) return sendResolveError(res, r);

      await sendConfinedFile(req, res, projectAbs, r.abs, path.basename(lex.rel));
    }),
  );
}
