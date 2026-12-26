/**
 * BL-105 — "the accepted cover becomes the first frame of the video" (PROTOCOL §10.10), Frameback side.
 *
 * Frameback NEVER renders and NEVER generates by itself. Accepting (★ choose, or Approve as final) or changing the cover /
 * thumb of a piece is recorded as ONE general comment on the piece's CURRENT VIDEO review, `request: {kind: "cover",
 * basedOn: <full stem> | null}`. It is an ordinary comment: it enables "Process review", the agent sees it in `watch` /
 * `list --json` / MCP, and gbo-video re-renders the video with that cover when the round is processed. Owner / local only:
 * a reviewer link never creates it (capability `request.create`; `assertRequestAllowed` for the comment routes).
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import express, { type Express, type Request, type Response } from "express";
import { z } from "zod";
import {
  COVER_ARTIFACTS,
  PIECE_RE,
  classify,
  flatDirs,
  createComment,
  listComments,
  parseAssetName,
  pieceDirs,
  readReview,
  reopenReview,
  setHumanStatus,
  updateCommentHuman,
  type Comment,
  type CommentRequest,
  type DiscoveredProject,
} from "../core/index.js";
import { can } from "./capabilities.js";
import { PendingStoreError, coverArtifactForVideo, openCoverComment, readCarriedCover, readPendingCovers, setPendingCover as setPending } from "./cover-state.js";
export { coverArtifactForRatio, coverArtifactForSize, coverArtifactForVideo, openCoverComment, readCarriedCover } from "./cover-state.js";
import { checkAssetPointers } from "./requests.js";
import { principalOf, resolveProject, sendError, type ProjectIndex } from "./projects.js";
import type { Registry } from "./registry.js";

export class CoverError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

/** The piece's current video: the highest `_vNN` video directly in `entregas/<piece>/`. */
export async function currentVideoOf(projectReal: string, dp: DiscoveredProject, piece: string): Promise<{ rel: string; abs: string } | null> {
  let best: { rel: string; abs: string; v: number; rank: number } | null = null;
  // the piece folder, then the flat `entregas/` (before BL-090: the piece is in the file name). Highest version wins; the
  // same file in both: the piece folder (newest layout)
  for (const [dirRel, rank] of [[pieceDirs(dp.layout, piece).deliveries, 2], [flatDirs(dp.layout).deliveries, 1]] as const) {
    const abs = path.join(projectReal, ...dirRel.split("/"));
    let names: string[];
    try {
      const st = await fsp.lstat(abs);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      names = await fsp.readdir(abs);
    } catch {
      continue;
    }
    for (const name of names) {
      const rel = `${dirRel}/${name}`;
      const cls = classify(rel, { layout: dp.layout, template: dp.template });
      const a = cls.asset;
      if (cls.class !== "current" || !a || a.piece !== piece || a.artifact !== "video" || a.sidecar || a.final || a.version == null || a.mediaKind !== "video") continue;
      const st = await fsp.lstat(path.join(abs, name)).catch(() => null);
      if (!st?.isFile() || st.isSymbolicLink()) continue;
      if (!best || a.version > best.v || (a.version === best.v && rank > best.rank)) best = { rel, abs: path.join(abs, name), v: a.version, rank };
    }
  }
  return best ? { rel: best.rel, abs: best.abs } : null;
}

export interface CoverChange {
  /** `queued`: the video review is sent / being processed; the change waits for the next round (PROTOCOL §10.10) */
  result: "created" | "updated" | "unchanged" | "queued";
  commentId: string | null;
  /** registered id of the video review the comment lives in (or would) */
  rid: string;
}

export interface CoverContext {
  registry: Registry;
  projectReal: string;
  dp: DiscoveredProject;
}

/** `setPendingCover` with the typed 4xx instead of a 500 when `.frameback` is not a plain folder. */
async function setPendingCover(...args: Parameters<typeof setPending>): ReturnType<typeof setPending> {
  try {
    await setPending(...args);
  } catch (e) {
    if (e instanceof PendingStoreError) throw new CoverError(e.status, e.code, e.message);
    throw e;
  }
}

const bodyOf = (basedOn: string | null) =>
  basedOn
    ? `Use ${basedOn} as this video's cover: one frame at the start of the video and the cover art of the MP4.`
    : "No cover: regenerate this video without a cover frame and without cover art.";

