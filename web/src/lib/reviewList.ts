/**
 * Review list (BL-086) grouped by piece (BL-090): one group per piece (`yt`, `reel-1-hook`, …), in the project's piece
 * order (declared first, then by id), and the rows without a piece last ("Other videos"). Rows keep their order
 * (most recent first) inside each group. Pure.
 */
import type { AssetStatus, PieceSummary, ReviewableVideo } from "@core/api";
import { REOPENED } from "./finalState";

export interface ReviewGroup {
  /** null = rows without a piece */
  piece: string | null;
  rows: ReviewableVideo[];
}

/** `alsoPieces`: pieces listed even without a video (BL-136: a cover or a text came first, or was asked for). */
export function groupByPiece(rows: ReviewableVideo[], pieceOrder: string[] = [], alsoPieces: string[] = []): ReviewGroup[] {
  const groups = new Map<string | null, ReviewableVideo[]>(alsoPieces.map((p) => [p, []]));
  for (const r of rows) {
    const k = r.piece ?? null;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(r);
  }
  const rank = (p: string | null) => (p === null ? Number.MAX_SAFE_INTEGER : pieceOrder.includes(p) ? pieceOrder.indexOf(p) : pieceOrder.length);
  return [...groups.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || (a ?? "").localeCompare(b ?? ""))
    .map(([piece, rows]) => ({ piece, rows }));
}

// ------------------------------------------------------------ BL-123 / BL-122 ----

/** A Process review waiting longer than this for an agent gets a warning flag on its piece (BL-122). */
export const NOT_TAKEN_FLAG_MS = 10 * 60_000;

const ARCHIVED_DIR = /(^|\/)anteriores(\/|$)/;

/** Archived by the producer (`anteriores/`) or delivered / closed (a newer version took over): not actionable. */
export function isSuperseded(r: ReviewableVideo): boolean {
  return ARCHIVED_DIR.test(r.dir) || r.review?.state === "delivered" || r.review?.state === "closed";
}

/** BL-107/BL-123: the pointer decides; the review state never does (approving keeps the state `reviewing`). */
export const isFinalRow = (r: ReviewableVideo): boolean => !!(r.isFinal ?? r.review?.isFinal);

/** BL-127: the final the owner reopened for changes: still the valid final, but its piece is not done. */
export const isReopenedRow = (r: ReviewableVideo): boolean => isFinalRow(r) && !!r.finalReopened;

export const isDoneRow = (r: ReviewableVideo): boolean => isFinalRow(r) && !r.finalReopened;

export type VersionStatus = "final" | "reopened" | "missing" | "freed" | "unreviewed" | NonNullable<ReviewableVideo["review"]>["state"];

/** The one status the list shows for a version: Final first, then a missing video, then the review state. */
export function versionStatus(r: ReviewableVideo): VersionStatus {
  if (isReopenedRow(r)) return "reopened";
  if (isFinalRow(r)) return "final";
  if (r.missing) return r.freed ? "freed" : "missing";
  return r.review ? r.review.state : "unreviewed";
}

export const STATUS_TEXT: Record<VersionStatus, string> = {
  final: "Final ✓",
  reopened: REOPENED,
  missing: "Video missing",
  freed: "Video removed to free space",
  unreviewed: "Not reviewed yet",
  reviewing: "In review",
  submitted: "Sent to the agent",
  processing: "Agent working",
  delivered: "New version delivered",
  closed: "Closed",
};

/** Never opened by the owner: no recorded first open and no human activity on it (or no review at all). */
export function isUnseen(r: ReviewableVideo): boolean {
  if (r.missing) return false;
  if (!r.review) return true;
  return !r.review.seenAt && !r.review.firstHumanAt;
}

export interface NeedsYou {
  verify: number;
  answer: number;
  /** the owner wrote comments that reach the agent only when they press Process review */
  process: boolean;
  total: number;
}

/** What waits on the owner in this version. A final or a superseded version asks for nothing. */
export function needsYou(r: ReviewableVideo): NeedsYou {
  const c = r.review?.counts;
  if (!c || isDoneRow(r) || isSuperseded(r) || r.missing) return { verify: 0, answer: 0, process: false, total: 0 };
  const verify = c.toVerify ?? 0;
  const answer = c.toAnswer ?? 0;
  const process = r.review!.state === "reviewing" && (c.toProcess ?? 0) > 0;
  return { verify, answer, process, total: verify + answer + (process ? 1 : 0) };
}

/** Process review sent and not taken by any agent (BL-122): since when, and whether it passed the flag threshold. */
export function notTaken(r: ReviewableVideo, now: number, flagMs = NOT_TAKEN_FLAG_MS): { since: string; ageMs: number; flagged: boolean } | null {
  const since = r.review?.agent?.notTakenSince;
  if (!since || isSuperseded(r)) return null;
  const ageMs = Math.max(0, now - Date.parse(since));
  return { since, ageMs, flagged: ageMs >= flagMs };
}

