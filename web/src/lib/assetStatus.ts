/**
 * BL-136: the words of a piece's cover and post text in the Review list. Every rule lives in the server
 * (src/core/asset-status.ts); here only what each state says. Pure.
 */
import type { AssetStatus } from "@core/api";
import { NOT_FINAL } from "@core/board";
import { CHOSEN_LABEL, chosenAfterText } from "./publishPackage";
import { formatRoute } from "./routes";
import { NOT_TAKEN_FLAG_MS, formatAge } from "./reviewList";

export type ChipTone = "needs" | "waiting" | "late" | "working" | "muted";
export interface StatusChip {
  key: string;
  text: string;
  tone: ChipTone;
  /** the full text when the chip is cut */
  title?: string;
}

const isThumb = (a: AssetStatus) => a.artifact === "thumb-16x9";
export const isCover = (a: AssetStatus) => a.artifact !== "post";
const vv = (v: number | null) => (v === null ? null : `v${String(v).padStart(2, "0")}`);

/** `several`: the piece shows more than one kind of cover, so each one says its format. */
export function assetLabel(a: AssetStatus, several = false): string {
  if (a.artifact === "post") return "Text";
  if (isThumb(a)) return "Thumbnail";
  return several ? (a.artifact === "cover-4x5" ? "Cover 4:5" : "Cover 9:16") : "Cover";
}

/** What the owner decided, in as few words as a table cell takes. Never "final" or "chosen" for something unreadable. */
export function decisionText(a: AssetStatus): string {
  const named = (word: string, d: { variant: string | null; version: number | null }) => [word, d.variant?.toUpperCase(), vv(d.version)].filter(Boolean).join(" ");
  if (a.final) return named("Final", a.final); // it stands until the one chosen after it is approved
  switch (a.decision) {
    case "none": return a.artifact === "post" ? "No text" : isThumb(a) ? "No thumbnail" : "No cover";
    case "options": return `Choose a ${isThumb(a) ? "thumbnail" : "cover"}`;
    case "review": return named("To review", a);
    case "chosen": return named("Chosen", a);
    case "final": return named("Final", a);
    case "unknown": return "Unknown";
  }
}

/** What is pending on it, what waits on the owner first. `title`: the whole sentence. */
export function workChips(a: AssetStatus, now: number): StatusChip[] {
  const out: StatusChip[] = [];
  const add = (key: string, tone: ChipTone, text: string, title?: string) => out.push({ key, tone, text, ...(title ? { title } : {}) });
  const options = (n: number, word = "") => `${n} ${word}option${n === 1 ? "" : "s"}`;
  if (a.decision === "options") add("options", "needs", options(a.options));
  else if (a.news && (a.decision === "chosen" || a.decision === "final")) {
    const what = a.artifact === "post" ? `New version ${vv(a.news.version)}` : options(a.news.count, "new ");
    add("news", "needs", a.news.seen ? `${what}, not decided` : what, a.news.seen ? "You opened them. Choose one of them, or keep the one you had" : undefined);
  }
  if (a.declined) add("declined", "needs", `Declined${a.declined.note ? `: ${a.declined.note}` : ""}`);
  if (a.answered) add("answered", "needs", `Answered: ${a.answered.note ?? "done, no new version"}`);
  if (a.toAnswer) add("answer", "needs", `${a.toAnswer} to answer`);
  if (a.toVerify) add("verify", "needs", `${a.toVerify} to verify`);
  if (a.waiting) {
    const ageMs = a.waiting.since ? Math.max(0, now - Date.parse(a.waiting.since)) : null;
    const what = a.waiting.change ? "Change requested" : "Requested";
    if (ageMs !== null && ageMs >= NOT_TAKEN_FLAG_MS) add("waiting", "late", `Not taken ${formatAge(ageMs)}`, `${what} ${formatAge(ageMs)} ago. No agent has taken it yet`);
    else add("waiting", "waiting", what, "No agent has taken it yet");
  }
  if (a.working) add("working", "working", a.working.change ? "Agent on your change" : "Agent working");
  if (a.final) add("chosen", "muted", chosenAfterText(a), `Chosen after the final was approved, but ${NOT_FINAL}. The final stays until you approve this one`);
  else if (a.decision === "chosen") add("chosen", "muted", `N${NOT_FINAL.slice(1)}`, `${CHOSEN_LABEL}. Only an approved cover is published`);
  if (a.decision === "unknown") add("why", "muted", a.why ?? "It could not be read");
  if (a.unreadable) add("unreadable", "muted", "Request status unknown", "The state the agent wrote cannot be read");
  if (a.inVideo === "next") add("video", "muted", "In next version", "The current video still carries another cover, or none");
  if (a.inVideo === "not-yet") add("video", "muted", "Not in the video", "The current video carries another cover, or none");
  if (a.inVideo === "without") add("video", "muted", "Next version without it", "You asked for the next version without a cover");
  if (a.inVideo === "unknown") add("video", "muted", "In the video: unknown", "The current video does not say which cover it carries");
  return out;
}

/** "Keep v01": the owner opened the new round and may settle for what they had. */
export const canKeep = (a: AssetStatus): boolean => !!a.news?.seen && (a.decision === "chosen" || a.decision === "final");

/** Where the state leads in Publish: the review of that round (`rid`), else the package of the piece. */
export function assetHref(project: string, piece: string, a: AssetStatus, rid: string | null): string {
  if (!rid) return formatRoute(project, "publish", [piece]);
  return `${formatRoute(project, "publish", isCover(a) ? [piece, "covers"] : [piece])}?r=${encodeURIComponent(rid)}`;
}

/** A small picture of a cover, or a frame of a video. `size`: the server's 240 or 480 px. The file's time is in the address so a replaced file shows at once. */
export const thumbUrl = (project: string, t: { file: string; at: string | number }, size: 240 | 480 = 240): string =>
  `/media/project/thumb?${new URLSearchParams({ path: project, file: t.file, size: String(size), v: String(t.at) })}`;