/**
 * Records "this video should carry <basedOn>" (or none) as an open general comment on the piece's current video review.
 * `basedOn` is the full stem of a cover file of the piece (it must exist) and of the artifact that fits the video's
 * aspect ratio (`coverArtifactForVideo`: the measured one; the name's only when the size is unknown, BL-109). Throws `CoverError`.
 * - no review of that video yet: it is opened (registered) first, like open-review;
 * - the review was delivered (nothing newer): reopened, like "add more feedback";
 * - the review is sent or being processed: the change is QUEUED for the piece (`.frameback/cover-pending.json`), replacing an
 *   earlier queued one, and `applyQueuedCover` posts the single comment when a review can take it. Nothing is lost;
 * - an open cover comment of the same artifact: updated in place when `basedOn` differs, untouched when equal.
 * It never starts anything: the human still presses Process review.
 */
export async function recordCoverChange(ctx: CoverContext, piece: string, basedOn: string | null): Promise<CoverChange> {
  if (!PIECE_RE.test(piece)) throw new CoverError(400, "invalid_piece", "invalid piece");
  const video = await currentVideoOf(ctx.projectReal, ctx.dp, piece);
  if (!video) throw new CoverError(409, "no_video", `${piece} has no current video yet: the cover is applied when the agent renders one`);
  const { entry } = await ctx.registry.register(video.abs);
  let review = await readReview(entry.reviewDir);
  const artifact = coverArtifactForVideo(path.basename(video.abs), review.video.width, review.video.height);
  const declared = parseAssetName(path.basename(video.abs));
  const what = review.video.width && review.video.height ? `${review.video.width}x${review.video.height}` : declared.ok && declared.asset.ratio ? `named ${declared.asset.ratio}` : "?x?";
  if (!artifact)
    throw new CoverError(409, "no_cover_for_ratio", `no cover suggested: this video is ${what}, not 9:16, 16:9 or 4:5`);
  if (basedOn !== null) {
    const parsed = parseAssetName(`${basedOn}.jpg`);
    if (!parsed.ok || parsed.asset.piece !== piece || parsed.asset.version == null || parsed.asset.final || !(COVER_ARTIFACTS as readonly string[]).includes(parsed.asset.artifact))
      throw new CoverError(400, "invalid_cover", `basedOn: the full stem of a cover file of ${piece} (…_${artifact}_b_v03)`);
    if (parsed.asset.artifact !== artifact)
      throw new CoverError(400, "invalid_cover", `this video is ${what}: its cover is a ${artifact}, not a ${parsed.asset.artifact}`);
  }
  const request = { kind: "cover", artifact, basedOn } as CommentRequest;
  const why = await checkAssetPointers(ctx.projectReal, ctx.dp, piece, request, "request");
  if (why) throw new CoverError(400, "invalid_cover", why);

  // D1: the video already carries what is asked (null = no cover): nothing to regenerate. An open comment that asked for
  // something else is withdrawn (the owner went back to what the video has); a queued change is cleared.
  // Only when no round is in flight: while the review is sent / processing the agent may be rendering ANOTHER cover, so going
  // back to the carried one must still be queued for the next round (the next version's own check clears it if it carries it).
  const carried = await readCarriedCover(video.abs);
  if (review.state !== "submitted" && review.state !== "processing" && (carried?.cover ?? null) === basedOn) {
    const stale = openCoverComment(await listComments(entry.reviewDir), artifact);
    if (stale && review.state === "reviewing") await setHumanStatus(entry.reviewDir, stale.id, "deleted");
    await setPendingCover(ctx.projectReal, piece, null).catch(() => undefined);
    return { result: "unchanged", commentId: null, rid: entry.rid };
  }
  if (review.state === "submitted" || review.state === "processing") {
    await setPendingCover(ctx.projectReal, piece, { basedOn, artifact, at: new Date().toISOString() });
    return { result: "queued", commentId: null, rid: entry.rid };
  }
  if (review.state !== "reviewing") {
    try {
      review = await reopenReview(entry.reviewDir);
    } catch {
      throw new CoverError(409, "review_closed", "this version has a newer one: change the cover on the newest version's review");
    }
  }
  // a decision made now is the latest one: whatever was queued before is obsolete
  await setPendingCover(ctx.projectReal, piece, null).catch(() => undefined);
  const open = openCoverComment(await listComments(entry.reviewDir), artifact);
  if (open && (open.request as { basedOn: string | null }).basedOn === basedOn) return { result: "unchanged", commentId: open.id, rid: entry.rid };
  if (open) {
    const c = await updateCommentHuman(entry.reviewDir, open.id, { body: bodyOf(basedOn), request });
    return { result: "updated", commentId: c.id, rid: entry.rid };
  }
  const c = await createComment(entry.reviewDir, {
    anchor: { scope: "video" },
    category: "other",
    action: null,
    priority: "must",
    body: bodyOf(basedOn),
    request,
  });
  return { result: "created", commentId: c.id, rid: entry.rid };
}

