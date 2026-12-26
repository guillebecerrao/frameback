/**
 * Post text review (BL-060, EP-004 P4): the pure rules behind the per-platform cards. Everything here works on the
 * block text exactly as the parser kept it (plain text, UTF-16 offsets as `target.offsets` stores them); nothing is
 * ever interpreted as Markdown or HTML. No DOM (postReview.test.ts).
 */
import type { PostBlock } from "@core/post";
import { SCRIPT_LIMITS, type Comment, type ScriptTarget } from "@core/schema";

export type CountLevel = "ok" | "near" | "over" | "none";

export interface BlockCount {
  chars: number;
  limit: number | null;
  /** characters left (negative when over); null without a known limit */
  left: number | null;
  level: CountLevel;
}

/** Counter of a block against its platform limit: "near" from 90 %; over the limit is a warning, never a block. */
export function blockCount(block: Pick<PostBlock, "chars" | "limit">): BlockCount {
  const { chars, limit } = block;
  if (limit == null) return { chars, limit: null, left: null, level: "none" };
  return { chars, limit, left: limit - chars, level: chars > limit ? "over" : chars >= limit * 0.9 ? "near" : "ok" };
}

/** Name shown on a card: the heading as written, or "Post" for the text before the first heading. */
export const blockTitle = (b: Pick<PostBlock, "heading" | "id">) => b.heading ?? (b.id === "post" ? "Post" : b.id);

// ------------------------------------------------------------------------------------------- tokens ----

export type TokenKind = "tag" | "mention";
export interface Token { start: number; end: number; kind: TokenKind }

/** `#hashtags` and `@mentions` (letters, digits, `_`; mentions also `.`), found only at a word start. Visual only. */
const TOKEN_RE = /(?<![\p{L}\p{N}_&])([#@])([\p{L}\p{N}_][\p{L}\p{N}_.]*)/gu;

export function findTokens(text: string): Token[] {
  const out: Token[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    let word = m[0];
    if (m[1] === "#" || word.endsWith(".")) word = word.replace(/\.+$/u, ""); // a trailing full stop is punctuation
    if (word.length < 2) continue;
    if (m[1] === "#" && /^#\d+$/.test(word)) continue; // `#1` is a number, not a hashtag
    out.push({ start: m.index!, end: m.index! + word.length, kind: m[1] === "#" ? "tag" : "mention" });
  }
  return out;
}

// ------------------------------------------------------------------------------------------ marks ----

export type MarkKind = "draft" | "focus" | "comment";
export interface Mark { start: number; end: number; kind: MarkKind }

export interface Piece {
  text: string;
  start: number;
  end: number;
  token: TokenKind | null;
  /** strongest mark covering the piece (draft > focus > comment) */
  mark: MarkKind | null;
}

const RANK: Record<MarkKind, number> = { comment: 1, focus: 2, draft: 3 };

/** Cuts the text at every token and mark boundary. Concatenating the pieces gives back `text` exactly. */
export function pieces(text: string, tokens: readonly Token[], marks: readonly Mark[]): Piece[] {
  const cuts = new Set<number>([0, text.length]);
  for (const t of tokens) { cuts.add(t.start); cuts.add(t.end); }
  for (const m of marks) { cuts.add(Math.max(0, Math.min(text.length, m.start))); cuts.add(Math.max(0, Math.min(text.length, m.end))); }
  const points = [...cuts].sort((a, b) => a - b);
  const out: Piece[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const [s, e] = [points[i], points[i + 1]];
    if (e <= s) continue;
    const token = tokens.find((t) => t.start <= s && e <= t.end)?.kind ?? null;
    let mark: MarkKind | null = null;
    for (const m of marks) if (m.start <= s && e <= m.end && (!mark || RANK[m.kind] > RANK[mark])) mark = m.kind;
    out.push({ text: text.slice(s, e), start: s, end: e, token, mark });
  }
  return out;
}

// ------------------------------------------------------------------------------------------- anchors ----

/** A selection inside one block, as UTF-16 offsets, trimmed of surrounding whitespace. Null when nothing is left. */
export function trimSelection(text: string, start: number, end: number): { start: number; end: number } | null {
  let a = Math.max(0, Math.min(text.length, Math.min(start, end)));
  let b = Math.max(0, Math.min(text.length, Math.max(start, end)));
  while (a < b && /\s/u.test(text[a])) a++;
  while (b > a && /\s/u.test(text[b - 1])) b--;
  return b > a ? { start: a, end: b } : null;
}

/** Quote kept for a fragment: at most SCRIPT_LIMITS.quote characters; the offsets keep the full extent (the server accepts that). */
export function clipQuote(s: string): string {
  const max = SCRIPT_LIMITS.quote;
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** The `copy` target of a fragment: block id, the quote and its exact offsets inside the block text. */
export function fragmentTarget(block: Pick<PostBlock, "id" | "heading" | "text">, start: number, end: number): ScriptTarget | null {
  const r = trimSelection(block.text, start, end);
  if (!r) return null;
  return { kind: "copy", id: block.id, quote: clipQuote(block.text.slice(r.start, r.end)), offsets: { start: r.start, end: r.end }, label: blockTitle(block) };
}

/** The `copy` target of a whole block (no fragment): the quote is the start of the block. */
export function blockTarget(block: Pick<PostBlock, "id" | "heading" | "text">): ScriptTarget | null {
  return block.text ? fragmentTarget(block, 0, block.text.length) : null;
}

/**
 * Where a comment's fragment sits now: its offsets when the text there still is the quote, else the first place the
 * quote occurs (comments written by the agent or carried from another version may have none). Null when it is gone.
 */
export function locateFragment(text: string, target: ScriptTarget): { start: number; end: number } | null {
  const quote = (target.quote ?? "").replace(/…$/u, "");
  if (!quote) return null;
  const o = target.offsets;
  if (o && o.end <= text.length && text.slice(o.start, o.end).startsWith(quote)) return { start: o.start, end: o.end };
  const i = text.indexOf(quote);
  return i >= 0 ? { start: i, end: i + quote.length } : null;
}

/** Comments of this post by block id, with the range of their fragment (when it can be found). Deleted ones are left out. */
export function commentsByBlock(blocks: readonly PostBlock[], comments: readonly Comment[]): Map<string, { id: string; range: { start: number; end: number } | null }[]> {
  const out = new Map<string, { id: string; range: { start: number; end: number } | null }[]>();
  for (const c of comments) {
    const t = c.anchor.target;
    if (!t || t.kind !== "copy" || c.human.status === "deleted") continue;
    const block = blocks.find((b) => b.id === t.id);
    if (!block) continue;
    const list = out.get(block.id) ?? [];
    list.push({ id: c.id, range: locateFragment(block.text, t) });
    out.set(block.id, list);
  }
  return out;
}

/**
 * The same comments, with the ones whose fragment is not in this version marked `missing` (BL-137). Only for showing
 * them: the stored comment keeps its quote and its offsets.
 */
export function withMissing(blocks: readonly PostBlock[], comments: readonly Comment[]): Comment[] {
  return comments.map((c) => {
    const t = c.anchor.target;
    if (t?.kind !== "copy") return c;
    const block = blocks.find((b) => b.id === t.id);
    return block && locateFragment(block.text, t) ? c : { ...c, anchor: { ...c.anchor, target: { ...t, missing: true } } };
  });
}
