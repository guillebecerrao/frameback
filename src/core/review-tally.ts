/**
 * BL-123: what a review's comments ask of the owner, for the Review list. Pure (no fs: the web UI may import it), and
 * built only on the existing comment states (PROTOCOL §3, §7): nothing new is stored.
 *
 * - `resolved`: the human is done with it (verified / resolved by hand) or the agent applied it and nothing is left to
 *   verify on this version.
 * - `open`: `isOpenComment`; a message of the agent that asks nothing is not (BL-158).
 * - `toVerify`: carried over from the previous version, applied there, still `open` here: the owner checks it (§7 "verify").
 * - `toAnswer`: the agent asked and the human has not answered (same rule as `isUnansweredQuestion` in store.ts, BL-073).
 * - `toProcess`: comments the owner wrote on a review still `reviewing` that no agent touched yet (agent `pending`): they
 *   reach the agent when the owner presses Process review.
 */
import type { Comment, ReviewState } from "./schema.js";

export interface ReviewTally {
  /** live comments (deleted ones excluded) */
  total: number;
  /** `isOpenComment` */
  open: number;
  resolved: number;
  toVerify: number;
  toAnswer: number;
  toProcess: number;
  /** BL-139: since when `toAnswer` / `toProcess` wait on the owner (the oldest one); null = nothing waits or no time is known */
  needsSince: string | null;
}

type TallyComment = Pick<Comment, "human" | "agent" | "thread" | "carriedFrom"> & Partial<Pick<Comment, "request" | "createdAt" | "openedBy">>;

/**
 * BL-136: the live notice of an asset request (PROTOCOL §10.9) sits in the video's review but is work on a cover or a
 * text: the request file counts, for its asset. A `cover` request is not one: it re-renders the video.
 */
export const isAssetNotice = (c: Partial<Pick<Comment, "request">>): boolean => !!c.request?.requestId && c.request.kind !== "cover";

const isLiveForHuman = (c: Pick<Comment, "human">) => c.human.status === "open" || c.human.status === "reopened";

/** Carried from the previous version, applied there, waiting for the human to verify or reopen it (UI: "verify"). */
export function awaitsVerification(c: TallyComment): boolean {
  return c.carriedFrom != null && c.human.status === "open" && (c.agent.status === "applied" || c.agent.appliedIn != null);
}

const lastOfHuman = (c: Pick<Comment, "thread">): number => c.thread.map((m) => m.author).lastIndexOf("human");

/**
 * The agent asked something the human has not answered yet (BL-073; the same rule as `isUnansweredQuestion`). In a message that
 * the agent opened, what it adds after its question does not answer it.
 */
export function awaitsAnswer(c: Pick<Comment, "thread" | "agent"> & Partial<Pick<Comment, "openedBy">>): boolean {
  const last = c.thread[c.thread.length - 1];
  if (c.openedBy === "agent" && c.thread.slice(lastOfHuman(c) + 1).some((m) => m.asks === true)) return true;
  if (last?.author === "human") return false;
  if (c.agent.status === "needs_info") return true;
  return last?.author === "agent" && last.asks === true;
}

/** The human edited the comment and the agent's last status is about an earlier revision. */
export const isStale = (c: Pick<Comment, "human" | "agent">): boolean => c.agent.seenRevision != null && c.agent.seenRevision < c.human.revision;

/** Messages of the thread, from the first, that the agent's last status covers. Without `seenMessages` (written before it existed), the dates tell. */
export function coveredMessages(c: Pick<Comment, "thread" | "agent">): number {
  if (c.agent.seenMessages != null) return c.agent.seenMessages;
  const at = Date.parse(c.agent.updatedAt ?? "");
  const later = c.thread.findIndex((m) => !(Date.parse(m.at) <= at));
  return later < 0 ? c.thread.length : later;
}

/** What the owner wrote that the agent had not read when it set its status. `message`: 1 is the first of the thread. */
export const uncoveredMessages = (c: Pick<Comment, "thread" | "agent">) =>
  c.thread.map((m, i) => ({ message: i + 1, author: m.author, text: m.text, ...(m.about ? { about: m.about } : {}) })).slice(coveredMessages(c)).filter((m) => m.author === "human");

