/**
 * Create a project from the phone (EP-005 R3, SPEC §4): a folder picker under the projects root and the creation of a
 * project folder of the template.
 *
 *   GET  /api/folders?path=                                 -> FoldersResponse            (projects.read)
 *   POST /api/folders  {parent, name}                       -> 201 CreateFolderResponse   (folder.create)
 *   POST /api/projects {parent, date, topic, situation, pieces?} -> 201 CreateProjectResponse (project.create)
 *
 * Rules (security-critical, tested in folders.test.ts)
 * - Every path is relative to the root and goes through `checkRelPath` + `safeResolve`; on top of that the real path of
 *   the parent must be exactly the path asked for (no symlink anywhere on it, also one that stays inside the root) and
 *   no dot or `node_modules` segment. A parent inside a project or a code repository (`.git`) is refused: a project there
 *   would never be discovered (no nested projects).
 * - Depth: a parent has ≤ MAX_PARENT_DEPTH (4) segments, so a new folder sits at depth ≤ 4 and a new project at depth ≤ 5
 *   (as deep as discovery looks; deeper would be created but never listed).
 * - Folder names: NFC, trimmed, 1..80 characters, no `/` `\` NUL/control (C0, C1, U+2028/2029)/bidi characters, no leading dot, not
 *   `node_modules`. Project names: `YYYY-MM-DD_<topic>_<situation>` with the parts of EP-006 §4 (`[a-z0-9]+(-[a-z0-9]+)*`).
 * - Never overwrites: a folder is created with a plain `mkdir` (EEXIST → 409). A project is built in a hidden temporary
 *   folder next to it (`.frameback-new-<name>-XXXXXX`: raw/, contexto/, proyecto.json, fsync'ed) and renamed into
 *   place after re-checking the parent and that the name is still free. `rename` can only replace an EMPTY folder that
 *   appeared in that window (nothing is lost); a non-empty one or a file makes it fail → 409. Taken → 409 with the first
 *   free `-N` suggestion (`…_situacion-2`).
 * - Writes only the new folder; responses and errors never carry absolute paths.
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import express, { type Express, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import {
  DEFAULT_LAYOUT,
  MANIFEST_KIND,
  MAX_PARENT_DEPTH,
  NAME_PART_RE,
  PIECE_RE,
  checkRelPath,
  parseManifest,
  parseProjectFolderName,
  projectAt,
  safeResolve,
  type CreateConflict,
  type CreateFolderResponse,
  type CreateProjectResponse,
  type FolderEntry,
  type FoldersResponse,
} from "../core/index.js";
import { can, type CapabilityAction } from "./capabilities.js";
import { principalOf, sendError, type ProjectIndex } from "./projects.js";

/** Sub-folders listed per request. */
export const MAX_FOLDERS = 500;
export const MAX_FOLDER_NAME = 80;
/** Max length of the topic and of the situation (a `-N` suggestion may add a few characters). */
export const MAX_PART = 64;
export const MAX_PIECES = 20;
const SKIP = new Set(["node_modules"]);

const toPosix = (rootAbs: string, abs: string) => path.relative(rootAbs, abs).split(path.sep).join("/");

// ------------------------------------------------------------------- names ----

export type FolderNameCheck = { ok: true; name: string } | { ok: false; reason: string };

