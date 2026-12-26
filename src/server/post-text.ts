/**
 * Editing the post text by hand (BL-137, EP-004; PROTOCOL §10.12). The only asset Frameback ever writes, and only when
 * the owner presses Save: the next `_post_vNN.md`, never a change to an existing file.
 *
 *   GET  /api/reviews/:rid/post-text   -> PostTextState: the newest version of the text, whatever version `:rid` is
 *   POST /api/reviews/:rid/post-text   {base: {name, hash}, blocks: [{id, text}]} -> SavePostTextResponse
 *
 * Security (capability `post.edit`: local and owner; a reviewer gets 403 from the app middleware and again here)
 * - The client never sends a path: the folder and the name come from the review and from what is on disk.
 * - The folder must be a plain folder of the project (no symlink on any segment); the base is opened with O_NOFOLLOW and
 *   re-checked (`openedInside`).
 * - One save at a time per base version (the lock of its review, shared by every server on the disk); the base is checked
 *   again inside it and after claiming the number, so two saves from one version never both succeed.
 * - Never over a file: the number is above every version in the piece's folders (archived ones too) and every review
 *   folder, the review folder of the new version is claimed with an exclusive create (two saves at once: one wins), and
 *   the bytes are linked to the final name, which fails if an agent delivered that version meanwhile. Whoever loses gets
 *   409 and keeps the text in the browser.
 * - Plain text only, the whole file at most 64 KB, and the result must read back exactly as it was written (`editPost`).
 */
