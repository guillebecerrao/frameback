/**
 * Frameback review protocol — normative schema (schemaVersion 1).
 * Must stay in sync with docs/PROTOCOL.md. Shared by server, CLI, MCP and (types only) the web UI.
 */
import { z } from "zod";
import { Multicam, MutedRange, MUTED_LIMIT } from "./multicam-schema.js";

export const SCHEMA_VERSION = 1 as const;

// ---------------------------------------------------------------- enums ----

export const CATEGORIES = [
  "cut", "transition", "framing", "color", "motion", "audio",
  "caption", "broll", "element", "pacing", "other",
] as const;
export const ACTIONS = ["remove", "change", "add", "move", "keep", "question"] as const;
export const PRIORITIES = ["must", "should", "nit"] as const;
export const HUMAN_STATUSES = ["open", "resolved_by_human", "deleted", "verified", "reopened"] as const;
export const AGENT_STATUSES = [
  "pending", "acknowledged", "in_progress", "prepared", "applied", "needs_info", "declined",
] as const;
export const REVIEW_STATES = ["reviewing", "submitted", "processing", "delivered", "closed"] as const;
export const ACTORS = ["human", "agent", "system"] as const;
export const EVENT_TYPES = [
  "review.opened",
  "comment.created",
  "comment.carried",
  "comment.updated",
  "comment.deleted",
  "comment.human_status",
  "comment.agent_status",
  "comment.proposal_accepted",
  "thread.message",
  "review.submitted",
  "review.state",
  "review.video_adopted",
  "review.link_repaired",
  /** BL-107: the owner approved this version as the piece's final (PROTOCOL §9.9) */
  "review.final_approved",
  /** BL-127: the owner reopened the version that is the final, to improve it; final/ is untouched (PROTOCOL §9.9.1) */
  "review.final_reopened",
  /** BL-127: the reopening ended without a new version: that final stays (PROTOCOL §9.9.1) */
  "review.final_kept",
  /** EP-004 (BL-057): the reviewer chose (or cleared) the variant of an image-set review (PROTOCOL §10.5) */
  "choice.set",
  /** BL-119: the owner loaded sidecars that appeared or changed after the review was created (PROTOCOL §8.10) */
  "review.sidecars_reloaded",
  /** BL-164: the owner approved a draft: the agent renders the same montage in full quality (PROTOCOL §9.9.2) */
  "review.final_requested",
  /** BL-170: the owner toggled a checkbox of a live version (PROTOCOL §9.14.3) */
  "review.options_changed",
  /** BL-176: the owner set the volume of an audio track of a live version (PROTOCOL §9.14.5) */
  "review.volumes_changed",
  /** BL-164: the full-quality render of that draft was checked and copied to final/ */
  "review.final_delivered",
  /** BL-164: another version of the piece was approved (or another draft): this request ends without a render */
  "review.final_request_cancelled",
  /** BL-164: this version was seen as a draft: it stays one for good */
  "review.draft_marked",
] as const;

export const Category = z.enum(CATEGORIES);
export const Action = z.enum(ACTIONS);
export const Priority = z.enum(PRIORITIES);
export const HumanStatus = z.enum(HUMAN_STATUSES);
export const AgentStatus = z.enum(AGENT_STATUSES);
export const ReviewState = z.enum(REVIEW_STATES);
export const Actor = z.enum(ACTORS);
export const EventType = z.enum(EVENT_TYPES);

const Iso = z.string(); // ISO-8601 timestamp
const Sha1 = z.string().regex(/^[0-9a-f]{40}$/);
const Seconds = z.number().finite().nonnegative();
const Unit = z.number().min(0).max(1);

// --------------------------------------------------------------- anchor ----

export const TimeSpan = z.object({
  start: Seconds,
  /** omitted or null => a single point in time */
  end: Seconds.nullable().optional(),
});

export const Region = z.discriminatedUnion("shape", [
  z.object({ shape: z.literal("rect"), x: Unit, y: Unit, w: Unit, h: Unit }),
  z.object({ shape: z.literal("point"), x: Unit, y: Unit }),
]);

export const EntityRef = z.object({
  track: z.string(),
  id: z.string(),
  type: z.string(),
  label: z.string().optional(),
});

// ------------------------------------------------------- script basics ----
// (the Script document itself is defined further below; anchors only need ids, limits and plain text)

/** Stable id of a script object (section, guideline, decision, animation, direction) and of the script itself. */
export const SCRIPT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Size and length limits of the script sidecar (security: bounded memory, bounded UI). */
export const SCRIPT_LIMITS = {
  /** whole sidecar file, in bytes */
  maxBytes: 2 * 1024 * 1024,
  /** titles, labels, beat names, producer fields */
  shortText: 300,
  /** purpose, summary, guideline/decision/direction text, animation text */
  mediumText: 5000,
  /** section text (the written script of one section) */
  longText: 50000,
  /** Anchor.target.quote */
  quote: 500,
  /** Anchor.target.label */
  label: 200,
  /** ScriptProposal.before / after */
  proposalText: 5000,
  sections: 1000,
  /** guidelines, decisions, animations and directions, each */
  items: 5000,
  rangesPerSection: 500,
  beatsPerSection: 50,
} as const;

/** C0/C1 control characters except TAB, LF and CR. Script strings are plain text: never HTML or Markdown. */
export const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
/** A plain-text string: bounded length, no control characters (line breaks and tabs allowed). */
export const plainText = (max: number) =>
  z.string().max(max).refine((s) => !CONTROL_CHARS.test(s), { message: "control characters are not allowed (plain text only)" });
export const ScriptObjectId = z.string().regex(SCRIPT_ID_PATTERN, "id must match ^[a-z0-9][a-z0-9._-]{0,63}$");

