/**
 * Comments on the script (BL-038), indexed for the script pane: which comments sit on which object, which words and
 * which characters are underlined. Pure and DOM-free (script-comments.test.ts).
 */
import type { Comment, ScriptTarget } from "@core/schema";

export interface ScriptCommentIndex {
  /** `${kind}:${id}` → comments on exactly that object (text and transcript use the section id) */
  byKey: Map<string, Comment[]>;
  /** section id → every comment on the section or on a fragment of it (the header badge) */
  bySection: Map<string, Comment[]>;
}

export const targetKey = (kind: string, id: string) => `${kind}:${id}`;

const FRAGMENT_KINDS = new Set(["section", "text", "transcript"]);

export function indexScriptComments(comments: readonly Comment[]): ScriptCommentIndex {
  const byKey = new Map<string, Comment[]>();
  const bySection = new Map<string, Comment[]>();
  const push = (m: Map<string, Comment[]>, k: string, c: Comment) => { const l = m.get(k); if (l) l.push(c); else m.set(k, [c]); };
  for (const c of comments) {
    const t = c.anchor.target;
    if (!t || t.missing) continue;
    push(byKey, targetKey(t.kind, t.id), c);
    if (FRAGMENT_KINDS.has(t.kind)) push(bySection, t.id, c);
  }
  return { byKey, bySection };
}

/** Underlined parts of one text field: offsets of fragment comments (falling back to the quote), merged and sorted. */
export interface TextMark { start: number; end: number; ids: string[] }

export function textMarks(text: string, comments: readonly Comment[] | undefined, field: string): TextMark[] {
  if (!comments?.length) return [];
  const raw: TextMark[] = [];
  for (const c of comments) {
    const t = c.anchor.target;
    if (!t || t.kind !== "text" || t.field !== field || !t.quote) continue;
    let start = -1, end = -1;
    const o = t.offsets;
    if (o && text.slice(o.start, o.end) === t.quote) { start = o.start; end = o.end; }
    else {
      const i = text.indexOf(t.quote);
      if (i >= 0) { start = i; end = i + t.quote.length; }
    }
    if (start >= 0) raw.push({ start, end, ids: [c.id] });
  }
  return mergeMarks(raw);
}

/** Overlapping marks become one mark carrying every comment id. */
export function mergeMarks(marks: TextMark[]): TextMark[] {
  const sorted = [...marks].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: TextMark[] = [];
  for (const m of sorted) {
    const last = out[out.length - 1];
    if (last && m.start < last.end) { last.end = Math.max(last.end, m.end); last.ids = [...last.ids, ...m.ids]; }
    else out.push({ ...m, ids: [...m.ids] });
  }
  return out;
}

/** Ids of the transcript comments covering each word of the paragraph [w0, w1); words are matched by time. */
export function wordComments(
  comments: readonly Comment[] | undefined,
  words: { start: ArrayLike<number>; end: ArrayLike<number> },
  w0: number,
  w1: number,
): Map<number, string[]> | null {
  if (!comments?.length) return null;
  let out: Map<number, string[]> | null = null;
  for (const c of comments) {
    const span = c.anchor.time;
    if (!span || c.anchor.target?.kind !== "transcript") continue;
    const hi = span.end ?? span.start;
    for (let gi = w0; gi < w1; gi++) {
      const s = words.start[gi], e = words.end[gi];
      if (s >= span.start - 0.005 && e <= hi + 0.005) {
        out ??= new Map();
        const l = out.get(gi);
        if (l) l.push(c.id); else out.set(gi, [c.id]);
      }
    }
  }
  return out;
}

export function describeTarget(t: ScriptTarget): string {
  return t.label ?? t.id;
}
