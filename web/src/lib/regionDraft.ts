/**
 * Phone region draft (BL-029 r2). Drawing a region does not open the composer: the region stays on the frame with
 * handles and a small Comment / Redraw / Cancel bar. The composer opens on Comment, can be minimized to a pill to
 * go back and adjust the region, and the text and the region live until the comment is sent or cancelled.
 *
 *   idle --draw--> drawn --adjust--> adjusting --comment--> composing <--minimize/restore--> minimized
 *   drawn/adjusting --redraw--> idle      anything --end (sent / cancelled)--> idle
 */
export type RegionPhase = "idle" | "drawn" | "adjusting" | "composing" | "minimized";
export type RegionEvent = "draw" | "adjust" | "comment" | "minimize" | "restore" | "redraw" | "end";

export function regionPhase(phase: RegionPhase, event: RegionEvent): RegionPhase {
  switch (event) {
    case "draw": return phase === "idle" || phase === "drawn" || phase === "adjusting" ? "drawn" : phase;
    case "adjust": return phase === "drawn" ? "adjusting" : phase;
    case "comment": return "composing";
    case "minimize": return phase === "composing" ? "minimized" : phase;
    case "restore": return phase === "minimized" ? "composing" : phase;
    case "redraw": return phase === "drawn" || phase === "adjusting" ? "idle" : phase;
    case "end": return "idle";
  }
}

/** The region is on screen with its handles and bar, and the composer is not. */
export const isAdjustingRegion = (p: RegionPhase): boolean => p === "drawn" || p === "adjusting";