/** Target kinds inside the frozen script of a video review (EP-002). Proposals (§8.7) only ever use these. */
export const SCRIPT_TARGET_KINDS = ["section", "text", "transcript", "animation", "decision", "guideline", "direction"] as const;
/**
 * EP-004 (BL-057, PROTOCOL §10.3): target kinds inside a publishing asset review. `image` = one variant of an image-set
 * (optionally with `anchor.region`, the only case where a region needs no time); `copy` = a fragment of one platform
 * block of the post text.
 */
export const ASSET_TARGET_KINDS = ["image", "copy"] as const;
/** Every kind `Anchor.target` accepts: one target type for the script and for publishing assets (no second anchor type). */
export const TARGET_KINDS = [...SCRIPT_TARGET_KINDS, ...ASSET_TARGET_KINDS] as const;
export const SCRIPT_TEXT_FIELDS = ["title", "purpose", "text"] as const;
export const ScriptTargetKind = z.enum(SCRIPT_TARGET_KINDS);
export const AssetTargetKind = z.enum(ASSET_TARGET_KINDS);
export const TargetKind = z.enum(TARGET_KINDS);
export const ScriptTextField = z.enum(SCRIPT_TEXT_FIELDS);

/** Image artifacts of a piece (the `ARTIFACTS` of project.ts minus `post`; kept here so schema.ts imports nothing). */
export const IMAGE_ARTIFACTS = ["cover-9x16", "cover-4x5", "thumb-16x9"] as const;
export const ImageArtifact = z.enum(IMAGE_ARTIFACTS);
/** A variant of an image-set: the one letter of the file name (`…_cover-9x16_b_v02.jpg` → `b`). */
export const VARIANT_ID_PATTERN = /^[a-z]$/;
export const VariantId = z.string().regex(VARIANT_ID_PATTERN, "variant must be one lowercase letter a-z");
/** Id of a platform block of the post text (`## Instagram` → `instagram`, PROTOCOL §10.4); a subset of script ids. */
export const POST_BLOCK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * What a comment (or a proposal) points at inside the frozen script of its review — or, in a publishing asset review
 * (EP-004, PROTOCOL §10.3), inside its images or post text.
 * `id` is the object's id; for `text` and `transcript` it is the id of the SECTION; for `image` the artifact
 * (`cover-9x16`, `cover-4x5`, `thumb-16x9`); for `copy` the platform block of the post (`instagram`, `youtube-title`…).
 */
export const ScriptTarget = z
  .object({
    kind: TargetKind,
    id: ScriptObjectId,
    /** kind=image only (required there): the variant letter the comment is about */
    variant: VariantId.nullable().optional(),
    /** kind=text only (required there): which section field the fragment is in */
    field: ScriptTextField.nullable().optional(),
    /** kind=text|transcript|copy only (required there): the quoted text */
    quote: plainText(SCRIPT_LIMITS.quote).min(1).nullable().optional(),
    /** kind=text|copy only: UTF-16 offsets of the fragment inside `field` (text) or the block text (copy), end exclusive */
    offsets: z
      .object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() })
      .refine((o) => o.end > o.start, { message: "offsets.end must be greater than offsets.start" })
      .nullable()
      .optional(),
    /** display label, e.g. "Hook" or "Lower third · Name + role" */
    label: plainText(SCRIPT_LIMITS.label).nullable().optional(),
    /** `version` of the script the target was taken from; null for the auto-derived script; never on image/copy */
    scriptVersion: z.number().int().positive().nullable().optional(),
    /** set by carry-over: the object no longer exists in this version's script */
    missing: z.boolean().optional(),
  })
  .superRefine((t, ctx) => {
    const bad = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (t.kind === "text") {
      if (t.field == null) bad("field", "kind=text requires field");
    } else {
      if (t.field != null) bad("field", "field is only allowed for kind=text");
      if (t.offsets != null && t.kind !== "copy") bad("offsets", "offsets are only allowed for kind=text and kind=copy");
    }
    if (t.kind === "text" || t.kind === "transcript" || t.kind === "copy") {
      if (t.quote == null) bad("quote", `kind=${t.kind} requires quote`);
    } else if (t.quote != null) {
      bad("quote", "quote is only allowed for kind=text, kind=transcript and kind=copy");
    }
    if (t.kind === "image") {
      if (t.variant == null) bad("variant", "kind=image requires variant");
      if (!(IMAGE_ARTIFACTS as readonly string[]).includes(t.id)) bad("id", `kind=image requires id to be an image artifact (${IMAGE_ARTIFACTS.join(", ")})`);
    } else if (t.variant != null) {
      bad("variant", "variant is only allowed for kind=image");
    }
    if (t.kind === "copy" && !POST_BLOCK_ID_PATTERN.test(t.id)) bad("id", "kind=copy requires id to be a post block id (^[a-z0-9][a-z0-9-]{0,39}$)");
    if ((t.kind === "image" || t.kind === "copy") && t.scriptVersion != null) bad("scriptVersion", `scriptVersion is not allowed for kind=${t.kind} (not a script target)`);
  });

/** Anchor scopes (BL-080). `video`: a general comment about the whole video, with no time and no script target. */
export const ANCHOR_SCOPES = ["video"] as const;
export const AnchorScope = z.enum(ANCHOR_SCOPES);

/**
 * A comment is anchored to a time span, to a script target, or both (rule: `time || target || scope`).
 * `time` is filled whenever it can be derived from the target (see docs/PROTOCOL.md §8); it is absent only for
 * targets without a place in the video (global items, omitted sections). `region` and `frame` require `time`.
 * `scope: "video"` (BL-080, PROTOCOL §3.1) is a general comment about the whole video: it carries nothing else
 * (no time, frame, region, entity, source, transcript or target). In a publishing asset review it is about the whole
 * subject (every variant of the set, the whole post text; PROTOCOL §10.3).
 * EP-004: an `image` or `copy` target has no place in a video, so it carries no time, frame, entity, source or
 * transcript; an `image` target may carry `region` (on that variant) — the only region without time.
 */
