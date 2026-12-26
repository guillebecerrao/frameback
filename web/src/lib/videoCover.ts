/** BL-105: the cover a video carries / should carry (PROTOCOL §10.10). Pure helpers; Frameback never renders. */
import { isCoverDone, isReplyToAgent } from "@core/review-tally";
import type { Comment } from "@core/schema";

/**
 * The open cover change on a video review's comments: what makes "Process review" available on an approved version. Not one
 * that the agent applied or that the video (`carries`, from its sidecar) already has (BL-141).
 */
export function pendingCover(comments: readonly Pick<Comment, "id" | "request" | "human" | "agent" | "thread">[], carries?: string | null): { id: string; basedOn: string | null } | null {
  const c = comments.find((x) => x.request?.kind === "cover" && !isCoverDone(x, carries) && (x.human.status === "open" || x.human.status === "reopened"));
  return c && c.request?.kind === "cover" ? { id: c.id, basedOn: c.request.basedOn } : null;
}

/** `ia_charla_reel-1-hook_cover-9x16_b_v03` → `Cover 9:16 · B · v03`; anything else is shown as it is. */
export function coverLabel(stem: string | null | undefined): string {
  if (!stem) return "none";
  const m = /_(cover-9x16|cover-4x5|thumb-16x9)(?:_([a-z]))?_(v\d{2,})$/.exec(stem);
  if (!m) return stem;
  const kind = m[1] === "thumb-16x9" ? "Thumb 16:9" : m[1] === "cover-4x5" ? "Cover 4:5" : "Cover 9:16";
  return `${kind}${m[2] ? ` · ${m[2].toUpperCase()}` : ""} · ${m[3]}`;
}

/** A change made while the review was sent / processing: it waits for the next round (PROTOCOL §10.10). */
export function queuedInvitation(basedOn: string | null): string {
  return basedOn ? `New cover chosen (${coverLabel(basedOn)}): it will go into the next round.` : "No cover chosen: it will go into the next round.";
}

/** Why no cover is suggested for a video whose ratio is not 9:16, 16:9 or 4:5. */
export function noCoverForRatio(size: { width: number; height: number } | null): string {
  return size
    ? `No cover suggested: this video is ${size.width}×${size.height}, not 9:16, 16:9 or 4:5.`
    : "No cover suggested: the size of this video is unknown (is ffprobe installed?).";
}

/** The sentence of the invitation: never starts anything, it leads to Process review. */
export function coverInvitation(basedOn: string | null): string {
  return basedOn ? `New cover chosen (${coverLabel(basedOn)}): regenerate the video with it.` : "No cover chosen: regenerate the video without a cover frame.";
}

/**
 * BL-105 r2: is there anything for the agent in this review? An open or reopened comment, the cover change included (it is a
 * general comment with `request.kind: "cover"`). Resolved, verified or deleted ones are not. This is the gate of
 * "Process review" on the video review: with nothing to process it is off, instead of a send that tells the agent "nothing to change".
 */
export function hasSomethingToProcess(comments: readonly Pick<Comment, "human">[]): boolean {
  return comments.some((c) => c.human.status === "open" || c.human.status === "reopened");
}

/** BL-141: the comments that can be work for the agent: not a cover change already done, nor its own message nobody answered. */
export const openWork = <C extends Pick<Comment, "id" | "request" | "human" | "agent" | "openedBy" | "thread">>(comments: readonly C[], carries?: string | null): C[] =>
  comments.filter((c) => !isCoverDone(c, carries) && (c.openedBy !== "agent" || isReplyToAgent(c)));

/** `ia_charla_reel-1-hook_cover-9x16_b_v02` → `Cover change: use cover-9x16 b`; null → `Cover change: no cover`. */
export function coverChangeLine(basedOn: string | null): string {
  if (!basedOn) return "Cover change: no cover";
  const m = /_(cover-9x16|cover-4x5|thumb-16x9)(?:_([a-z]))?_v\d{2,}$/.exec(basedOn);
  return `Cover change: use ${m ? `${m[1]}${m[2] ? ` ${m[2]}` : ""}` : basedOn}`;
}
