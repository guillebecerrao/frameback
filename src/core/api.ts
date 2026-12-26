/**
 * HTTP contract between the Frameback server (src/server) and the web UI (web/).
 * Normative: both sides import these types. All JSON. Errors: { error: string, code?: string } with 4xx/5xx.
 *
 * The server hosts several reviews at once (one per opened video). `rid` = review id (the video stem);
 * if two videos share a stem, the server suffixes `-2`, `-3`… in its registry (the review dir is unaffected).
 *
 *  GET    /api/health                              -> Health
 *  GET    /api/reviews                             -> ReviewSummary[]            (registered reviews; a reviewer key sees only the review(s) it was issued for)
 *                                                     (BL-162: a review that cannot be read is left out and logged; header
 *                                                     `X-Frameback-Skipped`: the rids left out, comma separated)
 *  POST   /api/reviews        RegisterReviewRequest -> RegisterReviewResponse            (register another video; used by a 2nd `frameback open`)
 *  GET    /api/reviews/:rid                        -> ReviewBundle
 *  GET    /api/reviews/:rid/video-status           -> VideoStatus                (has the file changed since it was opened?)
 *  GET    /api/reviews/:rid/timeline               -> Timeline | null
 *                                                     (the frozen script travels inside ReviewBundle: `script`, `scriptStatus`)
 *  GET    /api/reviews/:rid/sidecars               -> SidecarsStatus             (BL-119: are there timeline/script sidecars newer than what the review froze? owner and local only, capability `review.sidecars`)
 *  POST   /api/reviews/:rid/sidecars/reload        -> ReloadSidecarsResult       (BL-119: re-freeze them and re-anchor the script comments; owner and local only; emits `review.sidecars_reloaded`)
 *  GET    /api/reviews/:rid/script-versions        -> ScriptVersionList          (script versions along the `previous` chain, oldest first, + "original"; empty when there is nothing to choose)
 *  GET    /api/reviews/:rid/script-versions/:vid   -> ScriptVersionDoc           (read-only; `vid` = a listed id: a review id of the chain or "original"; 404 otherwise)
 *  GET    /api/reviews/:rid/comments               -> Comment[]                  (non-deleted)
 *                                                     Header `X-Frameback-Seq`: the list holds every change up to that event seq
 *                                                     (the bundle: `lastSeq`). The mutations below send it too: a GET with that
 *                                                     seq or a later one holds the mutation.
 *  GET    /api/reviews/:rid/comments/:id           -> Comment
 *  POST   /api/reviews/:rid/comments   CreateCommentRequest (JSON, limit 15 MB) -> 201 Comment  (400 code `invalid_target` when anchor.target does not exist in the review's script)
 *  PATCH  /api/reviews/:rid/comments/:id   CommentPatch            -> Comment     (human fields only)
 *  PUT    /api/reviews/:rid/comments/:id/snapshot  (image/jpeg body) -> Comment
 *  POST   /api/reviews/:rid/comments/:id/status  {status: HumanStatus} -> Comment (verified|reopened|resolved_by_human|open)
 *  DELETE /api/reviews/:rid/comments/:id                           -> Comment     (soft delete)
 *  POST   /api/reviews/:rid/comments/:id/thread  {text, about?: {path}} -> Comment (author = human; `about` = an attachment of an agent message of this thread, BL-089)
 *  POST   /api/reviews/:rid/submit                                 -> Review      ("Process review")
 *  POST   /api/reviews/:rid/reopen                                 -> Review
 *  POST   /api/reviews/:rid/video-info  Partial<VideoInfo>         -> Review      (UI reports duration/size if ffprobe missing)
 *  GET    /api/reviews/:rid/events?since=<seq>     -> text/event-stream; each SSE message `data:` is one Event JSON,
 *                                                     SSE `id:` = seq. Replays events with seq > since, then live.
 *                                                     Server detects writes by other processes (CLI/MCP) by polling
 *                                                     events.ndjson (stat ~250 ms); heartbeat comment every 15 s.
 *  GET    /api/reviews/:rid/waveform?buckets=N     -> Waveform | 404 (needs ffmpeg; optional)
 *  GET    /api/reviews/:rid/comments/:id/attachments/:message/:index/waveform?buckets=N -> Waveform | 404 (BL-125: an attached
 *                                                     audio file, same address and checks as its media route below)
 *  GET    /api/reviews/:rid/presence               -> ReviewPresence (BL-077: is an agent listening, how far it read)
 *  POST   /api/reviews/:rid/seen                   -> ReviewSeenResponse (BL-123: the owner opened it; review.open; first open only)
 *  GET    /api/reviews/:rid/reel-usage             -> ReelUsageView (BL-126: stretches of a long video other pieces use; projects.read, never a reviewer)
 *  GET    /media/:rid/video                         -> the video bytes, with HTTP Range support
 *  GET    /media/:rid/snapshots/:id.jpg             -> snapshot image
 *  GET    /media/:rid/attachments/:id/:message/:index[?download=1] -> a file the agent attached to thread message
 *                                                     `message` (0-based) of comment `id` (BL-089). Re-validated on every request
 *                                                     (inside the attachment root, not hidden, no symlink escape); Files content
 *                                                     policy (inline only for safe media and text ≤ 1 MB, nosniff). Reviewer: only
 *                                                     reviews in their scope (404 otherwise), even without Files access.
 *
 * Publishing asset reviews (EP-004; contract fixed by BL-057 = P1, served since BL-058 = P2; PROTOCOL §10). `POST /api/reviews`
 * and `POST /api/project/open-review` also take a versioned cover/thumb image or post text: they open (or create) the
 * review of its artifact + version (rid = review id = the stem without the variant letter). An asset review is
 * an ordinary review whose `review.subject` is `image-set` or `post`; every review route above applies to it, minus
 * the video-only ones (timeline, waveform, video-status, video-info answer 404 / have nothing to report).
 *  POST   /api/reviews/:rid/comments  (asset review)   -> 400 `invalid_target` when the anchor does not fit the subject
 *                                                     (validateAssetAnchor), 400 `invalid_request` for a misplaced `request`
 *  POST   /api/reviews/:rid/choice  ChoiceRequest      -> Review   (image-set only, else 400 `invalid_choice`; `variant: null` clears;
 *                                                     a reviewer action (capability `review`, the reviewer may call it); emits `choice.set`;
 *                                                     allowed in every review state; idempotent: the same variant again writes nothing)
 *  GET    /api/reviews/:rid/post-text               -> PostTextState         (BL-137; post.edit: owner and local; the newest version of the post text)
 *  POST   /api/reviews/:rid/post-text SavePostTextRequest -> SavePostTextResponse (BL-137; post.edit; writes the next `_post_vNN.md`, never over a file;
 *                                                     409 newer_version|conflict; 400 heading_line|control_chars|empty_text|unknown_block; 413 too_large)
 *  GET    /media/:rid/asset/:variant                -> the bytes of one variant (`variant` = a letter of `review.subject.variants`,
 *                                                     else 404): only `jpg|jpeg|png|webp` by extension AND magic bytes, never svg,
 *                                                     `X-Content-Type-Options: nosniff`; `post` instead of a letter = the post text
 *                                                     of a post review as `text/plain; charset=utf-8`. Reviewer: only reviews in scope.
 *  GET    /media/:rid/next                           -> 302 to the UI for review.nextVideo once delivered (registers it); a dead stored path is re-resolved by name inside the project (BL-074), except for a reviewer (stored, existing nextVideo only; BL-087); 409 {code:"ambiguous",candidates} when several files fit
 *  GET    /media/:rid/previous                       -> 302 to the UI for the previous version (found by name, also in entregas/<piece>/anteriores/)
 *  GET    /*                                        -> web UI (dist/web); UI route: /?r=<rid>
 *
 *  GET    /api/share?rid=                          -> { links, urls, mode, expiresAt } (share mode, trusted local clients only; the key is scoped to `rid`, a registered review (404 otherwise); no `rid` = no links)
 *
 * Projects (EP-006; contract fixed by N1, routes land in N2/N6/N7/N9/N10/N11; types below). `path` = project path
 * relative to the projects root (`frameback serve --root`), never absolute; file paths are relative to the project.
 *  GET    /api/me                                  -> WhoAmI                     (owner and local; 403 to the reviewer, whose allowlist does not include it)
 *  GET    /api/projects?q=&cursor=                 -> ProjectsResponse           (N2; owner/local: projects.read)
 *  GET    /api/project?path=                       -> ProjectDetail              (N2; projects.read)
 *  POST   /api/project/open-review  OpenReviewRequest -> OpenReviewResponse      (N2; review.open; isReviewableVideo; no reviewDir)
 *  GET    /api/project/files?path=&dir=&cursor=&sort=name|date -> FilesListResponse (N6; files.read; 2000 per page)
 *  GET    /media/project/file?path=&file=[&download=1] -> bytes (Range; unsafe types always as attachment; text inline ≤ 1 MB)  (N6; files.read)
 *  POST   /api/project/uploads  CreateUploadRequest -> UploadSession             (N7; upload.raw / context.write)
 *  PUT    /api/uploads/:id  (Upload-Offset header, octet-stream ≤ 8 MiB) -> UploadProgress (409 offset_mismatch)
 *  GET    /api/uploads/:id                         -> UploadProgress
 *  DELETE /api/uploads/:id                         -> UploadProgress
 *  POST   /api/project/context  ContextNoteRequest -> ContextNoteResponse      (EP-005 R4; context.write; contexto/<YYYY-MM-DD_HHMMSS>_nota.md|_link.md, ≤ 64 KB, links never fetched)
 *  POST   /api/project/final  ApproveFinalRequest  -> ApproveFinalResponse | ApproveFinalPreview (N9; final.approve; 409 open_comments)
 *  POST   /api/project/final/reopen FinalReopenRequest -> FinalReopenResponse    (BL-127; final.approve; 409 not_final|review_missing|newer_version; final/ and the manifest are not touched)
 *  POST   /api/project/final/keep   FinalReopenRequest -> FinalReopenResponse    (BL-127; undo of reopen; same errors)
 *  GET    /api/project/package?path=[&piece=]      -> PackageResponse            (EP-004 P5; publish.package; one piece, or every piece without `piece`)
 *  GET    /media/project/package?path=&piece=      -> application/zip (store, streamed; only the piece's files in final/<piece>/; 409 no_finals)  (publish.package)
 *  GET    /api/publish                             -> PublishOverview            (EP-008, types in src/core/publish.ts; publish.social; connections without keys; no network)
 *  GET    /api/publish/accounts?connection=        -> ProviderAccounts           (asks the provider)
 *  GET    /api/project/publish?path=[&piece=]      -> ProjectPublishResponse     (from the disk; no network)
 *  PUT    /api/project/publish/settings PublishSettingsRequest -> ProjectPublishResponse (409 confirm_change)
 *  POST   /api/project/publish/validate PublishDraft -> PublishCheck            (sends nothing)
 *  POST   /api/project/publish PublishRequest      -> 202 PublicationView        (200 for a repeated requestId)
 *  POST   /api/project/publish/refresh {path}      -> ProjectPublishResponse     (asks the provider about what is in progress)
 *  POST   /api/project/publish/cancel {path, id}   -> PublicationView
 *  POST   /api/project/publish/retry {path, id, account, when?, allowDuplicates?} -> PublicationView (that network only; 409 choose_date when its date has passed)
 *  POST   /api/project/publish/close {path, id, account, confirm: true} -> PublicationView (the owner looked: what was in doubt did not go out)
 *  POST   /api/project/adopt/plan  {path}          -> AdoptPlan                  (N10; adopt.plan)
 *  POST   /api/project/adopt/apply AdoptApplyRequest -> AdoptApplyResponse       (N11; local only; 409 plan_stale|conflicts|busy|locked|unfinished)
 *  POST   /api/project/adopt/undo  AdoptUndoRequest  -> AdoptApplyResponse       (N11; local only; 409 stopped = first conflict)
 *  GET    /api/folders?path=                       -> FoldersResponse            (EP-005 R3; projects.read; only folders under the root, projects marked, never entered)
 *  POST   /api/folders   CreateFolderRequest       -> 201 CreateFolderResponse   (EP-005 R3; folder.create; 409 conflict, never overwrites)
 *  POST   /api/projects  CreateProjectRequest      -> 201 CreateProjectResponse  (EP-005 R3; project.create; 409 conflict + `suggestion`)
 *  POST   /api/project/requests CreateAgentRequest -> 201 AgentRequestView    (EP-005 R5; request.create; writes contexto/pedidos/<iso>_<kind>.md, never runs anything; 429 rate_limited)
 *  GET    /api/project/requests?path=             -> AgentRequestsResponse      (EP-005 R5; projects.read; state read from <request>.status.json)
 *  POST   /api/project/tags {path, piece, tags} -> {tags}  (BL-149; review.open; .frameback/tags.json)
 *  GET    /api/board                   -> BoardResponse (EP-010; publish.social; src/core/board.ts; from the disk only)
 *  POST   /api/project/seen {path, requests? | piece? | keep?} -> {requestsSeenAt}  (BL-136; review.open; .frameback/owner-seen.json)
 *  GET    /media/project/thumb?path=&file=        -> a small JPEG of a cover / thumbnail (BL-136; files.read; 404 without ffmpeg)
 * Errors use { error, code } with `code` from ProjectErrorCode. Who may call what: CAPABILITY_MATRIX below
 * (enforced by src/server/capabilities.ts). Normative manifest/naming/classification: src/core/project.ts, PROTOCOL §9.
 *
 * Security: bind 127.0.0.1 only; never serve paths that were not registered; ids validated by regex.
 * Share mode (`open --share`): also listens on private addresses. Peers that are not a trusted local client (loopback
 * socket + loopback Host + no proxy headers) need the key and may only call the review routes (allowlist in
 * src/server/share.ts: read the review, comment, submit, reopen); anything else is 403. For them `reviewDir` is left
 * out of ReviewSummary and absolute paths are removed from error messages.
 */