export const Anchor = z
  .object({
    /** BL-080: "video" = about the whole video (a general comment); omitted for every other anchor */
    scope: AnchorScope.optional(),
    time: TimeSpan.optional(),
    frame: z.number().int().nonnegative().optional(),
    region: Region.optional(),
    entity: EntityRef.optional(),
    source: z.object({ name: z.string(), time: Seconds }).optional(),
    transcript: z.string().optional(),
    target: ScriptTarget.nullable().optional(),
  })
  .superRefine((a, ctx) => {
    if (a.scope === "video") {
      for (const k of ["time", "frame", "region", "entity", "source", "transcript", "target"] as const) {
        if (a[k] != null) ctx.addIssue({ code: "custom", path: [k], message: `${k} is not allowed with scope "video" (a general comment has no place in the video)` });
      }
      return;
    }
    const assetKind = a.target?.kind === "image" || a.target?.kind === "copy" ? a.target.kind : null;
    if (assetKind) {
      for (const k of ["time", "frame", "entity", "source", "transcript"] as const) {
        if (a[k] != null) ctx.addIssue({ code: "custom", path: [k], message: `${k} is not allowed with a ${assetKind} target (an asset has no place in the video)` });
      }
      if (assetKind === "copy" && a.region != null) ctx.addIssue({ code: "custom", path: ["region"], message: "region is only allowed with an image target or a time" });
      return;
    }
    if (a.time == null) {
      if (a.target == null) ctx.addIssue({ code: "custom", path: ["time"], message: "anchor needs time, target or scope" });
      if (a.region != null) ctx.addIssue({ code: "custom", path: ["region"], message: "region requires time" });
      if (a.frame != null) ctx.addIssue({ code: "custom", path: ["frame"], message: "frame requires time" });
    }
  });

// -------------------------------------------------------------- comment ----

// ---------------------------------------------------------- attachments ----

/**
 * BL-089: files an agent message carries (prototypes, graphic variations, a draft cut…). `path` is relative to the
 * review's ATTACHMENT ROOT: the project folder (where `proyecto.json` is, or the template parent of `entregas/`), or,
 * for a loose video / legacy project, the video's own folder. `/`-separated, no `..`, never hidden (dot-files, `review/`,
 * sidecars, `.part`). Validated when written (exists, regular file, inside the root, no symlink escape) and again when
 * served (`GET /media/:rid/attachments/:commentId/:message/:index`). See docs/PROTOCOL.md §3.2.
 */
export const ATTACHMENT_KINDS = ["image", "video", "audio", "text", "pdf", "other"] as const;
export const AttachmentKind = z.enum(ATTACHMENT_KINDS);
export const ATTACHMENT_LIMITS = { perMessage: 12, path: 1024, label: 200 } as const;
/**
 * Length limits of what a human (local UI, owner or reviewer link) writes over HTTP: a comment body and a thread reply.
 * Generous for a note about a video, small enough that a remote peer cannot fill the disk with one request (BL-054,
 * H8/I5). Only input is checked: comments already stored are read as they are.
 */
export const COMMENT_LIMITS = { body: 20_000, threadText: 20_000 } as const;

const AttachmentPath = z
  .string()
  .min(1)
  .max(ATTACHMENT_LIMITS.path)
  .refine((s) => !CONTROL_CHARS.test(s) && !s.includes("\\") && !s.startsWith("/") && !/^[a-zA-Z]:/.test(s) && !s.split("/").some((seg) => seg === "" || seg === "." || seg === ".."), {
    message: "attachment path must be relative to the attachment root, '/'-separated, without '..' or empty segments",
  });

export const Attachment = z.object({
  path: AttachmentPath,
  /** short caption shown under the thumbnail, e.g. "B · more contrast" */
  label: plainText(ATTACHMENT_LIMITS.label).nullable().optional(),
  /** how the UI shows it; Frameback fills it from the extension when the agent leaves it out */
  kind: AttachmentKind.optional(),
});

/** A human message about one attachment of the same thread ("I'll keep B, more contrast"). */
export const AttachmentRef = z.object({
  path: AttachmentPath,
  label: plainText(ATTACHMENT_LIMITS.label).nullable().optional(),
});

export const ThreadMessage = z.object({
  author: z.enum(["human", "agent"]),
  at: Iso,
  text: z.string().min(1),
  /** BL-089, agent messages only: files delivered with the message (optional; readers that predate it ignore it) */
  attachments: z.array(Attachment).max(ATTACHMENT_LIMITS.perMessage).optional(),
  /** BL-089, human messages only: the attachment this message is about (one of an agent message of this thread) */
  about: AttachmentRef.optional(),
  /**
   * Agent messages only (BL-073): true = a question that waits for the human's answer; false = informative ("done, I
   * cut it"). Absent (messages written before it existed) counts as a question only while `agent.status` is
   * `needs_info`. See `isUnansweredQuestion`.
   */
  asks: z.boolean().optional(),
});

/**
 * A point change the agent proposes for the NEXT version of the script, attached to a comment (the frozen script is
 * never edited). Written with `AgentPatch.proposal` (BL-041): Frameback fills `revision`, `at` and completes `target`.
 */
export const ScriptProposal = z.object({
  /** starts at 1; the agent increments it every time it rewrites the proposal */
  revision: z.number().int().positive(),
  target: ScriptTarget,
  /** the current text being replaced (as shown in the frozen script) */
  before: plainText(SCRIPT_LIMITS.proposalText),
  /** the proposed replacement */
  after: plainText(SCRIPT_LIMITS.proposalText),
  at: Iso,
});

/** The reviewer accepted a proposal; `revision` ties the acceptance to the exact proposal text. */
export const ProposalAcceptance = z.object({
  revision: z.number().int().positive(),
  at: Iso,
});

