/**
 * Frameback MCP stdio server. `frameback mcp` calls startMcpServer().
 *
 * It exposes the review protocol (docs/PROTOCOL.md) as MCP tools. Every write goes through `src/core/store.ts`,
 * so the CLI, the web UI and this server stay consistent. stdout is reserved for the MCP protocol: never log there.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { Actor, AgentStatus, AttachmentKind, EventType, ProposalInput, type Comment, type Event } from "../core/schema.js";
import { agentReply, attachmentRoot } from "../core/attachments.js";
import {
  optionValues,
  readOptionsState,
  readVolumesState,
  volumeValues,
  countComments,
  fromReview,
  givenOf,
  insideReview,
  isStale,
  lastSeq,
  listComments,
  withSourceTimes,
  readComment,
  readEvents,
  readReview,
  readTimeline,
  resolveReviewDir,
  reviewExists,
  returnReview,
  setReviewState,
  updateCommentAgent,
  REVIEW_DIR_NAME,
  REVIEW_FILE,
  noteDelivered,
  noteDeliveredEvents,
} from "../core/store.js";
import { uncoveredMessages } from "../core/review-tally.js";
import { messageLabel, describeAsset, exportReview, formatRequest } from "../core/export.js";
import { prepareAssetReview } from "../server/assets.js";
import { HEARTBEAT_MS, MCP_TTL_MS, writeCursorFile } from "../core/presence.js";
import { VERSION } from "../core/index.js";
import { readFrozenScript } from "../core/script-read.js";

export interface McpServerOptions {
  /** default root directory to search for reviews, and base for relative `review` arguments (default: cwd) */
  root?: string;
}

const INSTRUCTIONS = [
  "Frameback lets a human leave frame-accurate review comments on a video while you edit.",
  "1. Call frameback_list_reviews (or use the review the user names), then frameback_get_review for the overview.",
  "2. Call frameback_wait_for_events with the returned lastSeq; each comment.created / comment.updated event carries the comment summary.",
  "3. Call frameback_get_comment to see the snapshot image, then mark it acknowledged / in_progress / prepared / needs_info via frameback_update_comment (ask questions with frameback_reply asks: true; informative notes are frameback_reply without asks or the reply field).",
  "4. When review.submitted arrives, set the state to processing, finish the remaining comments, render once, mark them applied.",
  "5. Finish with frameback_set_review_state delivered (nextVideo = the new, existing file); with nothing to change, state reviewing + note instead, never a new version. If frameback_update_comment answers edited or notCovered, the reviewer changed it or wrote more while you worked: do that too and set the status again. Never edit human fields; keep replies short.",
  "Comments may point at the video's script (target: section, text, decision, animation...) with or without a time: call frameback_get_script to see exactly what the reviewer saw (sections, decisions, directions, animations). Record decisions in the NEXT version of your script, never in the frozen copy.",
  "General comments: scope \"video\" (compact comments, event data) means the comment is about the WHOLE video: it has no time and no target; listed first. Apply it across the whole cut, not at one moment.",
  "Script change proposals: for a POINT change (a sentence, a section title, a card label, a guideline) pass proposal {target:{kind,id,field?}, before, after} to frameback_update_comment; before must be copied exactly from the frozen script (or a part of it). The reviewer may accept it (event comment.proposal_accepted): then record it in the NEXT script version as a decision with origin {review, comment}. Big rewrites go in plan, not in a proposal.",
  "Delivering files (prototypes, variations, a draft): frameback_reply with attachments [{path, label}] (files inside the project folder; never paths in the text). With no comment to answer, frameback_reply general: true opens a message of your own. The reviewer's answer about one file is thread.message with data.about.path.",
  "Pass actors:[\"human\",\"system\"] to frameback_wait_for_events to skip the echoes of your own updates.",
  "Covers and post text (EP-004): a review of a cover/thumb image set or of a post text works like a video review, but a comment has no time. Its target is {kind:\"image\", id:<artifact, e.g. cover-9x16>, variant:<letter>} (with a region = the spot the reviewer circled) or {kind:\"copy\", id:<platform/block>, quote} for a fragment of the post text. A comment may carry request {kind:\"variants\", count, basedOn}: produce that many NEW variants (next letters) based on that one. The reviewer's pick arrives as the event choice.set (data.variant, null = cleared) and as review.choice in frameback_get_review: a choice, not an approval. Never edit files of a version under review: deliver the next round as the next vNN (cover files <piece>_cover-9x16_a_v03.jpg ... or <piece>_post_v02.md), reply with those files as attachments, frameback_set_review_state delivered (nextVideo = the first new file), then frameback_open_asset on the new version: it carries the open comments and chains previous.",
  "Drafts (BL-164): a version whose timeline sidecar has quality \"draft\" is a low-resolution render for review. When the owner approves it you get review.final_requested (data.montage): render the SAME montage in full quality as the next vNN, its sidecar identical in duration, cover, tracks and muted, without quality draft and with renderOf = the draft's file name; then frameback_deliver_final with that file: when it passes the checks it opens as the next review and the owner approves it as final there; it never becomes final by itself. Never put a draft in final/ (a version once a draft stays one). A live version (…_vNN.round) is approved the same way: its data.file is the folder; render it as the NEXT vNN (never the folder's own number) with renderOf = the folder name and the same cuts track as its sidecar; when data.options is there, apply exactly those and repeat them as options in the sidecar; when its manifest has audio as a list of tracks, declare in the sidecar the tracks you summed (audioTracks: master and, per track, id, path, clips, gain, copied from the manifest; only those the options leave on, each with the volume of data.volumes, summed on top of its gain and never folded into the gain of the next manifest); compute no hash. review.final_request_cancelled = the owner approved another version: drop it.",
  "Starting a video review (`frameback open <video>`, which also serves the UI to the human) and carrying video comments need the CLI; frameback_open_asset only prepares the asset review on disk: the human sees it once `frameback open <file>` is running.",
].join("\n");