import type { ScheduledOfPiece } from "./publish.js";
import type { ProjectBrands } from "./brands.js";
import type { AspectCheck, AssetClass, AssetName, FinalPointer, MediaKind, ProjectLayout, ProjectManifest } from "./project.js";
import type { Comment, CommentRequest, Review, Script, ScriptStatus, Timeline, VideoInfo, VideoFingerprint, HumanStatus, CommentPatch, NewComment, Event, ImageArtifact, ReviewChoice } from "./schema.js";
import type { PostBlock, PostProblem } from "./post.js";
import type { AssetStatus } from "./asset-status.js";
import type { FreedInfo } from "./space.js";

export type { AssetStatus };
export type { Comment, Review, Script, ScriptStatus, Timeline, VideoInfo, HumanStatus, CommentPatch, NewComment, Event };

// ------------------------------------------------------------ late sidecars (BL-119) ----

/** GET /api/reviews/:rid/sidecars — see core/sidecars.ts and PROTOCOL §8.10. */
/** `none`: no sidecar next to the video (or the review uses an explicit file); `same`: what the review froze. */
export type SidecarState = "none" | "same" | "new" | "changed";

export interface SidecarInfo {
  state: SidecarState;
  /** file name of the sidecar (never a path) */
  file: string;
  /** mtime of the sidecar on disk, when there is one */
  mtime?: string;
}