export const AgentFields = z.object({
  status: AgentStatus,
  /** optional script change proposal (see ScriptProposal, docs/PROTOCOL.md §8.7) */
  proposal: ScriptProposal.nullable().optional(),
  plan: z.string().nullable().optional(),
  reply: z.string().nullable().optional(),
  appliedIn: z.string().nullable().optional(),
  /** human.revision the agent last acted on; mismatch => the human edited after the agent's work (stale) */
  seenRevision: z.number().int().nonnegative().nullable().optional(),
  /** how many messages of the thread the agent had read when it set the status: what the human wrote after them is not covered */
  seenMessages: z.number().int().nonnegative().optional(),
  updatedAt: Iso.nullable().optional(),
});

/** Where a carried comment came from; `time`/`remap` record how its anchor was moved to this version's timeline. */
export const CarriedFrom = z.object({
  review: z.string(),
  id: z.string(),
  /** the anchor time in the previous version (before remapping) */
  time: TimeSpan.optional(),
  remap: z
    .object({
      method: z.enum(["source", "identity", "target"]),
      status: z.enum(["exact", "clamped", "lost"]),
    })
    .optional(),
});

// --------------------------------------------------------- requests (EP-004) ----

/** Bounds of `Comment.request` (EP-004, PROTOCOL §10.5). */
export const REQUEST_LIMITS = { variantsMin: 1, variantsMax: 6 } as const;
/** `variants` (BL-057), `generate` and `redo` (BL-101: ask for an asset from Publish, PROTOCOL §10.9). */
export const REQUEST_KINDS = ["variants", "generate", "redo", "cover", "unmute"] as const;
/** The artifacts a video can carry as its cover (BL-105), chosen by the video's aspect ratio: 9:16, 16:9 or 4:5. */
export const COVER_ARTIFACTS = ["cover-9x16", "thumb-16x9", "cover-4x5"] as const;
export const CoverArtifact = z.enum(COVER_ARTIFACTS);
/** What a request can be about (BL-101): the three image artifacts and the post text. */
export const REQUEST_ARTIFACTS = ["cover-9x16", "cover-4x5", "thumb-16x9", "post"] as const;
export const RequestArtifact = z.enum(REQUEST_ARTIFACTS);
/** An identifier of a file or review (stem, review folder name): no slash, no dot-first, no extension needed. Data, never a path. */
export const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
/** The stem (name without extension) of an agent request file: `2026-12-17T143005_redo`, `…_redo-2` (PROTOCOL §11.1). */
export const REQUEST_FILE_STEM_RE = /^\d{4}-\d{2}-\d{2}T\d{6}_[a-z-]{3,20}(?:-\d{1,2})?$/;
/** `basedOn`: a variant letter of the review it is sent in (legacy, BL-057) or the full stem of an asset file (BL-101). */
export const BasedOn = z.union([VariantId, z.string().regex(REQUEST_ID_RE).min(2)]);
/** `redo`: from nothing, or on top of `basedOn`. */
export const REDO_FROM = ["scratch", "version"] as const;

/** Fields every request kind may carry (BL-101): all optional, so a BL-057 request stays valid as it is. */
const RequestCommon = {
  /** the review whose round comments the ask applies to ("redo from the comments") */
  reviewId: z.string().regex(REQUEST_ID_RE).nullable().optional(),
  /** the request file this belongs to (stem, PROTOCOL §11.1): set by Frameback; its state lives in `<requestId>.status.json` */
  requestId: z.string().regex(REQUEST_FILE_STEM_RE).optional(),
  /** the video the asset starts from, frozen by Frameback when the request is created (stem, `…_vNN`) */
  baseVideo: z.string().regex(REQUEST_ID_RE).optional(),
};

/**
 * What the human asks the agent to produce. Three kinds (an unknown `kind` is rejected: readers older than BL-101
 * only know `variants`, see PROTOCOL §10.9):
 * - `variants` (BL-057): "give me `count` more variants" of the artifact (optionally based on one variant).
 *   `artifact` says which one when the request is not in that artifact's own review (BL-101).
 * - `generate` (BL-101): produce this artifact for the piece (none exists yet). `artifact` required.
 * - `redo` (BL-101): produce it again as a new version. `from: "scratch"` = ignore the current one; `from: "version"`
 *   = on top of `basedOn` (a stem).
 * Frameback never generates anything: it carries the request; the agent does the work.
 * Checked against the review by `validateCommentRequest` (src/core/assets.ts).
 */
export const CommentRequest = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("variants"),
    count: z.number().int().min(REQUEST_LIMITS.variantsMin).max(REQUEST_LIMITS.variantsMax),
    /** the variant the new ones should start from; absent/null = the agent decides (the comment's target, if any) */
    basedOn: BasedOn.nullable().optional(),
    artifact: RequestArtifact.optional(),
    ...RequestCommon,
  }),
  z.object({
    kind: z.literal("generate"),
    artifact: RequestArtifact,
    ...RequestCommon,
  }),
  z.object({
    kind: z.literal("redo"),
    artifact: RequestArtifact.optional(),
    from: z.enum(REDO_FROM),
    basedOn: BasedOn.nullable().optional(),
    ...RequestCommon,
  }),
  /**
   * BL-105: "this video should carry this cover" (PROTOCOL §10.10). A general comment on the piece's CURRENT VIDEO review.
   * `basedOn` is the full stem of the chosen/approved cover file (`…_cover-9x16_b_v03`), or null = "no cover". `artifact`
   * (cover-9x16 | thumb-16x9 | cover-4x5: the one that fits the current video's aspect ratio) is filled in by Frameback. Frameback never renders: gbo-video does, when the round is processed.
   */
  z.object({
    kind: z.literal("cover"),
    artifact: CoverArtifact.optional(),
    basedOn: z.string().regex(REQUEST_ID_RE).min(2).nullable(),
    ...RequestCommon,
  }),
  /**
   * BL-163: "do not mute" (PROTOCOL §6.2). In a video review. `scope: "piece"` = nowhere in this piece; `"range"` =
   * between `start` and `end` (deliverable seconds). `speaker` = a `multicam.speakers[].id`; absent = every speaker.
   * Frameback never edits audio: the agent removes the muting and delivers the next version.
   */
  z.object({
    kind: z.literal("unmute"),
    scope: z.enum(["piece", "range"]),
    speaker: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/).optional(),
    start: z.number().finite().nonnegative().optional(),
    end: z.number().finite().nonnegative().optional(),
    /** not an asset request: never carries these (typed so code reading `request.artifact` stays simple) */
    artifact: z.never().optional(),
    basedOn: z.never().optional(),
    ...RequestCommon,
  }),
]);

