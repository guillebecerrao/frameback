import type { TimeSpan } from "@core/schema";
import type { Highlight, SelectionTarget } from "./anchor";

/**
 * Frameback's own highlight of the script text being commented (BL-038 r2), kept apart from the browser's selection:
 * moving focus into the composer collapses the native selection, but the highlight must stay until the comment is sent
 * or cancelled.
 *
 * Three layers, strongest first: `locked` (the fragment the open composer is about) over `touch` (the touch selection
 * being built by long-press + drag/tap) over `live` (the mouse selection right now). `span` is the time range the
 * highlighted text covers in the video (shown on the timeline); null when not derivable.
 */
export interface HighlightState {
  /** what is drawn right now */
  highlight: Highlight | null;
  span: TimeSpan | null;
  /** `live` = the user is still selecting (the native selection is alive: do not touch the DOM of text fields) */
  phase: "live" | "touch" | "locked" | null;
}
type Layer = HighlightState;
const layer = (highlight: Highlight, span: TimeSpan | null, phase: NonNullable<HighlightState["phase"]>): Layer => ({ highlight, span, phase });

const EMPTY: HighlightState = { highlight: null, span: null, phase: null };
let live: Layer | null = null;
let touch: Layer | null = null;
let touchResult: SelectionTarget | null = null;
/** who built the touch layer: the finger (long-press) or the handles converting a mouse selection (BL-082) */
let touchBy: "touch" | "handles" = "touch";
let locked: Layer | null = null;
let state: HighlightState = EMPTY;
const listeners = new Set<() => void>();

function recompute() {
  const top = locked ?? touch ?? live;
  const next = top ?? EMPTY;
  if (next.highlight === state.highlight && next.span === state.span && next.phase === state.phase) return;
  state = next;
  listeners.forEach((l) => l());
}

export const subscribeHighlight = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const getHighlightState = (): HighlightState => state;

export function setLiveHighlight(h: Highlight | null, span: TimeSpan | null) { live = h ? layer(h, span, "live") : null; recompute(); }
export function setTouchHighlight(h: Highlight | null, span: TimeSpan | null, result: SelectionTarget | null = null) {
  touch = h ? layer(h, span, "touch") : null;
  touchResult = h ? result : null;
  if (!h) touchBy = "touch";
  recompute();
}
/**
 * BL-082: the selection handles moved an edge. While composing (locked) the locked layer follows; otherwise the
 * selection (touch or the mouse's, which the handles take over) becomes Frameback's touch layer.
 */
export function retargetHighlight(h: Highlight, span: TimeSpan | null, result: SelectionTarget) {
  if (locked) locked = layer(h, span, "locked");
  else {
    if (!touch) touchBy = "handles";
    touch = layer(h, span, "touch");
    touchResult = result;
    live = null;
  }
  recompute();
}
export const getTouchOrigin = () => touchBy;
/** The comment target of the touch selection being built (what the floating Comment action will use). */
export const getTouchResult = () => touchResult;
export const hasTouchHighlight = () => touch != null;
/** The composer opened on the current selection: keep drawing it whatever the native selection does next. */
export function lockHighlight() { const top = touch ?? live; locked = top ? { ...top, phase: "locked" } : null; recompute(); }
export function unlockHighlight() { if (locked) { locked = null; recompute(); } }
export const isHighlightLocked = () => locked != null;
export function clearHighlights() { live = touch = locked = null; touchResult = null; touchBy = "touch"; recompute(); }

/** Does the highlight touch transcript words [w0, w1)? Returns the clamped inclusive range or null. */
export function wordRangeIn(h: Highlight | null, sectionId: string, w0: number, w1: number): [number, number] | null {
  if (!h || h.kind !== "transcript" || h.id !== sectionId) return null;
  const a = Math.max(h.g0, w0), b = Math.min(h.g1, w1 - 1);
  return a <= b ? [a, b] : null;
}

/** Offsets of the highlight inside one text field, or null. */
export function textRangeIn(h: Highlight | null, sectionId: string, field: string): [number, number] | null {
  return h && h.kind === "text" && h.id === sectionId && h.field === field && h.end > h.start ? [h.start, h.end] : null;
}

/** Pieces of `text` split at the comment marks and the highlight: each piece knows its comment ids and whether it is highlighted. */
export function splitPieces(
  text: string, marks: readonly { start: number; end: number; ids: string[] }[], sel: [number, number] | null,
): { start: number; end: number; ids: string[] | null; sel: boolean }[] {
  const cuts = new Set<number>([0, text.length]);
  for (const m of marks) { cuts.add(m.start); cuts.add(m.end); }
  if (sel) { cuts.add(Math.max(0, sel[0])); cuts.add(Math.min(text.length, sel[1])); }
  const xs = [...cuts].filter((x) => x >= 0 && x <= text.length).sort((a, b) => a - b);
  const out: { start: number; end: number; ids: string[] | null; sel: boolean }[] = [];
  for (let i = 0; i + 1 < xs.length; i++) {
    const start = xs[i], end = xs[i + 1];
    const m = marks.find((k) => start >= k.start && end <= k.end);
    out.push({ start, end, ids: m?.ids ?? null, sel: !!sel && start >= sel[0] && end <= sel[1] });
  }
  return out;
}