export interface SidecarsStatus {
  timeline: SidecarInfo;
  script: SidecarInfo;
  /** at least one sidecar is new or changed: the UI offers to load it */
  available: boolean;
}

/** POST /api/reviews/:rid/sidecars/reload */
export interface ReloadSidecarsResult {
  review: Review;
  reloaded: { timeline: boolean; script: boolean };
  /** comment ids whose script/transcript anchor still fits (`kept`), was re-pointed (`moved`) or no longer fits (`detached`) */
  comments: { kept: number; moved: string[]; detached: string[] };
  warnings: string[];
}

/** One entry of the script version selector (BL-042). */
export interface ScriptVersionInfo {
  /** review id of the chain, or "original" */
  id: string;
  kind: "version" | "original";
  /** "v3" (producer script version, else position in the chain) or "Original" */
  label: string;
  reviewId: string | null;
  createdAt: string | null;
  scriptId: string;
  /** producer script version; null for the original */
  version: number | null;
  /** the version under review */
  isCurrent: boolean;
}

export interface ScriptVersionList {
  /** oldest first, the current version last, "original" after it; [] when there is no previous version and no original */
  versions: ScriptVersionInfo[];
}

/** A script version to read next to the current video: its own frozen timeline (words), null for the original. */
export interface ScriptVersionDoc {
  info: ScriptVersionInfo;
  script: Script;
  timeline: Timeline | null;
  status: ScriptStatus | null;
  warnings: string[];
}

export interface VideoStatus {
  /** the file under the review's video path no longer matches what was opened */
  changed: boolean;
  stored: VideoFingerprint | null;
  current: VideoFingerprint | null;
}

/** One agent consumer seen in `<reviewDir>/.cursors/<name>.json` (BL-077, PROTOCOL §7 "Presence"). */
export interface AgentListener {
  /** cursor name (`watch` by default, `mcp` for the MCP server) */
  name: string;
  kind: "watch" | "mcp" | "unknown";
  /** last event seq delivered to the agent */
  seq: number;
  /** last heartbeat or cursor write (file mtime) */
  lastSeenAt: string;
  /** true = heartbeat fresh; false = stopped or stale; null = old watcher without heartbeat (cannot tell) */
  alive: boolean | null;
  stoppedAt: string | null;
}

export type PresenceStatus = "listening" | "unknown" | "none";
/** Why the UI should warn: human events nobody read, or a submit read by a listener that stopped without acting. */
export type PresenceAttention = "unread_submit" | "unread_comments" | "submit_not_acted";

export interface ReviewPresence {
  status: PresenceStatus;
  listeners: AgentListener[];
  /** highest seq read by the listeners that count (alive ones; else unknown ones; else any); null = nobody ever */
  readSeq: number | null;
  lastSeq: number;
  /** the last event written by the human */
  lastHuman: { seq: number; at: string; type: Event["type"] } | null;
  /** human events after readSeq */
  unread: { count: number; includesSubmit: boolean; oldestAt: string | null };
  attention: PresenceAttention | null;
  /** server time the presence was computed at */
  at: string;
}

/** BL-123: answer of POST /api/reviews/:rid/seen. `seenAt` is the FIRST open; `first` = this call recorded it. */
export interface ReviewSeenResponse {
  seenAt: string;
  first: boolean;
}

export interface Health {
  app: "frameback";
  version: string;
  pid: number;
  /** present (true) when the server runs with `--share` */
  share?: boolean;
  /** what is active in this server (PROTOCOL §9.14.4); absent = assume none of it */
  supports?: string[];
}

export interface ReviewSummary {
  rid: string;
  reviewDir: string; // absolute (omitted for share-mode remote peers)
  videoName: string; // basename
  state: Review["state"];
  counts: { total: number; pending: number; prepared: number; applied: number; needs_info: number; reopened?: number };
}

/** Response of POST /api/reviews: the summary plus what `frameback open` should tell the user. */
export interface RegisterReviewResponse extends ReviewSummary {
  /** comments carried over from the previous version (0 when the review already existed) */
  carried?: number;
  /** timeline warnings and other notices */
  warnings?: string[];
}

/**
 * BL-174: an audio track of a live version, as the page shows it. Its waveform, in seconds of the version and with the
 * track's own gain: `GET /api/reviews/:rid/tracks/:track/waveform?buckets=N` -> Waveform | 404 (owner and local only).
 */
export interface LiveTrackView {
  id: string;
  label: string;
  /** false when a checkbox turns it off: its lane stays, dimmed */
  on: boolean;
  /** where it has sound, in seconds of the version */
  clips: { start: number; end: number }[];
  /** the waveform can be asked for (there is ffmpeg) */
  waveform: boolean;
  /** BL-176: dB the owner added to the whole track (0 = as the producer left it); absent when the server cannot change it */
  volume?: number;
}

export interface ReviewBundle {
  rid: string;
  /** BL-165: the brands of the video's project, with warnings (a persona that is no speaker of this video); null = no project manifest */
  brands?: ProjectBrands | null;
  review: Review;
  videoUrl: string; // "/media/<rid>/video"
  /** BL-169 C1: a round version, played as HLS (owner and local only; never for a reviewer) */
  live?: { fp: string; playlist: string; segment: number; warnings: string[]; /** BL-170: the checkboxes, with their value now */ options?: { id: string; label: string; value: boolean }[]; /** BL-174: the audio tracks, in the order of the manifest; absent with a single mixed `audio` */ tracks?: LiveTrackView[] };
  videoName: string;
  timeline: Timeline | null;
  /** the frozen (resolved) script of this version; null when the review has none (the UI may derive an auto-script) */
  script: Script | null;
  /** did the script match the video when it was frozen? null when there is no script */
  scriptStatus: ScriptStatus | null;
  comments: Comment[];
  /** read before the rest: the bundle holds at least every change up to this event */
  lastSeq: number;
  /** sibling versions found next to the video (same stem without _vN suffix), oldest first */
  versions: {
    name: string;
    rid: string | null;
    isCurrent: boolean;
    /** BL-137, post text only: the owner wrote this version */
    edited?: boolean;
  }[];
  /** set when review.nextVideo exists */
  next: { name: string; url: string } | null;
  /** the previous version's video, found by name (also when archived in entregas/<piece>/anteriores/); null when none or ambiguous */
  previous: { name: string; url: string } | null;
  /** has the video file changed since the review was opened? `changed: true` => comment times may not match */
  videoStatus: VideoStatus;
  /** EP-004 (BL-057): the asset under review when `review.subject` is `image-set` or `post`; null/absent for a video */
  asset?: AssetView | null;
  /**
   * BL-109: the video's aspect ratio as its name declares it and as measured, with readable warnings when they differ or
   * when the declared ratio changed since the previous version. Null/absent for an asset review.
   */
  aspect?: AspectCheck | null;
  /** EP-009: the file under review was moved to the Trash to free space; its comments and history stay */
  freed?: FreedInfo | null;
}

// ------------------------------------------------------- publishing assets (EP-004) --

/** `POST /api/reviews/:rid/choice` (BL-057): the variant chosen in an image-set review; `null` clears it. */
export interface ChoiceRequest {
  variant: string | null;
}

/** One variant of an image-set review as the UI shows it. */
export interface AssetVariantView {
  /** the variant letter (`review.subject.variants[].id`) */
  id: string;
  /** basename of the file */
  name: string;
  /** `/media/<rid>/asset/<id>` */
  url: string;
  /** the file is gone or not a supported image: the UI shows a "missing file" placeholder in its slot */
  missing: boolean;
  /** EP-009: missing because the owner freed its space */
  freed?: boolean;
  width: number | null;
  height: number | null;
}

