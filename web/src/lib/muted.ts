/** BL-163: muted microphone ranges in the speaker lanes, and "Don't mute" as a request to the agent. Pure (muted.test.ts). */
import type { CommentRequest, NewComment, Timeline } from "@core/schema";

export type UnmuteRequest = Extract<CommentRequest, { kind: "unmute" }>;

/** The muted stretches of one speaker (deliverable seconds), in time order. */
export function mutedOf(timeline: Timeline | null | undefined, speaker: string, duration?: number | null): { start: number; end: number }[] {
  // drawn inside the piece: an end of 1e308 covers up to its end, not a 2 px band
  const until = duration && duration > 0 ? duration : timeline?.duration && timeline.duration > 0 ? timeline.duration : Infinity;
  return (timeline?.muted ?? [])
    .filter((m) => m.speaker === speaker && m.start < until)
    .map(({ start, end }) => ({ start, end: Math.min(end, until) }))
    .sort((a, b) => a.start - b.start);
}

/** The comment that asks not to mute `speaker` in `range`, or anywhere in the piece (range null). */
export function unmuteComment(speaker: string, label: string, range: { start: number; end: number } | null): NewComment & { request: UnmuteRequest } {
  const common = { category: "audio" as const, action: "keep" as const, priority: "must" as const };
  if (!range) {
    return { anchor: { scope: "video" }, ...common, body: `Do not mute ${label} anywhere in this piece.`, request: { kind: "unmute", scope: "piece", speaker } };
  }
  return {
    anchor: { time: { start: range.start, end: range.end } }, ...common, body: `Do not mute ${label} here.`,
    request: { kind: "unmute", scope: "range", speaker, start: range.start, end: range.end },
  };
}

const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/** "Don't mute guest · 0:10–0:12" / "… · whole piece". */
export function unmuteText(r: UnmuteRequest): string {
  const where = r.scope === "range" ? `${clock(r.start ?? 0)}–${clock(r.end ?? 0)}` : "whole piece";
  return `Don't mute ${r.speaker ?? "anyone"} · ${where}`;
}
