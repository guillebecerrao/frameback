/**
 * Version chain resolver (BL-074 / BL-075). A review stores `nextVideo` (a relative path) and `previous` (the id of
 * the previous review). The producer may later archive the previous version into `entregas/<piece>/anteriores/`
 * together with its sidecars and its `review/<stem>/` dir, which breaks both links. This module re-resolves them BY NAME
 * (`parseAssetName`: same base = topic/situation/piece/artifact/variant, adjacent version) across the piece's folders
 * (`entregas/<piece>/`, `entregas/<piece>/anteriores/`, BL-090), the flat legacy ones (`entregas/`,
 * `entregas/anteriores/`) and the video's own folder. Rules: everything goes through `safeResolve` against the project root,
 * Frameback never moves or renames, and an ambiguous match is never guessed (`ChainAmbiguousError` -> 409).
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  DEFAULT_LAYOUT,
  MANIFEST_FILES,
  MAX_MANIFEST_BYTES,
  PIECE_RE,
  ARTIFACTS,
  PUBLICATION_DIR,
  flatDirs,
  locateShowcaseDir,
  parseAssetName,
  parseManifest,
  pieceDirs,
  publicationDirs,
  resolveLayout,
  safeResolve,
  stripRatio,
  type AssetName,
  type ProjectLayout,
} from "./project.js";
import { fromReview, readReview, repairNextVideo, reviewDirForVideo, reviewExists, REVIEW_DIR_NAME, isLiveFolder } from "./store.js";
import { artifactBaseOf, reviewableAssetName } from "./assets.js";
import { readFreed } from "./space.js";

export type ChainDirection = "next" | "previous";

/** Several files fit the link; the caller must not guess. `candidates` are project-relative, `/`-separated. */
export class ChainAmbiguousError extends Error {
  constructor(public direction: ChainDirection, public candidates: string[]) {
    super(`ambiguous ${direction} version: ${candidates.length} candidates`);
  }
}

/** The stored link points outside the project (or through a symlink that leaves it). Never followed. */
export class ChainOutsideError extends Error {}

export interface ChainContext {
  /** real path of the project root */
  root: string;
  /** folders to search, project-relative (`""` = the root itself), without duplicates */
  dirs: string[];
  /** project-relative folder of the current video */
  ownDir: string;
  layout: ProjectLayout;
}

const toRel = (root: string, abs: string) => path.relative(root, abs).split(path.sep).join("/");
const isInside = (root: string, abs: string) => abs === root || abs.startsWith(root + path.sep);

async function readManifestLayout(dir: string): Promise<ProjectLayout | null> {
  for (const f of MANIFEST_FILES) {
    try {
      const file = path.join(dir, f);
      const st = await fs.stat(file);
      if (!st.isFile() || st.size > MAX_MANIFEST_BYTES) continue;
      const m = parseManifest(await fs.readFile(file));
      if (m.ok) return resolveLayout(m.manifest);
    } catch {
      /* no manifest here */
    }
  }
  return null;
}

/**
 * Folders the manifest search never climbs above (BL-054, review I3): the real paths of the projects roots of the
 * servers running in this process (`serve --root`). A `proyecto.json` planted above the root cannot make an outside
 * folder the chain root, so `/next` and attachments never reach a video outside `--root`. Without a root (plain
 * `frameback open`) the search climbs up to 8 folders as before.
 */
const searchCeilings = new Map<string, number>();