/** A new folder's name: one segment, readable by people (not bound to the naming convention). */
export function checkFolderName(raw: unknown): FolderNameCheck {
  if (typeof raw !== "string") return { ok: false, reason: "name must be a string" };
  const name = raw.normalize("NFC").trim();
  if (name === "") return { ok: false, reason: "name is empty" };
  if ([...name].length > MAX_FOLDER_NAME) return { ok: false, reason: `name is longer than ${MAX_FOLDER_NAME} characters` };
  if (name.includes("\u0000")) return { ok: false, reason: "name contains a NUL byte" };
  // C0, DEL, C1 (incl. NEL) and the Unicode line/paragraph separators (BL-063: YAML 1.1 readers and terminals treat them as breaks)
  // eslint-disable-next-line no-control-regex
  if (/[\u0001-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) return { ok: false, reason: "name contains control characters" };
  if (/[‎‏‪-‮⁦-⁩]/.test(name)) return { ok: false, reason: "name contains direction-control characters" };
  if (name.includes("/") || name.includes("\\")) return { ok: false, reason: "name must be a single folder (no '/' or '\\')" };
  if (name.startsWith(".")) return { ok: false, reason: "name must not start with '.'" };
  if (SKIP.has(name)) return { ok: false, reason: `'${name}' is not allowed` };
  return { ok: true, name };
}

// ----------------------------------------------------------------- parents ----

type Fail = { ok: false; status: 400 | 403 | 404; code: string; reason: string };
type Parent = { ok: true; rootReal: string; abs: string; rel: string; segments: string[] };

/**
 * A folder under the root that may be listed or written into: lexically safe, no dot / node_modules segments, depth
 * ≤ MAX_PARENT_DEPTH, exists, is a real directory reached without any symlink, and neither it nor an ancestor is a
 * project or a code repository.
 */
export async function resolveParent(root: string, rel: unknown): Promise<Parent | Fail> {
  if (rel === undefined || rel === null) rel = "";
  if (typeof rel !== "string") return { ok: false, status: 400, code: "invalid_path", reason: "path must be a string" };
  if (rel.length > 1024) return { ok: false, status: 400, code: "invalid_path", reason: "path is too long" };
  const lex = checkRelPath(rel);
  if (!lex.ok) return { ok: false, status: 400, code: "invalid_path", reason: lex.reason };
  if (lex.segments.some((s) => s.startsWith(".") || SKIP.has(s))) return { ok: false, status: 400, code: "invalid_path", reason: "hidden folders are not allowed" };
  if (lex.segments.length > MAX_PARENT_DEPTH) return { ok: false, status: 400, code: "invalid_path", reason: `too deep: projects live at most ${MAX_PARENT_DEPTH + 1} folders below the root` };
  let rootReal: string;
  try {
    rootReal = await fsp.realpath(root);
  } catch {
    return { ok: false, status: 404, code: "no_root", reason: "the projects root is not accessible" };
  }
  const r = await safeResolve(rootReal, lex.rel);
  if (!r.ok) return { ok: false, status: r.status, code: r.code === "outside_root" ? "outside_root" : r.status === 404 ? "not_found" : "invalid_path", reason: r.reason };
  if (toPosix(rootReal, r.abs) !== lex.rel) return { ok: false, status: 403, code: "outside_root", reason: "symlinked folders are not followed" };
  let st;
  try {
    st = await fsp.lstat(r.abs);
  } catch {
    return { ok: false, status: 404, code: "not_found", reason: "not found" };
  }
  if (!st.isDirectory()) return { ok: false, status: 400, code: "invalid_path", reason: "not a folder" };
  for (let i = 1; i <= lex.segments.length; i++) {
    const relI = lex.segments.slice(0, i).join("/");
    const absI = path.join(rootReal, ...lex.segments.slice(0, i));
    try {
      const entries = await fsp.readdir(absI, { withFileTypes: true });
      if (entries.some((e) => e.name === ".git")) return { ok: false, status: 400, code: "invalid_path", reason: "this folder is a code repository, not a place for projects" };
      if (await projectAt(absI, relI)) return { ok: false, status: 400, code: "invalid_path", reason: "this folder is inside a project; pick a folder that is not a project" };
    } catch {
      return { ok: false, status: 403, code: "forbidden", reason: "folder is not readable" };
    }
  }
  return { ok: true, rootReal, abs: r.abs, rel: lex.rel, segments: lex.segments };
}

/** The parent is still the same real directory (re-checked right before a write: TOCTOU). */
async function parentUnchanged(p: Parent): Promise<boolean> {
  try {
    const again = await fsp.realpath(p.abs);
    if (again !== p.abs || toPosix(p.rootReal, again) !== p.rel) return false;
    return (await fsp.lstat(again)).isDirectory();
  } catch {
    return false;
  }
}

async function exists(abs: string): Promise<boolean> {
  try {
    await fsp.lstat(abs);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** First free `<base>-N` (N = 2..99) in `dirAbs`, or null. */
async function freeSuffix(dirAbs: string, base: string): Promise<string | null> {
  for (let n = 2; n < 100; n++) if (!(await exists(path.join(dirAbs, `${base}-${n}`)))) return `${base}-${n}`;
  return null;
}

function writeError(res: Response, e: unknown): void {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return sendError(res, 403, "forbidden", "no permission to write in this folder");
  if (code === "ENOSPC") return sendError(res, 507, "no_space", "the disk is full");
  if (code === "ENAMETOOLONG") return sendError(res, 400, "bad_name", "name is too long");
  throw e;
}

// ------------------------------------------------------------------ bodies ----

const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date YYYY-MM-DD")
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, "is not a real calendar date");
const Part = z.string().max(MAX_PART, `must be at most ${MAX_PART} characters`).regex(NAME_PART_RE, "must be lowercase letters and digits, words joined by '-' (no accents, ñ, spaces or '_')");
const ParentRel = z.string().max(1024);

const CreateFolderBody = z.object({ parent: ParentRel, name: z.string().max(1024) }).strict();
const CreateProjectBody = z
  .object({
    parent: ParentRel,
    date: IsoDate,
    topic: Part,
    situation: Part,
    pieces: z
      .array(z.string().max(80).regex(PIECE_RE, "must be reel|yt|feed, or <format>-<N>-<slug> (e.g. reel-2-backstage)"))
      .max(MAX_PIECES)
      .refine((a) => new Set(a).size === a.length, "pieces must not repeat")
      .optional(),
  })
  .strict();

const firstIssue = (e: z.ZodError) => `${e.issues[0]?.path.join(".") || "body"}: ${e.issues[0]?.message ?? "invalid"}`;

/** The manifest of a new project (valid per `parseManifest`; checked before it is written). */
export function newManifest(name: string, date: string, pieces: string[] = []): string {
  const m: Record<string, unknown> = { schemaVersion: 1, kind: MANIFEST_KIND, name, created: date };
  if (pieces.length) m.pieces = pieces.map((id) => ({ id }));
  const text = `${JSON.stringify(m, null, 2)}\n`;
  const parsed = parseManifest(text);
  if (!parsed.ok) throw new Error(`internal: new manifest is invalid (${parsed.reason})`);
  return text;
}

// ------------------------------------------------------------------ routes ----

export interface FolderRoutesOptions {
  index: ProjectIndex | null;
}

/** Mounts the folder picker and project creation routes. Must be called before the `/api` catch-all. */
export function mountFolderRoutes(app: Express, opts: FolderRoutesOptions): void {
  const { index } = opts;
  const guard =
    (action: CapabilityAction): RequestHandler =>
    (req, res, next) => {
      res.setHeader("Cache-Control", "no-store");
      if (!can(principalOf(req, res), action)) return sendError(res, 403, "forbidden", "not available for this access");
      if (!index) return sendError(res, 404, "no_root", "no projects root is configured (start with `frameback serve --root <dir>`)");
      next();
    };
  const async_ =
    (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    (req, res, next) => {
      fn(req, res).catch(next);
    };
  const body = express.json({ limit: "16kb" });

  app.get(
    "/api/folders",
    guard("projects.read"),
    async_(async (req, res) => {
      const p = await resolveParent(index!.root, req.query.path ?? "");
      if (!p.ok) return sendError(res, p.status, p.code, p.reason);
      const entries = (await fsp.readdir(p.abs, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith(".") && !SKIP.has(e.name))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }));
      const page = entries.slice(0, MAX_FOLDERS);
      const folders: FolderEntry[] = [];
      for (let i = 0; i < page.length; i += 16) {
        const batch = await Promise.all(
          page.slice(i, i + 16).map(async (name): Promise<FolderEntry | null> => {
            const rel = p.rel ? `${p.rel}/${name}` : name;
            const abs = path.join(p.abs, name);
            try {
              const kids = await fsp.readdir(abs, { withFileTypes: true });
              const project = !!(await projectAt(abs, rel));
              // a code repository is not a place for projects (discovery skips it): left out of the picker
              if (!project && kids.some((k) => k.name === ".git")) return null;
              return { name, path: rel, project };
            } catch {
              return null; // unreadable: not offered
            }
          }),
        );
        for (const f of batch) if (f) folders.push(f);
      }
      const out: FoldersResponse = {
        path: p.rel,
        folders,
        truncated: entries.length > page.length,
        canCreateProject: p.segments.length <= MAX_PARENT_DEPTH,
        canCreateFolder: p.segments.length < MAX_PARENT_DEPTH,
      };
      res.json(out);
    }),
  );

  app.post(
    "/api/folders",
    guard("folder.create"),
    body,
    async_(async (req, res) => {
      const b = CreateFolderBody.safeParse(req.body);
      if (!b.success) return sendError(res, 400, "invalid_path", firstIssue(b.error));
      const name = checkFolderName(b.data.name);
      if (!name.ok) return sendError(res, 400, "bad_name", name.reason);
      const p = await resolveParent(index!.root, b.data.parent);
      if (!p.ok) return sendError(res, p.status, p.code, p.reason);
      if (p.segments.length >= MAX_PARENT_DEPTH) return sendError(res, 400, "invalid_path", `too deep: folders for projects go at most ${MAX_PARENT_DEPTH} levels below the root`);
      const target = path.join(p.abs, name.name);
      if (!(await parentUnchanged(p))) return sendError(res, 409, "conflict", "the folder changed while creating; try again");
      try {
        await fsp.mkdir(target);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") {
          const conflict: CreateConflict = { error: `'${name.name}' already exists here`, code: "conflict", suggestion: await freeSuffix(p.abs, name.name) };
          return res.status(409).json(conflict);
        }
        return writeError(res, e);
      }
      const out: CreateFolderResponse = { path: p.rel ? `${p.rel}/${name.name}` : name.name };
      res.status(201).json(out);
    }),
  );

  app.post(
    "/api/projects",
    guard("project.create"),
    body,
    async_(async (req, res) => {
      const b = CreateProjectBody.safeParse(req.body);
      if (!b.success) return sendError(res, 400, "bad_name", firstIssue(b.error));
      const { date, topic, situation, pieces } = b.data;
      const name = `${date}_${topic}_${situation}`;
      const check = parseProjectFolderName(name);
      if (!check.ok) return sendError(res, 400, "bad_name", check.reason);
      const p = await resolveParent(index!.root, b.data.parent);
      if (!p.ok) return sendError(res, p.status, p.code, p.reason);
      const target = path.join(p.abs, name);
      const rel = p.rel ? `${p.rel}/${name}` : name;
      const conflict = async () => {
        const free = await freeSuffix(p.abs, name);
        const body: CreateConflict = { error: `a folder named '${name}' already exists here`, code: "conflict", suggestion: free, ...(free ? { situation: free.slice(date.length + topic.length + 2) } : {}) };
        res.status(409).json(body);
      };
      if (await exists(target)) return conflict();

      const manifest = newManifest(name, date, pieces);
      // build in a hidden temporary folder, then rename into place; the temporary folder is always removed BEFORE the
      // answer is sent (so a client never sees it)
      let tmp: string | null = null;
      let outcome: "created" | "conflict" | "changed";
      try {
        tmp = await fsp.mkdtemp(path.join(p.abs, `.frameback-new-${name}-`));
        await fsp.mkdir(path.join(tmp, DEFAULT_LAYOUT.raw));
        await fsp.mkdir(path.join(tmp, DEFAULT_LAYOUT.context));
        const fh = await fsp.open(path.join(tmp, "proyecto.json"), "wx", 0o644);
        try {
          await fh.writeFile(manifest, "utf8");
          await fh.sync();
        } finally {
          await fh.close();
        }
        if (!(await parentUnchanged(p))) outcome = "changed";
        else if (await exists(target)) outcome = "conflict";
        else {
          try {
            await fsp.rename(tmp, target);
            tmp = null;
            outcome = "created";
          } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "ENOTDIR" && code !== "EISDIR") throw e;
            outcome = "conflict";
          }
        }
      } catch (e) {
        if (tmp) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
        return writeError(res, e);
      }
      if (tmp) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
      if (outcome === "changed") return void res.status(409).json({ error: "the folder changed while creating; try again", code: "conflict", suggestion: null } satisfies CreateConflict);
      if (outcome === "conflict") return conflict();
      // make the rename durable (best effort: not every file system lets a directory be fsync'ed)
      await fsp
        .open(p.abs, "r")
        .then(async (d) => {
          try {
            await d.sync();
          } finally {
            await d.close();
          }
        })
        .catch(() => {});
      const out: CreateProjectResponse = { path: rel, name, raw: DEFAULT_LAYOUT.raw, context: DEFAULT_LAYOUT.context };
      res.status(201).json(out);
    }),
  );
}
