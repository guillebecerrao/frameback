/** Pure helpers for the phone composer (BL-030): keyboard inset and time nudging. */
import type { Draft } from "./anchor";
import { stepFrames } from "./time";

export interface ViewportLike { height: number; offsetTop: number }

/**
 * Pixels of the layout viewport that the virtual keyboard (or any browser chrome) covers at the bottom.
 * iOS keeps the layout viewport at full height and only shrinks `visualViewport`, so a fixed sheet anchored
 * with `bottom: <inset>` stays just above the keyboard.
 */
export function keyboardInset(layoutHeight: number, vv: ViewportLike): number {
  const inset = layoutHeight - vv.height - vv.offsetTop;
  return inset > 1 ? Math.round(inset) : 0;
}

/** Moves the anchor start by whole frames. A range keeps its end: the start may not reach or pass it. */
export function nudgeDraft(draft: Draft, delta: number, fps: number, duration: number): Draft {
  const start = stepFrames(draft.start, delta, fps, duration);
  if (draft.end != null && start >= draft.end) return draft;
  return start === draft.start ? draft : { ...draft, start };
}
