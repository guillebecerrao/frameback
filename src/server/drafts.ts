/**
 * BL-164 (PROTOCOL §9.9.2): drafts and the requests for their full-quality render.
 *
 * A version is a draft, for good, when ANY of these says so: its sidecar now (`quality`, any case), the timeline its review
 * froze, the review's draft mark (`.draft.json`, written when a draft timeline is frozen or replaced by "Load it"), its
 * events (`review.draft_marked`, `review.final_requested`), or the project's list of versions seen as drafts
 * (`.frameback/drafts.json`). Clearing `quality` later changes none of them but the first.
 *
 * `.frameback/drafts.json` also holds one request per piece (the latest): requested → ready (owner-tap mode) → delivered,
 * or cancelled when another version of the piece is approved. Written only under the project lock.
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { FRAMEBACK_DIR, REVIEW_DIR_NAME, Timeline, atomicWriteJson, hasDraftMark, isDraftTimeline, readEvents, readReview, resolveTimeline, reviewExists, type FrozenTimeline } from "../core/index.js";
import type { AudioDeclaration } from "./live-audio.js";

const MAX_SIDECAR = 64 * 1024 ** 2;
const MAX_STATE = 4 * 1024 ** 2;
export const DRAFTS_FILE = "drafts.json";

export type DraftRequestState = "requested" | "ready" | "delivered" | "cancelled";
export interface DraftRequest {
  piece: string;
  /** the draft, relative to the project, when it was approved */
  file: string;
  at: string;
  montage: string;
  /** of a live version with its own sidecar: its cuts as [source, start, end, source start, source end], to compare with the render's */
  cuts?: [string, number, number, number, number][];
  /** BL-170: the value of every option of the live version when it was approved */
  options?: Record<string, boolean>;
  /** BL-174: the audio tracks those options left on, as approved; kept while the request is open */
  audioTracks?: AudioDeclaration;
  principal: string;
  /** the draft as measured when it was approved: the render must be larger, and as long */
  draft: { width: number; height: number; duration: number };
  state: DraftRequestState;
  /** the checked render waiting for the owner's approval */
  readyFile?: string;
  /** the token of the render as its review played it for the owner (approval needs this very token) */
  openedSeen?: string;
  openedAt?: string;
  deliveredFile?: string;
  deliveredAt?: string;
  cancelledAt?: string;
  /** what was approved instead (a version, or another draft) */
  cancelledBy?: string;
}
export interface DraftsState {
  /** project-relative files seen as drafts, and when */
  seen: Record<string, string>;
  requests: Record<string, DraftRequest>;
}

async function plainFile(abs: string, max = MAX_SIDECAR): Promise<boolean> {
  const st = await fsp.lstat(abs).catch(() => null);
  return !!st && st.isFile() && st.size <= max;
}

export async function readDraftsState(projectReal: string): Promise<DraftsState> {
  const f = path.join(projectReal, FRAMEBACK_DIR, DRAFTS_FILE);
  const empty: DraftsState = { seen: {}, requests: {} };
  if (!(await plainFile(f, MAX_STATE))) return empty;
  try {
    const raw = JSON.parse(await fsp.readFile(f, "utf8")) as Partial<DraftsState>;
    const seen = raw.seen && typeof raw.seen === "object" ? raw.seen : {};
    const requests = raw.requests && typeof raw.requests === "object" ? raw.requests : {};
    return { seen: { ...seen }, requests: { ...requests } };
  } catch {
    return empty;
  }
}

/** The caller holds the project lock (`fbDir` = the plain `.frameback/` dir). */
export async function writeDraftsState(fbDir: string, state: DraftsState): Promise<void> {
  await atomicWriteJson(path.join(fbDir, DRAFTS_FILE), state);
}

export const isOpenRequest = (r: DraftRequest | undefined): r is DraftRequest => !!r && (r.state === "requested" || r.state === "ready");

export interface DraftState {
  draft: boolean;
  /** the sidecar as it is now (null: none or invalid) */
  live: FrozenTimeline | null;
  /** the review of the version (absolute), and the sha1 of the sidecar it froze */
  reviewAbs: string | null;
  frozenHash: string | null;
  /** it is a draft now, by its sidecar or its frozen timeline, and was not recorded as one yet */
  unrecorded: boolean;
}

/** `srcAbs`: the versioned file (a regular file inside the project, already checked); `rel` its project path. */
export async function draftStateOf(srcAbs: string, projectReal?: string, rel?: string): Promise<DraftState> {
  const dir = path.dirname(srcAbs);
  const stem = path.basename(srcAbs, path.extname(srcAbs));
  const sidecar = path.join(dir, `${stem}.timeline.json`);
  let live: FrozenTimeline | null = null;
  let rawDraft = false;
  if (await plainFile(sidecar)) {
    const text = await fsp.readFile(sidecar, "utf8").catch(() => "");
    try {
      rawDraft = isDraftTimeline(JSON.parse(text) as { quality?: unknown }); // also when the rest does not parse
    } catch {
      /* not JSON */
    }
    live = await resolveTimeline(srcAbs, { timelinePath: sidecar }).catch(() => null);
  }
  let reviewAbs: string | null = null;
  let frozenDraft = false;
  let history = false;
  let frozenHash: string | null = null;
  const rd = path.join(dir, REVIEW_DIR_NAME, stem);
  const rst = await fsp.lstat(rd).catch(() => null);
  if (rst?.isDirectory() && (await reviewExists(rd))) {
    reviewAbs = rd;
    const review = await readReview(rd).catch(() => null);
    frozenHash = review?.timeline?.sourceHash ?? null;
    const file = review?.timeline?.file;
    const frozenAbs = file && path.basename(file) === file ? path.join(rd, file) : null;
    if (frozenAbs && (await plainFile(frozenAbs))) {
      try {
        frozenDraft = isDraftTimeline(Timeline.parse(JSON.parse(await fsp.readFile(frozenAbs, "utf8"))));
      } catch {
        /* unreadable: the other signs decide */
      }
    }
    history = (await hasDraftMark(rd)) || (await readEvents(rd).catch(() => [])).some((e) => e.type === "review.draft_marked" || e.type === "review.final_requested");
  }
  const seen = projectReal && rel ? !!(await readDraftsState(projectReal)).seen[rel] : false;
  const now = rawDraft || isDraftTimeline(live?.timeline) || frozenDraft;
  return { draft: now || history || seen, live, reviewAbs, frozenHash, unrecorded: now && (!seen || (!!reviewAbs && !history)) };
}