/** `3 min`, `2 h 05 min`, `1 d 4 h`: the age of a waiting Process review. */
export function formatAge(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "< 1 min";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ${String(min % 60).padStart(2, "0")} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

export interface PieceView {
  piece: string | null;
  /** BL-136: its cover(s) and its post text, apart from the video */
  assets: AssetStatus[];
  /** the version to act on (top of the group); null for "Other videos" (every row shown flat) and for a piece without a video */
  current: ReviewableVideo | null;
  /** archived and delivered-with-a-next versions (and any other older one), folded under the current, newest first */
  earlier: ReviewableVideo[];
  /** the rows shown unfolded */
  shown: ReviewableVideo[];
  /** the video is done: its current version is the approved final (the cover and the text may not be) */
  done: boolean;
  /** the version that stays the final while the owner has it reopened for changes (BL-127): it may be the current one or an earlier one */
  reopened: ReviewableVideo | null;
  /** an earlier version is the final but a newer one is on top */
  finalEarlier: ReviewableVideo | null;
  /** what waits on the owner: in the video's comments, the cover and the text */
  needsYou: number;
  unseen: number;
  /** who attends the piece's current review (listener names), and its presence */
  agent: { presence: "listening" | "unknown" | "none"; listeners: string[] } | null;
  notTaken: ReturnType<typeof notTaken>;
}

const byVersionDesc = (a: ReviewableVideo, b: ReviewableVideo) =>
  (b.version ?? -1) - (a.version ?? -1) || (b.activityAt ?? "").localeCompare(a.activityAt ?? "") || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);

/**
 * One piece of the Review list: the current version on top (the newest one that is not archived nor delivered; else the
 * newest not archived; else the newest), the rest folded under it. Rows without a piece stay flat (no "current").
 */
export function pieceView(group: ReviewGroup, now: number, assets: AssetStatus[] = []): PieceView {
  const rows = [...group.rows];
  if (group.piece === null) {
    return { piece: null, assets: [], current: null, earlier: [], shown: rows, done: false, reopened: null, finalEarlier: null, needsYou: rows.reduce((n, r) => n + needsYou(r).total, 0), unseen: rows.filter(isUnseen).length, agent: null, notTaken: null };
  }
  const assetNeeds = assets.reduce((n, a) => n + a.needs, 0);
  if (rows.length === 0) {
    return { piece: group.piece, assets, current: null, earlier: [], shown: [], done: false, reopened: null, finalEarlier: null, needsYou: assetNeeds, unseen: 0, agent: null, notTaken: null };
  }
  const sorted = rows.sort(byVersionDesc);
  const current = sorted.find((r) => !isSuperseded(r) && !r.missing) ?? sorted.find((r) => !ARCHIVED_DIR.test(r.dir)) ?? sorted[0];
  const earlier = sorted.filter((r) => r !== current);
  const done = isDoneRow(current);
  const agent = current.review?.agent ? { presence: current.review.agent.presence, listeners: current.review.agent.listeners } : null;
  return {
    piece: group.piece,
    assets,
    current,
    earlier,
    shown: [current],
    done,
    reopened: sorted.find(isReopenedRow) ?? null,
    finalEarlier: done ? null : earlier.find(isFinalRow) ?? null,
    needsYou: needsYou(current).total + assetNeeds,
    unseen: sorted.filter(isUnseen).length,
    agent,
    notTaken: notTaken(current, now),
  };
}

// ---------------------------------------------------------------- BL-136: filters ----

/** A piece without a video is listed when something exists or was asked for; a bare declared piece is not. */
export function piecesWithAssets(pieces: readonly PieceSummary[]): string[] {
  return pieces.filter((p) => p.assets?.some((a) => a.decision !== "none" || a.waiting || a.working || a.declined || a.answered)).map((p) => p.id);
}

export const LIST_FILTERS = ["needs", "new", "agent", "no-cover", "choose-cover", "no-text", "scheduled"] as const;
export type ListFilter = (typeof LIST_FILTERS)[number];
export const FILTER_LABEL: Record<ListFilter, string> = {
  needs: "Needs you",
  new: "New",
  agent: "With the agent",
  "no-cover": "No cover",
  "choose-cover": "Choose a cover",
  "no-text": "No text",
  scheduled: "Scheduled",
};
export const isListFilter = (v: unknown): v is ListFilter => (LIST_FILTERS as readonly unknown[]).includes(v);

/** The agent delivered something the owner has not opened yet: a version of the video, covers or a text. */
export function isNew(v: PieceView): boolean {
  const videos = v.current ? [v.current] : v.shown;
  return videos.some((r) => isUnseen(r) && !isDoneRow(r) && !isSuperseded(r)) || v.assets.some((a) => a.news && !a.news.seen);
}

/** Does the piece belong to a filter? Rows without a piece ("Other videos") only have a video to look at. */
export function inFilter(v: PieceView, f: Exclude<ListFilter, "scheduled">): boolean {
  const covers = v.assets.filter((a) => a.artifact !== "post");
  const videos = v.current ? [v.current] : v.shown;
  switch (f) {
    case "needs":
      // a delivered version nobody opened has no comments yet, and still waits on the owner
      return v.needsYou > 0 || videos.some((r) => isUnseen(r) && !isDoneRow(r) && !isSuperseded(r));
    case "new":
      return isNew(v);
    case "agent":
      return videos.some((r) => !r.missing && (r.review?.state === "submitted" || r.review?.state === "processing")) || v.assets.some((a) => a.waiting || a.working);
    case "no-cover":
      return covers[0]?.decision === "none" && !covers.some((a) => a.decision === "options");
    case "choose-cover":
      return covers.some((a) => a.decision === "options");
    case "no-text":
      return v.assets.some((a) => a.artifact === "post" && a.decision === "none");
  }
}