/** `ReviewBundle.asset` (BL-057): what the asset viewer needs; null/absent for a video review. */
/** BL-137: a version of the post text the owner wrote in Frameback (`.owner-edit.json` of its review, PROTOCOL §10.12). */
export interface OwnerEdit {
  by: "owner";
  /** stem of the version it started from (`…_post_v02`) */
  from: string;
  at: string;
}

/** GET /api/reviews/:rid/post-text: the newest version of the text this review is about, ready to edit. */
export interface PostTextState {
  /** identifies the text across its versions (for drafts kept on the device); says nothing about where it is */
  key: string;
  /** what an edit starts from: always the newest version on disk, whatever version `:rid` is */
  base: { name: string; version: number; hash: string };
  edited: OwnerEdit | null;
  blocks: PostBlock[];
  /** why the newest version cannot be edited (blocks are empty), or null */
  error: string | null;
  /** state of the review of that version, or null when it was never opened */
  state: Review["state"] | null;
  /** version approved as final (null: none, or it is not known which) */
  finalVersion: number | null;
  /** where "approve as final" finds that version; null outside a project with the template */
  approve: { path: string; file: string } | null;
}

/** POST /api/reviews/:rid/post-text. `blocks`: only the ones that changed. 409 when `base` is no longer the newest. */
export interface SavePostTextRequest {
  base: { name: string; hash: string };
  blocks: { id: string; text: string }[];
}

export interface SavePostTextResponse {
  /** false: nothing was different, so no version was created (the rest describes the current one) */
  saved: boolean;
  name: string;
  version: number;
  /** the review of that version (null when it could not be opened; the file is saved) */
  rid: string | null;
  /** `seen`: the text that was saved */
  approve: { path: string; file: string; seen: string } | null;
}

export type AssetView =
  | { kind: "image-set"; artifact: ImageArtifact; variants: AssetVariantView[]; choice: ReviewChoice | null }
  | {
      kind: "post";
      name: string;
      /** `/media/<rid>/asset/post` (raw text, for Copy all / download) */
      url: string;
      /** parsed blocks (plain text: the UI never renders them as Markdown or HTML) */
      blocks: PostBlock[];
      warnings: string[];
      /** BL-137: the owner wrote this version; null = the agent did */
      edited?: OwnerEdit | null;
      /** the file could not be parsed (`PostProblem` code and reason): blocks are empty */
      error: { code: PostProblem | "missing"; reason: string } | null;
    };

export interface Waveform {
  buckets: number;
  duration: number;
  /** peaks 0..1, length = buckets */
  peaks: number[];
}

/**
 * BL-126: which stretches of this video other pieces of its project use (GET /api/reviews/:rid/reel-usage, PROTOCOL §9.14).
 * Owner and local only: it names other pieces. Empty when the video is not a long video, has no source times or no project.
 */
export interface ReelUsageView {
  uses: ReelUse[];
}

export interface ReelUse {
  /** piece id (`reel-2-demo`) and its label in the manifest, when it has one */
  piece: string;
  label?: string;
  /** the piece's current version: project-relative path, version number and rid when it is already registered */
  file: string;
  version: number | null;
  rid: string | null;
  /** state of that version's review, null without one; "Final" comes only from `isFinal` (§9.9), never from the state */
  state: Review["state"] | null;
  isFinal: boolean;
  /** where its material plays in this video (output seconds), in order */
  stretches: { start: number; end: number }[];
}

/** BL-118: the resolved multicam lanes of a review (GET /api/reviews/:rid/multicam, PROTOCOL §6.1). */
export interface MulticamView {
  /** deliverable duration (seconds) the segments refer to */
  duration: number;
  speakers: MulticamLaneView[];
  /** BL-169: false = there is no video file to take the filmstrip from (a live version) */
  film?: false;
  /** thumbnail strips: `GET /media/:rid/thumbs/:who/:step/:n` = `perSheet` tiles of `tileW`×`tileH`, file time n·perSheet·step… */
  thumbs: { available: boolean; tileW: number; tileH: number; perSheet: number; steps: number[] };
  warnings: string[];
}

export interface MulticamLaneView {
  id: string;
  label: string;
  kind: "person" | "screen";
  /** a known colour key, or null (the UI derives one from the id) */
  color: string | null;
  /** the speaker track of this person, when the timeline has it */
  track: string | null;
  owner: string | null;
  sources: {
    /** position in the speaker's `video` list (the media / thumbs address) */
    index: number;
    /** file name only (never a path) */
    name: string;
    /** false when the file is refused or missing: drawn as a gap */
    ok: boolean;
    /** false when the take cannot be placed in the deliverable (no cut times on its clock, no `segments`): the lane says so */
    placed: boolean;
    duration: number | null;
    segments: { outStart: number; outEnd: number; srcStart: number; rate?: number }[];
  }[];
  /** `GET /api/reviews/:rid/multicam/:speaker/waveform` can answer (peaks given, or a file to decode and ffmpeg) */
  waveform: boolean;
  /** the speaker's own audio file can be played (`/media/:rid/multicam/:speaker/audio`) */
  audio: boolean;
  /** how many of this lane's refs (takes, and its audio) cannot be placed: the producer gave no cut times for them */
  unplaced: number;
}

export interface RegisterReviewRequest {
  /** absolute path of the video to review */
  video: string;
  /** explicit EDL / timeline sidecar (same as `frameback open --edl/--timeline`) */
  edl?: string;
  timeline?: string;
  /** explicit script sidecar (same as `frameback open --script`); re-freezes an existing review's script */
  script?: string;
  /** `frameback open --no-script` */
  noScript?: boolean;
  /** false disables carrying comments over from the previous `_vN` version (default true) */
  carry?: boolean;
  /** accept a video that changed since it was opened (`frameback open --force`) */
  force?: boolean;
}

export interface CreateCommentRequest {
  comment: NewComment;
  /** optional "data:image/jpeg;base64,…" frame snapshot with the region already drawn */
  snapshotDataUrl?: string | null;
}

export const DEFAULT_PORT = 4747;

// ------------------------------------------------------------------ projects (EP-006) --

/** Who is calling (EP-006 §9). `owner` = owner key (N3) or paired device (EP-005); `reviewer` = `--share` link key. */
export type Principal = "local" | "owner" | "reviewer";
export const PRINCIPALS: readonly Principal[] = ["local", "owner", "reviewer"];

/**
 * Capability actions (EP-006 §9; EP-004 and EP-005 actions already included). Middleware maps each route to one action;
 * a route without an action is denied.
 */
export const CAPABILITY_ACTIONS = [
  // review (the share.ts allowlist; includes EP-004 `choice` and asset media of the review the reviewer holds)
  "review",
  // projects and files (EP-006 N2/N6)
  "projects.read",
  "files.read",
  "review.open",
  "upload.raw",
  "final.approve",
  "adopt.plan",
  "adopt.apply",
  "adopt.undo",
  // publishing package zip of a piece's finals (EP-004 P5)
  "publish.package",
  // publish a final to social networks and everything around it: connections, accounts, records (EP-008)
  "publish.social",
  // remote (EP-005)
  "project.create",
  "folder.create",
  "context.write",
  "request.create",
  "devices.manage",
  /** BL-137: edit the post text by hand: creates its next version, never changes an existing one */
  "post.edit",
  /** EP-009: free space (versions of a finished piece) and archive a project on another disk; only to the Trash */
  "space.manage",
  /** BL-119: see and load sidecars that appeared or changed after the review was created (re-freezes them) */
  "review.sidecars",
  // local-only server functions
  "review.register",
  "review.video-info",
  "share.links",
  "health",
  // never, for anyone, over HTTP
  "files.delete",
  "files.move",
  "files.rename",
  "process.exec",
] as const;
export type CapabilityAction = (typeof CAPABILITY_ACTIONS)[number];