const applying = new Set<string>();

/**
 * Posts the queued cover change of a piece as its ONE comment when the current video's review can take it (state
 * `reviewing`): called when a video review opens and when one returns to `reviewing`. A version that already carries that
 * cover (its sidecar) just clears the queue. Adds a comment only: it never generates or sends anything. Never throws.
 */
export async function applyQueuedCover(ctx: CoverContext, piece: string): Promise<CoverChange | null> {
  const key = `${ctx.projectReal}\0${piece}`;
  if (applying.has(key)) return null; // recordCoverChange registers the review, which calls us again
  applying.add(key);
  try {
    const pend = (await readPendingCovers(ctx.projectReal))[piece];
    if (!pend || pend.dropped) return null;
    const video = await currentVideoOf(ctx.projectReal, ctx.dp, piece);
    if (!video) return null;
    const carried = await readCarriedCover(video.abs);
    if ((carried?.cover ?? null) === pend.basedOn) {
      await setPendingCover(ctx.projectReal, piece, null);
      return null;
    }
    const { entry } = await ctx.registry.register(video.abs);
    if ((await readReview(entry.reviewDir)).state !== "reviewing") return null;
    try {
      return await recordCoverChange(ctx, piece, pend.basedOn);
    } catch (e) {
      // a change that can no longer be applied (file gone, other ratio) is dropped; a transient problem keeps it queued
      // kept (marked) so the UI can tell the owner instead of the change vanishing; a new choice replaces it
      if (e instanceof CoverError && (e.code === "invalid_cover" || e.code === "no_cover_for_ratio"))
        await setPendingCover(ctx.projectReal, piece, { ...pend, dropped: e.code === "no_cover_for_ratio" ? "the video's aspect ratio changed" : e.message.slice(0, 160) }).catch(() => undefined);
      return null;
    }
  } catch {
    return null;
  } finally {
    applying.delete(key);
  }
}

export interface CoverRoutesOptions {
  index: ProjectIndex | null;
  registry: Registry;
}

const Body = z.object({ path: z.string().min(1).max(4096), piece: z.string().max(80).regex(PIECE_RE, "invalid piece"), basedOn: z.string().min(2).max(200).nullable() }).strict();

const sendCoverError = (res: Response, e: CoverError) => sendError(res, e.status, e.code, e.message);

/** `POST /api/project/cover {path, piece, basedOn}` (`basedOn: null` = no cover). Owner / local (capability `request.create`). */
export function mountCoverRoutes(app: Express, opts: CoverRoutesOptions): void {
  app.post("/api/project/cover", express.json({ limit: "8kb" }), (req: Request, res: Response, next) => {
    res.setHeader("Cache-Control", "no-store");
    // defense in depth: the app middleware already ran mayCall
    if (!can(principalOf(req, res), "request.create")) return sendError(res, 403, "forbidden", "not available for this access");
    void (async () => {
      const body = Body.safeParse(req.body);
      if (!body.success) {
        const issue = body.error.issues[0];
        // never echo the raw input back
        if (issue?.path[0] === "piece") return sendError(res, 400, "invalid_piece", "invalid piece");
        return sendError(res, 400, "invalid_request", `${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"}`);
      }
      const found = await resolveProject(opts.index, res, body.data.path);
      if (!found) return;
      if (found.dp.template !== "v1") return sendError(res, 409, "template_required", "Adopt the template first: covers are tied to a piece of a project with proyecto.json");
      const projectReal = await fsp.realpath(found.abs);
      res.json(await recordCoverChange({ registry: opts.registry, projectReal, dp: found.dp }, body.data.piece, body.data.basedOn));
    })().catch((e) => {
      if (res.headersSent) return;
      if (e instanceof CoverError) return sendCoverError(res, e);
      next(e);
    });
  });
}