export const Comment = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().regex(/^c-\d{4,}$/),
  createdAt: Iso,
  updatedAt: Iso,
  anchor: Anchor,
  category: Category,
  action: Action.nullable().optional(),
  priority: Priority,
  body: z.string(),
  snapshot: z.string().nullable().optional(),
  human: z.object({
    status: HumanStatus,
    /** increments on every human edit of body/anchor/category/action/priority (starts at 1) */
    revision: z.number().int().positive(),
    /** the reviewer accepted `agent.proposal` (see ProposalAcceptance) */
    acceptedProposal: ProposalAcceptance.nullable().optional(),
  }),
  agent: AgentFields,
  thread: z.array(ThreadMessage),
  carriedFrom: CarriedFrom.nullable().optional(),
  /**
   * BL-089: "agent" = the agent opened this comment itself to deliver something with no comment to answer
   * (`frameback reply --general`). Always a general comment (`anchor.scope: "video"`); `body` repeats the agent's first
   * message so older readers still show it. Absent = opened by the human (every comment before BL-089).
   */
  openedBy: z.enum(["agent"]).optional(),
  /** EP-004 (BL-057): a request to the agent (e.g. more variants); absent/null = a plain comment. Human field. */
  request: CommentRequest.nullable().optional(),
});

/** What a human sends to create a comment (server fills ids/timestamps/statuses). */
export const NewComment = z.object({
  anchor: Anchor,
  category: Category,
  action: Action.nullable().optional(),
  priority: Priority.default("should"),
  body: z.string().trim().min(1).max(COMMENT_LIMITS.body),
  /** EP-004: optional request to the agent (image-set reviews only) */
  request: CommentRequest.nullable().optional(),
});

/** Human-editable fields. */
export const CommentPatch = z.object({
  anchor: Anchor.optional(),
  category: Category.optional(),
  action: Action.nullable().optional(),
  priority: Priority.optional(),
  body: z.string().trim().min(1).max(COMMENT_LIMITS.body).optional(),
  /** EP-004: set, change or (null) remove the request; counts as a content edit */
  request: CommentRequest.nullable().optional(),
});

/**
 * What the agent sends to write a proposal (BL-041). `target` may be given loosely (`kind`, `id`, `field` for text):
 * Frameback validates it against the review's frozen script and completes `quote`, `offsets`, `label` and
 * `scriptVersion`. `before` must be the current text of the target, or an exact part of it ("" = an addition).
 */
export const ProposalInput = z.object({
  target: z.object({
    kind: ScriptTargetKind,
    id: ScriptObjectId,
    field: ScriptTextField.nullable().optional(),
    quote: plainText(SCRIPT_LIMITS.quote).min(1).nullable().optional(),
    offsets: z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }).nullable().optional(),
    label: plainText(SCRIPT_LIMITS.label).nullable().optional(),
    scriptVersion: z.number().int().positive().nullable().optional(),
  }),
  before: plainText(SCRIPT_LIMITS.proposalText),
  after: plainText(SCRIPT_LIMITS.proposalText),
});

/** Agent-editable fields. */
export const AgentPatch = z.object({
  status: AgentStatus.optional(),
  /** write (or rewrite: revision + 1) the script change proposal; null removes it */
  proposal: ProposalInput.nullable().optional(),
  seenRevision: z.number().int().nonnegative().nullable().optional(),
  /** messages of the thread read; without it, the ones that Frameback handed over */
  seenMessages: z.number().int().nonnegative().optional(),
  plan: z.string().nullable().optional(),
  reply: z.string().nullable().optional(),
  appliedIn: z.string().nullable().optional(),
});

// --------------------------------------------------------------- review ----

/** Cheap identity of the video file at the moment it was (re)adopted for review. Optional: older reviews have none. */
export const VideoFingerprint = z.object({
  size: z.number().int().nonnegative(),
  mtimeMs: z.number().finite(),
  /** sha1 of the first and last 64 KB (the whole file when smaller) */
  hash: z.string(),
});

export const VideoInfo = z.object({
  file: z.string(), // relative to the review dir
  /** set by the store when the review is created; absent in reviews made before it existed (adopted silently) */
  fingerprint: VideoFingerprint.nullable().optional(),
  duration: Seconds.nullable().optional(),
  fps: z.number().positive().nullable().optional(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
});

// ------------------------------------------------------ subject (EP-004) ----

export const REVIEW_SUBJECT_KINDS = ["video", "image-set", "post"] as const;
export const ReviewSubjectKind = z.enum(REVIEW_SUBJECT_KINDS);
/** At most one variant per letter. */
export const MAX_VARIANTS = 26;

/** One variant of an image-set review: `file` relative to the review dir, like `video.file`. */
export const ImageVariant = z.object({
  id: VariantId,
  file: z.string().min(1),
  /** same algorithm as VideoFingerprint; null when the file was missing when the review was opened */
  fingerprint: VideoFingerprint.nullable().optional(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
});

/**
 * BL-057: what a review is about (PROTOCOL §10.2). Absent = `{kind: "video"}` (every review before EP-004).
 * One asset review per artifact + version, with all its variants.
 */
export const ReviewSubject = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("video") }),
  z.object({
    kind: z.literal("image-set"),
    artifact: ImageArtifact,
    variants: z
      .array(ImageVariant)
      .min(1)
      .max(MAX_VARIANTS)
      .superRefine((vs, ctx) => {
        const ids = new Set<string>();
        const files = new Set<string>();
        vs.forEach((v, i) => {
          if (ids.has(v.id)) ctx.addIssue({ code: "custom", path: [i, "id"], message: `duplicate variant "${v.id}"` });
          if (files.has(v.file)) ctx.addIssue({ code: "custom", path: [i, "file"], message: `variant "${v.id}" repeats a file` });
          ids.add(v.id);
          files.add(v.file);
        });
      }),
  }),
  z.object({
    kind: z.literal("post"),
    file: z.string().min(1),
    fingerprint: VideoFingerprint.nullable().optional(),
  }),
]);