/** The normative matrix (EP-006 §9). Default deny: anything not listed as true is denied. */
export const CAPABILITY_MATRIX: Readonly<Record<CapabilityAction, Readonly<Record<Principal, boolean>>>> = Object.freeze({
  review: { local: true, owner: true, reviewer: true },
  "projects.read": { local: true, owner: true, reviewer: false },
  "files.read": { local: true, owner: true, reviewer: false },
  "review.open": { local: true, owner: true, reviewer: false },
  "upload.raw": { local: true, owner: true, reviewer: false },
  "final.approve": { local: true, owner: true, reviewer: false },
  "adopt.plan": { local: true, owner: true, reviewer: false },
  "adopt.apply": { local: true, owner: false, reviewer: false },
  "adopt.undo": { local: true, owner: false, reviewer: false },
  "publish.package": { local: true, owner: true, reviewer: false },
  "publish.social": { local: true, owner: true, reviewer: false },
  "project.create": { local: true, owner: true, reviewer: false },
  "folder.create": { local: true, owner: true, reviewer: false },
  "context.write": { local: true, owner: true, reviewer: false },
  "request.create": { local: true, owner: true, reviewer: false },
  "devices.manage": { local: true, owner: false, reviewer: false },
  "post.edit": { local: true, owner: true, reviewer: false },
  "space.manage": { local: true, owner: true, reviewer: false },
  "review.sidecars": { local: true, owner: true, reviewer: false },
  "review.register": { local: true, owner: false, reviewer: false },
  "review.video-info": { local: true, owner: false, reviewer: false },
  "share.links": { local: true, owner: false, reviewer: false },
  health: { local: true, owner: false, reviewer: false },
  "files.delete": { local: false, owner: false, reviewer: false },
  "files.move": { local: false, owner: false, reviewer: false },
  "files.rename": { local: false, owner: false, reviewer: false },
  "process.exec": { local: false, owner: false, reviewer: false },
});
for (const row of Object.values(CAPABILITY_MATRIX)) Object.freeze(row);

/** GET /api/me — lets the UI decide between the project frame (owner/local) and the bare review view (reviewer). */
export interface WhoAmI {
  principal: Principal;
  capabilities: CapabilityAction[];
  /** a projects root is configured */
  root: boolean;
}

export type ProjectErrorCode =
  | "no_root"
  | "not_found"
  | "invalid_path"
  | "outside_root"
  | "forbidden"
  | "invalid_manifest"
  | "template_required"
  | "not_versioned"
  | "open_comments"
  | "file_changed"
  | "choice_changed"
  | "not_final"
  | "review_missing"
  | "newer_version"
  | "conflict"
  | "plan_stale"
  | "offset_mismatch"
  | "upload_busy"
  | "too_many_uploads"
  | "too_large"
  | "bad_name"
  | "no_space"
  | "rate_limited"
  | "invalid_request";

export type ManifestStatus = "ok" | "invalid" | "none";

/** One project in Inicio. */
export interface ProjectSummary {
  /** relative to the root, `/`-separated */
  path: string;
  name: string;
  template: "v1" | "none";
  manifest: ManifestStatus;
  /** readable reason when manifest = invalid */
  manifestError?: string;
  /** ISO; max mtime of manifest, deliveries, final and the project's review events */
  activityAt: string | null;
  /** current version under review of the main piece (e.g. 7 for `_v07`), when any */
  currentVersion?: number | null;
  /** open comments across the project's current reviews */
  openComments?: number;
  hasFinal?: boolean;
  /** BL-127: how many pieces have their final video reopened for changes */
  reopenedFinals?: number;
  /** existing snapshot to use as thumbnail (URL), if any; never generated by the server */
  thumbUrl?: string | null;
  /**
   * BL-112: the agent requests of the project (PROTOCOL §11) at a glance, for the Home card. Read-only; the project
   * routes are owner / local only. Absent when the project has no requests folder.
   */
  requests?: AgentRequestsSummary;
  /** EP-009: where and when the last checked copy was made */
  archived?: { at: string; disk: string };
}

/** BL-112: counts of the project's requests and when the newest `done` sidecar was written (its mtime, ISO). */
export interface AgentRequestsSummary {
  /** pending + taken */
  open: number;
  done: number;
  /** mtime of the newest `done` status file; null when none is done */
  lastDoneAt: string | null;
  /** BL-136: the owner saw what finished up to then, on any device (`.frameback/owner-seen.json`); null = never recorded */
  seenAt?: string | null;
}

export interface ProjectsRoot {
  /** false: no `--root`/FRAMEBACK_ROOT; projects is empty and the UI shows the hint */
  configured: boolean;
  /** set when the root is not accessible; shown as "(root)" — never an absolute path */
  error?: string | null;
}

export interface ProjectsResponse {
  root: ProjectsRoot;
  projects: ProjectSummary[];
  /** the discovery budget ran out; the list is partial */
  truncated: boolean;
  /** projects matching the query in total (the page holds ≤ 200) */
  total: number;
  cursor: string | null;
  /** registered reviews outside every project ("Other reviews"); never with `reviewDir` (absolute) */
  otherReviews: Omit<ReviewSummary, "reviewDir">[];
}

export interface FileEntry {
  name: string;
  /** relative to the project */
  path: string;
  type: "file" | "dir";
  size: number | null;
  /** ISO */
  mtime: string | null;
  class: AssetClass;
  media: MediaKind;
  /** parsed name (version, variant, piece…) when it follows the convention */
  asset?: AssetName;
  /** why it is unclassified */
  reason?: string;
  /** review id when the file has a registered or existing review */
  rid?: string | null;
  /** BL-086: open-review accepts this file ("Open in review" in Files) */
  reviewable?: boolean;
}

export interface ArtifactState {
  artifact: AssetName["artifact"];
  /** current (in deliveries) files of this artifact: one, or one per variant */
  current: FileEntry[];
  previous: FileEntry[];
  final: FinalPointer | null;
  /** BL-127: video only, when the manifest has a final pointer */
  finalState?: FinalState | null;
}

/**
 * BL-127: the final of a piece's video and whether the owner reopened it, derived in ONE place (server/final-state.ts)
 * from the manifest pointer and the mark next to its review. The Review list, Publish and the top bar all read this.
 */
export interface FinalState {
  /** the copy that is the valid final (`final/<piece>/…`), also while reopened */
  file: string;
  /** the version it was copied from, where it is now (the producer may have archived it in `anteriores/`) */
  source: string;
  version: number | null;
  approvedAt: string;
  /** reopened for changes: since when; `newer` = file name of a version delivered after that ("Keep as final" is then closed) */
  reopened: { at: string; newer: string | null } | null;
}

/** Body of POST /api/project/final/reopen and /keep: `file` = the version on screen, relative to the project. */
export interface FinalReopenRequest {
  path: string;
  file: string;
}

export interface FinalReopenResponse {
  piece: string;
  final: FinalState;
  /** false: it already was in that state (pressed twice, another device); nothing was written */
  changed: boolean;
  /** BL-138, only when reopening: what the piece has scheduled on social networks, to offer cancelling it */
  scheduled?: ScheduledOfPiece;
}

export interface PieceSummary {
  /** `reel`, `reel-2-backstage` */
  id: string;
  format: AssetName["format"];
  label?: string;
  platforms?: string[];
  /** declared in the manifest (true) or deduced from file names (false) */
  declared: boolean;
  artifacts: ArtifactState[];
  /**
   * BL-136: where the piece's cover (first: the one that fits its video; then any other that exists or was asked for) and
   * its post text (last) stand: decision and work in progress, apart. See src/core/asset-status.ts.
   */
  assets?: AssetStatus[];
}

