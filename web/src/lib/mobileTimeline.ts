/** Pure logic of the phone timeline (BL-031): a strip with a fixed, centered playhead, a mini-map and range handles. */
import type { Timeline, TimelineItem, TimelineTrack } from "@core/schema";
import { itemEnd } from "./virtual";
import { clamp } from "./time";

export const MAX_PPS = 480;
/** Seconds of video the strip shows at its default zoom. */
export const DEFAULT_SPAN_S = 12;
export const MIN_RANGE_FRAMES = 1;

// ---------------------------------------------------------------- time <-> pixel ----

/** x of time `t` inside a strip of which the playhead (time `now`) sits at `center`. */
export const timeToX = (t: number, now: number, pps: number, center: number): number => center + (t - now) * pps;
export const xToTime = (x: number, now: number, pps: number, center: number): number => now + (x - center) / pps;

/** Dragging the strip by `dx` px (finger moving right) moves the video back in time. */
export const dragTime = (startTime: number, dx: number, pps: number, duration: number): number =>
  clamp(startTime - dx / pps, 0, Math.max(0, duration));

/** Zoom limits: the whole video fits the strip at the minimum, a frame is a few px wide at the maximum. */
export function ppsLimits(viewWidth: number, duration: number): { min: number; max: number } {
  const min = Math.min(MAX_PPS, Math.max(0.05, viewWidth / Math.max(duration, 1)));
  return { min, max: MAX_PPS };
}
export const clampPps = (pps: number, viewWidth: number, duration: number): number => {
  const { min, max } = ppsLimits(viewWidth, duration);
  return clamp(pps, min, max);
};
export const defaultPps = (viewWidth: number, duration: number): number =>
  clampPps(viewWidth / Math.min(Math.max(duration, 1), DEFAULT_SPAN_S), viewWidth, duration);

/** New zoom for a two-finger pinch: the ratio of the finger distances scales the zoom the pinch started from. */
export function pinchPps(startPps: number, startDist: number, dist: number, viewWidth: number, duration: number): number {
  if (startDist < 1) return clampPps(startPps, viewWidth, duration);
  return clampPps(startPps * (dist / startDist), viewWidth, duration);
}

/** Time window that is on screen (plus a margin) when the playhead is at `now`. */
export function visibleSpan(now: number, pps: number, viewWidth: number, marginPx = 40): { t0: number; t1: number } {
  const half = viewWidth / 2 + marginPx;
  return { t0: now - half / pps, t1: now + half / pps };
}

/** Mini-map rectangle (fractions 0..1) of what the strip currently shows. */
export function viewportFraction(now: number, pps: number, viewWidth: number, duration: number): { left: number; width: number } {
  const d = Math.max(duration, 1e-6);
  const { t0, t1 } = visibleSpan(now, pps, viewWidth, 0);
  const a = clamp(t0 / d, 0, 1);
  const b = clamp(t1 / d, 0, 1);
  return { left: a, width: Math.max(0.01, b - a) };
}

// ---------------------------------------------------------------------- filmstrip ----

/** Thumbnail slots covering [t0, t1]: slot k spans [k*dur, (k+1)*dur] and is drawn from its middle. */
export function filmSlots(t0: number, t1: number, slotDur: number, duration: number): { k: number; start: number; mid: number }[] {
  if (!(slotDur > 0)) return [];
  const out: { k: number; start: number; mid: number }[] = [];
  const first = Math.max(0, Math.floor(t0 / slotDur));
  const last = Math.floor(Math.min(t1, duration) / slotDur);
  for (let k = first; k <= last; k++) out.push({ k, start: k * slotDur, mid: Math.min(duration, (k + 0.5) * slotDur) });
  return out;
}

/** Frame index used as cache key of a thumbnail. */
export const thumbFrame = (t: number, fps: number): number => Math.max(0, Math.round(t * fps));

// ------------------------------------------------------------------------- tracks ----