/** BL-057: the variant the reviewer chose in an image-set review (one per review; not a final, see PROTOCOL §10.5). */
export const ReviewChoice = z.object({ variant: VariantId, at: Iso });

export const Review = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string(),
  /**
   * The reviewed file. For a publishing asset review (EP-004) it mirrors the subject's primary file (the first variant,
   * or the post file) so readers that predate `subject` still parse the manifest; read `subject` when present.
   */
  video: VideoInfo,
  /** EP-004 (BL-057): what is reviewed; absent = a video (compatible with every older review) */
  subject: ReviewSubject.optional(),
  /** EP-004: the chosen variant of an image-set review; absent/null = none chosen */
  choice: ReviewChoice.nullable().optional(),
  /** frozen resolved timeline inside the review dir (usually "timeline.json"), plus where it came from */
  timeline: z.object({
    file: z.string(),
    origin: z.string(),            // "sidecar" | "edl" | adapter name
    sourceFile: z.string().nullable().optional(), // relative to review dir
    sourceMtime: Iso.nullable().optional(),
    sourceHash: Sha1.nullable().optional(),       // BL-119: sha1 of the source file's bytes when frozen
    level: z.number().int().min(0).optional(),    // BL-118: what the freezer kept (TIMELINE_LEVEL); absent = before 2
    displayHash: Sha1.optional(),                  // BL-161: sha1 of the display keys (multicam, speakers) last taken from the sidecar
    approximate: z.boolean().optional(),          // true when derived from EDL durations
    warnings: z.array(z.string()).optional(),
  }).nullable().optional(),
  /** frozen script sidecar inside the review dir (usually "script.json"); absent/null = no script (see PROTOCOL §8) */
  script: z.lazy(() => ReviewScript).nullable().optional(),
  state: ReviewState,
  /** BL-107: set when this version was approved as final (PROTOCOL §9.9); absent = not approved (or approved before BL-107) */
  approvedFinal: z.object({ at: Iso, file: z.string() }).nullable().optional(),
  round: z.number().int().positive(),
  previous: z.string().nullable().optional(),
  nextVideo: z.string().nullable().optional(),
  createdAt: Iso,
  submittedAt: Iso.nullable().optional(),
  updatedAt: Iso,
}).superRefine((r, ctx) => {
  const bad = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  const subject = r.subject;
  if (!subject || subject.kind === "video") {
    if (r.choice != null) bad(["choice"], "choice is only allowed in an image-set review");
    return;
  }
  if (r.timeline != null) bad(["timeline"], `a ${subject.kind} review has no timeline`);
  if (r.script != null) bad(["script"], `a ${subject.kind} review has no script`);
  if (subject.kind === "image-set") {
    if (!subject.variants.some((v) => v.file === r.video.file)) bad(["video", "file"], "video.file must be the file of one of the variants (the primary file)");
    if (r.choice != null && !subject.variants.some((v) => v.id === r.choice!.variant)) bad(["choice", "variant"], `unknown variant "${r.choice.variant}"`);
  } else {
    if (r.video.file !== subject.file) bad(["video", "file"], "video.file must be the post file (the primary file)");
    if (r.choice != null) bad(["choice"], "choice is only allowed in an image-set review");
  }
});

/** What a review is about; a review without `subject` is a video review. */
export const subjectKindOf = (r: Pick<Review, "subject">): ReviewSubjectKind => r.subject?.kind ?? "video";

// ---------------------------------------------------------------- event ----

export const Event = z.object({
  seq: z.number().int().positive(),
  at: Iso,
  type: EventType,
  review: z.string(),
  commentId: z.string().optional(),
  actor: Actor,
  data: z.record(z.string(), z.unknown()).optional(),
});

// ------------------------------------------------------------- timeline ----

export const TimelineItem = z.object({
  id: z.string(),
  type: z.string(), // range | transition | broll | caption | word | overlay | speaker | …
  start: Seconds,
  end: Seconds.nullable().optional(),
  label: z.string().optional(),
  source: z.object({ name: z.string(), start: Seconds, end: Seconds.optional() }).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

export const TimelineTrack = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["segments", "markers"]),
  items: z.array(TimelineItem),
});

export const Timeline = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  video: z.string().optional(),
  duration: Seconds.nullable().optional(),
  /** where this timeline came from: "sidecar" | "edl" | other adapter name */
  origin: z.string().optional(),
  /** BL-105: the full stem of the cover this video carries as first frame + cover art (`…_cover-9x16_b_v03`); absent/null = none */
  cover: z.string().regex(REQUEST_ID_RE).nullable().optional(),
  /** BL-105: how many frames at the start of the FILE are the cover (all times of the sidecars include them); absent = 0 */
  coverFrames: z.number().int().min(0).max(600).optional(),
  /** BL-119: display names of the `meta.speaker` values of the words (PROTOCOL §6); absent = show the raw values */
  speakers: z.record(z.string().max(200), z.object({
    label: z.string().min(1).max(80).optional(),
    /** BL-118: a colour key (PROTOCOL §6.1); label and colour precedence: this map, then multicam, then defaults (§6) */
    color: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/).optional(),
  })).optional(),
  tracks: z.array(TimelineTrack),
  /** BL-118: one lane per speaker (PROTOCOL §6.1); an invalid block is dropped with a warning when the sidecar is read */
  multicam: Multicam.optional(),
  /** BL-163: stretches where a speaker's microphone is muted (PROTOCOL §6.2); invalid entries are dropped with a warning */
  muted: z.array(MutedRange).max(MUTED_LIMIT).optional(),
  /** BL-170: the options of a live version this render applied (PROTOCOL §9.14.3) */
  options: z.record(z.string().max(64), z.boolean()).optional(),
  /** BL-174: the audio tracks a render summed (PROTOCOL §9.14.5); checked on delivery, not when read */
  audioTracks: z.unknown().optional(),
  /** BL-164: `draft` (any case) = a low-resolution render for review; it never becomes final (PROTOCOL §9.9.2) */
  quality: z.string().max(40).optional(),
  /** BL-164: the file name of the draft (same folder) this file is the full-quality render of */
  renderOf: z.string().min(1).max(255).optional(),
});

