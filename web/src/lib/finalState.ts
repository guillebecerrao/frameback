/**
 * BL-127: the words for a final reopened for changes. The state itself comes derived from the server (`FinalState`,
 * src/server/final-state.ts); the Review list, Publish and the top bar all take their text from here, so they agree.
 */
import type { ArtifactState, FinalState } from "@core/api";
import type { Comment } from "@core/schema";
import { awaitsVerification, hasNewMessage, isOnlyAnswered, isOpenComment, isStale } from "@core/review-tally";

export const REOPENED = "Reopened";

export const versionLabel = (v: number | null | undefined): string => (v == null ? "The approved version" : `v${String(v).padStart(2, "0")}`);

/** "v03 is still the final" */
export const stillFinal = (v: number | null | undefined): string => `${versionLabel(v)} is still the final`;

/** The version a final was copied from, where it is now (older servers: the pointer's `from`). */
export const finalSourceOf = (a: Pick<ArtifactState, "final" | "finalState">): string | null => a.finalState?.source ?? (a.final?.from || null);

/** Can "Keep as final" undo it? Not once a newer version was delivered: then one of them is approved. */
export const canKeep = (s: FinalState | null | undefined): boolean => !!s?.reopened && !s.reopened.newer;

/** Comments still asking for a change (open, not applied, answered as a remark, declined or waiting to be verified): on a closed final they go nowhere. */
export const unsentCount = (comments: readonly Pick<Comment, "human" | "agent" | "thread" | "carriedFrom" | "openedBy">[]): number =>
  comments.filter((c) => c.openedBy !== "agent" && isOpenComment(c) && (isStale(c) || hasNewMessage(c) || (!awaitsVerification(c) && !isOnlyAnswered(c) && c.agent.status !== "applied" && c.agent.status !== "declined"))).length;

/** Why the disabled Process review does not send them. */
export const unsentText = (n: number): string =>
  `${n} comment${n === 1 ? " is" : "s are"} not sent: this version is the approved final. Reopen it to send ${n === 1 ? "it" : "them"} to the agent.`;

/** Sent on the window when the project frame has to read its facts again: the final changed (another device, another tab), or a message of the agent was settled. */
export const FRAME_CHANGED = "frameback:frame-changed";
export const isFinalEvent = (type: string): boolean => type.startsWith("review.final_");

/** BL-141: the one notice of a review that was sent. "Working" only once an agent took it; on a final, first that it is the final. */
export function sentNotice(state: "submitted" | "processing", final: boolean): { title: string; text: string; action: string } {
  const taken = state === "processing";
  if (final) return { title: "This version is the final.", text: taken ? "It stays the final while the agent is working on what you sent." : "You also sent it to the agent, and no agent has started.", action: "Take it back" };
  return { title: taken ? "The agent is working on it." : "Sent to the agent. It has not started yet.", text: "You can keep watching and answering questions; comments are locked.", action: "Add more feedback" };
}
