/** Human-readable one-line renderings used by `watch --text` and `list`. */
import { formatRequest, formatSpan, formatTarget, fromReview, hasNewMessage, isReplyToAgent, isStale, terminalSafe, WHOLE_VIDEO, type Comment, type Event } from "../core/index.js";

export function truncate(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const quote = (text: string) => `"${truncate(text)}"`;

type Data = Record<string, any>;

/** `text s-hook/text "Every review round…" → "Every extra round…"` */
function proposalText(p: Data): string {
  const t = p.target ?? {};
  return `${t.kind} ${t.id}${t.field ? `/${t.field}` : ""} ${quote(String(p.before ?? ""))} → ${quote(String(p.after ?? ""))}`;
}

function commentSummary(d: Data, reviewDir: string): string {
  const parts: string[] = [];
  if (d.priority || d.category) parts.push(`[${[d.priority, d.category].filter(Boolean).join("/")}]`);
  if (d.scope === "video") parts.push(WHOLE_VIDEO);
  if (d.time) parts.push(formatSpan(d.time));
  if (d.target) parts.push(formatTarget(d.target));
  if (d.region) parts.push(`region(${d.region.shape})`);
  if (d.entity) parts.push(`entity(${d.entity.track}/${d.entity.id})`);
  // EP-004: `request(variants x3 from b)`
  if (d.request?.kind === "cover") parts.push(`request(cover ${d.request.basedOn ? `use ${d.request.basedOn}` : "none"})`); // BL-105
  else if (d.request?.kind === "unmute") parts.push(`request(${formatRequest(d.request)})`); // BL-163
  else if (d.request?.kind) parts.push(`request(${d.request.kind} x${d.request.count}${d.request.basedOn ? ` from ${d.request.basedOn}` : ""})`);
  if (d.body) parts.push(quote(d.body));
  if (d.snapshot) parts.push(`snapshot=${fromReview(reviewDir, d.snapshot)}`);
  return parts.join(" ");
}

/** BL-137: the owner wrote this version of the post text. */
function editedBy(d: Record<string, unknown>): string {
  const e = d.edited as { by?: unknown; from?: unknown } | undefined;
  return e?.by ? ` edited by the ${e.by} from ${e.from}` : "";
}

/** e.g. `#12 comment.created c-0007 [must/framing] 00:12.48–00:15.20 region(rect) "Center the speaker…" snapshot=/…/c-0007.jpg` */
export function formatEventText(ev: Event, reviewDir: string): string {
  const d: Data = ev.data ?? {};
  const head = [`#${ev.seq}`, ev.type];
  if (ev.commentId) head.push(ev.commentId);
  let detail = "";
  switch (ev.type) {
    case "comment.created":
      detail = commentSummary(d, reviewDir);
      break;
    case "comment.updated":
      detail = `${commentSummary(d, reviewDir)} changed=${(d.fields ?? []).join(",")} rev=${d.revision}`;
      break;
    case "comment.carried":
      detail = `${commentSummary(d, reviewDir)} carried-from=${d.from?.review}/${d.from?.id} agent=${d.agentStatus} (verify)`;
      break;
    case "comment.deleted":
      detail = d.body ? `${quote(d.body)}` : "";
      break;
    case "comment.human_status":
      detail = `human=${d.status}`;
      break;
    case "comment.agent_status":
      detail = [
        `agent=${d.status}`, d.plan ? `plan=${quote(d.plan)}` : "", d.reply ? `reply=${quote(d.reply)}` : "", d.appliedIn ? `applied-in=${d.appliedIn}` : "",
        d.proposalChanged ? (d.proposal ? `proposal=rev${d.proposal.revision} ${proposalText(d.proposal)}` : "proposal=removed") : "",
      ]
        .filter(Boolean)
        .join(" ");
      break;
    case "comment.proposal_accepted":
      detail = `proposal accepted rev=${d.revision} ${proposalText(d)}`;
      break;
    case "thread.message":
      detail = [
        `${d.author}${d.opened ? " (new message)" : ""}${d.asks ? " asks" : ""}: ${quote(String(d.text ?? ""))}`,
        Array.isArray(d.attachments) && d.attachments.length ? `files=${(d.attachments as { path: string }[]).map((a) => a.path).join(",")}` : "",
        d.author === "human" && d.message ? `message=${d.message}` : "",
        d.about && typeof d.about === "object" ? `about=${(d.about as { path: string }).path}` : "",
      ].filter(Boolean).join(" ");
      break;
    case "review.opened":
      detail = `video=${d.video}${d.subject && d.subject !== "video" ? ` subject=${d.subject}` : ""}${editedBy(d)}`;
      break;
    case "review.options_changed":
      detail = Object.entries((d.options ?? {}) as Record<string, boolean>).map(([id, on]) => `${id}=${on ? "on" : "off"}`).join(" ");
      break;
    case "review.volumes_changed":
      detail = Object.entries((d.volumes ?? {}) as Record<string, number>).map(([id, db]) => `${id}=${db}dB`).join(" ");
      break;
    case "choice.set":
      // EP-004 (BL-058): the reviewer chose a variant ("go with B"), not an approval
      detail = `${d.variant ? `variant=${d.variant}` : "choice cleared"}${d.previous ? ` (was ${d.previous})` : ""}`;
      break;
    case "review.submitted":
      detail = `counts=${JSON.stringify(d.counts ?? {})} round=${d.round ?? 1}`;
      break;
    case "review.final_approved":
      detail = `final=${d.file}`;
      break;
    case "review.final_reopened":
      detail = `reopened for changes; ${d.file} stays the final until another version is approved`;
      break;
    case "review.final_kept":
      detail = `kept as final (${d.file}); ${d.openComments ?? 0} open comment(s) are not to be worked on`;
      break;
    case "review.state":
      detail = [`state=${d.state}`, d.nextVideo ? `next=${d.nextVideo}` : "", d.reopened ? `reopened round=${d.round}` : "", d.returned ? "returned by the agent: nothing to change" : ""].filter(Boolean).join(" ") + editedBy(d);
      break;
  }
  return terminalSafe([...head, detail].filter(Boolean).join(" ")); // BL-063: reviewer text never drives the terminal
}

/** One row of `frameback list`. */
export function formatCommentRow(c: Comment, reviewDir: string): string {
  const flags = [c.openedBy === "agent" ? (isReplyToAgent(c) ? "agent-message(replied)" : "agent-message") : "", isStale(c) ? "STALE" : "", c.openedBy !== "agent" && hasNewMessage(c) ? "new-message" : "", c.carriedFrom ? "carried" : "", c.human.status !== "open" ? `human=${c.human.status}` : ""].filter(Boolean);
  const withTarget = c.anchor.time && c.anchor.target ? ` ${formatTarget(c.anchor.target)}` : "";
  const region = c.anchor.region && !c.anchor.time ? ` region(${c.anchor.region.shape})` : "";
  const request = c.request ? ` request(${formatRequest(c.request)})` : "";
  const snapshot = c.snapshot ? ` snapshot=${fromReview(reviewDir, c.snapshot)}` : "";
  const row = [
    c.id,
    c.anchor.scope === "video" ? WHOLE_VIDEO : c.anchor.time ? formatSpan(c.anchor.time) : c.anchor.target ? formatTarget(c.anchor.target) : formatSpan(undefined),
    c.priority,
    c.action ? `${c.category}/${c.action}` : c.category,
    `agent=${c.agent.status}`,
    ...flags,
    quote(c.body),
  ].join("  ") + withTarget + region + request + snapshot;
  return terminalSafe(row);
}