/** A review that lives next to a project video (`<dir>/review/<stem>/`). */
export interface ProjectReviewInfo {
  /** the video, relative to the project */
  file: string;
  /** set when the review is registered in this server (openable with `rid`) */
  rid: string | null;
  state: Review["state"];
  /** live comments, and those still open (human status open|reopened) */
  counts: { total: number; open: number };
  /** BL-107: this version IS the piece's current final (only the manifest pointer's `from` decides) */
  isFinal?: boolean;
  /** BL-107: history: it was approved as final at some point (review.json); may no longer be the final */
  approvedFinal?: boolean;
}

export interface ProjectDetail {
  project: ProjectSummary;
  layout: ProjectLayout;
  /** null for legacy projects and invalid manifests */
  manifest: ProjectManifest | null;
  pieces: PieceSummary[];
  /** showcase files whose names do not follow the convention */
  unclassified: FileEntry[];
  /** reviews found next to the project's videos (every `review/` the project has, legacy names included) */
  reviews: ProjectReviewInfo[];
  /**
   * BL-086: what the Review section lists, most recent first — every existing review (with its state and counts)
   * plus the videos that can be opened for review and have none yet (`isReviewableVideo`).
   */
  reviewables: ReviewableVideo[];
  /** BL-165: the brands of `proyecto.json` (`marcas`) with warnings; empty without a valid manifest */
  brands: ProjectBrands;
  /** BL-164: per piece, the latest request for the full-quality render of an approved draft, and how it ended */
  finalRequests?: Record<string, FinalRequestView>;
}

/**
 * BL-122: who attends a review and whether its Process review waits for an agent, from presence (§7) and the events.
 * `notTakenSince`: the review is `submitted` and no agent event followed the last `review.submitted` (ISO of that submit).
 */
export interface ReviewAttendance {
  presence: PresenceStatus;
  /** cursor names of the consumers that listen right now (alive heartbeat); `--cursor <name>` names them */
  listeners: string[];
  notTakenSince: string | null;
}

/** One row of the Review section (BL-086). */
export interface ReviewableVideo {
  /** the video, relative to the project */
  file: string;
  name: string;
  /** folder relative to the project ("" = the project root) */
  dir: string;
  size: number | null;
  /** ISO; null when the video is missing */
  mtime: string | null;
  /** NN of `_vNN` (convention) or `_vN` (free legacy name); null when the name has none */
  version: number | null;
  /** piece id when the name follows the convention, else the piece folder it sits in (BL-090) */
  piece: string | null;
  /** registered review id (open with `?r=`), null when it has to be opened first */
  rid: string | null;
  /** the existing review, null for a video without one */
  review: {
    state: Review["state"];
    round: number;
    /**
     * `total` / `open` as always; BL-123 adds (optional, additive) what the comments ask of the owner, from the existing
     * comment states only (`tallyComments`, src/core/review-tally.ts): `resolved`, `toVerify`, `toAnswer`, `toProcess`;
     * BL-139: `needsSince`, since when the last two wait.
     */
    counts: { total: number; open: number; resolved?: number; toVerify?: number; toAnswer?: number; toProcess?: number; needsSince?: string | null };
    approvedFinal?: boolean;
    isFinal?: boolean;
    /** BL-123: when the OWNER first opened this review (`<reviewDir>/.owner.json`); null = never recorded. Owner / local only */
    seenAt?: string | null;
    /** BL-123: time of the review's first human event (comment, status, submit…); a review that has one was opened before */
    firstHumanAt?: string | null;
    /** BL-122: who attends this review and whether its Process review is waiting for an agent (live reviews only) */
    agent?: ReviewAttendance;
  } | null;
  /**
   * BL-123: this version IS its piece's current final (the manifest pointer's `from`, BL-107), also for a row without a
   * review. The list shows it as "Final ✓", never by its review state (approving does not change the state, §9.9).
   */
  isFinal?: boolean;
  /** BL-127: it is the final AND the owner reopened it for changes (`FinalState.reopened`); shown as "Reopened" */
  finalReopened?: boolean;
  /** the review exists but its video is gone */
  missing: boolean;
  /** EP-009: it is gone because the owner freed space; the review still opens */
  freed?: FreedInfo;
  /** it can be opened from the UI (rid set, or open-review accepts the file) */
  openable: boolean;
  /** ISO; max of the video's mtime and the review's last event */
  activityAt: string | null;
  /**
   * EP-004 (BL-058): a publishing asset review (one row per artifact + version; `file` = its primary file: the first
   * variant, or the post text). Absent for a video.
   */
  subject?: "image-set" | "post";
}

/** Fixed accesses of the Files section (EP-006 §7): Final · In review · Raw · Context, and the folded workshop. */
export type FilesShortcutKey = "final" | "deliveries" | "raw" | "context" | "workshop";

export interface FilesShortcut {
  key: FilesShortcutKey;
  /** directory relative to the project (from the layout; `RAW` for a legacy project that only has that) */
  dir: string;
  /** the folder exists (a missing one is still shown, disabled) */
  exists: boolean;
  /** `final` and `deliveries` (BL-090): the piece sub-folders that exist (`entregas/<piece>/`, `final/<piece>/`), sorted */
  pieces?: { id: string; dir: string }[];
}

/** Sort of `GET /api/project/files` (server side, so the cursor pages a stable order). Folders always come first. */
export type FilesSort = "name" | "date";

export interface FilesListResponse {
  /** project path */
  path: string;
  /** directory relative to the project ("" = project root) */
  dir: string;
  entries: FileEntry[];
  /** next page (directories with > 2000 entries) */
  cursor: string | null;
  /** N6: the order of `entries` and of the pages */
  sort?: FilesSort;
  /** N6: listable entries in the whole directory (all pages) */
  total?: number;
  /** N6: the fixed accesses, resolved against the project's layout */
  shortcuts?: FilesShortcut[];
}

export interface OpenReviewRequest {
  path: string;
  /** video relative to the project */
  file: string;
}

/** The registered review, without the absolute `reviewDir`. */
export type OpenReviewResponse = Omit<RegisterReviewResponse, "reviewDir">;

/** Upload destination folder (layout key). `context` (EP-005 R4): voice notes, PDFs… — capability `context.write` too. */
export type UploadDest = "raw" | "context";

/**
 * EP-005 R4 (BL-068): a note or a list of links for the agent, written as plain-text Markdown into `contexto/`
 * (`<YYYY-MM-DD_HHMMSS>_nota.md` / `_link.md`; never overwrites: `-2`, `-3`…). The whole file ≤ 64 KB. Links: 1–50
 * absolute http(s) URLs, validated and **never fetched** by the server. PROTOCOL §9.13.
 */
export type ContextNoteRequest =
  | { path: string; kind: "note"; text: string }
  | { path: string; kind: "link"; urls: string[]; text?: string };

export interface ContextNoteResponse {
  /** project path */
  path: string;
  /** the file written, relative to the project (`contexto/2026-11-22_143005_nota.md`) */
  file: string;
  /** its name */
  name: string;
  bytes: number;
}

export interface CreateUploadRequest {
  path: string;
  dest: UploadDest;
  /** original file name (sanitised, kept; originals do not follow the convention) */
  name: string;
  size: number;
  lastModified: number;
}

export interface UploadSession {
  uploadId: string;
  /** bytes already stored (resume from here) */
  offset: number;
  /** name the file will get (suffix -2, -3… when taken; never overwrites) */
  finalName: string;
}

export interface UploadProgress {
  offset: number;
  done: boolean;
  /** when done: the name the file got in raw/ (may differ from UploadSession.finalName if that name was taken meanwhile) */
  finalName?: string;
}

// ------------------------------------------------------- publishing package (EP-004 P5, BL-061) ----

