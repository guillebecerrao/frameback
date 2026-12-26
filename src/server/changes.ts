/**
 * BL-168 — GET /api/reviews/:rid/changes: what changed since the previous version of the chain (core/changes.ts).
 * Owner and local only, like `previous` (a reviewer never learns the earlier versions). Reads only: the previous
 * review's frozen timeline or, when it was never reviewed, the previous video's sidecar (or edl.json) once checked to be
 * inside the project. Answers are cached per pair of inputs (path, size, mtime); past CHANGES_LIMITS: `too_large`.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Express, Request } from "express";
import { changesView, shapeOfTimeline, type RoundChangesView, type RoundShape } from "../core/changes.js";
import {
  chainContext, fromReview, insideReview, readReview, readTimeline, resolveChainVideo, resolvePreviousReviewDir, resolveTimeline, safeResolve, type Timeline,
} from "../core/index.js";
import { can } from "./capabilities.js";
import { principalOf, sendError } from "./projects.js";
import type { RegistryEntry } from "./registry.js";

const cache = new Map<string, RoundChangesView>();
const CACHE_MAX = 64;
// size, mtime, inode and ctime: a rewrite with the mtime put back (cp -p, rsync -t) still changes the inode or ctime
const stamp = async (f: string | null) => (f ? await fs.stat(f).then((s) => [f, s.size, s.mtimeMs, s.ino, s.ctimeMs].join("\u0000"), () => `${f}\u0000-`) : "-");
const isInside = (root: string, abs: string) => abs === root || abs.startsWith(root + path.sep);

/** The frozen timeline file of a review, or null. */
async function frozenFile(reviewDir: string): Promise<string | null> {
  const r = await readReview(reviewDir).catch(() => null);
  return r?.timeline ? insideReview(reviewDir, r.timeline.file) : null;
}

/** A sidecar of the previous video, only when it resolves inside the project (no symlink out). */
async function confined(root: string, file: string): Promise<string | null> {
  const rel = path.relative(root, file).split(path.sep).join("/");
  const r = await safeResolve(root, rel);
  return r.ok && (await fs.stat(r.abs).then((s) => s.isFile(), () => false)) ? r.abs : null;
}

interface Input { name: string; file: string | null; read: () => Promise<Timeline | null> }

async function previousInput(reviewDir: string): Promise<Input | null> {
  let prevDir = await resolvePreviousReviewDir(reviewDir).catch(() => null);
  if (prevDir) {
    // a previous review folder is read only when it really lies inside this project (no symlink out)
    const own = await readReview(reviewDir).catch(() => null);
    const root = own ? (await chainContext(fromReview(reviewDir, own.video.file)).catch(() => null))?.root : null;
    const real = await fs.realpath(prevDir).catch(() => "");
    if (!root || !real || !isInside(root, real)) prevDir = null;
  }
  const frozen = prevDir ? await frozenFile(prevDir) : null;
  if (prevDir && frozen) {
    const name = await readReview(prevDir).then((r) => path.basename(r.video.file), () => path.basename(prevDir));
    return { name, file: frozen, read: () => readTimeline(prevDir) };
  }
  const video = await resolveChainVideo(reviewDir, "previous").catch(() => null);
  if (!video) return null;
  const name = path.basename(video.abs);
  const root = (await chainContext(video.abs).catch(() => null))?.root;
  if (!root) return { name, file: null, read: async () => null };
  const stem = path.basename(video.abs, path.extname(video.abs));
  const sidecar = await confined(root, path.join(path.dirname(video.abs), `${stem}.timeline.json`));
  const edl = sidecar ? null : await confined(root, path.join(path.dirname(video.abs), "edl.json"));
  const file = sidecar ?? edl;
  const read = async () => (file ? (await resolveTimeline(video.abs, sidecar ? { timelinePath: sidecar } : { edlPath: file }).catch(() => null))?.timeline ?? null : null);
  return { name, file, read };
}

/**
 * BL-169: with a live version on either side the two timelines are only comparable by the cuts of their sidecars (the
 * live one also lists what its manifest draws, which a video's never does). Without a shared source there is nothing to
 * compare, and nothing is shown.
 */
async function compared(reviewDir: string, previous: string, before: RoundShape, after: RoundShape): Promise<RoundChangesView> {
  const own = await readReview(reviewDir);
  const live = own.video.file.endsWith(".round");
  const wasLive = previous.endsWith(".round");
  if (!live && !wasLive) return changesView(previous, before, after);
  const names = new Set(before.pieces.map((p) => p.name));
  const fromManifest = live !== wasLive && live && own.timeline?.origin === "round";
  if (fromManifest || !after.pieces.some((p) => names.has(p.name))) return { previous, reason: "no_timeline", spans: [] };
  if (live === wasLive) return changesView(previous, before, after);
  return changesView(previous, { ...before, graphics: [] }, { ...after, graphics: [] });
}

export async function reviewChanges(reviewDir: string): Promise<RoundChangesView> {
  const prev = await previousInput(reviewDir);
  if (!prev) return { previous: null, reason: "no_previous", spans: [] };
  const curFile = await frozenFile(reviewDir);
  if (!prev.file || !curFile) return { previous: prev.name, reason: "no_timeline", spans: [] };
  const key = `${reviewDir}\u0001${await stamp(curFile)}\u0001${await stamp(prev.file)}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const [before, after] = await Promise.all([prev.read(), readTimeline(reviewDir)]);
  const view = !before || !after ? { previous: prev.name, reason: "no_timeline" as const, spans: [] } : await compared(reviewDir, prev.name, shapeOfTimeline(before), shapeOfTimeline(after));
  cache.set(key, view);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  return view;
}

export function mountChangesRoute(app: Express, opts: { entryOf: (req: Request) => RegistryEntry }): void {
  app.get("/api/reviews/:rid/changes", (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    // the capability middleware already refused a reviewer; checked again so the data never depends on one guard
    if (!can(principalOf(req, res), "review.open")) return sendError(res, 403, "forbidden", "not available for this access");
    void (async () => res.json(await reviewChanges(opts.entryOf(req).reviewDir)))().catch(next);
  });
}
