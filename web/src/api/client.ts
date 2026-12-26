/** Thin typed wrapper over the HTTP contract in src/core/api.ts. */
import type {
  PostTextState, SavePostTextRequest, SavePostTextResponse,
  FilesListResponse, FilesSort, ApproveFinalPreview, ApproveFinalRequest, ApproveFinalResponse, ApproveDraftResponse, FinalReopenRequest, FinalReopenResponse,
  AdoptApplyRequest, AdoptApplyResponse, AdoptPlan, AdoptUndoRequest, ContextNoteRequest, ContextNoteResponse,
  AgentRequestView, AgentRequestsResponse, CreateAgentRequest,
  CreateFolderRequest, CreateFolderResponse, CreateProjectRequest, CreateProjectResponse, FoldersResponse, WhoAmI,
  Comment, CommentPatch, CreateCommentRequest, HumanStatus, OpenReviewRequest, OpenReviewResponse, PackageResponse, ProjectDetail, ProjectsResponse, Review, ReviewBundle, ReviewPresence,
  ReviewSeenResponse, ReviewSummary, ReloadSidecarsResult, SidecarsStatus, ScriptVersionDoc, ScriptVersionList, VideoInfo, VideoStatus, Waveform, MulticamView, ReelUsageView,
} from "@core/api";
import type { BoardResponse } from "@core/board";
import type { RoundChangesView } from "@core/changes";
import type { PieceHistory } from "@core/history";
import type { PieceTags, TagValues } from "@core/tags";
import type { AllowDuplicates, LinkablePosts, LinkedPostView, ProjectMetrics, ProjectPublishResponse, ProviderAccounts, PublicationView, PublishCheck, PublishDraft, PublishOverview, PublishRequest } from "@core/publish";

import type { ArchiveDisk, ArchiveFolders, ArchivePart, ArchiveCopies, ArchiveParts, ArchiveState, CleanupPlan, CleanupResult, ReleasePart, ReleasePlan, ReleaseResult } from "@core/space";
import { filesListUrl } from "../lib/files";
import { packageUrl } from "../lib/publishPackage";

/** The plan as the server sends it (core/adopt.ts AdoptPlanX, project-relative) plus the project's adopt logs. */
export interface AdoptPlanView extends AdoptPlan {
  status: "ready" | "partial" | "already_adopted" | "blocked";
  ops: (AdoptPlan["ops"][number] & { group: string; role: string; edits?: { field: string; from: string; to: string }[] })[];
  conflicts: { path: string; code: string; reason: string; to?: string }[];
  warnings: { path: string; code: string; message: string }[];
  summary: { mkdirs: number; moves: number; rewrites: number; manifest: boolean; groups: number; held: number; conflicts: number; untouched: number };
  logs: { id: string; log: string; createdAt: string; state: AdoptApplyResponse["state"]; ops: number }[];
}

export class ApiError extends Error {
  /** the whole JSON error body (e.g. the `suggestion` of a 409 when creating a project) */
  body: Record<string, unknown> | null = null;
  constructor(message: string, public status: number, public code?: string, public details?: string[]) {
    super(message);
  }
}

/** The review's event seq each answer came with (`X-Frameback-Seq`); see lib/reviewOrder.ts. */
const seqs = new WeakMap<object, number>();
export const seqOf = (answer: object): number | undefined => seqs.get(answer);

/** The HTTP status each answer came with: publishing answers 202 for a new publication and 200 for one it already had. */
const statuses = new WeakMap<object, number>();
export const statusOf = (answer: object): number | undefined => statuses.get(answer);

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("Cannot reach the Frameback server. Is it still running?", 0, "network");
  }
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    let code: string | undefined;
    let details: string[] | undefined;
    let body: Record<string, unknown> | null = null;
    try {
      const data = (await res.json()) as { error?: string; code?: string; details?: unknown };
      body = data as Record<string, unknown>;
      if (data.error) message = data.error;
      code = data.code;
      if (Array.isArray(data.details)) details = data.details.filter((d): d is string => typeof d === "string");
    } catch { /* non-JSON error body */ }
    const err = new ApiError(message, res.status, code, details);
    err.body = body;
    throw err;
  }
  const data = (await res.json()) as T;
  if (typeof data === "object" && data !== null) statuses.set(data, res.status);
  const seq = res.headers.get("X-Frameback-Seq");
  if (seq !== null && typeof data === "object" && data !== null) seqs.set(data, Number(seq));
  return data;
}