const MAX_WAIT_SEC = 300;
const POLL_MS = 250;
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });

const text = (value: unknown): CallToolResult => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});

const failure = (e: unknown): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text: `frameback: ${e instanceof Error ? e.message : String(e)}` }],
});

/** Compact view of a comment: enough to triage without reading the full JSON. */
function compactComment(c: Comment) {
  return {
    id: c.id,
    /** "video" = a general comment about the whole video (no time, no target); null otherwise */
    scope: c.anchor.scope ?? null,
    time: c.anchor.time,
    category: c.category,
    action: c.action ?? null,
    priority: c.priority,
    body: c.body,
    region: c.anchor.region ?? null,
    entity: c.anchor.entity ? { track: c.anchor.entity.track, id: c.anchor.entity.id, label: c.anchor.entity.label ?? null } : null,
    transcript: c.anchor.transcript ?? null,
    target: c.anchor.target ?? null,
    /** EP-004: what the reviewer asks you to produce, e.g. {kind:"variants", count:3, basedOn:"b"}; requestText is the same in words */
    request: c.request ?? null,
    requestText: c.request ? formatRequest(c.request) : null,
    humanStatus: c.human.status,
    revision: c.human.revision,
    agentStatus: c.agent.status,
    stale: isStale(c),
    carried: c.carriedFrom != null,
    hasSnapshot: c.snapshot != null,
    threadMessages: c.thread.length,
    /** of the reviewer, not covered by your last status: read them with frameback_get_comment */
    newMessages: uncoveredMessages(c).length,
    /** BL-089: "agent" = you opened this message yourself (frameback_reply general) */
    openedBy: c.openedBy ?? null,
    /** BL-158: null = feedback of the reviewer; else it is a message of yours, and whether they replied to it */
    message: messageLabel(c),
    /** BL-089: files delivered in the thread (paths relative to the attachment root) and the last human reference to one */
    attachments: c.thread.flatMap((m) => m.attachments ?? []).map((a) => a.path),
    lastAbout: [...c.thread].reverse().find((m) => m.author === "human" && m.about)?.about ?? null,
    proposal: c.agent.proposal ?? null,
    proposalAccepted: c.agent.proposal != null && c.human.acceptedProposal?.revision === c.agent.proposal.revision,
  };
}