import { constants as fsc, promises as fsp } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import express, { type Express, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import {
  OWNER_EDIT_FILE,
  POST_LIMITS,
  REVIEW_DIR_NAME,
  artifactBaseOf,
  atomicWriteJson,
  chainContext,
  editPost,
  flatDirs,
  legacyVersionOf,
  parseAssetName,
  parsePost,
  pieceDirs,
  publicationDirs,
  readOwnerEdit,
  readReview,
  reviewDirForVideo,
  reviewExists,
  reviewableAssetName,
  setReviewState,
  withLock,
  type ChainContext,
  type OwnerEdit,
  type PostTextState,
  type SavePostTextResponse,
} from "../core/index.js";
import { AssetHttpError } from "./assets.js";
import { can, type Principal } from "./capabilities.js";
import { FinalError, NO_LINK, plainDir } from "./finals.js";
import { openedInside } from "./files.js";
import type { ProjectIndex } from "./projects.js";
import type { Registry, RegistryEntry } from "./registry.js";
import { projectOfReview } from "./requests.js";
import { contentToken } from "./seen-file.js";

/** A number above this is not a version anybody delivered: it must not decide the next one. */
const MAX_VERSION = 99_999;
const errno = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? "";
const vNN = (v: number) => `v${String(v).padStart(2, "0")}`;

interface Version { version: number; name: string; abs: string }
interface Series {
  ctx: ChainContext;
  base: string;
  piece: string;
  newest: Version;
  /** above every file and every review folder of this text */
  next: number;
  /** project-relative folder new versions go to */
  dir: string;
}

/** Every version of the text `entry` is about, in all the folders its versions may live in. */
async function seriesOf(entry: RegistryEntry, index: ProjectIndex | null): Promise<Series> {
  const cur = reviewableAssetName(path.basename(entry.videoPath));
  if (cur?.artifact !== "post") throw new AssetHttpError(400, "this review is not about a post text", "invalid");
  // under the projects root nothing is reached through a symlink, even one that appeared after the review was opened
  const dirReal = await fsp.realpath(path.dirname(entry.videoPath)).catch(() => null);
  if (index && dirReal) {
    const rootReal = await fsp.realpath(index.root);
    for (const r of [index.root, rootReal]) {
      const rel = path.relative(r, path.dirname(entry.videoPath));
      if (!rel.startsWith("..") && !path.isAbsolute(rel) && path.join(rootReal, rel) !== dirReal) throw new AssetHttpError(403, "the folder of the post text must not be a symlink", "outside_root");
    }
  }
  const ctx = await chainContext(entry.videoPath);
  if (!ctx) throw new AssetHttpError(404, "the post file is missing", "not_found");
  const base = artifactBaseOf(cur);
  const pub = publicationDirs(ctx.layout, cur.piece);
  const archived = new Set([pub.previous.post, pieceDirs(ctx.layout, cur.piece).previous, flatDirs(ctx.layout).previous]);
  // the order decides between two copies of one version: the current folder of texts, then the others, archived ones last
  const rank = (d: string) => (d === pub.current.post ? 0 : archived.has(d) ? 2 : 1);
  const dirs = [...ctx.dirs].sort((a, b) => rank(a) - rank(b));
  const reviewName = new RegExp(`^${base.replace(/[^A-Za-z0-9]/g, "\\$&")}_v([0-9]{2,})$`);
  let newest: (Version & { dir: string }) | null = null;
  let top = 0;
  for (const dir of dirs) {
    const abs = path.join(ctx.root, ...(dir === "" ? [] : dir.split("/")));
    for (const e of await fsp.readdir(abs, { withFileTypes: true }).catch(() => [])) {
      const parsed = parseAssetName(e.name);
      // lettered variants (`_post_b_v03.md`) share the counter, so they count for the number but are not "the" text
      if (!parsed.ok || parsed.asset.version == null || parsed.asset.version > MAX_VERSION || artifactBaseOf(parsed.asset) !== base) continue;
      top = Math.max(top, parsed.asset.version);
      if (e.isFile() && reviewableAssetName(e.name) && (!newest || parsed.asset.version > newest.version)) newest = { version: parsed.asset.version, name: e.name, abs: path.join(abs, e.name), dir };
    }
    for (const name of await fsp.readdir(path.join(abs, REVIEW_DIR_NAME)).catch(() => [] as string[])) {
      const v = Number(reviewName.exec(name)?.[1] ?? 0);
      if (v <= MAX_VERSION) top = Math.max(top, v);
    }
  }
  if (!newest) throw new AssetHttpError(404, "the post file is missing", "not_found");
  return { ctx, base, piece: cur.piece, newest, next: top + 1, dir: archived.has(newest.dir) ? pub.current.post : newest.dir };
}

/** The exact text of a version and the hash that identifies it; `error` when it cannot be shown or edited. */
async function readVersion(root: string, abs: string): Promise<{ raw: string; hash: string; error: string | null }> {
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(abs, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0));
  } catch {
    throw new AssetHttpError(404, "the post file is missing", "not_found");
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new AssetHttpError(404, "the post file is missing", "not_found");
    if (!(await openedInside(fh.fd, st, root, abs))) throw new AssetHttpError(403, "outside the project", "outside_root");
    if (st.size > POST_LIMITS.maxBytes) return { raw: "", hash: `size:${st.size}`, error: "the post text is larger than 64 KB" };
    const bytes = await fh.readFile();
    const hash = createHash("sha256").update(bytes).digest("hex");
    const parsed = parsePost(bytes);
    if (!parsed.ok) return { raw: "", hash, error: parsed.reason };
    return { raw: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes), hash, error: null };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** Writes `text` as a new file: complete or not there, and never over something that has the name (EEXIST). */
async function createFile(dirAbs: string, name: string, text: string): Promise<void> {
  const target = path.join(dirAbs, name);
  const tmp = path.join(dirAbs, `.${name}.${randomBytes(8).toString("hex")}.tmp`);
  const write = async (file: string) => {
    const fh = await fsp.open(file, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW ?? 0), 0o644);
    try {
      await fh.writeFile(text).then(() => fh.sync()).finally(() => fh.close());
    } catch (e) {
      // this call created the file: a cut one must not stay as the newest version
      await fsp.unlink(file).catch(() => {
        if (file === target) throw new AssetHttpError(500, `${name} could not be written completely nor removed: delete that file before saving again`, "incomplete_file");
      });
      throw e;
    }
  };
  try {
    await write(tmp);
    try {
      await fsp.link(tmp, target);
    } catch (e) {
      if (!NO_LINK.has(errno(e))) throw e;
      await write(target); // a disk without hard links: still exclusive
    }
  } finally {
    await fsp.unlink(tmp).catch(() => undefined);
  }
}

export interface PostTextRoutesOptions {
  entryOf: (req: Request) => RegistryEntry;
  index: ProjectIndex | null;
  registry: Registry;
}

