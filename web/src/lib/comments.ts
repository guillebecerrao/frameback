/** Pure helpers over comments: filtering, labels, counts. */
import { awaitsAnswer, hasNewMessage, isOpenComment, isStale } from "@core/review-tally";
export { isStale };
import type { AgentStatus, Category, Comment, Priority, ReviewState } from "@core/schema";

export const AGENT_LABEL: Record<AgentStatus, string> = {
  pending: "Pending",
  acknowledged: "Acknowledged",
  in_progress: "In progress",
  prepared: "Prepared",
  applied: "Applied",
  needs_info: "Needs info",
  declined: "Declined",
};

export const CATEGORY_ICON: Record<Category, string> = {
  cut: "✂", transition: "⇄", framing: "▢", color: "◐", motion: "↯", audio: "♪",
  caption: "Aa", broll: "▤", element: "◇", pacing: "⏱", other: "•",
};

export const PRIORITY_LABEL: Record<Priority, string> = { must: "Must", should: "Should", nit: "Nit" };

export type FilterId = "all" | "needs_action" | "prepared" | "applied" | "needs_info" | "to_verify";

export const FILTERS: { id: FilterId; label: string }[] = [
  { id: "all", label: "All" },
  { id: "needs_action", label: "Needs action" },
  { id: "prepared", label: "Prepared" },
  { id: "applied", label: "Applied" },
  { id: "needs_info", label: "Needs info" },
  { id: "to_verify", label: "To verify" },
];

/** Carried over from a previous version and still waiting for the human to verify or reopen it. */
export function needsVerification(c: Comment): boolean {
  return c.carriedFrom != null && c.human.status === "open" && (c.agent.status === "applied" || c.agent.appliedIn != null);
}

/** BL-141: the human may say whether it is done: what was carried over, and what was asked and applied in this same version. */
export function canVerify(c: Comment, state: ReviewState): boolean {
  return needsVerification(c) || (state === "reviewing" && c.human.status === "open" && c.agent.status === "applied" && c.openedBy !== "agent" && !isStale(c));
}

/** Carried over from a previous version but the agent never applied it, so there is nothing to verify yet. */
export function isCarriedOpen(c: Comment): boolean {
  return c.carriedFrom != null && c.human.status === "open" && !needsVerification(c);
}

/** The human is done with it: verified or resolved by hand. */
export function isResolved(c: Comment): boolean {
  return c.human.status === "verified" || c.human.status === "resolved_by_human";
}

/** Splits comments into the active list and the resolved group (each in the given order). */
export function partitionResolved(comments: Comment[]): { active: Comment[]; resolved: Comment[] } {
  const active: Comment[] = [];
  const resolved: Comment[] = [];
  for (const c of comments) (isResolved(c) ? resolved : active).push(c);
  return { active, resolved };
}

/** First non-empty line of a comment body, for compact rows. */
export function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
}

export function isAlive(c: Comment): boolean {
  return c.human.status !== "deleted";
}

/**
 * The agent asked something the human has not answered yet. Same rule as `isUnansweredQuestion` in core/store (BL-073):
 * only `needs_info` or an explicit question (`asks: true`) counts; an informative agent reply never does.
 */
export function hasUnansweredQuestion(c: Comment): boolean {
  if (c.openedBy === "agent" && isResolved(c)) return false; // closed without an answer (BL-158)
  return awaitsAnswer(c);
}

/** The human answered, or wrote while the agent worked, and the agent has not picked it up yet. */
export function isAnsweredWaiting(c: Comment): boolean {
  return hasNewMessage(c) || (c.agent.status === "needs_info" || c.openedBy === "agent") && c.thread[c.thread.length - 1]?.author === "human";
}

const ACTION_STATUSES: AgentStatus[] = ["pending", "acknowledged", "in_progress", "needs_info"];

export function matchesFilter(c: Comment, f: FilterId): boolean {
  // BL-158: a message the agent opened is not work that it prepared or applied; only what is open in it counts
  if (c.openedBy === "agent" && f !== "all") return isOpenComment(c) && f === (hasUnansweredQuestion(c) ? "needs_info" : "needs_action");
  switch (f) {
    case "all": return true;
    case "needs_action": return ACTION_STATUSES.includes(c.agent.status) || isStale(c) || hasNewMessage(c);
    case "prepared": return c.agent.status === "prepared";
    case "applied": return c.agent.status === "applied";
    case "needs_info": return hasUnansweredQuestion(c) && c.agent.status === "needs_info";
    case "to_verify": return needsVerification(c);
  }
}

export function filterCounts(comments: Comment[]): Record<FilterId, number> {
  const out = {} as Record<FilterId, number>;
  for (const { id } of FILTERS) out[id] = comments.filter((c) => matchesFilter(c, id)).length;
  return out;
}

/** BL-080: a general comment about the whole video (anchor `scope: "video"`: no time, no target, no timeline marker). */
export function isGeneral(c: Comment): boolean {
  return c.anchor.scope === "video";
}

/** General comments (whole video) are pinned first; comments anchored only to the script (no time) sort after all timed ones. */
export function sortByTime(comments: Comment[]): Comment[] {
  const key = (c: Comment) => (isGeneral(c) ? Number.NEGATIVE_INFINITY : c.anchor.time?.start ?? Number.POSITIVE_INFINITY);
  return [...comments].sort((a, b) => key(a) - key(b) || a.id.localeCompare(b.id));
}

/** Start time of a comment's anchor; 0 when it is anchored only to the script (no time). */
export function anchorStart(c: Comment): number {
  return c.anchor.time?.start ?? 0;
}

export function spanOf(c: Comment): { start: number; end: number } {
  const { start, end } = c.anchor.time ?? { start: 0, end: null };
  return { start, end: end != null && end > start ? end : start };
}

/** Whether the comment's anchor is "active" at time t (points get a small tolerance). */
export function coversTime(c: Comment, t: number, pointTolerance = 0.5): boolean {
  const { start, end } = spanOf(c);
  return end > start ? t >= start - 1e-3 && t <= end + 1e-3 : Math.abs(t - start) <= pointTolerance;
}

export function upsertComment(list: Comment[], c: Comment): Comment[] {
  if (!isAlive(c)) return list.filter((x) => x.id !== c.id);
  const i = list.findIndex((x) => x.id === c.id);
  if (i === -1) return [...list, c];
  const next = list.slice();
  next[i] = c;
  return next;
}

export const canEdit = (state: ReviewState): boolean => state === "reviewing";
