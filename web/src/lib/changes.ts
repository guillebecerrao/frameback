/** BL-168: what changed since the previous version — next change and the words shown. Pure (changes.test.ts). */
import type { ChangeSpan, RoundChangesView } from "@core/changes";
import { formatClock } from "./time";

/** The first change starting after `t` (a little after, so pressing again moves on); past the last, the first. */
export function nextChange(spans: ChangeSpan[], t: number): ChangeSpan | null {
  return spans.find((s) => s.start > t + 0.05) ?? spans[0] ?? null;
}

const versionOf = (name: string) => /(v\d+)(?:\.[^/]*)?$/.exec(name)?.[1] ?? name;

/** "2 changes since v01 · 30:00 → 25:00" */
export function changesSummary(v: Pick<RoundChangesView, "previous" | "before" | "after" | "spans">): string {
  const n = v.spans.length;
  const since = `since ${versionOf(v.previous ?? "")}`;
  const head = n ? `${n} change${n > 1 ? "s" : ""} ${since}` : `No changes ${since}`;
  const dur = v.before != null && v.after != null && Math.abs(v.before - v.after) >= 0.5 ? ` · ${formatClock(v.before)} → ${formatClock(v.after)}` : "";
  return head + dur;
}

/** "0:20 – 0:26 · new material, overlay Title new" */
export const changeTitle = (s: ChangeSpan) => `${formatClock(s.start)} – ${formatClock(s.end)} · ${s.notes.join(", ")}`;