// --------------------------------------------------------------- script ----
// Script sidecar `<stem>.script.json` (docs/PROTOCOL.md §8). Written by the editing agent, frozen per review,
// never written by Frameback. Times are seconds of the FINAL video. Unknown fields are dropped.

export const SCRIPT_KIND = "frameback.script" as const;
/** `auto` is reserved for the script Frameback derives from the timeline; a sidecar must not use it. */
export const SCRIPT_SOURCES = ["prewritten", "inferred", "auto"] as const;
export const SCRIPT_STATUSES = ["ok", "stale", "unverified"] as const;
export const DECISION_STATUSES = ["proposed", "active", "superseded", "rejected"] as const;
export const DIRECTION_KINDS = ["recording", "editing"] as const;
/** Known animation kinds (the field is an open slug; unknown kinds get a default icon). */
export const ANIMATION_KINDS = [
  "card", "lower_third", "title", "chapter", "zoom", "punch", "broll", "caption", "end_card", "sfx", "other",
] as const;

export const ScriptSource = z.enum(SCRIPT_SOURCES);
export const ScriptStatus = z.enum(SCRIPT_STATUSES);
export const DecisionStatus = z.enum(DECISION_STATUSES);
export const DirectionKind = z.enum(DIRECTION_KINDS);

const L = SCRIPT_LIMITS;
const SectionRef = ScriptObjectId.nullable().optional(); // null/absent = global

export const ScriptRange = z
  .object({ start: Seconds, end: Seconds })
  .refine((r) => r.end > r.start, { message: "range end must be greater than start" });

export const ScriptSection = z.object({
  id: ScriptObjectId,
  title: plainText(L.shortText).min(1),
  purpose: plainText(L.mediumText).nullable().optional(),
  /** authoritative placement in the final video; absent/null => derived from `beats` when possible; [] => not placed */
  ranges: z.array(ScriptRange).max(L.rangesPerSection).nullable().optional(),
  /** beat names matching `meta.beat` of the timeline's `cuts` items (used only when `ranges` is absent) */
  beats: z.array(plainText(L.shortText).min(1)).max(L.beatsPerSection).nullable().optional(),
  /** the written script of the section (plain text) */
  text: plainText(L.longText).nullable().optional(),
  /** written but not in this cut (its ranges are ignored) */
  omitted: z.boolean().nullable().optional(),
});

export const ScriptGuideline = z.object({
  id: ScriptObjectId,
  section: SectionRef,
  text: plainText(L.mediumText).min(1),
});

export const ScriptDecision = z.object({
  id: ScriptObjectId,
  section: SectionRef,
  text: plainText(L.mediumText).min(1),
  status: DecisionStatus,
  /** the review comment this decision came from */
  origin: z
    .object({ review: plainText(L.shortText).min(1), comment: z.string().regex(/^c-\d{4,}$/) })
    .nullable()
    .optional(),
  /** script version that introduced it */
  since: z.number().int().positive().nullable().optional(),
  /** id of the decision this one replaces (may be absent from this version) */
  supersedes: ScriptObjectId.nullable().optional(),
});

export const ScriptAnimation = z
  .object({
    id: ScriptObjectId,
    section: SectionRef,
    /** open slug; known values in ANIMATION_KINDS */
    kind: z.string().regex(/^[a-z0-9_-]{1,40}$/, "kind must be a lowercase slug (a-z, 0-9, _ or -)"),
    label: plainText(L.shortText).min(1),
    text: plainText(L.mediumText).nullable().optional(),
    start: Seconds,
    end: Seconds.nullable().optional(),
  })
  .refine((a) => a.end == null || a.end >= a.start, { message: "animation end must not be before start", path: ["end"] });

export const ScriptDirection = z.object({
  id: ScriptObjectId,
  section: SectionRef,
  kind: DirectionKind,
  text: plainText(L.mediumText).min(1),
});

/** The content shared by a script and its embedded `original`. */
const scriptContentShape = {
  title: plainText(L.shortText).min(1),
  summary: plainText(L.mediumText).nullable().optional(),
  /** display order = array order = order in the final video (omitted sections where they were written) */
  sections: z.array(ScriptSection).max(L.sections),
  guidelines: z.array(ScriptGuideline).max(L.items).default([]),
  decisions: z.array(ScriptDecision).max(L.items).default([]),
  animations: z.array(ScriptAnimation).max(L.items).default([]),
  directions: z.array(ScriptDirection).max(L.items).default([]),
};

interface ScriptContentLike {
  sections: { id: string }[];
  guidelines: { id: string; section?: string | null }[];
  decisions: { id: string; section?: string | null }[];
  animations: { id: string; section?: string | null }[];
  directions: { id: string; section?: string | null }[];
}