export type TrackChoice = "none" | "audio" | "cuts" | "captions" | "words";
export const TRACK_LABEL: Record<TrackChoice, string> = { none: "No track", audio: "Audio", cuts: "Cuts", captions: "Captions", words: "Words" };

const hasItems = (t: TimelineTrack | undefined): t is TimelineTrack => !!t && t.items.length > 0;
export const trackById = (tl: Timeline | null, id: string): TimelineTrack | undefined => tl?.tracks.find((t) => t.id === id);

/** One optional track at a time. "audio" (waveform + speakers) is always offered: the waveform comes from the server. */
export function availableTracks(tl: Timeline | null): TrackChoice[] {
  const out: TrackChoice[] = ["none", "audio"];
  if (hasItems(trackById(tl, "cuts"))) out.push("cuts");
  if (hasItems(trackById(tl, "captions"))) out.push("captions");
  if (hasItems(trackById(tl, "words"))) out.push("words");
  return out;
}

/** No track for a reel of photos/clips (the filmstrip already shows the cuts); waveform + speakers for an interview. */
export function defaultTrack(tl: Timeline | null): TrackChoice {
  return hasItems(trackById(tl, "speakers")) ? "audio" : "none";
}

/** Timeline track that the selected choice reads items from (audio reads speakers). */
export function itemsTrackFor(tl: Timeline | null, choice: TrackChoice): TimelineTrack | undefined {
  if (choice === "audio") return trackById(tl, "speakers");
  if (choice === "none") return undefined;
  return trackById(tl, choice);
}

/** Item of `items` (sorted by start) covering time `t`, if any. */
export function itemAt(items: TimelineItem[], t: number): TimelineItem | undefined {
  let found: TimelineItem | undefined;
  for (const it of items) {
    if (it.start > t) break;
    if (itemEnd(it) > it.start && t >= it.start && t < itemEnd(it)) found = it;
  }
  return found;
}

// -------------------------------------------------------------------------- ranges ----

/** Bounds of a highlighted cut/caption, or null when it has no duration (a point cannot be a range). */
export function rangeFromItem(it: TimelineItem | null | undefined): { start: number; end: number } | null {
  if (!it) return null;
  const end = itemEnd(it);
  return end > it.start ? { start: it.start, end } : null;
}

export interface RangeDraft {
  start: number;
  /** null while the end follows the playhead */
  end: number | null;
}

/** The end of a range being shaped: the playhead while it follows, never before one frame after the start. */
export function rangeEnd(r: RangeDraft, now: number, fps: number, duration: number): number {
  const minEnd = r.start + MIN_RANGE_FRAMES / fps;
  return clamp(r.end ?? now, Math.min(minEnd, duration), Math.max(duration, minEnd));
}

/** Move one handle to time `t`, keeping at least a frame between them and staying inside the video. */
export function moveHandle(which: "in" | "out", t: number, current: { start: number; end: number }, fps: number, duration: number): { start: number; end: number } {
  const gap = MIN_RANGE_FRAMES / fps;
  if (which === "in") return { start: clamp(t, 0, Math.max(0, current.end - gap)), end: current.end };
  return { start: current.start, end: clamp(t, current.start + gap, Math.max(duration, current.start + gap)) };
}

/** True when the range is long enough to comment on. */
export const rangeReady = (start: number, end: number, fps: number): boolean => end - start >= MIN_RANGE_FRAMES / fps - 1e-9;

// ----------------------------------------------------------------- video gestures ----

export const DOUBLE_TAP_MS = 300;
export const LONG_PRESS_MS = 400;
export const TAP_SLOP_PX = 10;
export const SKIP_SECONDS = 1;
export const HOLD_RATE = 2;

/** Which half of the video a tap landed on: left skips back, right skips forward. */
export const tapSide = (x: number, left: number, width: number): "back" | "forward" => (x < left + width / 2 ? "back" : "forward");

/** A second tap within the window, on the same half, is a double tap. */
export function isDoubleTap(prev: { at: number; side: string } | null, at: number, side: string): boolean {
  return !!prev && at - prev.at <= DOUBLE_TAP_MS && prev.side === side;
}