const r = (rid: string) => `/api/reviews/${encodeURIComponent(rid)}`;
const c = (rid: string, id: string) => `${r(rid)}/comments/${id}`;

/**
 * Changes to a live version go one at a time (checkboxes, volumes): each answer is the whole `live`, so the last one to
 * arrive must be the last one asked.
 */
let liveChanges: Promise<unknown> = Promise.resolve();
function inTurn<T>(change: () => Promise<T>): Promise<T> {
  const next = liveChanges.then(change, change);
  liveChanges = next.catch(() => {});
  return next;
}

export const api = {
  /** Owner / local only: a reviewer link answers 403 (that is how the UI knows not to draw the project frame). */
  projects: (opts: { q?: string; cursor?: string | null } = {}) => {
    const qs = new URLSearchParams();
    if (opts.q) qs.set("q", opts.q);
    if (opts.cursor) qs.set("cursor", opts.cursor);
    return request<ProjectsResponse>("GET", `/api/projects${qs.size ? `?${qs}` : ""}`);
  },
  /** EP-010: every project's videos, for the dashboard (owner / local only). Asks no provider. */
  board: () => request<BoardResponse>("GET", "/api/board"),
  /** Asks in the background for the numbers that are missing or old; they come with `board`. */
  gatherMetrics: () => request<BoardResponse["gathering"]>("POST", "/api/board/metrics", {}),
  /** BL-149: the fields named stay as the owner says, whatever the agent proposes later. */
  setTags: (body: { path: string; piece: string; tags: Partial<TagValues> }) => request<{ tags: PieceTags }>("POST", "/api/project/tags", body),
  project: (path: string) => request<ProjectDetail>("GET", `/api/project?path=${encodeURIComponent(path)}`),
  openReview: (body: OpenReviewRequest) => request<OpenReviewResponse>("POST", "/api/project/open-review", body),
  /** EP-006 N6: one page of a project directory (owner / local only). */
  projectFiles: (path: string, dir: string, opts: { cursor?: string | null; sort?: FilesSort } = {}) =>
    request<FilesListResponse>("GET", filesListUrl(path, dir, opts)),
  /** EP-006 N9: preview (writes nothing) and approval of a versioned file as final (owner / local only). */
  approveFinalPreview: (body: Omit<ApproveFinalRequest, "dryRun" | "acknowledgeOpen">) =>
    request<ApproveFinalPreview>("POST", "/api/project/final", { ...body, dryRun: true }),
  /** BL-127: reopen the final video for changes, or undo it; `final/` is never touched (owner / local only) */
  reopenFinal: (body: FinalReopenRequest) => request<FinalReopenResponse>("POST", "/api/project/final/reopen", body),
  keepFinal: (body: FinalReopenRequest) => request<FinalReopenResponse>("POST", "/api/project/final/keep", body),
  /** BL-164: approving a draft answers ApproveDraftResponse (nothing copied; the agent renders it in full quality) */
  /** BL-170: toggle a checkbox of a live version; answers how to play it now */
  setLiveOption: (rid: string, id: string, value: boolean) =>
    inTurn(() => request<NonNullable<ReviewBundle["live"]>>("POST", `${r(rid)}/options`, { id, value })),
  /** BL-176: the owner's volume of one audio track, in whole dB; answers how to play it now */
  setLiveVolume: (rid: string, id: string, db: number) =>
    inTurn(() => request<NonNullable<ReviewBundle["live"]>>("POST", `${r(rid)}/volumes`, { id, db })),
  approveFinal: (body: Omit<ApproveFinalRequest, "dryRun">) => request<ApproveFinalResponse | ApproveDraftResponse>("POST", "/api/project/final", body),
  /** BL-137: the newest version of the post text, and saving the owner's next one (owner / local only: a reviewer gets 403). */
  postText: (rid: string) => request<PostTextState>("GET", `${r(rid)}/post-text`),
  savePostText: (rid: string, body: SavePostTextRequest) => request<SavePostTextResponse>("POST", `${r(rid)}/post-text`, body),
  /** EP-004 P5 (BL-061): the publishing package of one piece (with its post blocks) or of every piece (owner / local only). */
  /** BL-105: the video should carry this cover (`basedOn` = full stem; null = no cover). Owner / local; never renders. */
  setVideoCover: (body: { path: string; piece: string; basedOn: string | null }) =>
    request<{ result: "created" | "updated" | "unchanged"; commentId: string; rid: string }>("POST", "/api/project/cover", body),
  publishPackage: (path: string, piece?: string | null) => request<PackageResponse>("GET", packageUrl(path, piece)),
  /** EP-008 (BL-134, PROTOCOL §10.11): publishing a final to social networks. Owner / local only: a reviewer gets 403. */
  publishOverview: () => request<PublishOverview>("GET", "/api/publish"),
  publishAccounts: (connection: string) => request<ProviderAccounts>("GET", `/api/publish/accounts?connection=${encodeURIComponent(connection)}`),
  projectPublish: (path: string, piece?: string) => request<ProjectPublishResponse>("GET", `/api/project/publish?${new URLSearchParams(piece ? { path, piece } : { path })}`),
  publishSettings: (body: { path: string; connection: string; profile: string | null; accounts: string[]; confirmChange?: boolean }) =>
    request<ProjectPublishResponse>("PUT", "/api/project/publish/settings", body),
  publishValidate: (body: PublishDraft) => request<PublishCheck>("POST", "/api/project/publish/validate", body),
  publish: (body: PublishRequest) => request<PublicationView>("POST", "/api/project/publish", body),
  publishRefresh: (path: string) => request<ProjectPublishResponse>("POST", "/api/project/publish/refresh", { path }),
  publishCancel: (body: { path: string; id: string }) => request<PublicationView>("POST", "/api/project/publish/cancel", body),
  /** one failed network; `when`: null = now, left out = the original date */
  publishRetry: (body: { path: string; id: string; account: string; when?: string | null; allowDuplicates?: AllowDuplicates }) =>
    request<PublicationView>("POST", "/api/project/publish/retry", body),
  /** "I checked, it was not posted" */
  publishClose: (body: { path: string; id: string; account: string }) => request<PublicationView>("POST", "/api/project/publish/close", { ...body, confirm: true }),
  /** How what is published is doing (BL-145), the whole project in one question; the server asks the provider only now and then. */
  publishMetrics: (path: string, refresh = false) => request<ProjectMetrics>("POST", "/api/project/publish/metrics", { path, ...(refresh ? { refresh } : {}) }),
  /** The latest posts made outside this project, to link one to a piece; linking and unlinking change nothing at the provider. */
  /** BL-152: the readings kept of what a piece has published. It asks nothing to the provider. */
  publishHistory: (path: string, piece: string) => request<PieceHistory>("GET", `/api/project/publish/history?${new URLSearchParams({ path, piece })}`),
  publishPosts: (path: string) => request<LinkablePosts>("GET", `/api/project/publish/posts?${new URLSearchParams({ path })}`),
  publishLink: (body: { path: string; piece: string; ref: string; acknowledgeOtherPiece?: boolean }) => request<LinkedPostView>("POST", "/api/project/publish/link", body),
  publishUnlink: (body: { path: string; id: string }) => request<ProjectPublishResponse>("POST", "/api/project/publish/unlink", body),
  /** EP-006 N10/N11: adopt the template. Plan: owner / local; apply and undo: this computer only. */
  adoptPlan: (path: string) => request<AdoptPlanView>("POST", "/api/project/adopt/plan", { path }),
  adoptApply: (body: AdoptApplyRequest) => request<AdoptApplyResponse>("POST", "/api/project/adopt/apply", body),
  adoptUndo: (body: AdoptUndoRequest) => request<AdoptApplyResponse>("POST", "/api/project/adopt/undo", body),
  /** EP-009: the versions of a finished piece that can go to the Trash, and moving them there (owner / local only). */
  cleanupPlan: (path: string, piece: string) => request<CleanupPlan>("GET", `/api/project/cleanup?${new URLSearchParams({ path, piece })}`),
  cleanup: (body: { path: string; piece: string; planHash: string; confirm: true }) => request<CleanupResult>("POST", "/api/project/cleanup", body),
  /** EP-009: archive a project on another disk (owner / local only). A disk is an id, a folder is relative to it. */
  archiveState: (path: string) => request<ArchiveState>("GET", `/api/project/archive?${new URLSearchParams({ path })}`),
  archiveCopies: (path: string) => request<ArchiveCopies>("GET", `/api/project/archive/copies?${new URLSearchParams({ path })}`),
  archiveParts: (path: string) => request<ArchiveParts>("GET", `/api/project/archive/parts?${new URLSearchParams({ path })}`),
  archiveDisks: (path: string) => request<{ disks: ArchiveDisk[] }>("GET", `/api/archive/disks?${new URLSearchParams({ path })}`),
  archiveFolders: (path: string, disk: string, folder: string) => request<ArchiveFolders>("GET", `/api/archive/folders?${new URLSearchParams({ path, disk, folder })}`),
  archiveNewFolder: (body: { path: string; disk: string; folder: string; name: string }) => request<{ folder: string }>("POST", "/api/archive/folders", body),
  archiveStart: (body: { path: string; disk: string; folder: string; parts: ArchivePart[]; confirm: true }) => request<ArchiveState>("POST", "/api/project/archive/start", body),
  archiveResume: (path: string) => request<ArchiveState>("POST", "/api/project/archive/resume", { path }),
  archiveCancel: (path: string) => request<{ left: string | null; state: ArchiveState }>("POST", "/api/project/archive/cancel", { path }),
  releasePlan: (path: string) => request<ReleasePlan>("GET", `/api/project/archive/release?${new URLSearchParams({ path })}`),
  release: (body: { path: string; parts: ReleasePart["part"][]; planHash: string; confirm: true; noOtherCopy?: true }) => request<ReleaseResult>("POST", "/api/project/archive/release", body),
  /** Who is calling and what they may do (owner / local; a reviewer gets 403). */
  me: () => request<WhoAmI>("GET", "/api/me"),
  /** EP-005 R3: the folder picker and project creation (owner / local only). */
  folders: (path: string) => request<FoldersResponse>("GET", `/api/folders?path=${encodeURIComponent(path)}`),
  createFolder: (body: CreateFolderRequest) => request<CreateFolderResponse>("POST", "/api/folders", body),
  createProject: (body: CreateProjectRequest) => request<CreateProjectResponse>("POST", "/api/projects", body),
  /** EP-005 R4 (BL-068): a note or a list of links for the agent, into contexto/ (owner / local only). */
  addContext: (body: ContextNoteRequest) => request<ContextNoteResponse>("POST", "/api/project/context", body),
  /** EP-005 R5: requests to the agent by file (owner / local only). Writes a file; never starts anything. */
  agentRequests: (path: string) => request<AgentRequestsResponse>("GET", `/api/project/requests?path=${encodeURIComponent(path)}`),
  createAgentRequest: (body: CreateAgentRequest) => request<AgentRequestView>("POST", "/api/project/requests", body),
  listReviews: () => request<ReviewSummary[]>("GET", "/api/reviews"),
  bundle: (rid: string) => request<ReviewBundle>("GET", r(rid)),
  scriptVersions: (rid: string) => request<ScriptVersionList>("GET", `${r(rid)}/script-versions`),
  scriptVersion: (rid: string, id: string) => request<ScriptVersionDoc>("GET", `${r(rid)}/script-versions/${encodeURIComponent(id)}`),
  videoStatus: (rid: string) => request<VideoStatus>("GET", `${r(rid)}/video-status`),
  /** BL-119: timeline/script sidecars newer than what the review froze (owner and local only) */
  sidecars: (rid: string) => request<SidecarsStatus>("GET", `${r(rid)}/sidecars`),
  reloadSidecars: (rid: string) => request<ReloadSidecarsResult>("POST", `${r(rid)}/sidecars/reload`),
  comments: (rid: string) => request<Comment[]>("GET", `${r(rid)}/comments`),
  createComment: (rid: string, body: CreateCommentRequest) => request<Comment>("POST", `${r(rid)}/comments`, body),
  patchComment: (rid: string, id: string, patch: CommentPatch) => request<Comment>("PATCH", c(rid, id), patch),
  setStatus: (rid: string, id: string, status: HumanStatus) => request<Comment>("POST", `${c(rid, id)}/status`, { status }),
  deleteComment: (rid: string, id: string) => request<Comment>("DELETE", c(rid, id)),
  /** `about` (BL-089): the attachment of an agent message of this thread the reply is about */
  reply: (rid: string, id: string, text: string, about?: { path: string }) => request<Comment>("POST", `${c(rid, id)}/thread`, about ? { text, about } : { text }),
  acceptProposal: (rid: string, id: string, revision: number) => request<Comment>("POST", `${c(rid, id)}/accept-proposal`, { revision }),
  submit: (rid: string) => request<Review>("POST", `${r(rid)}/submit`),
  /** EP-004 (BL-059): choose (★) a variant of an image-set review; `null` clears it. A reviewer action. */
  choose: (rid: string, variant: string | null) => request<Review>("POST", `${r(rid)}/choice`, { variant }),
  /** BL-077: is an agent listening to this review, and how far it has read. */
  presence: (rid: string) => request<ReviewPresence>("GET", `${r(rid)}/presence`),
  /** BL-123: the owner opened this review (first open only). Owner / local; a reviewer link gets 403. */
  markSeen: (rid: string) => request<ReviewSeenResponse>("POST", `${r(rid)}/seen`),
  /** BL-136: what the owner saw or settled in a project, the same on every device. Owner / local. */
  markProjectSeen: (body: { path: string } & ({ requests: string } | { piece: string } | { keep: { piece: string; artifact: string; version: number } })) =>
    request<{ requestsSeenAt: string | null }>("POST", "/api/project/seen", body),
  reopen: (rid: string) => request<Review>("POST", `${r(rid)}/reopen`),
  videoInfo: (rid: string, info: Partial<Omit<VideoInfo, "file">>) => request<Review>("POST", `${r(rid)}/video-info`, info),
  /** BL-118: the multicam lanes of a review; null when it has none (or they cannot be read). */
  async multicam(rid: string): Promise<MulticamView | null> {
    try {
      return await request<MulticamView>("GET", `${r(rid)}/multicam`);
    } catch {
      return null;
    }
  },
  /** BL-126: stretches of this video other pieces use (owner / local only; a reviewer gets 403). */
  reelUsage: (rid: string) => request<ReelUsageView>("GET", `${r(rid)}/reel-usage`),
  changes: (rid: string) => request<RoundChangesView>("GET", `${r(rid)}/changes`),
  /** BL-118: a speaker's waveform in deliverable time; null when there is none. */
  async multicamWaveform(rid: string, speaker: string, buckets: number): Promise<Waveform | null> {
    try {
      return await request<Waveform>("GET", `${r(rid)}/multicam/${encodeURIComponent(speaker)}/waveform?buckets=${buckets}`);
    } catch {
      return null;
    }
  },
  /** BL-174: an audio track's waveform in seconds of the live version (owner / local only); null when there is none. */
  async trackWaveform(rid: string, track: string, buckets: number): Promise<Waveform | null> {
    try {
      return await request<Waveform>("GET", `${r(rid)}/tracks/${encodeURIComponent(track)}/waveform?buckets=${buckets}`);
    } catch {
      return null;
    }
  },
  /** BL-125: the waveform of an audio file the agent attached (by position); null when there is none. */
  async attachmentWaveform(rid: string, commentId: string, at: { message: number; index: number }, buckets: number): Promise<Waveform | null> {
    try {
      return await request<Waveform>("GET", `${c(rid, commentId)}/attachments/${at.message}/${at.index}/waveform?buckets=${buckets}`);
    } catch {
      return null;
    }
  },
  /** The waveform is optional (needs ffmpeg on the server): any failure means "no waveform". */
  async waveform(rid: string, buckets: number): Promise<Waveform | null> {
    try {
      return await request<Waveform>("GET", `${r(rid)}/waveform?buckets=${buckets}`);
    } catch {
      return null;
    }
  },
};

export const snapshotUrl = (rid: string, commentId: string, cacheBust?: string | null) =>
  `/media/${encodeURIComponent(rid)}/snapshots/${commentId}.jpg${cacheBust ? `?v=${encodeURIComponent(cacheBust)}` : ""}`;