/** The agent was done with it (applied, prepared or declined) and the owner had written something that it had not read: it is work again. */
export const hasNewMessage = (c: Pick<Comment, "thread" | "agent" | "human">): boolean =>
  isLiveForHuman(c) && ["applied", "prepared", "declined"].includes(c.agent.status) && uncoveredMessages(c).length > 0;

type Conversation = Pick<Comment, "human" | "agent" | "thread"> & Partial<Pick<Comment, "openedBy">>;

/**
 * BL-158: a message the agent opened, not closed, with something for the agent to do: the owner asked to look again, or wrote in
 * it and no `applied` of the agent covers it. An instruction and a plain answer look the same, and "ok" applies nothing.
 */
export function isReplyToAgent(c: Conversation): boolean {
  if (c.openedBy !== "agent" || !isLiveForHuman(c)) return false;
  if (c.human.status === "reopened") return true;
  return lastOfHuman(c) >= 0 && (c.agent.status !== "applied" || hasNewMessage(c));
}

/**
 * BL-158: is this comment still open? The one rule behind every count of open comments. One of the owner is open until they
 * settle it. One the agent opened (`openedBy: "agent"`) is a message: it is open only while its question waits for an
 * answer, or while what the owner wrote in it is not applied (`isReplyToAgent`), so an instruction left there is not lost when
 * approving. Worked out when read: nothing is stored.
 */
export function isOpenComment(c: Conversation): boolean {
  if (!isLiveForHuman(c)) return false;
  return c.openedBy !== "agent" || awaitsAnswer(c) || isReplyToAgent(c);
}

/** BL-141: the agent read it and answered, with nothing planned: a remark, not a change to make. */
export const isOnlyAnswered = (c: Pick<Comment, "agent" | "thread">): boolean =>
  c.agent.status === "acknowledged" && !c.agent.plan?.trim() && (c.thread.length ? c.thread[c.thread.length - 1].author === "agent" : !!c.agent.reply?.trim());

/**
 * BL-141: a cover change (PROTOCOL §10.10) with nothing left to do: the agent applied it as it is asked now, or the video
 * already carries that cover. `carries` undefined: not known. Nothing is written: the comment stays the owner's to close.
 */
export function isCoverDone(c: Pick<Comment, "request" | "agent" | "human" | "thread">, carries?: string | null): boolean {
  if (c.request?.kind !== "cover") return false;
  return c.request.basedOn === carries || (c.agent.status === "applied" && !hasNewMessage(c) && (c.agent.seenRevision == null || c.agent.seenRevision === c.human.revision));
}

export function tallyComments(comments: readonly TallyComment[], state: ReviewState): ReviewTally {
  const out: ReviewTally = { total: 0, open: 0, resolved: 0, toVerify: 0, toAnswer: 0, toProcess: 0, needsSince: null };
  const since = (at: string | undefined) => {
    if (at && (!out.needsSince || at < out.needsSince)) out.needsSince = at;
  };
  for (const c of comments) {
    if (c.human.status === "deleted") continue;
    const live = isLiveForHuman(c);
    if (isAssetNotice(c)) {
      // the question can only be answered here
      if (live && awaitsAnswer(c)) {
        out.toAnswer++;
        since(c.thread[c.thread.length - 1]?.at);
      }
      continue;
    }
    out.total++;
    const open = isOpenComment(c);
    if (open) out.open++;
    const verify = awaitsVerification(c);
    if (verify) out.toVerify++;
    if (c.human.status === "verified" || c.human.status === "resolved_by_human" || (c.agent.status === "applied" && !verify && !isStale(c) && !hasNewMessage(c) && !(c.openedBy === "agent" && open))) out.resolved++;
    if (live && awaitsAnswer(c)) {
      out.toAnswer++;
      since(c.thread[c.thread.length - 1]?.at);
    }
    // untouched by any agent: still `pending` and no agent message in its thread
    if (state === "reviewing" && live && !verify && c.carriedFrom == null && c.agent.status === "pending" && !c.thread.some((m) => m.author === "agent")) {
      out.toProcess++;
      since(c.createdAt);
    }
  }
  return out;
}
