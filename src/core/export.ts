/** Markdown / JSON export of a review for agents. */
import {
  countComments,
  exists,
  fromReview,
  isStale,
  lastSeq,
  listComments,
  withSourceTimes,
  readReview,
  videoPathOf,
} from "./store.js";
import { hasNewMessage, isReplyToAgent } from "./review-tally.js";
import type { Comment, CommentRequest, Review, ScriptTarget } from "./schema.js";

/**
 * Text bound for a terminal or an agent's context (BL-063): C0/C1 control characters other than TAB and LF (ESC/CSI/OSC
 * sequences, CR, BEL, backspace…) and the bidi override/isolate characters become visible `\u001b`-style escapes, so text
 * written by a reviewer (comment bodies, replies, quotes) cannot drive the terminal of `frameback watch --text`, `show`,
 * `list` or `export`: no hidden text, no rewritten lines, no clipboard or title escapes. CRLF becomes LF. Pure.
 */
export function terminalSafe(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** `mm:ss.cc` (minutes keep growing past 59). */
export function formatTimecode(seconds: number): string {
  const total = Math.round(Math.max(0, seconds) * 100);
  const cs = total % 100;
  const s = Math.floor(total / 100) % 60;
  const m = Math.floor(total / 6000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(m)}:${pad(s)}.${pad(cs)}`;
}

/** `--:--.--` when the anchor has no time (anchored only to the script). */
export function formatSpan(time: Comment["anchor"]["time"]): string {
  if (!time) return "--:--.--";
  return time.end != null ? `${formatTimecode(time.start)}–${formatTimecode(time.end)}` : formatTimecode(time.start);
}

/** Token used in text renderings for a general comment about the whole video (anchor `scope: "video"`, BL-080). */
export const WHOLE_VIDEO = "whole-video";

/**
 * Short readable form of a script target: `§s-hook "costs you a day"` for sections / text / transcript, and
 * `decision d-001` for the other kinds; EP-004: `cover-9x16/b` (image) and `copy instagram "quote"`. `missing` is flagged (the object is gone in this version's script).
 */
export function formatTarget(t: ScriptTarget | null | undefined, maxQuote = 80): string {
  if (!t) return "";
  const flat = t.quote ? t.quote.replace(/\s+/g, " ").trim() : "";
  const q = flat ? ` "${flat.length > maxQuote ? `${flat.slice(0, maxQuote - 1)}…` : flat}"` : "";
  const head =
    t.kind === "section" || t.kind === "text" || t.kind === "transcript"
      ? `§${t.id}`
      : t.kind === "image"
        ? `${t.id}/${t.variant ?? "?"}` // EP-004: `cover-9x16/b` (a region is printed by the caller)
        : `${t.kind} ${t.id}`; // copy: `copy instagram "quote"`
  return `${head}${q}${t.missing ? " (missing in this version)" : ""}`;
}

/**
 * `variants x3 based on b` (EP-004); BL-101: `generate cover-9x16`, `redo cover-9x16 from scratch`,
 * `redo cover-9x16 on top of <stem>`, optionally `· comments of <review>`: what the reviewer asks the agent to produce.
 */
export function formatRequest(r: CommentRequest | null | undefined): string {
  if (!r) return "";
  const art = r.artifact ? ` ${r.artifact}` : "";
  const comments = r.reviewId ? ` · comments of ${r.reviewId}` : "";
  if (r.kind === "variants") return `variants x${r.count}${art}${r.basedOn ? ` based on ${r.basedOn}` : ""}${comments}`;
  if (r.kind === "generate") return `generate${art}${comments}`;
  // BL-105: the video should carry this cover (first frame + cover art), or none
  if (r.kind === "cover") return r.basedOn ? `cover${art} use ${r.basedOn} as the video's cover` : `cover${art} no cover`;
  // BL-163: do not mute a speaker in the whole piece or in a stretch
  if (r.kind === "unmute") {
    const who = r.speaker ?? "every speaker";
    return r.scope === "range" ? `unmute ${who} ${formatSpan({ start: r.start ?? 0, end: r.end ?? null })}` : `unmute ${who} in the whole piece`;
  }
  return `redo${art} ${r.from === "scratch" ? "from scratch" : `on top of ${r.basedOn ?? "?"}`}${comments}`;
}

/**
 * One-line view of an asset review for agents (EP-004): `image-set cover-9x16 · variants a,b,c · choice b`, or `post text`.
 * Null for a video review.
 */
export function describeAsset(review: Pick<Review, "subject" | "choice">): string | null {
  const s = review.subject;
  if (!s || s.kind === "video") return null;
  if (s.kind === "post") return "post text (blocks: reviewer comments target copy <block>)";
  return `image-set ${s.artifact} · variants ${s.variants.map((v) => v.id).join(",")} · ${review.choice ? `choice ${review.choice.variant}` : "no choice yet"}`;
}

/** BL-158: what a message the agent opened is, for agents: not feedback, unless the reviewer answered it. Null for a comment. */
export function messageLabel(c: Comment): string | null {
  if (c.openedBy !== "agent") return null;
  return isReplyToAgent(c) ? "message opened by the agent: the reviewer replied (set it to applied once done)" : "message opened by the agent";
}

type Group = "messages" | "needs_action" | "prepared" | "applied" | "declined";

const GROUPS: { id: Group; title: string }[] = [
  { id: "needs_action", title: "Needs action" },
  { id: "prepared", title: "Prepared" },
  { id: "applied", title: "Applied" },
  { id: "messages", title: "Messages from the agent (nothing to do)" },
  { id: "declined", title: "Declined / deleted" },
];

function groupOf(c: Comment): Group {
  if (c.human.status === "deleted" || (c.agent.status === "declined" && !hasNewMessage(c))) return "declined";
  if (c.openedBy === "agent") return isReplyToAgent(c) ? "needs_action" : "messages";
  if (isStale(c) || hasNewMessage(c) || c.human.status === "reopened") return "needs_action";
  switch (c.agent.status) {
    case "prepared":
      return "prepared";
    case "applied":
      return "applied";
    default:
      return "needs_action"; // pending | acknowledged | in_progress | needs_info
  }
}

export async function exportReview(reviewDir: string, format: "md" | "json" = "md"): Promise<string> {
  const review = await readReview(reviewDir);
  const comments = await withSourceTimes(reviewDir, await listComments(reviewDir, { includeDeleted: true }));
  const counts = await countComments(reviewDir);
  const video = await videoPathOf(reviewDir);

  if (format === "json") {
    const items = comments.map((c) => ({
      ...c,
      group: groupOf(c),
      stale: isStale(c),
      snapshotPath: c.snapshot ? fromReview(reviewDir, c.snapshot) : null,
    }));
    return JSON.stringify({ review, videoPath: video, lastSeq: await lastSeq(reviewDir), counts, comments: items }, null, 2) + "\n";
  }

  const lines: string[] = [
    `# Review: ${review.id}`,
    "",
    `- Video: ${video}`,
    `- State: ${review.state} (round ${review.round})`,
    `- Comments: ${counts.total} total · ${counts.pending} pending · ${counts.prepared} prepared · ${counts.applied} applied · ${counts.reopened} reopened · ${counts.needs_info} needs info · ${counts.must} must${counts.messages ? ` · ${counts.messages} opened by the agent (messages)` : ""}`,
  ];
  const asset = describeAsset(review);
  if (asset) lines.push(`- Asset: ${asset}`);
  if (review.previous) lines.push(`- Previous version: ${review.previous}`);
  if (review.nextVideo) lines.push(`- Next version: ${fromReview(reviewDir, review.nextVideo)}`);

  for (const group of GROUPS) {
    const inGroup = comments.filter((c) => groupOf(c) === group.id);
    if (!inGroup.length) continue;
    lines.push("", `## ${group.title} (${inGroup.length})`);
    for (const c of inGroup) lines.push("", ...(await renderComment(reviewDir, c)));
  }
  if (!comments.length) lines.push("", "_No comments yet._");
  return terminalSafe(lines.join("\n") + "\n");
}

/** Markdown block for one comment (used by the export and by `frameback show`). */
export async function renderComment(reviewDir: string, c: Comment): Promise<string[]> {
  const a = c.anchor;
  const head = [c.id, a.scope === "video" ? "Whole video (general comment)" : a.time ? formatSpan(a.time) : a.target ? formatTarget(a.target) : formatSpan(a.time), c.priority, c.action ? `${c.category}/${c.action}` : c.category];
  const out = [`### ${head.join(" · ")}`, ""];
  const flags = [messageLabel(c), isStale(c) ? "STALE (the reviewer edited this after the agent acted)" : null, c.openedBy !== "agent" && hasNewMessage(c) ? "NEW MESSAGE (the reviewer wrote in the thread and the agent had not read it)" : null, c.carriedFrom ? `carried from ${c.carriedFrom.review}/${c.carriedFrom.id} — verify` : null, c.human.status !== "open" ? `human: ${c.human.status}` : null]
    .filter(Boolean);
  if (flags.length) out.push(`**${flags.join(" · ")}**`, "");
  out.push(c.body.trim());
  const meta: string[] = [];
  if (a.scope === "video") meta.push("- Scope: whole video (general comment: no time, no script target)");
  if (a.region) {
    meta.push(
      a.region.shape === "rect"
        ? `- Region: rect x=${a.region.x} y=${a.region.y} w=${a.region.w} h=${a.region.h} (normalized, top-left origin)`
        : `- Region: point x=${a.region.x} y=${a.region.y} (normalized, top-left origin)`,
    );
  }
  if (a.entity) meta.push(`- Entity: ${a.entity.label ?? a.entity.id} (${a.entity.track}/${a.entity.id}, ${a.entity.type})`);
  if (a.source) meta.push(`- Source: ${a.source.name} @ ${a.source.time}s`);
  if (a.transcript) meta.push(`- Transcript: "${a.transcript}"`);
  if (a.target) {
    const t = a.target;
    meta.push(`- Script: ${t.kind} ${t.id}${t.label ? ` (${t.label})` : ""}${t.scriptVersion != null ? ` · v${t.scriptVersion}` : ""}${t.missing ? " · missing in this version" : ""}`);
    if (t.quote) meta.push(`- Quote: "${t.quote.replace(/\s+/g, " ").trim()}"`);
  }
  if (c.request) meta.push(`- Request: ${formatRequest(c.request)}${c.request.kind === "variants" ? " (deliver them as new files of this version's artifact, then reply with the files)" : c.request.kind === "cover" ? " (regenerate the video with this cover; set `cover` and `coverFrames` in its timeline sidecar)" : c.request.kind === "unmute" ? " (do not mute that microphone there: render the next version without it and drop it from `muted` in its timeline sidecar)" : ""}`);
  if (c.snapshot) meta.push(`- Snapshot: ${await snapshotPath(reviewDir, c.snapshot)}`);
  meta.push(`- Agent: ${c.agent.status}${c.agent.appliedIn ? ` (applied in ${c.agent.appliedIn})` : ""}`);
  if (c.agent.plan) meta.push(`- Plan: ${c.agent.plan}`);
  if (c.agent.reply) meta.push(`- Reply: ${c.agent.reply}`);
  const prop = c.agent.proposal;
  if (prop) {
    const flat = (s: string) => `"${s.replace(/\s+/g, " ").trim()}"`;
    const accepted = c.human.acceptedProposal?.revision === prop.revision;
    meta.push(`- Proposal (rev ${prop.revision}${accepted ? ", ACCEPTED: record it as a decision in the next version" : ", not accepted yet"}): ${prop.target.kind} ${prop.target.id}${prop.target.field ? `/${prop.target.field}` : ""} ${flat(prop.before)} → ${flat(prop.after)}`);
  }
  out.push("", ...meta);
  if (c.thread.length) {
    out.push("", "Thread:");
    for (const m of c.thread) {
      const files = m.attachments?.length ? ` [files: ${m.attachments.map((a) => (a.label ? `${a.path} (${a.label})` : a.path)).join(", ")}]` : "";
      const about = m.about ? ` [about: ${m.about.path}${m.about.label ? ` (${m.about.label})` : ""}]` : "";
      out.push(`- **${m.author}**${about}: ${m.text.trim().replace(/\n/g, " ")}${files}`);
    }
  }
  return out.map(terminalSafe);
}

async function snapshotPath(reviewDir: string, rel: string): Promise<string> {
  const abs = fromReview(reviewDir, rel);
  return (await exists(abs)) ? abs : `${abs} (missing)`;
}
