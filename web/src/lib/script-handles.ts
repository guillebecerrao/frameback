/**
 * Pure rules of the selection handles (BL-082): where an edge may go when the reviewer drags it, snapping to word
 * boundaries, never crossing the other edge (a selection is at least one word). No DOM here (script-handles.test.ts).
 */
export type Edge = "start" | "end";

/** Transcript words [g0, g1] (display indexes, inclusive) after dragging `edge` to word `gi` (`total` words in the script). */
export function moveTranscriptEdge(g0: number, g1: number, edge: Edge, gi: number, total: number): [number, number] {
  const g = Math.max(0, Math.min(total - 1, Math.round(gi)));
  return edge === "start" ? [Math.min(g, g1), g1] : [g0, Math.max(g, g0)];
}

const isSpace = (c: string | undefined) => c == null || /\s/.test(c);

/** Start of the word the caret `off` is in (or the next word when it sits in whitespace). */
export function snapWordStart(text: string, off: number): number {
  let i = Math.max(0, Math.min(text.length, off));
  if (i < text.length && isSpace(text[i]) ) { while (i < text.length && isSpace(text[i])) i++; return i; }
  while (i > 0 && !isSpace(text[i - 1])) i--;
  return i;
}

/** End of the word the caret `off` is in (or the previous word when it sits in whitespace). */
export function snapWordEnd(text: string, off: number): number {
  let i = Math.max(0, Math.min(text.length, off));
  if (i > 0 && isSpace(text[i - 1]) && (i === text.length || isSpace(text[i]))) { while (i > 0 && isSpace(text[i - 1])) i--; return i; }
  while (i < text.length && !isSpace(text[i])) i++;
  return i;
}

/** [start, end) of a text selection after dragging `edge` to caret offset `off`: snapped to words, at least one word. */
export function moveTextEdge(text: string, start: number, end: number, edge: Edge, off: number): [number, number] {
  if (edge === "start") return [Math.min(snapWordStart(text, off), snapWordStart(text, end - 1)), end];
  return [start, Math.max(snapWordEnd(text, off), snapWordEnd(text, start + 1))];
}

/** One word to the left (-1) or right (1) of an edge, for the keyboard. */
export function stepTextEdge(text: string, start: number, end: number, edge: Edge, dir: -1 | 1): [number, number] {
  if (edge === "start") {
    const off = dir < 0 ? snapWordStart(text, Math.max(0, prevWordEndBefore(text, start) - 1)) : snapWordStart(text, nextWordFrom(text, start));
    return moveTextEdge(text, start, end, "start", off);
  }
  const off = dir > 0 ? snapWordEnd(text, nextWordFrom(text, end)) : snapWordEnd(text, Math.max(0, prevWordEndBefore(text, end)));
  return moveTextEdge(text, start, end, "end", off);
}
/** offset just inside the next word after position `i` (text.length when none) */
function nextWordFrom(text: string, i: number): number {
  let k = i;
  while (k < text.length && !isSpace(text[k])) k++;
  while (k < text.length && isSpace(text[k])) k++;
  return Math.min(k, text.length);
}
/** offset at the end of the previous word before position `i` */
function prevWordEndBefore(text: string, i: number): number {
  let k = Math.max(0, i);
  while (k > 0 && !isSpace(text[k - 1])) k--;
  while (k > 0 && isSpace(text[k - 1])) k--;
  return k;
}