const SaveBody = z
  .object({
    base: z.object({ name: z.string().min(1).max(255), hash: z.string().min(1).max(128) }).strict(),
    blocks: z.array(z.object({ id: z.string().min(1).max(40), text: z.string().max(POST_LIMITS.maxBytes) }).strict()).max(POST_LIMITS.blocks),
  })
  .strict();

/** Where "Approve as final" finds a file: a project with the template, or null. */
async function projectFacts(index: ProjectIndex | null, s: Series, abs: string): Promise<{ approve: PostTextState["approve"]; finalVersion: number | null }> {
  const where = await projectOfReview(index, reviewDirForVideo(s.newest.abs));
  if (!where) return { approve: null, finalVersion: null };
  const { dp, projectReal } = where;
  const from = (dp.manifest?.finals?.[s.piece] as Record<string, { from?: string } | undefined> | undefined)?.post?.from;
  return {
    approve: dp.template === "v1" && !dp.manifestError ? { path: dp.path, file: path.relative(projectReal, abs).split(path.sep).join("/") } : null,
    finalVersion: from ? legacyVersionOf(path.posix.basename(from)) : null,
  };
}

/** The newest version, only if it is still what the owner started from. */
async function checkedBase(opts: PostTextRoutesOptions, entry: RegistryEntry, want: { name: string; hash: string }): Promise<{ s: Series; raw: string }> {
  const s = await seriesOf(entry, opts.index);
  if (want.name !== s.newest.name) throw new AssetHttpError(409, `${s.newest.name} is newer than the version you edited`, "newer_version");
  const base = await readVersion(s.ctx.root, s.newest.abs);
  if (base.error) throw new AssetHttpError(409, base.error, "unreadable");
  if (base.hash !== want.hash) throw new AssetHttpError(409, `${s.newest.name} changed while it was edited`, "conflict");
  return { s, raw: base.raw };
}

async function save(opts: PostTextRoutesOptions, entry: RegistryEntry, body: z.infer<typeof SaveBody>): Promise<SavePostTextResponse> {
  const { registry, index } = opts;
  const { newest, ctx } = (await checkedBase(opts, entry, body.base)).s;
  const oldDir = reviewDirForVideo(newest.abs);
  await plainDir(ctx.root, path.relative(ctx.root, path.dirname(oldDir)).split(path.sep).join("/"), true);
  // the version it starts from stays viewable: one nobody had opened gets its review now
  if (!(await reviewExists(oldDir))) await registry.register(newest.abs).catch(() => undefined);

  // One save at a time per base, also between two servers: they share the lock of the base's review on disk. Whoever
  // waited reads everything again and finds the version the other one wrote.
  const done = await withLock(oldDir, async () => {
    const { s, raw } = await checkedBase(opts, entry, body.base);
    const edit = editPost(raw, body.blocks);
    if (!edit.ok) throw new AssetHttpError(edit.code === "too_large" ? 413 : 400, edit.reason, edit.code);
    return edit.changed ? { s, text: edit.text, ...(await writeVersion(s, edit.text, () => checkedBase(opts, entry, body.base))) } : { s, text: raw, edited: null, abs: newest.abs, version: newest.version };
  });
  const approve = async () => {
    const where = (await projectFacts(index, done.s, done.abs)).approve;
    return where && { ...where, seen: contentToken(Buffer.from(done.text)) };
  };
  if (!done.edited) return { saved: false, name: newest.name, version: newest.version, rid: registry.byVideo(newest.abs)?.rid ?? null, approve: await approve() };

  // The text is saved. Its review carries the open comments, and the review it replaces ends pointing at it, which is how
  // a listening agent finds out. A failure here must not make a saved text look lost.
  const { abs, version, edited } = done;
  const rid = await registry.register(abs).then((r) => r.entry.rid, () => null);
  if (await reviewExists(oldDir)) {
    await readReview(oldDir)
      .then((r) => setReviewState(oldDir, r.state === "closed" ? "closed" : "delivered", { nextVideo: abs, actor: "human", force: true, data: { edited } }))
      .catch(() => undefined);
  }
  return { saved: true, name: path.basename(abs), version, rid, approve: await approve() };
}

/**
 * Claims the next version through its review folder (exclusive), marks who wrote it, then publishes the file: whoever
 * sees the file also sees the mark. `recheck` throws when the base stopped being the newest before the file was written.
 */
