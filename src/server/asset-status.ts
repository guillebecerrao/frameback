/**
 * BL-136: gathers the facts of a piece's cover and post text for the Review list, from what the project detail already
 * read, and lets core/asset-status.ts decide. Read only. The caller caches the reviews and the requests, so an idle
 * list costs a few `lstat` per piece.
 */
import path from "node:path";
import {
  COVER_STATUS_ARTIFACTS,
  assetReviewStem,
  assetStatus,
  parseAssetName,
  reviewableAssetName,
  type AgentRequestView,
  type ArtifactKey,
  type AssetComment,
  type AssetFacts,
  type AssetRound,
  type AssetStatus,
  type Comment,
  type FileEntry,
  type FinalPointer,
  type PieceSummary,
} from "../core/index.js";
import { carriedCoverOf, type PendingRead } from "./cover-state.js";
import type { OwnerSeen } from "./owner-seen.js";
import { videoCoverOf } from "./package.js";

/** What the list needs from a review, as its cache holds it. */
export interface StatusReview {
  id: string;
  choice: { variant: string; at: string } | null;
  seenAt: string | null;
  size: { width?: number | null; height?: number | null };
  /** live comments of an asset review; of a video review, only its cover changes */
  comments: Comment[];
}

export interface PieceFacts {
  piece: Pick<PieceSummary, "id" | "format">;
  projectAbs: string;
  files: (artifact: ArtifactKey) => { current: FileEntry[]; previous: FileEntry[]; final: FinalPointer | null };
  /** a file of `final/` by its pointer (or the one that is there for that artifact), null when there is none */
  finalFile: (artifact: ArtifactKey, rel: string) => { rel: string; mtimeMs: number } | null;
  /** the review `<stem>` of a file: next to it, or wherever the piece's folders have it */
  review: (file: string, stem: string) => Promise<StatusReview | null | "unreadable">;
  rid: (file: string) => string | null;
  /** asset requests of the whole project; null = unreadable */
  requests: AgentRequestView[] | null;
  seen: OwnerSeen;
  queue: PendingRead;
}

/** The cover a piece is expected to have when its video does not say (no video yet, or its size is unknown). */
const DEFAULT_COVER = { yt: "thumb-16x9", reel: "cover-9x16", feed: "cover-4x5" } as const;

const stemOf = (rel: string) => path.posix.basename(rel, path.posix.extname(rel));
const mtimeMs = (f: FileEntry) => (f.mtime ? Date.parse(f.mtime) : 0);

async function roundsOf(p: PieceFacts, artifact: ArtifactKey): Promise<AssetRound[]> {
  const { current, previous } = p.files(artifact);
  const byVersion = new Map<number, { stem: string; files: Map<string, AssetRound["files"][number]> }>();
  for (const f of [...current, ...previous]) {
    const a = reviewableAssetName(f.name);
    const stem = a ? assetReviewStem(a) : null;
    if (!a || !stem || a.version == null) continue;
    const round = byVersion.get(a.version) ?? { stem, files: new Map() };
    byVersion.set(a.version, round);
    // the current copy wins over one left in the archive
    if (!round.files.has(f.name)) round.files.set(f.name, { file: f.path, stem: a.stem, variant: a.variant, mtimeMs: mtimeMs(f) });
  }
  return Promise.all(
    [...byVersion].sort(([a], [b]) => b - a).map(async ([version, r]) => {
      const files = [...r.files.values()].sort((a, b) => (a.variant ?? "").localeCompare(b.variant ?? ""));
      const review = await p.review(files[0].file, r.stem);
      return {
        version,
        files,
        review: review === null || review === "unreadable" ? review : { id: review.id, choice: review.choice, seenAt: review.seenAt, comments: review.comments as AssetComment[] },
        rid: files.map((f) => p.rid(f.file)).find((x) => x !== null) ?? null,
      };
    }),
  );
}

function finalOf(p: PieceFacts, artifact: ArtifactKey): AssetFacts["final"] {
  const pointer = p.files(artifact).final;
  if (!pointer) return null;
  const from = pointer.from ? parseAssetName(path.posix.basename(pointer.from)) : null;
  const file = p.finalFile(artifact, pointer.file);
  return {
    stem: pointer.from ? stemOf(pointer.from) : null,
    version: from?.ok ? from.asset.version : null,
    variant: from?.ok ? from.asset.variant : null,
    at: pointer.at,
    file: file?.rel ?? null,
    mtimeMs: file?.mtimeMs ?? 0,
  };
}

export async function assetStatusesOf(p: PieceFacts): Promise<AssetStatus[]> {
  const asked = (artifact: ArtifactKey) => p.requests?.filter((r) => r.pieces[0] === p.piece.id && r.asset?.artifact === artifact) ?? null;
  const has = (a: ArtifactKey) => {
    const f = p.files(a);
    return f.current.length + f.previous.length > 0 || !!f.final || !!asked(a)?.length;
  };

  const video = p.files("video").current.find((f) => f.media === "video") ?? null;
  let cover: Awaited<ReturnType<typeof videoCoverOf>> | null = null;
  let known = false;
  if (video) {
    const videoAbs = path.join(p.projectAbs, ...video.path.split("/"));
    const review = await p.review(video.path, stemOf(video.path));
    const reviewed = review === "unreadable" ? null : review;
    cover = await videoCoverOf({ piece: p.piece.id, videoAbs, reviewed: reviewed?.size ?? null, comments: async () => reviewed?.comments ?? [], queue: p.queue, chosenStem: () => null });
    known = (await carriedCoverOf(videoAbs)) !== null;
  }
  // a measured video of another ratio has no cover (PROTOCOL §10.10): nothing is missing there
  const fallback = COVER_STATUS_ARTIFACTS.find(has) ?? DEFAULT_COVER[p.piece.format as keyof typeof DEFAULT_COVER] ?? null;
  const main = cover?.artifact ?? (cover?.size ? null : fallback);
  const covers = COVER_STATUS_ARTIFACTS.filter((a) => a === main || has(a)).sort((a, b) => Number(b === main) - Number(a === main));

  return Promise.all(
    [...covers, "post" as const].map(async (artifact) =>
      assetStatus({
        artifact,
        rounds: await roundsOf(p, artifact),
        final: finalOf(p, artifact),
        requests: asked(artifact)?.map((r) => ({ created: r.created, state: r.state, note: r.note, changedAt: r.stateChangedAt ?? r.stateAt, asset: r.asset! })) ?? null,
        keptVersion: p.seen.kept[`${p.piece.id}/${artifact}`] ?? null,
        answersSeenAt: p.seen.answers[p.piece.id] ?? null,
        video: cover && cover.artifact === artifact ? { known, carries: cover.carries, wants: cover.pending ?? cover.queued } : null,
      }),
    ),
  );
}