/** The elements of a piece's publishing package, in strip order. `subtitles` = the `.srt` that travels with the video. */
export const PACKAGE_ELEMENTS = ["video", "subtitles", "thumb-16x9", "cover-9x16", "cover-4x5", "post"] as const;
export type PackageElementKey = (typeof PACKAGE_ELEMENTS)[number];
/**
 * - `final`: a `_final` file sits in `final/<piece>/` (✓)
 * - `chosen`: the current version's review has a chosen variant (★), not approved yet (◐)
 * - `in-review`: a current version exists in the deliveries (◐ vNN), with or without review
 * - `missing`: nothing produced yet (—)
 */
export type PackageStatus = "final" | "chosen" | "in-review" | "missing";

export interface PackageFile {
  /** relative to the project */
  path: string;
  name: string;
  size: number;
  /** ISO */
  mtime: string | null;
  media: MediaKind;
  /** BL-134, finals only: the fingerprint the approval wrote (absent before BL-132). Identifies the content; does not prove what is on disk now */
  sha256?: string;
}

export interface PackageElement {
  key: PackageElementKey;
  status: PackageStatus;
  /** the file to download: the final; else the chosen variant; else the current file (first variant). null = missing */
  file: PackageFile | null;
  /** NN of the current version in the deliveries (null when there is none) */
  version: number | null;
  /** current variants of that version (letters), for image artifacts */
  variants?: string[];
  /** the chosen variant of the current version's review */
  chosen?: string | null;
  /** BL-105: cover / thumb: the full stem of the chosen variant (`…_cover-9x16_b_v03`), the one the video should carry */
  chosenStem?: string | null;
  /**
   * BL-105: video only. The cover this piece's current video carries (`carries`: stem declared in its timeline sidecar,
   * `coverFrames` frames at the start), the cover the human wants on it (`wanted`: the chosen one of the current round)
   * and the pending change (an open cover comment on the video's review: `{basedOn}`, null basedOn = "no cover").
   */
  cover?: {
    /** the cover that fits this video's displayed aspect ratio (9:16 / 16:9 / 4:5); null = no cover suggested for its ratio */
    artifact: "cover-9x16" | "thumb-16x9" | "cover-4x5" | null;
    size: { width: number; height: number } | null;
    carries: string | null;
    coverFrames: number;
    wanted: string | null;
    pending: { basedOn: string | null; commentId: string } | null;
    /** a change made while the review was sent / processing: it goes into the next round (`.frameback/cover-pending.json`) */
    queued: { basedOn: string | null } | null;
    /** why a queued change is not applied: the queue file could not be read, or the change was dropped (ratio changed, file gone) */
    queuedProblem: string | null;
  };
  /** versioned file "Approve as final" (POST /api/project/final) would take: the chosen variant, a lone variant, the current post/video */
  approve?: string | null;
  /** BL-139, covers with a final: another one chosen after it. The final stays until that one is approved; `file` = what to approve (null: archived) */
  chosenAfter?: { variant: string; version: number; file: string | null } | null;
  /** the viewer of this element: the current version's file (open-review accepts it) and its registered review, if any */
  review?: { file: string; rid: string | null; state: Review["state"] | null } | null;
  /** BL-127: video only, with a final: whether the owner reopened it (its `status` stays `final`: the file is still valid) */
  finalState?: FinalState | null;
  /** BL-134: `file` is the approved final: the version it was copied from, and when */
  approved?: { from: string; at: string };
  /** post only: the blocks of `file` (when `piece` was asked for), or why they cannot be read */
  blocks?: PostBlock[];
  postError?: string;
  /** BL-137, post only: the owner wrote the current version (`version`) */
  edited?: OwnerEdit | null;
  /** BL-137, post only, with a final: a current version newer than the final, which does not replace it until approved */
  newer?: { file: string; version: number } | null;
}

/** One file of the zip: where it comes from (always `final/<piece>/…`) and its (sanitized) name inside the zip. */
export interface PackageZipEntry {
  path: string;
  entry: string;
  size: number;
}

export interface PiecePackage {
  piece: string;
  label?: string;
  platforms?: string[];
  elements: PackageElement[];
  /** the same file in two layouts (the newest layout is used), notes for the owner; absent = none */
  warnings?: string[];
  zip: {
    /** download name: `<topic>_<situation>_<piece>_package.zip` */
    name: string;
    entries: PackageZipEntry[];
    /** why "Download package" is disabled (no finals yet); null when it can be downloaded */
    disabled: string | null;
  };
}

export interface PackageResponse {
  path: string;
  /** template: approving finals needs `v1` */
  template: "v1" | "none";
  layout: ProjectLayout;
  pieces: PiecePackage[];
}

export interface ApproveFinalRequest {
  path: string;
  /** versioned file (current or previous) relative to the project */
  file: string;
  /** approve even with open comments ("Approve anyway") */
  acknowledgeOpen?: boolean;
  /** check only: answer ApproveFinalPreview, write nothing (the confirmation dialog shows it) */
  dryRun?: boolean;
  /** `ApproveFinalPreview.seen` of what was on screen: 409 `file_changed` when the file is not that any more */
  seen?: string;
  /** `ApproveFinalPreview.choice`: 409 `choice_changed` when another cover was chosen meanwhile */
  choice?: string | null;
}

/** `dryRun: true`: what an approval would do. Nothing is written. */
export interface ApproveFinalPreview {
  dryRun: true;
  piece: string;
  artifact: AssetName["artifact"];
  /** the versioned file, relative to the project */
  from: string;
  /** the final copy it would become (`final/<…>_final.<ext>`; the variant letter is dropped) */
  to: string;
  /** subtitles copied alongside (`final/<…>_final.srt`), when the source has a `.srt` */
  srt: string | null;
  /** the current final copy that would move to `final/.previous/<iso>/`, if any */
  replaces: string | null;
  /** BL-127: this version already is the final: approving writes nothing in `final/`, it only ends a reopening */
  alreadyFinal?: boolean;
  /** this version was approved and its file changed since: the final still is the earlier file, until this one is approved */
  changedSinceFinal?: boolean;
  /** open comments of the source's review (approving needs `acknowledgeOpen` when > 0) */
  openComments: number;
  /** what the file holds now: `sha256:…`, or `stat:…` (inode, size and dates) for a large one. `GET /media/project/file?…&seen=` serves only that */
  seen: string;
  /** covers: the variant of `from`, and the one chosen in its review */
  variant: string | null;
  choice: string | null;
  /** BL-164: `from` is a draft: approving asks for its full-quality render, nothing is copied now */
  draft?: boolean;
  /** BL-164: a warning only: `from` has fewer pixels than an earlier version or the current final (an undeclared draft?) */
  smallerThan?: { file: string; width: number; height: number; thisWidth: number; thisHeight: number } | null;
  /** BL-164: `from` is the piece's checked full-quality render: approving needs its review opened on this very file */
  renderReady?: { piece: string; version: number | null; draft: string; opened: boolean } | null;
  /** BL-164: a warning only: its sidecar's `quality` is neither draft nor full (treated as full) */
  qualityWarning?: string | null;
}

/** BL-164: one piece's request for the full-quality render of a draft (PROTOCOL §9.9.2) */
export interface FinalRequestView {
  state: "requested" | "ready" | "delivered" | "cancelled";
  /** the draft */
  file: string;
  at: string;
  readyFile?: string;
  deliveredFile?: string;
  cancelledBy?: string;
}

/** BL-164: a draft was approved: nothing is in final/ yet; the agent renders the same montage in full quality (PROTOCOL §9.9.2) */
export interface ApproveDraftResponse {
  requested: true;
  piece: string;
  artifact: AssetName["artifact"];
  from: string;
  /** SHA-256 of the approved montage (`montageOf`) */
  montage: string;
  at: string;
}

