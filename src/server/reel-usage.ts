/**
 * BL-126 — GET /api/reviews/:rid/reel-usage (docs/PROTOCOL.md §9.14): the stretches of a long video that other pieces of
 * the same project use. Owner and local only (`projects.read`): the answer names other pieces, and a reviewer link grants
 * one review, so it is refused before anything is read.
 *
 * The video on screen uses the timeline its review froze (the one the UI draws). The other pieces use the sidecar next
 * to their current version, so a new cut shows up without opening it first. Sidecars can weigh several MB: only the
 * cuts are kept, per file identity (path + size + mtime).
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Express, Request } from "express";
import {
  pieceCuts, readReview, readTimeline, resolveTimeline, reviewDirForVideo, usesOf,
  type PieceCuts, type ReelUsageView, type Review,
} from "../core/index.js";
import { isAssetReview } from "./assets.js";
import { can } from "./capabilities.js";
import { currentPieceVideos, plainFile, principalOf, sendError, type ProjectIndex } from "./projects.js";
import type { Registry, RegistryEntry } from "./registry.js";
import { pieceOfReviewDir, projectOfReview } from "./requests.js";

/** Cuts of at most this many timelines are kept (a few KB each). */
const CACHE_MAX = 256;

export class CutsCache {
  private readonly map = new Map<string, { sig: string; cuts: Promise<PieceCuts | null> }>();
  /** how many timelines were really parsed (tests) */
  parsed = 0;

  get(key: string, sig: string, read: () => Promise<PieceCuts | null>): Promise<PieceCuts | null> {
    const hit = this.map.get(key);
    if (hit?.sig === sig) return hit.cuts;
    this.parsed++;
    const entry = { sig, cuts: read() };
    this.map.delete(key);
    this.map.set(key, entry);
    entry.cuts.catch(() => { if (this.map.get(key) === entry) this.map.delete(key); });
    if (this.map.size > CACHE_MAX) this.map.delete(this.map.keys().next().value as string);
    return entry.cuts;
  }
}

/** The cuts a review froze. */
async function frozenCuts(cache: CutsCache, reviewDir: string, review: Review): Promise<PieceCuts | null> {
  if (!review.timeline) return null;
  const file = path.resolve(reviewDir, review.timeline.file); // only stat'ed here; `readTimeline` confines what it reads
  const st = await fs.stat(file).catch(() => null);
  if (!st) return null;
  return cache.get(file, `${st.size}:${st.mtimeMs}`, async () => pieceCuts(await readTimeline(reviewDir)));
}

/**
 * The cuts of a video of the project from the files a review would freeze: `<stem>.timeline.json`, else `edl.json` next
 * to it (§6). Only plain files inside the project: a symlink anywhere in the path counts as no file.
 */
async function sidecarCuts(cache: CutsCache, projectReal: string, rel: string): Promise<PieceCuts | null> {
  const dir = path.posix.dirname(rel);
  const stem = path.posix.basename(rel, path.posix.extname(rel));
  const video = path.join(projectReal, ...rel.split("/"));
  for (const [name, option] of [[`${stem}.timeline.json`, "timelinePath"], ["edl.json", "edlPath"]] as const) {
    const st = await plainFile(projectReal, dir === "." ? name : `${dir}/${name}`);
    if (!st) continue;
    const file = path.join(path.dirname(video), name);
    const cuts = await cache.get(file, `${st.size}:${st.mtimeMs}`, async () => {
      const tl = await resolveTimeline(video, { [option]: file }).catch(() => null); // invalid: as if it were not there
      return pieceCuts(tl?.timeline);
    });
    if (cuts) return cuts;
  }
  return null;
}

export interface ReelUsageOptions {
  entryOf: (req: Request) => RegistryEntry;
  index: ProjectIndex | null;
  registry: Registry;
  cache?: CutsCache;
}

export async function reelUsage(opts: ReelUsageOptions & { cache: CutsCache }, entry: RegistryEntry): Promise<ReelUsageView> {
  const none: ReelUsageView = { uses: [] };
  const review = await readReview(entry.reviewDir);
  if (isAssetReview(review)) return none;
  const target = await frozenCuts(opts.cache, entry.reviewDir, review);
  if (!target) return none;
  const where = await projectOfReview(opts.index, entry.reviewDir);
  if (!where) return none;
  const { dp, projectReal } = where;
  const reviewReal = await fs.realpath(entry.reviewDir).catch(() => entry.reviewDir);
  const own = pieceOfReviewDir(projectReal, dp, reviewReal);

  const videos = (await currentPieceVideos(projectReal, dp)).filter((v) => v.piece !== own);
  const others = (
    await Promise.all(videos.map(async (video) => ({ video, cuts: await sidecarCuts(opts.cache, projectReal, video.rel) })))
  ).filter((o): o is typeof o & { cuts: PieceCuts } => !!o.cuts);

  const uses = await Promise.all(
    usesOf(target, others).map(async ({ piece: { video }, stretches }) => {
      const abs = path.join(projectReal, ...video.rel.split("/"));
      const state = await readReview(reviewDirForVideo(abs)).then((r) => r.state, () => null);
      return {
        piece: video.piece, ...(video.label ? { label: video.label } : {}),
        file: video.rel, version: video.version, rid: opts.registry.byVideo(abs)?.rid ?? null,
        state, isFinal: video.isFinal, stretches,
      };
    }),
  );
  uses.sort((a, b) => a.stretches[0].start - b.stretches[0].start || a.piece.localeCompare(b.piece));
  return { uses };
}

export function mountReelUsageRoute(app: Express, options: ReelUsageOptions): void {
  const opts = { ...options, cache: options.cache ?? new CutsCache() };
  app.get("/api/reviews/:rid/reel-usage", (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    // the capability middleware already refused a reviewer; checked again here so the data never depends on one guard
    if (!can(principalOf(req, res), "projects.read")) return sendError(res, 403, "forbidden", "not available for this access");
    void (async () => res.json(await reelUsage(opts, await opts.registry.refresh(opts.entryOf(req)))))().catch(next);
  });
}
