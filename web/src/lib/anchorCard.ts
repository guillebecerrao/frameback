/**
 * Where a floating composer goes relative to the text it is about (BL-038 r2): under the highlighted text so the
 * selection and the line before it stay readable; above only when there is no room below and the script cannot be
 * scrolled to make room; otherwise docked to the bottom edge. Pure geometry in viewport (client) coordinates.
 */
export interface Box { top: number; bottom: number; left: number; right: number }

export interface CardPlacement {
  left: number;
  top: number;
  maxHeight: number;
  side: "below" | "above" | "dock";
  /** scroll the script pane down by this much (px) so the card fits below the text without covering it */
  scrollBy: number;
}

const GAP = 22; // room for the selection handle that hangs under the last line (BL-082)
const MARGIN = 12;

export function placeCard(first: Box | null, last: Box | null, card: { w: number; h: number }, vw: number, vh: number): CardPlacement {
  const maxHeight = Math.max(160, vh - 2 * MARGIN);
  const h = Math.min(card.h, maxHeight);
  const left = Math.round(Math.max(MARGIN, Math.min((first?.left ?? vw), vw - card.w - MARGIN)));
  const dock = (): CardPlacement => ({ left, top: Math.round(Math.max(MARGIN, vh - h - MARGIN)), maxHeight, side: "dock", scrollBy: 0 });
  if (!first || !last || last.bottom < 0 || first.top > vh) return dock();
  const belowTop = last.bottom + GAP;
  if (belowTop + h <= vh - MARGIN) return { left, top: Math.round(belowTop), maxHeight, side: "below", scrollBy: 0 };
  // scroll the text up just enough, as long as its first line stays on screen with a little context above it
  const need = belowTop + h - (vh - MARGIN);
  const canScroll = first.top - need >= 64;
  if (canScroll) return { left, top: Math.round(belowTop - need), maxHeight, side: "below", scrollBy: Math.ceil(need) };
  const aboveTop = first.top - GAP - h;
  if (aboveTop >= MARGIN) return { left, top: Math.round(aboveTop), maxHeight, side: "above", scrollBy: 0 };
  return dock();
}

/** Bounding boxes (first = top-left-most, last = bottom-right-most) of a set of rects; null when empty. */
export function extremes(rects: readonly Box[]): { first: Box; last: Box } | null {
  if (!rects.length) return null;
  let first = rects[0], last = rects[0];
  for (const r of rects) {
    if (r.top < first.top - 0.5 || (Math.abs(r.top - first.top) <= 0.5 && r.left < first.left)) first = r;
    if (r.bottom > last.bottom + 0.5 || (Math.abs(r.bottom - last.bottom) <= 0.5 && r.right > last.right)) last = r;
  }
  return { first, last };
}