export interface ApproveFinalResponse {
  piece: string;
  artifact: AssetName["artifact"];
  final: FinalPointer;
  /** where the replaced final copy went (`final/.previous/<iso>/…`), if any */
  replaced: string | null;
}

/** 409 `open_comments` body of POST /api/project/final. */
export interface ApproveFinalOpenComments {
  error: string;
  code: "open_comments";
  open: number;
}

export type AdoptOpKind = "mkdir" | "move" | "write-manifest" | "rewrite-review";

export interface AdoptOp {
  op: AdoptOpKind;
  /** relative to the project */
  from?: string;
  to: string;
  /** why this op (e.g. "latest version of reel → entregas/reel/") */
  why: string;
}

export interface AdoptPlan {
  path: string;
  /** sha256 of the plan + source mtimes; apply with it (409 plan_stale when the disk changed) */
  planHash: string;
  ops: AdoptOp[];
  /** left as is, with reason */
  untouched: { path: string; reason: string }[];
  /** blocking conflicts (collisions, symlinks, cross-volume) */
  conflicts: { path: string; reason: string }[];
}

export interface AdoptApplyRequest {
  path: string;
  planHash: string;
  /** with conflicts in the plan, apply only the clean bases (BL-053) */
  onlyClean?: boolean;
  /** the plan was made with includeFinalNamed */
  includeFinalNamed?: boolean;
}

/** Result of apply and undo (N11). Errors: `{ error, code, details, log }`, codes from AdoptErrorCode (core/adopt-apply.ts). */
export interface AdoptApplyResponse {
  applied: number;
  /** relative path of the adopt log (`.frameback/adopt/<iso>.json`) for undo */
  log: string;
  id: string;
  ops: number;
  state: "applying" | "stopped" | "complete" | "undoing" | "undo-stopped" | "undone";
  notes: string[];
}

/** POST /api/project/adopt/undo (local only) */
export interface AdoptUndoRequest {
  path: string;
  /** the log id or its project-relative path */
  log: string;
}

// ------------------------------------------------------- create a project (EP-005 R3) --

/**
 * Deepest folder a project may be created in, counted in segments below the root (the project then sits at depth ≤ 5,
 * which is as deep as discovery looks: DISCOVER_LIMITS.maxDepth).
 */
export const MAX_PARENT_DEPTH = 4;

/** One sub-folder in the folder picker. */
export interface FolderEntry {
  name: string;
  /** relative to the root */
  path: string;
  /** it is a project: shown, never entered, never a parent */
  project: boolean;
}

/** GET /api/folders?path= */
export interface FoldersResponse {
  /** the folder listed, relative to the root ("" = the root) */
  path: string;
  folders: FolderEntry[];
  /** more than the listed sub-folders exist (the page holds ≤ 500) */
  truncated: boolean;
  /** a project can be created here / a sub-folder can be created here (depth limits) */
  canCreateProject: boolean;
  canCreateFolder: boolean;
}

export interface CreateFolderRequest {
  /** relative to the root ("" = the root) */
  parent: string;
  /** one folder name: no separators, no leading dot */
  name: string;
}

export interface CreateFolderResponse {
  /** the new folder, relative to the root */
  path: string;
}

export interface CreateProjectRequest {
  /** folder relative to the root ("" = the root) */
  parent: string;
  /** recording date YYYY-MM-DD */
  date: string;
  /** broad topic and situation: lowercase ASCII words joined by '-' (the UI transliterates) */
  topic: string;
  situation: string;
  /** pieces to declare in proyecto.json (`reel`, `yt`, `feed`, `reel-2-backstage`); folders are left to the producer */
  pieces?: string[];
}

export interface CreateProjectResponse {
  /** the new project, relative to the root */
  path: string;
  /** folder name `YYYY-MM-DD_<topic>_<situation>` */
  name: string;
  /** folders created inside it, relative to the project */
  raw: string;
  context: string;
}

/** 409 body of POST /api/projects (and /api/folders): the name is taken; `suggestion` is the first free `-N` name. */
export interface CreateConflict {
  error: string;
  code: "conflict";
  suggestion: string | null;
  /** POST /api/projects: the situation part of `suggestion` (`entrevista-calle-2`), to put back in the form */
  situation?: string;
}

// ------------------------------------------------------------ agent requests (EP-005 R5, PROTOCOL §11) --

/** What the human asks the agent for (EP-005 SPEC §6). */
export const AGENT_REQUEST_KINDS = ["start", "first-version", "variants", "other", "generate", "redo"] as const;
/** BL-101: the kinds that carry a structured `asset` (what to produce); `generate` and `redo` require it. */
export const ASSET_REQUEST_KINDS = ["variants", "generate", "redo"] as const;
export type AgentRequestKind = (typeof AGENT_REQUEST_KINDS)[number];

/** POST /api/project/requests. Frameback only writes the file: it never starts or runs anything (option A). */
export interface CreateAgentRequest {
  /** project, relative to the root */
  path: string;
  kind: AgentRequestKind;
  /** the request in the user's words: plain text, 1..16 KB (UTF-8) */
  text: string;
  /** files or folders of the project the agent should read first (relative to the project; `raw/…`, `contexto/…`) */
  refs?: string[];
  /** pieces it is about (`reel`, `yt`, `reel-2-backstage`): what to make */
  pieces?: string[];
  /**
   * BL-114: made by the client per send (8–64 of [A-Za-z0-9_-]); the same key again within 10 minutes, from the same
   * device, for the same project, answers the request already made (200) instead of writing a second one.
   */
  idempotencyKey?: string;
  /**
   * BL-101 (PROTOCOL §11.1): the structured ask for `kind` `generate` | `redo` (required) or `variants` (optional): the
   * same object as `Comment.request` (§10.5), its `kind` equal to the request's and `artifact` always given. Other
   * kinds must not carry it. Frameback only records it; the agent produces the asset.
   */
  asset?: CommentRequest;
}

/** What the agent wrote back in `<request>.status.json` (absent = `pending`; unreadable or invalid = `invalid`). */
export type AgentRequestState = "pending" | "picked" | "done" | "declined" | "invalid";

export interface AgentRequestView {
  /** file name without `.md` (`2026-11-22T143005_first-version`) */
  id: string;
  /** the request file, relative to the project (`contexto/pedidos/<id>.md`) */
  file: string;
  kind: AgentRequestKind;
  /** ISO time from the file's header (null when unreadable) */
  created: string | null;
  refs: string[];
  pieces: string[];
  /** BL-101: the structured ask of a generate / redo / variants request (null = none or unreadable) */
  asset?: CommentRequest | null;
  /** the user's text (at most 2 000 characters here; `textTruncated` when longer) */
  text: string;
  textTruncated: boolean;
  state: AgentRequestState;
  /** from the status file: when the agent last changed it, its note and who it was */
  stateAt: string | null;
  note: string | null;
  agent: string | null;
  /** BL-112: when the status file last changed (its mtime, ISO; null without one). Compared with a per-device marker */
  stateChangedAt?: string | null;
}

/** GET /api/project/requests?path= — newest first, at most 100. */
export interface AgentRequestsResponse {
  path: string;
  /** the requests folder relative to the project (`contexto/pedidos`) */
  dir: string;
  requests: AgentRequestView[];
  truncated: boolean;
  /**
   * BL-114: an agent session is listening to a review of this project right now (a live `watch` / MCP heartbeat,
   * PROTOCOL §7). Absent from older servers. A pending request then reaches it; otherwise the next session takes it.
   */
  listening?: boolean;
  /** BL-136: the owner saw what finished up to then, on any device; null = never recorded. Absent from older servers */
  seenAt?: string | null;
}