/** Stop the manifest search at `dirReal` (a real path). Returns the function that lifts it again (server close). */
export function addChainCeiling(dirReal: string): () => void {
  searchCeilings.set(dirReal, (searchCeilings.get(dirReal) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (searchCeilings.get(dirReal) ?? 1) - 1;
    if (n <= 0) searchCeilings.delete(dirReal);
    else searchCeilings.set(dirReal, n);
  };
}

/** Project root + search folders for a video. Without a manifest the root is the video's folder (or the template parent). */
export async function chainContext(videoAbs: string): Promise<ChainContext | null> {
  let videoDir: string;
  try {
    videoDir = await fs.realpath(path.dirname(videoAbs));
  } catch {
    return null;
  }
  let root: string | null = null;
  let layout: ProjectLayout = { ...DEFAULT_LAYOUT };
  let dir = videoDir;
  for (let i = 0; i < 8; i++) {
    const l = await readManifestLayout(dir);
    if (l) {
      root = dir;
      layout = l;
      break;
    }
    if (searchCeilings.has(dir)) break; // never above a projects root
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!root) root = templateRootOf(videoDir);
  // the template guess climbs up to 3 folders by name: never past a projects root that holds the video
  for (const ceiling of searchCeilings.keys()) if (isInside(ceiling, videoDir) && !isInside(ceiling, root)) root = videoDir;
  if (!isInside(root, videoDir)) return null;
  const ownDir = toRel(root, videoDir);
  // the piece of the name, else (a legacy name adopt moved into a piece folder) the piece folder the video sits in
  const parsed = parseAssetName(path.basename(videoAbs));
  const piece = parsed.ok ? parsed.asset.piece : locateShowcaseDir(ownDir, layout)?.piece ?? null;
  const flat = flatDirs(layout);
  const own = piece ? pieceDirs(layout, piece) : null;
  // BL-104: an asset's previous/current versions may sit next to the video (old layout) or in publicacion/<artifact>/
  const pub = piece ? publicationDirs(layout, piece) : null;
  const pubDirs = pub ? [...Object.values(pub.current), ...Object.values(pub.previous)] : [];
  const dirs = [...new Set([ownDir, ...(own ? [own.deliveries, own.previous] : []), ...pubDirs, flat.deliveries, flat.previous])];
  return { root, dirs, ownDir, layout };
}

/**
 * Without a manifest: the template layout rooted where the showcase hangs from — `entregas/<piece>/anteriores/`,
 * `entregas/<piece>/`, `entregas/anteriores/` (flat legacy) or `entregas/`; else the video's own folder.
 */
function templateRootOf(videoDir: string): string {
  const segs = videoDir.split(path.sep);
  const n = segs.length;
  const d = DEFAULT_LAYOUT;
  const up = (k: number) => path.resolve(videoDir, ...Array(k).fill(".."));
  // BL-104: entregas/<piece>/publicacion/<artifact>[/…] and entregas/<piece>/anteriores/publicacion/<artifact>
  const art = (ARTIFACTS as readonly string[]).includes(segs[n - 1] ?? "");
  if (art && n >= 4 && segs[n - 2] === PUBLICATION_DIR && PIECE_RE.test(segs[n - 3]) && segs[n - 4] === d.deliveries) return up(4);
  if (art && n >= 5 && segs[n - 2] === PUBLICATION_DIR && segs[n - 3] === d.previous && PIECE_RE.test(segs[n - 4]) && segs[n - 5] === d.deliveries) return up(5);
  if (n >= 3 && segs[n - 1] === d.previous && PIECE_RE.test(segs[n - 2]) && segs[n - 3] === d.deliveries) return up(3);
  if (n >= 2 && PIECE_RE.test(segs[n - 1]) && segs[n - 2] === d.deliveries) return up(2);
  if (n >= 2 && segs[n - 1] === d.previous && segs[n - 2] === d.deliveries) return up(2);
  if (segs[n - 1] === d.deliveries) return up(1);
  return videoDir;
}

async function listDir(ctx: ChainContext, rel: string): Promise<{ abs: string; names: string[] } | null> {
  let abs: string;
  if (rel === "") abs = ctx.root;
  else {
    const r = await safeResolve(ctx.root, rel);
    if (!r.ok) return null;
    abs = r.abs;
  }
  try {
    return { abs, names: await fs.readdir(abs) };
  } catch {
    return null;
  }
}

/** A real file inside the project (symlinks that leave it are rejected by `safeResolve`). Returns its project-relative path. */
async function realFileRel(ctx: ChainContext, abs: string): Promise<string | null> {
  const rel = toRel(ctx.root, abs);
  if (!rel || rel.startsWith("..")) return null;
  const r = await safeResolve(ctx.root, rel);
  if (!r.ok) return null;
  const st = await fs.stat(r.abs).catch(() => null);
  return st?.isFile() ? r.rel : null;
}

interface Found { rel: string; abs: string; asset: AssetName }

/** Every video of the project's search folders that has the same base as `cur` (deduplicated by real file). */
async function sameBaseVideos(ctx: ChainContext, cur: AssetName): Promise<Found[]> {
  const out = new Map<string, Found>();
  for (const dirRel of ctx.dirs) {
    const dir = await listDir(ctx, dirRel);
    if (!dir) continue;
    for (const name of dir.names.sort()) {
      const parsed = parseAssetName(name);
      if (!parsed.ok || parsed.asset.sidecar || parsed.asset.mediaKind !== "video" || parsed.asset.base !== cur.base) continue;
      const rel = await realFileRel(ctx, path.join(dir.abs, name));
      if (rel && !out.has(rel)) out.set(rel, { rel, abs: path.join(ctx.root, ...rel.split("/")), asset: parsed.asset });
    }
  }
  return [...out.values()];
}

/**
 * EP-004 (BL-058): every file of the same publishing artifact (any variant, any version; `reviewableAssetName`) in the
 * search folders. Assets chain by their own counter per artifact (PROTOCOL §10.1), never by the video's.
 */
async function sameArtifactAssets(ctx: ChainContext, cur: AssetName): Promise<Found[]> {
  const out = new Map<string, Found>();
  const base = artifactBaseOf(cur);
  for (const dirRel of ctx.dirs) {
    const dir = await listDir(ctx, dirRel);
    if (!dir) continue;
    for (const name of dir.names.sort()) {
      const asset = reviewableAssetName(name);
      if (!asset || artifactBaseOf(asset) !== base) continue;
      const rel = await realFileRel(ctx, path.join(dir.abs, name));
      if (rel && !out.has(rel)) out.set(rel, { rel, abs: path.join(ctx.root, ...rel.split("/")), asset });
    }
  }
  return [...out.values()];
}

/** Candidates of the chain: same-base videos, or (asset) same-artifact files. */
const chainCandidates = (ctx: ChainContext, cur: AssetName): Promise<Found[]> =>
  cur.artifact === "video" ? sameBaseVideos(ctx, cur) : sameArtifactAssets(ctx, cur);

/**
 * The variants of one asset version are one link: per folder, the primary file (lowest letter; a lone file is `a`).
 * The same version in two folders stays ambiguous.
 */
function collapseVariants(hits: Found[]): Found[] {
  const byDir = new Map<string, Found>();
  for (const h of hits) {
    const dir = path.posix.dirname(h.rel);
    const known = byDir.get(dir);
    if (!known || (h.asset.variant ?? "a") < (known.asset.variant ?? "a")) byDir.set(dir, h);
  }
  return [...byDir.values()];
}

function pick(direction: ChainDirection, cur: AssetName, all: Found[], storedName: string | null): Found[] {
  if (cur.artifact !== "video") return collapseVariants(pickVersion(direction, cur, all, storedName));
  return pickVersion(direction, cur, all, storedName);
}

function pickVersion(direction: ChainDirection, cur: AssetName, all: Found[], storedName: string | null): Found[] {
  // the name the link already carried wins; otherwise the adjacent version
  if (storedName) {
    const exact = all.filter((f) => f.asset.name === storedName);
    if (exact.length) return exact;
  }
  const cv = cur.version;
  if (cv === null) return [];
  const versions = all.map((f) => f.asset.version).filter((v): v is number => v !== null);
  const wanted = direction === "next" ? Math.min(...versions.filter((v) => v > cv)) : Math.max(...versions.filter((v) => v < cv));
  if (!Number.isFinite(wanted)) return [];
  return all.filter((f) => f.asset.version === wanted);
}

export interface ChainVideo {
  abs: string;
  /** project-relative */
  rel: string;
  /** the stored link was dead and has been re-resolved (and, for `next`, persisted) */
  repaired: boolean;
}

/**
 * The next/previous version's video for a review, or null when there is none. Throws `ChainAmbiguousError` (409)
 * when several files fit and `ChainOutsideError` when a stored `nextVideo` leaves the project. `storedOnly` follows only
 * a stored `nextVideo` that exists (nothing is searched by name, nothing is written).
 */
export async function resolveChainVideo(reviewDir: string, direction: ChainDirection, opts: { storedOnly?: boolean } = {}): Promise<ChainVideo | null> {
  const review = await readReview(reviewDir);
  const videoAbs = fromReview(reviewDir, review.video.file);
  const ctx = await chainContext(videoAbs);
  if (!ctx) return null;
  const stored = direction === "next" ? review.nextVideo ?? null : null;
  let storedName: string | null = null;
  if (stored) {
    // lexical check on real paths, then `safeResolve` (symlinks): a stored path that leaves the project is never followed or "repaired"
    const abs = path.resolve(await fs.realpath(reviewDir), stored);
    const rel = toRel(ctx.root, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new ChainOutsideError("stored path leaves the project");
    const r = await safeResolve(ctx.root, rel);
    if (!r.ok && r.status !== 404) throw new ChainOutsideError("stored path leaves the project");
    if (r.ok && ((await fs.stat(r.abs).catch(() => null))?.isFile() || (await isLiveFolder(r.abs)))) return { abs: r.abs, rel: r.rel, repaired: false };
    storedName = path.basename(abs);
  }
  // `storedOnly` (the reviewer principal, L1): only a live `nextVideo` the agent wrote; no name-based search, no repair
  if (opts.storedOnly) return null;
  const cur = parseAssetName(path.basename(videoAbs));
  if (!cur.ok) return null;
  const hits = pick(direction, cur.asset, await chainCandidates(ctx, cur.asset), storedName);
  if (hits.length === 0) return null;
  if (hits.length > 1) throw new ChainAmbiguousError(direction, hits.map((h) => h.rel).sort());
  const hit = hits[0];
  if (direction !== "next" || (await skipsFreed(ctx, cur.asset, hit.asset))) return { abs: hit.abs, rel: hit.rel, repaired: false };
  await repairNextVideo(reviewDir, stored, hit.abs);
  return { abs: hit.abs, rel: hit.rel, repaired: true };
}

/**
 * EP-009: is a version between the two missing because the owner freed its space? Then the link is not broken: the next
 * one is shown, and nothing is written (a `review.link_repaired` would tell the agent of a repair nobody made).
 */
async function skipsFreed(ctx: ChainContext, cur: AssetName, hit: AssetName): Promise<boolean> {
  const series = (a: AssetName) => (a.artifact === "video" ? a.base : artifactBaseOf(a));
  for (const name of (await readFreed(ctx.root)).keys()) {
    const p = parseAssetName(name);
    if (p.ok && series(p.asset) === series(cur) && p.asset.version !== null && p.asset.version > (cur.version ?? 0) && p.asset.version < (hit.version ?? 0)) return true;
  }
  return false;
}

/**
 * Review dir of the previous version: the `previous` id as a sibling (the flat layout), else the same id in the
 * `review/` folder of any search folder, else the review of the adjacent lower version found by name.
 * Ambiguity (two reviews with that id, two files for that version) ends the chain instead of guessing (null),
 * unless `strict`, which throws `ChainAmbiguousError`.
 */
export async function resolvePreviousReviewDir(reviewDir: string, opts: { strict?: boolean } = {}): Promise<string | null> {
  const review = await readReview(reviewDir);
  const prev = review.previous;
  const sibling = prev && prev !== "." && prev !== ".." && !/[/\\\0]/.test(prev) ? path.join(path.dirname(reviewDir), prev) : null;
  if (sibling && (await reviewExists(sibling))) return sibling;
  const ctx = await chainContext(fromReview(reviewDir, review.video.file));
  if (!ctx) return null;
  const ambiguous = (c: string[]) => {
    if (opts.strict) throw new ChainAmbiguousError("previous", c.sort());
    return null;
  };
  if (sibling && prev) {
    const dirs: string[] = [];
    for (const d of ctx.dirs) {
      const l = await listDir(ctx, d);
      if (!l) continue;
      const cand = path.join(l.abs, REVIEW_DIR_NAME, prev);
      if (path.resolve(cand) !== path.resolve(sibling) && (await reviewExists(cand)) && isInside(ctx.root, await fs.realpath(cand).catch(() => ""))) dirs.push(cand);
    }
    const uniq = [...new Set(dirs)];
    if (uniq.length === 1) return uniq[0];
    if (uniq.length > 1) return ambiguous(uniq.map((d) => toRel(ctx.root, d)));
  }
  const prevVideo = await resolveChainVideo(reviewDir, "previous").catch((e) => {
    if (e instanceof ChainAmbiguousError && !opts.strict) return null;
    throw e;
  });
  if (!prevVideo) return null;
  const dir = reviewDirForVideo(prevVideo.abs); // an asset: the review of its artifact + version (PROTOCOL §10.1)
  return (await reviewExists(dir)) ? dir : null;
}

/** Review dir of the adjacent lower version of a video that has no review yet (for carrying comments on first open). Null when none or ambiguous. */
export async function findPreviousReviewByName(videoAbs: string): Promise<string | null> {
  const ctx = await chainContext(videoAbs);
  const cur = parseAssetName(path.basename(videoAbs));
  if (!ctx || !cur.ok) return null;
  const hits = pick("previous", cur.asset, await chainCandidates(ctx, cur.asset), null);
  if (hits.length !== 1) return null;
  const dir = reviewDirForVideo(hits[0].abs);
  return (await reviewExists(dir)) ? dir : null;
}

/**
 * BL-169: the review of the highest lower version of the same series, looked up by the review folders (so a previous
 * video and a previous round count alike), here and in the folders of the chain (`anteriores/` included). Null when
 * there is none, or when two folders hold that version.
 */
export async function findPreviousReviewBySeries(videoAbs: string): Promise<string | null> {
  const ctx = await chainContext(videoAbs);
  const parse = (stem: string) => {
    const m = /^(.+)_v(\d+)$/.exec(stem);
    return m ? { series: stripRatio(m[1]), n: Number(m[2]) } : null;
  };
  const cur = parse(path.basename(reviewDirForVideo(videoAbs)));
  if (!ctx || !cur) return null;
  const hits = new Map<string, number>();
  for (const d of ctx.dirs) {
    const reviews = await listDir(ctx, d ? `${d}/${REVIEW_DIR_NAME}` : REVIEW_DIR_NAME);
    for (const name of reviews?.names ?? []) {
      const v = parse(name);
      if (!v || v.series !== cur.series || v.n >= cur.n) continue;
      const dir = path.join(reviews!.abs, name);
      const real = await fs.realpath(dir).catch(() => "");
      if (isInside(ctx.root, real) && (await reviewExists(dir))) hits.set(real, v.n);
    }
  }
  const best = Math.max(...hits.values());
  const at = [...hits].filter(([, n]) => n === best);
  return at.length === 1 ? at[0][0] : null;
}

/**
 * BL-094: a registered video whose files were moved (deliver.py archived it into `anteriores/` with its review dir).
 * Finds, by file name and review id (the stem), where the video and its `review/<stem>/` live now, in the same
 * search folders as the chain. Null when nothing (or more than one place) matches: never guessed.
 */
export async function locateMovedReview(videoPath: string, reviewDir: string): Promise<{ video: string; reviewDir: string } | null> {
  const ctx = await chainContext(videoPath);
  if (!ctx) return null;
  const name = path.basename(videoPath);
  const id = path.basename(reviewDir);
  const hits: { video: string; reviewDir: string }[] = [];
  for (const d of ctx.dirs) {
    const l = await listDir(ctx, d);
    if (!l || !l.names.includes(name)) continue;
    const video = path.join(l.abs, name);
    const dir = path.join(l.abs, REVIEW_DIR_NAME, id);
    if (path.resolve(video) === path.resolve(videoPath)) continue;
    if (!(await realFileRel(ctx, video)) || !(await reviewExists(dir))) continue;
    if (!isInside(ctx.root, await fs.realpath(dir).catch(() => ""))) continue;
    hits.push({ video, reviewDir: dir });
  }
  return hits.length === 1 ? hits[0] : null;
}