async function writeVersion(s: Series, text: string, recheck: () => Promise<unknown>): Promise<{ abs: string; version: number; edited: OwnerEdit }> {
  const stem = `${s.base}_${vNN(s.next)}`;
  const dirAbs = s.dir === "" ? s.ctx.root : (await plainDir(s.ctx.root, s.dir, true))!;
  const abs = path.join(dirAbs, `${stem}.md`);
  const edited: OwnerEdit = { by: "owner", from: s.newest.name.replace(/\.md$/, ""), at: new Date().toISOString() };
  const taken = () => new AssetHttpError(409, `${vNN(s.next)} was created meanwhile`, "newer_version");
  await plainDir(s.ctx.root, s.dir === "" ? REVIEW_DIR_NAME : `${s.dir}/${REVIEW_DIR_NAME}`, true);
  const reviewDir = path.join(dirAbs, REVIEW_DIR_NAME, stem);
  try {
    await fsp.mkdir(reviewDir);
  } catch (e) {
    throw errno(e) === "EEXIST" ? taken() : e;
  }
  try {
    await recheck();
    await atomicWriteJson(path.join(reviewDir, OWNER_EDIT_FILE), { ...edited, sha256: createHash("sha256").update(text).digest("hex") });
    await createFile(dirAbs, `${stem}.md`, text);
  } catch (e) {
    await fsp.unlink(path.join(reviewDir, OWNER_EDIT_FILE)).catch(() => undefined);
    await fsp.rmdir(reviewDir).catch(() => undefined); // only when nobody put anything there
    throw errno(e) === "EEXIST" ? taken() : e;
  }
  return { abs, version: s.next, edited };
}

/** Mounts the two routes. Must be called before the `/api` catch-all. */
export function mountPostTextRoutes(app: Express, opts: PostTextRoutesOptions): void {
  const route =
    (fn: (entry: RegistryEntry, req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    (req, res, next) => {
      res.setHeader("Cache-Control", "no-store");
      (async () => {
        // defense in depth: the app middleware already ran mayCall
        if (!can((res.locals.principal as Principal | undefined) ?? "reviewer", "post.edit")) throw new AssetHttpError(403, "not available for this access", "forbidden");
        await fn(await opts.registry.refresh(opts.entryOf(req)), req, res);
      })().catch((e) => {
        if (e instanceof FinalError) return next(new AssetHttpError(e.status, e.message, e.code));
        const code = errno(e);
        if (code === "ENOSPC" || code === "EDQUOT") return next(new AssetHttpError(507, "the disk is full; nothing was saved", "no_space"));
        if (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "ELOOP") return next(new AssetHttpError(403, "the folder of the post text is not writable", "forbidden"));
        next(e);
      });
    };

  app.get(
    "/api/reviews/:rid/post-text",
    route(async (entry, _req, res) => {
      const s = await seriesOf(entry, opts.index);
      const { newest } = s;
      const [file, facts] = await Promise.all([readVersion(s.ctx.root, newest.abs), projectFacts(opts.index, s, newest.abs)]);
      const dir = reviewDirForVideo(newest.abs);
      const parsed = file.error ? null : parsePost(file.raw);
      const state: PostTextState = {
        key: createHash("sha256").update(`${s.ctx.root}\0${s.base}`).digest("hex").slice(0, 24),
        base: { name: newest.name, version: newest.version, hash: file.hash },
        edited: await readOwnerEdit(dir),
        blocks: parsed?.ok ? parsed.blocks : [],
        error: file.error,
        state: (await reviewExists(dir)) ? (await readReview(dir).catch(() => null))?.state ?? null : null,
        ...facts,
      };
      res.json(state);
    }),
  );

  app.post(
    "/api/reviews/:rid/post-text",
    express.json({ limit: "512kb" }), // 64 KB of text, escaped as JSON
    route(async (entry, req, res) => {
      const body = SaveBody.safeParse(req.body);
      if (!body.success) {
        const issue = body.error.issues[0];
        const big = issue?.code === "too_big" && issue.path.at(-1) === "text";
        throw big ? new AssetHttpError(413, "the post text is larger than 64 KB", "too_large") : new AssetHttpError(400, `${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"}`, "invalid");
      }
      res.json(await save(opts, entry, body.data));
    }),
  );
}