/** Referential integrity: ids unique across the whole document; `section` references must exist. */
function checkScriptIntegrity(doc: ScriptContentLike, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  const sections = new Set(doc.sections.map((s) => s.id));
  const lists = { sections: doc.sections, guidelines: doc.guidelines, decisions: doc.decisions, animations: doc.animations, directions: doc.directions };
  for (const [list, items] of Object.entries(lists)) {
    items.forEach((item, i) => {
      if (seen.has(item.id)) ctx.addIssue({ code: "custom", path: [list, i, "id"], message: `duplicate id "${item.id}" (ids are unique per document)` });
      seen.add(item.id);
      const ref = (item as { section?: string | null }).section;
      if (list !== "sections" && ref != null && !sections.has(ref)) {
        ctx.addIssue({ code: "custom", path: [list, i, "section"], message: `unknown section "${ref}"` });
      }
    });
  }
}

/**
 * The producer's pre-recording script, embedded read-only for comparison (version selector). Its ranges are
 * ignored and nothing can be anchored to it.
 */
export const ScriptOriginal = z
  .object({ createdAt: Iso.nullable().optional(), ...scriptContentShape })
  .superRefine(checkScriptIntegrity);

export const Script = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    kind: z.literal(SCRIPT_KIND),
    /** stable for the video across versions */
    scriptId: ScriptObjectId,
    /** incremented by the producer on every delivered render */
    version: z.number().int().positive(),
    source: ScriptSource,
    producer: z
      .object({ name: plainText(L.shortText).min(1), version: plainText(L.shortText).nullable().optional() })
      .nullable()
      .optional(),
    createdAt: Iso.nullable().optional(),
    /** the render this script was resolved against. `file` is informational only: Frameback never opens it. */
    video: z.object({
      file: plainText(L.shortText),
      duration: Seconds.nullable().optional(),
      /** same algorithm as VideoFingerprint.hash: sha1 hex of the first + last 64 KB */
      hash: z.string().regex(/^[0-9a-fA-F]{40}$/, "hash must be a sha1 hex digest").nullable().optional(),
    }),
    ...scriptContentShape,
    original: ScriptOriginal.nullable().optional(),
  })
  .superRefine(checkScriptIntegrity);

/** `review.script`: the frozen copy and how it matched the video when it was frozen. */
export const ReviewScript = z.object({
  file: z.string(), // relative to the review dir, usually "script.json"
  sourceFile: z.string().nullable().optional(),
  sourceMtime: Iso.nullable().optional(),
  /** BL-119: sha1 of the sidecar's bytes when frozen (absent in reviews frozen before it) */
  sourceHash: Sha1.nullable().optional(),
  status: ScriptStatus,
  warnings: z.array(z.string()).optional(),
  scriptId: z.string().nullable().optional(),
  version: z.number().int().positive().nullable().optional(),
});

// ---------------------------------------------------------------- types ----

export type Category = z.infer<typeof Category>;
export type Action = z.infer<typeof Action>;
export type Priority = z.infer<typeof Priority>;
export type HumanStatus = z.infer<typeof HumanStatus>;
export type AgentStatus = z.infer<typeof AgentStatus>;
export type ReviewState = z.infer<typeof ReviewState>;
export type Actor = z.infer<typeof Actor>;
export type EventType = z.infer<typeof EventType>;
export type TimeSpan = z.infer<typeof TimeSpan>;
export type Region = z.infer<typeof Region>;
export type EntityRef = z.infer<typeof EntityRef>;
export type Anchor = z.infer<typeof Anchor>;
export type ThreadMessage = z.infer<typeof ThreadMessage>;
export type Attachment = z.infer<typeof Attachment>;
export type AttachmentKind = z.infer<typeof AttachmentKind>;
export type AttachmentRef = z.infer<typeof AttachmentRef>;
export type AgentFields = z.infer<typeof AgentFields>;
export type Comment = z.infer<typeof Comment>;
export type NewComment = z.input<typeof NewComment>;
export type CommentPatch = z.infer<typeof CommentPatch>;
export type AgentPatch = z.infer<typeof AgentPatch>;
export type VideoFingerprint = z.infer<typeof VideoFingerprint>;
export type VideoInfo = z.infer<typeof VideoInfo>;
export type Review = z.infer<typeof Review>;
export type Event = z.infer<typeof Event>;
export type TimelineItem = z.infer<typeof TimelineItem>;
export type TimelineTrack = z.infer<typeof TimelineTrack>;
export type Timeline = z.infer<typeof Timeline>;
export type ScriptTargetKind = z.infer<typeof ScriptTargetKind>;
export type AssetTargetKind = z.infer<typeof AssetTargetKind>;
export type TargetKind = z.infer<typeof TargetKind>;
export type ImageArtifact = z.infer<typeof ImageArtifact>;
export type CommentRequest = z.infer<typeof CommentRequest>;
export type ReviewSubjectKind = z.infer<typeof ReviewSubjectKind>;
export type ImageVariant = z.infer<typeof ImageVariant>;
export type ReviewSubject = z.infer<typeof ReviewSubject>;
export type ReviewChoice = z.infer<typeof ReviewChoice>;
export type ScriptTextField = z.infer<typeof ScriptTextField>;
export type ScriptTarget = z.infer<typeof ScriptTarget>;
export type ScriptProposal = z.infer<typeof ScriptProposal>;
export type ProposalAcceptance = z.infer<typeof ProposalAcceptance>;
export type ProposalInput = z.infer<typeof ProposalInput>;
export type ScriptSource = z.infer<typeof ScriptSource>;
export type ScriptStatus = z.infer<typeof ScriptStatus>;
export type DecisionStatus = z.infer<typeof DecisionStatus>;
export type DirectionKind = z.infer<typeof DirectionKind>;
export type ScriptRange = z.infer<typeof ScriptRange>;
export type ScriptSection = z.infer<typeof ScriptSection>;
export type ScriptGuideline = z.infer<typeof ScriptGuideline>;
export type ScriptDecision = z.infer<typeof ScriptDecision>;
export type ScriptAnimation = z.infer<typeof ScriptAnimation>;
export type ScriptDirection = z.infer<typeof ScriptDirection>;
export type ScriptOriginal = z.infer<typeof ScriptOriginal>;
export type Script = z.infer<typeof Script>;
export type ReviewScript = z.infer<typeof ReviewScript>;