/** Find `**\/review/<id>/review.json` below `dir`. */
async function findReviewDirs(dir: string, depth: number, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  if (path.basename(dir) === REVIEW_DIR_NAME) {
    for (const e of entries) {
      if (e.isDirectory() && (await reviewExists(path.join(dir, e.name)))) out.push(path.join(dir, e.name));
    }
  }
  if (depth <= 0) return out;
  for (const e of entries) {
    if (e.isDirectory() && !SKIPPED_DIRS.has(e.name)) await findReviewDirs(path.join(dir, e.name), depth - 1, out);
  }
  return out;
}

/** Build the (not yet connected) MCP server. Exported so tests can attach an in-memory transport. */
export function createMcpServer(opts: McpServerOptions = {}): McpServer {
  const root = path.resolve(opts.root ?? process.cwd());
  const server = new McpServer({ name: "frameback", version: VERSION }, { instructions: INSTRUCTIONS });

  /** Resolve a `review` argument (video path, review dir or review.json) relative to the root; it must exist. */
  async function reviewDirOf(arg: string): Promise<string> {
    const dir = await resolveReviewDir(path.resolve(root, arg));
    if (!(await reviewExists(dir))) throw new Error(`no review found for '${arg}' (looked for ${path.join(dir, REVIEW_FILE)})`);
    return dir;
  }

  /** Register a tool whose errors are returned as MCP tool errors instead of protocol failures. */
  function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    handler: (args: z.infer<z.ZodObject<S>>, signal: AbortSignal) => Promise<CallToolResult>,
  ) {
    server.registerTool(name, { description, inputSchema: shape }, (async (args: z.infer<z.ZodObject<S>>, extra: { signal: AbortSignal }) => {
      try {
        return await handler(args, extra.signal);
      } catch (e) {
        return failure(e);
      }
    }) as never);
  }

  const reviewArg = z.string().describe("Video path, review directory or review.json (absolute, or relative to the server root)");

  tool(
    "frameback_list_reviews",
    "Find Frameback reviews (`**/review/*/review.json`) under a directory. Returns id, dir, state, round, counts, lastSeq and, for cover / post-text reviews, asset and choice.",
    {
      root: z.string().optional().describe("Directory to search (default: the server root)"),
      maxDepth: z.number().int().min(0).max(12).default(4).describe("How many directory levels to descend"),
    },
    async ({ root: searchRoot, maxDepth }) => {
      const dirs = await findReviewDirs(path.resolve(root, searchRoot ?? "."), maxDepth);
      const reviews = await Promise.all(
        dirs.sort().map(async (dir) => {
          const review = await readReview(dir);
          return { id: review.id, dir, state: review.state, round: review.round, counts: await countComments(dir), lastSeq: await lastSeq(dir), asset: describeAsset(review), choice: review.choice?.variant ?? null };
        }),
      );
      return text(reviews);
    },
  );

  tool(
    "frameback_open_asset",
    "Open (create) the review of a publishing asset: give any file of the version, a versioned cover/thumb image (`<piece>_cover-9x16_b_v02.jpg`; jpg, png, webp) or a post text (`<piece>_post_v01.md`). Every variant of that artifact + version found by name (a, b, c...) joins the review; calling it again on the same version adds variants that appeared; a NEW version (v03) opens a new review that carries the previous version's open comments (previous chain). Returns reviewDir (use it as `review` in the other tools), what is under review, carried count and warnings. It only prepares files: the human sees the review once `frameback open <file>` runs (CLI).",
    {
      file: z.string().describe("A cover/thumb image or post text of the version, absolute or relative to the server root"),
      carry: z.boolean().default(true).describe("carry the previous version's open comments into a new review"),
      force: z.boolean().optional().describe("re-adopt variant files that changed after the review was opened (comments may no longer match; prefer delivering the next vNN)"),
    },
    async ({ file, carry, force }) => {
      const prepared = await prepareAssetReview(path.resolve(root, file), { carry, force });
      return text({
        reviewDir: prepared.dir,
        id: prepared.review.id,
        created: prepared.created,
        asset: describeAsset(prepared.review),
        previous: prepared.review.previous ?? null,
        carried: prepared.carried,
        warnings: prepared.warnings,
        next: "wait for the reviewer with frameback_wait_for_events (comment.created carries target, region and request; choice.set = their pick)",
      });
    },
  );

  tool(
    "frameback_get_review",
    "Review overview (video, cover set or post text; for assets see asset, choice and each comment's target / request): state, round, comment counts, compact comments (general comments about the whole video, scope \"video\", first; then sorted by time; script-only comments last), lastSeq and a timeline summary.",
    { review: reviewArg },
    async ({ review }) => {
      const dir = await reviewDirOf(review);
      const [r, counts, comments, seq, timeline] = await Promise.all([
        readReview(dir), countComments(dir), listComments(dir).then((list) => withSourceTimes(dir, list)), lastSeq(dir), readTimeline(dir),
      ]);
      await noteDelivered(dir, comments.map((c) => ({ id: c.id, revision: c.human.revision }))); // the text in full, not the thread
      const options = optionValues(await readOptionsState(dir));
      const volumes = volumeValues(await readVolumesState(dir));
      return text({
        /** BL-170: the checkboxes of a live version as the owner left them; make the next version with these */
        ...(options ? { options } : {}),
        /** BL-176: dB the owner added per audio track; do not fold it into the track's gain */
        ...(volumes ? { volumes } : {}),
        review: r,
        dir,
        video: fromReview(dir, r.video.file),
        /** EP-004: null for a video review; else what is under review, e.g. "image-set cover-9x16 · variants a,b,c · choice b" */
        asset: describeAsset(r),
        /** EP-004: the variant the reviewer picked ("go with B"), null while none; a choice, not an approval */
        choice: r.choice?.variant ?? null,
        previous: r.previous ?? null,
        counts,
        lastSeq: seq,
        comments: comments.map(compactComment),
        timeline: timeline && {
          origin: r.timeline?.origin ?? timeline.origin ?? null,
          approximate: r.timeline?.approximate ?? false,
          duration: timeline.duration ?? null,
          warnings: r.timeline?.warnings ?? [],
          tracks: timeline.tracks.map((t) => ({ id: t.id, label: t.label, kind: t.kind, items: t.items.length })),
        },
      });
    },
  );

  tool(
    "frameback_get_comment",
    "Full comment JSON plus the snapshot frame (with the region drawn on it) as an image. scope \"video\" = a general comment about the whole video (no time, no snapshot). Thread attachments and a human message's about.path are relative to attachmentsRoot.",
    { review: reviewArg, id: z.string().regex(/^c-\d{4,}$/).describe("Comment id, e.g. c-0007") },
    async ({ review, id }) => {
      const dir = await reviewDirOf(review);
      const [comment] = await withSourceTimes(dir, [await readComment(dir, id)]);
      await noteDelivered(dir, [givenOf(comment)]);
      // BL-089: attachment paths (and a human `about.path`) are relative to `attachmentsRoot`
      const hasFiles = comment.thread.some((m) => m.attachments?.length || m.about);
      const attachmentsRoot = hasFiles ? await attachmentRoot(dir).catch(() => null) : null;
      const content: CallToolResult["content"] = [{ type: "text", text: JSON.stringify({ ...comment, scope: comment.anchor.scope ?? null, target: comment.anchor.target ?? null, stale: isStale(comment), ...(attachmentsRoot ? { attachmentsRoot } : {}) }, null, 2) }];
      if (comment.snapshot) {
        try {
          // review folders can come from elsewhere: never read outside <review>/snapshots, and only hand over real JPEGs
          const file = insideReview(dir, comment.snapshot, "snapshots");
          if (!file) throw new Error("snapshot path escapes the review folder");
          const jpeg = await fs.readFile(file);
          if (jpeg.length < 3 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) throw new Error("not a JPEG");
          content.push({ type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" });
        } catch {
          content.push({ type: "text", text: `(snapshot ${comment.snapshot} is missing on disk)` });
        }
      }
      return { content };
    },
  );

  tool(
    "frameback_get_script",
    "The script frozen for this review's version (what the reviewer saw): sections with ranges and text, guidelines, decisions, animations, directions, plus status (ok | stale | unverified) and warnings. Returns { script: null } when the review has none.",
    { review: reviewArg },
    async ({ review }) => {
      const dir = await reviewDirOf(review);
      const frozen = await readFrozenScript(dir);
      if (!frozen) return text({ script: null, note: "no script is frozen for this review" });
      return text({ status: frozen.info?.status ?? null, warnings: frozen.info?.warnings ?? frozen.warnings, script: frozen.script });
    },
  );

  tool(
    "frameback_update_comment",
    "Update the agent-owned fields of a comment (status, plan, reply, appliedIn, proposal). Never changes human fields or the frozen script.",
    {
      review: reviewArg,
      id: z.string().regex(/^c-\d{4,}$/),
      status: AgentStatus.optional(),
      plan: z.string().nullable().optional().describe("What you intend to do / did, one or two sentences"),
      reply: z.string().nullable().optional().describe("Short note shown to the human on the card"),
      appliedIn: z.string().nullable().optional().describe("Stem of the video version where the change landed"),
      seenRevision: z.number().int().min(0).nullable().optional().describe("Human revision you acted on (default: the last one these tools gave you, else the current one). If the reviewer edited it since, the new text comes back in edited and the comment stays open"),
      seenMessages: z.number().int().min(0).optional().describe("Messages of the thread you have read when setting the status (default: the ones these tools gave you; more than there are is refused). What the reviewer wrote later is not covered: it comes back in notCovered and the comment stays open"),
      proposal: ProposalInput.nullable().optional().describe(
        "Script change proposal for the NEXT version: {target:{kind,id,field?}, before, after}. kind: text (field title|purpose|text, needs a section id) | section | animation | decision | guideline | direction. before = the current text copied exactly from the frozen script (or an exact part; \"\" = addition), else it is rejected. Rewriting bumps its revision; null removes it.",
      ),
    },
    async ({ review, id, ...patch }) => {
      const dir = await reviewDirOf(review);
      const c = await updateCommentAgent(dir, id, patch);
      const notCovered = uncoveredMessages(c);
      const edited = isStale(c) ? { revision: c.human.revision, body: c.body } : undefined;
      if (!edited && !notCovered.length) {
        await noteDelivered(dir, [{ id, revision: c.human.revision }]);
        return text(compactComment(c));
      }
      await noteDelivered(dir, [givenOf(c)]);
      const what = [edited && "edited the comment (edited)", notCovered.length && "wrote more (notCovered)"].filter(Boolean).join(" and ");
      return text({ ...compactComment(c), ...(edited ? { edited } : {}), ...(notCovered.length ? { notCovered } : {}), note: `The reviewer ${what} and you had not read it, so the comment stays open. Once it is done too, set the status again with seenRevision ${c.human.revision} and seenMessages ${c.thread.length}.` });
    },
  );

  tool(
    "frameback_reply",
    "Append an agent message to a comment's thread. Informative by default (\"done, I cut it\"): it never blocks the reviewer. Pass asks: true only for a real question that needs the reviewer's answer (usually together with status needs_info). Deliver files (prototypes, graphic variations, a draft) with attachments: the reviewer previews them inside Frameback (phone included) and can answer about one; their answer arrives as thread.message with data.about = {path, label}. With no comment to answer, pass general: true instead of id to open a message of your own at review level.",
    {
      review: reviewArg,
      id: z.string().regex(/^c-\d{4,}$/).optional().describe("The comment to answer; omit it with general: true"),
      general: z.boolean().optional().describe("true = open a new message of your own about the whole video (no id)"),
      text: z.string().min(1),
      asks: z.boolean().optional().describe("true = a question waiting for the reviewer's answer; default false = informative"),
      attachments: z
        .array(
          z.object({
            path: z.string().min(1).describe("File inside the project folder (or the video's folder for a loose video): relative to it, relative to the MCP root, or absolute"),
            label: z.string().max(200).optional().describe("Short caption, e.g. \"B · more contrast\""),
            kind: AttachmentKind.optional().describe("image | video | audio | text | pdf | other (default: from the extension)"),
          }),
        )
        .max(12)
        .optional()
        .describe("Files delivered with the message (max 12). Never hidden files, review/ internals or files outside the project."),
    },
    async ({ review, id, general, text: message, asks, attachments }) => {
      const dir = await reviewDirOf(review);
      const c = await agentReply(dir, { commentId: id, general: general === true, text: message, asks: asks === true, attachments: attachments ?? [], cwd: root });
      await noteDelivered(dir, [{ id: c.id, messages: c.thread.length }]);
      return text({ id: c.id, openedBy: c.openedBy ?? null, thread: c.thread, attachmentsRoot: await attachmentRoot(dir).catch(() => null) });
    },
  );

  tool(
    "frameback_set_review_state",
    "Move the review to processing (you started working), delivered (a new version is ready) or closed. With nothing to change, give it back: reviewing + note (the reason, shown to the reviewer).",
    {
      review: reviewArg,
      state: z.enum(["processing", "delivered", "closed", "reviewing"]),
      note: z.string().optional().describe("Why there is nothing to change; required with reviewing, ignored otherwise"),
      nextVideo: z.string().optional().describe("Path of the new video version; required with delivered and it must exist"),
      force: z.boolean().optional().describe("Skip the state-machine checks (processing only after submit, delivered only after processing, closed is final)"),
    },
    async ({ review, state, note, nextVideo, force }) => {
      const dir = await reviewDirOf(review);
      const r = state === "reviewing" ? await returnReview(dir, note ?? "") : await setReviewState(dir, state, { nextVideo: nextVideo ? path.resolve(root, nextVideo) : undefined, force });
      return text({ id: r.id, state: r.state, round: r.round, nextVideo: r.nextVideo ?? null });
    },
  );

  tool(
    "frameback_deliver_final",
    "BL-164: after the owner approved a DRAFT (event review.final_requested), deliver its full-quality render: a newer version of the same piece whose timeline sidecar has the same montage and names the draft in renderOf. Frameback checks it (montage, duration, larger size) and opens it as the next review for the owner to approve as final; refused with a reason otherwise (nothing written).",
    { file: z.string().describe("The full-quality render (absolute, or relative to the server root)") },
    async ({ file }) => {
      const { deliverFullRenderAt, FinalError } = await import("../server/finals.js");
      try {
        const out = await deliverFullRenderAt(path.resolve(root, file));
        return text({ ready: true, file: out.file, draft: out.draft, review: out.review, note: "checked; the owner watches it in its review and approves it as final there" });
      } catch (e) {
        throw e instanceof FinalError ? new Error(`${e.code}: ${e.message}`) : e;
      }
    },
  );

  tool(
    "frameback_wait_for_events",
    `Long-poll for new review events (seq > sinceSeq). Waits for the review to exist. Returns { events, lastSeq, timedOut, reviewExists, reviewDir }; pass lastSeq back as sinceSeq. A sinceSeq beyond the log end is clamped to the real lastSeq (reset: true). Asset reviews (EP-004): comment.created data carries target (image: id + variant, or copy: platform + quote), region and request; choice.set is the reviewer's pick (data.variant). Comment events carry data.scope: "video" for a general comment about the whole video (no time, no target), null otherwise.`,
    {
      review: reviewArg,
      sinceSeq: z.number().int().min(0).default(0),
      timeoutSec: z.number().min(1).max(MAX_WAIT_SEC).default(60),
      types: z.array(EventType).optional().describe("Only return these event types"),
      actors: z.array(Actor).optional().describe("Only return events written by these actors, e.g. [\"human\",\"system\"] to skip your own echoes"),
    },
    async ({ review, sinceSeq, timeoutSec, types, actors }, signal) => {
      const dir = await resolveReviewDir(path.resolve(root, review));
      const deadline = Date.now() + timeoutSec * 1000;
      let cursor = sinceSeq;
      let reset = false;
      const end = await lastSeq(dir);
      if (cursor > end) {
        // a stale or foreign cursor would silently skip every event up to it
        cursor = end;
        reset = true;
      }
      // presence (BL-077): `.cursors/mcp.json` says an MCP agent polls this review and how far it has read; it counts as
      // listening for MCP_TTL_MS after the last write (the agent works between calls). Only once the review exists.
      let beatAt = 0;
      const beat = async (force = false) => {
        if (!force && Date.now() - beatAt < HEARTBEAT_MS) return;
        beatAt = Date.now();
        if (!(await reviewExists(dir))) return;
        await writeCursorFile(dir, MCP_CURSOR, { seq: cursor, kind: "mcp", heartbeatAt: new Date().toISOString(), ttlMs: MCP_TTL_MS }).catch(() => {});
      };
      for (;;) {
        await beat();
        const fresh: Event[] = await readEvents(dir, cursor);
        if (fresh.length) {
          cursor = fresh[fresh.length - 1].seq;
          const events = fresh.filter((e) => (!types || types.includes(e.type)) && (!actors || actors.includes(e.actor)));
          if (events.length) await beat(true);
          if (events.length) await noteDeliveredEvents(dir, events);
          if (events.length) return text({ events, lastSeq: cursor, timedOut: false, reviewExists: true, reviewDir: dir, ...(reset ? { reset } : {}) });
        }
        if (Date.now() >= deadline || signal.aborted) {
          await beat(true);
          const exists = await reviewExists(dir);
          return text({
            events: [], lastSeq: cursor, timedOut: true, reviewExists: exists, reviewDir: dir, ...(reset ? { reset } : {}),
            ...(exists ? {} : { warning: `no review found at ${dir}; check the path (it may not exist yet)` }),
          });
        }
        await sleep(POLL_MS, signal);
      }
    },
  );

  tool(
    "frameback_export",
    "Export the whole review as Markdown (default) or JSON, ready to read in one go.",
    { review: reviewArg, format: z.enum(["md", "json"]).default("md") },
    async ({ review, format }) => {
      const dir = await reviewDirOf(review);
      const given = (await listComments(dir, { includeDeleted: true })).map(givenOf);
      const out = text(await exportReview(dir, format));
      await noteDelivered(dir, given);
      return out;
    },
  );

  return server;
}

/** Cursor name of the MCP long-poll's presence file (`<reviewDir>/.cursors/mcp.json`). */
export const MCP_CURSOR = "mcp";

/** Start the MCP server on stdio and resolve once connected. */
export async function startMcpServer(opts: McpServerOptions = {}): Promise<void> {
  await createMcpServer(opts).connect(new StdioServerTransport());
}
