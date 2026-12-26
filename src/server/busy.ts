/**
 * EP-009: what forbids touching a piece (or a whole project): a round in progress, a request the agent has not finished,
 * an agent listening, a reopened final, a publication going out, an upload. When something cannot be read it counts as a
 * reason: in doubt nothing is touched.
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import {
  legacyVersionOf,
  listShowcaseDirs,
  mayHaveListener,
  parseAssetName,
  readReview,
  type DiscoveredProject,
  type SpaceBlocker,
} from "../core/index.js";
import { readFinalState } from "./final-state.js";
import { findReviewDirs } from "./projects.js";
import type { Publisher } from "./publish/publisher.js";
import { pieceOfReviewDir, unfinishedRequests } from "./requests.js";
import type { UploadManager } from "./uploads.js";
import { ifGone } from "./walk.js";

export interface BusyDeps {
  publisher: Pick<Publisher, "project">;
  uploads: Pick<UploadManager, "uploadingTo">;
  /** is this project being archived now? */
  archiving?: (projectReal: string) => boolean;
}

/** The versions of one thing (video, a cover, the text) share this; a name outside the convention is its own thing. */
function seriesOf(stem: string): string {
  const p = parseAssetName(`${stem}.mp4`);
  if (p.ok) return p.asset.base;
  return stem.replace(/_v\d+$/, "");
}

/** Every `<folder>/review/<stem>/` with a review, wherever it is. Symlinks are not followed. Throws when a folder cannot be read. */
async function everyReviewDir(projectReal: string): Promise<{ stemDir: string; parentRel: string; stem: string; abs: string }[]> {
  const out: Awaited<ReturnType<typeof everyReviewDir>> = [];
  const pending = [""];
  while (pending.length) {
    const rel = pending.pop()!;
    const entries = await fsp.readdir(path.join(projectReal, rel), { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => (rel ? ifGone(e) : Promise.reject(e)));
    const parent = path.posix.dirname(rel);
    if (path.posix.basename(parent) === "review" && entries.some((e) => e.name === "review.json")) {
      const parentRel = path.posix.dirname(parent);
      out.push({ stemDir: rel, parentRel: parentRel === "." ? "" : parentRel, stem: path.posix.basename(rel), abs: path.join(projectReal, rel) });
    }
    for (const e of entries) if (e.isDirectory() && !(rel === "" && e.name === ".frameback")) pending.push(rel ? `${rel}/${e.name}` : e.name);
  }
  return out;
}

export async function blockersOf(abs: string, dp: DiscoveredProject, deps: BusyDeps, piece?: string): Promise<SpaceBlocker[]> {
  const projectReal = await fsp.realpath(abs);
  const out: SpaceBlocker[] = [];
  const add = (code: SpaceBlocker["code"], message: string) => void (out.some((b) => b.message === message) || out.push({ code, message }));

  // reviews: an agent listening, a round sent and not answered by a newer version
  const dirs = (await findReviewDirs(projectReal, dp.layout, await listShowcaseDirs(projectReal, dp.layout))).filter((d) => {
    const of = pieceOfReviewDir(projectReal, dp, d.abs);
    return !piece || of === null || of === piece;
  });
  // the whole project: also the reviews in any other folder (a video opened from `raw/`)
  if (!piece) try {
    const known = new Set(dirs.map((d) => d.abs));
    for (const d of await everyReviewDir(projectReal)) if (!known.has(d.abs)) dirs.push(d);
  } catch (e) {
    add("review_sent", `A folder of the project cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"}), so Frameback cannot tell whether a round is in progress there.`);
  }
  const newest = new Map<string, number>();
  for (const d of dirs) newest.set(seriesOf(d.stem), Math.max(newest.get(seriesOf(d.stem)) ?? 0, legacyVersionOf(`${d.stem}.x`) ?? 0));
  for (const d of dirs) {
    if (await mayHaveListener(d.abs)) add("agent_listening", `An agent is listening to ${d.stem}. Wait for it to finish, or close its session.`);
    const review = await readReview(d.abs).catch(() => null);
    if (!review) {
      if (await fsp.lstat(path.join(d.abs, "review.json")).catch(() => null)) add("review_sent", `The review of ${d.stem} cannot be read, so Frameback cannot tell whether a round is in progress.`);
      continue;
    }
    if ((review.state === "submitted" || review.state === "processing") && (legacyVersionOf(`${d.stem}.x`) ?? 0) >= newest.get(seriesOf(d.stem))!)
      add("review_sent", `The review of ${d.stem} was sent to the agent and it has not delivered yet. Wait for the new version, or take it back there.`);
  }

  // requests by file: those of the piece, and those that name no piece
  try {
    for (const r of await unfinishedRequests(projectReal, dp))
      if (!piece || !r.pieces.length || r.pieces.includes(piece)) add("agent_request", `A request to the agent is not finished (${r.id}). Wait until the agent finishes it or declines it.`);
  } catch {
    add("agent_request", "The requests to the agent cannot be read, so Frameback cannot tell whether one is waiting.");
  }

  for (const p of piece ? [piece] : Object.keys(dp.manifest?.finals ?? {}))
    if ((await readFinalState(projectReal, dp, p))?.reopened) add("final_reopened", `The final of ${p} is reopened for changes. Approve a version or keep the final first.`);

  try {
    const { publications, preparing, unreadable } = await deps.publisher.project({ abs, dp }, piece);
    // scheduled, its date passed and the provider has not said: it may be going out now (without its connection nobody can ever tell)
    const due = (p: (typeof publications)[number]) => !!p.when && Date.parse(p.when) <= Date.now() && !p.connectionMissing && p.targets.some((t) => t.state === "scheduled");
    if (preparing.length || publications.some((p) => !p.foreign && (due(p) || p.targets.some((t) => t.state === "sending" || t.state === "checking" || t.state === "publishing"))))
      add("publishing", "A publication is being sent or its result is not known yet. Wait for it, or settle it in Publish.");
    if (unreadable.length) add("publishing", "A publishing record cannot be read, so Frameback cannot tell whether something is being sent.");
  } catch {
    add("publishing", "The publishing records cannot be read, so Frameback cannot tell whether something is being sent.");
  }

  if (!piece && (await deps.uploads.uploadingTo(dp.path))) add("uploading", "A file is still being uploaded to this project. Let it finish or cancel it.");
  if (deps.archiving?.(projectReal)) add("archiving", "This project is being archived now. Wait for it, or cancel it.");
  return out;
}
