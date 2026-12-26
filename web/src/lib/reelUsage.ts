/**
 * BL-126 — the "Reels" lane of a long video: what to draw at a zoom, and the links to a reel and back to the same moment.
 * Pure, shared by the desktop and the phone timelines.
 */
import type { ReelUse } from "@core/api";
import type { Timeline } from "@core/schema";
import { STATUS_TEXT, type VersionStatus } from "./reviewList";
import { formatRoute } from "./routes";
import { packRows } from "./virtual";

/** A block: one use, or several uses of the same reel too close together to tell apart at this zoom. */
export interface ReelRun {
  use: ReelUse;
  start: number;
  end: number;
  /** how many stretches it holds */
  count: number;
  row: number;
}

/** Stretches of one reel closer than this (px) are drawn as one block. */
const JOIN_PX = 6;

/** Blocks at `pps`, stacked so that no two overlap on screen (each counts as at least `minW` px wide). */
export function reelRuns(uses: ReelUse[], pps: number, minW: number): { runs: ReelRun[]; rows: number } {
  const runs: ReelRun[] = [];
  for (const use of uses) {
    let last: ReelRun | null = null;
    for (const s of use.stretches) {
      if (last && (s.start - last.end) * pps < JOIN_PX) { last.end = Math.max(last.end, s.end); last.count++; }
      else runs.push((last = { use, start: s.start, end: s.end, count: 1, row: 0 }));
    }
  }
  const { rows, count } = packRows(runs.map((r) => ({ start: r.start, end: Math.max(r.end, r.start + minW / pps) })), 1 / pps);
  runs.forEach((r, i) => { r.row = rows[i]; });
  return { runs, rows: runs.length ? count : 0 };
}

export const reelName = (u: Pick<ReelUse, "piece" | "label">): string => u.label ?? u.piece;

/** What fits in a narrow block: the number of `reel-7-slug`, else nothing. */
export const reelNumber = (piece: string): string => /^[a-z]+-(\d+)-/.exec(piece)?.[1] ?? "";

export const reelStatus = (u: Pick<ReelUse, "isFinal" | "state">): VersionStatus => (u.isFinal ? "final" : u.state ?? "unreviewed");
export const reelStatusText = (u: Pick<ReelUse, "isFinal" | "state">): string => STATUS_TEXT[reelStatus(u)];
export const versionText = (v: number | null): string => (v == null ? "" : `v${String(v).padStart(2, "0")}`);

/** A steady colour per reel, spread around the wheel in the order of the list of pieces. */
export const reelHue = (uses: ReelUse[], piece: string): number =>
  Math.round(([...new Set(uses.map((u) => u.piece))].sort().indexOf(piece) * 137.5 + 200) % 360);

/** Without cuts that carry source times nothing can match: do not even ask. */
export const hasSourceTimes = (tl: Timeline | null): boolean => !!tl?.tracks.some((t) => t.items.some((i) => i.source));

// ------------------------------------------------------------------ links ----

/** The moment to come back to: the playhead when it is inside the block that was opened, else where the block starts. */
export const leavingAt = (now: number, run: { start: number; end: number }): number => (now >= run.start && now <= run.end ? now : run.start);

const sec = (t: number) => String(Math.round(Math.max(0, t) * 100) / 100);

export interface LongMoment {
  rid: string;
  piece: string | null;
  time: number;
}

/** The long video at a moment (`?t=` is read when the review opens). */
export const longHref = (project: string, at: LongMoment): string =>
  `${formatRoute(project, "review", at.piece ? [at.piece] : [])}?${new URLSearchParams({ r: at.rid, t: sec(at.time) })}`;

/** A reel's review that remembers the long video's moment it was opened from. */
export const reelHref = (project: string, piece: string, rid: string, from: LongMoment): string =>
  `${formatRoute(project, "review", [piece])}?${new URLSearchParams({ r: rid, from: from.rid, ...(from.piece ? { fp: from.piece } : {}), ft: sec(from.time) })}`;

const seconds = (v: string | null): number | null => (v != null && /^\d{1,7}(\.\d{1,3})?$/.test(v) ? Number(v) : null);

export const startAt = (search: string): number | null => seconds(new URLSearchParams(search).get("t"));

export function returnTo(search: string): LongMoment | null {
  const q = new URLSearchParams(search);
  const rid = q.get("from");
  const time = seconds(q.get("ft"));
  return rid && time != null ? { rid, piece: q.get("fp"), time } : null;
}
