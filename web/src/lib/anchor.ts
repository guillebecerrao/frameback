/** Building comment anchors from what the reviewer selected, enriched from the timeline. */
import type { Anchor, Category, EntityRef, Region, Script, ScriptTarget, TimeSpan, Timeline, TimelineItem, TimelineTrack } from "@core/schema";
import { SCRIPT_LIMITS } from "@core/schema";
import { sourceAt as cutSourceAt } from "@core/remap";
import { frameIndex } from "./time";

/** What the reviewer has selected so far and is about to comment on. */
export interface Draft {
  /** distinguishes one composing session from the next (resets the composer form) */
  id: number;
  start: number;
  end: number | null;
  region: Region | null;
  entity: EntityRef | null;
  /** BL-038: the script object (or fragment) being commented; its time is derived, not editable */
  target?: ScriptTarget | null;
  /** target without a place in the video (global item, omitted section): the anchor carries no time */
  timeless?: boolean;
  /** BL-080: a general comment about the whole video; the anchor is just `{scope: "video"}` (no time, no target) */
  scope?: "video" | null;
}

/** In/out marks set with I / O or by dragging the ruler; they become the comment's range. */
export interface Marks { in: number | null; out: number | null }

const WORDS_TRACK_TYPE = "word";

function wordsTrack(timeline: Timeline | null): TimelineTrack | undefined {
  return timeline?.tracks.find((t) => t.id === "words") ?? timeline?.tracks.find((t) => t.items.some((i) => i.type === WORDS_TRACK_TYPE));
}

/**
 * Words spoken in [start, end] (words whose center falls inside). A point anchor takes ±`pointContext` seconds so the
 * excerpt still gives the agent something to read.
 */
export function transcriptFor(timeline: Timeline | null, start: number, end: number | null, pointContext = 1.5): string | undefined {
  const track = wordsTrack(timeline);
  if (!track) return undefined;
  const isRange = end != null && end > start;
  const lo = isRange ? start : start - pointContext;
  const hi = isRange ? end : start + pointContext;
  const words = track.items
    .filter((w) => {
      const center = (w.start + (w.end ?? w.start)) / 2;
      return center >= lo && center <= hi;
    })
    .sort((a, b) => a.start - b.start)
    .map((w) => (w.label ?? "").trim())
    .filter(Boolean);
  return words.length ? words.join(" ") : undefined;
}

/** The source clip and the moment of it on screen at output time `t`, through the cuts (speed included). */
export function sourceAt(timeline: Timeline | null, t: number): { name: string; time: number } | undefined {
  return cutSourceAt(timeline, t) ?? undefined;
}

export function entityRef(track: TimelineTrack, item: TimelineItem): EntityRef {
  return { track: track.id, id: item.id, type: item.type, ...(item.label ? { label: item.label } : {}) };
}

/** A category that matches the selected entity, so the composer starts with a sensible default. */
export function suggestCategory(draft: Omit<Draft, "id">): Category {
  if (draft.target && !draft.entity) {
    if (draft.target.kind === "animation") return "motion";
    if (draft.target.kind === "guideline") return "element";
    return "other";
  }
  switch (draft.entity?.type) {
    case "range": return "cut";
    case "transition": return "transition";
    case "broll": return "broll";
    case "caption":
    case "word": return "caption";
    case "punch": return "motion";
    case "speaker": return "audio";
  }
  if (draft.entity) return "element";
  return draft.region ? "framing" : "other";
}

export function buildAnchor(draft: Omit<Draft, "id">, fps: number, timeline: Timeline | null): Anchor {
  if (draft.scope === "video") return { scope: "video" };
  const target = draft.target ?? undefined;
  if (draft.timeless && target) return { target };
  const isRange = draft.end != null && draft.end > draft.start;
  // Fragments of the script carry their own text; the transcript excerpt is for time anchors and spoken targets.
  const wantsExcerpt = !target || target.kind === "transcript" || target.kind === "animation";
  const transcript = wantsExcerpt ? transcriptFor(timeline, draft.start, draft.end) : undefined;
  const source = sourceAt(timeline, draft.start);
  return {
    time: { start: draft.start, end: isRange ? draft.end : null },
    frame: frameIndex(draft.start, fps),
    ...(draft.region ? { region: draft.region } : {}),
    ...(draft.entity ? { entity: draft.entity } : {}),
    ...(source ? { source } : {}),
    ...(transcript ? { transcript } : {}),
    ...(target ? { target } : {}),
  };
}

// ------------------------------------------------------------------ script targets (BL-038) ----
// Everything below is DOM-light on purpose: it only reads `nodeType`, `parentNode`, `childNodes`, `textContent`,
// `dataset` and `nextSibling`/`previousSibling`, so it is unit tested with plain objects (anchor.test.ts).

const MAX_LABEL = 200;
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1)).trimEnd()}…`);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** Display label stored in `target.label` ("Hook", "Lower third · Name + role"…). */
export function targetLabel(script: Script, kind: ScriptTarget["kind"], id: string): string {
  const sec = (sid: string | null | undefined) => (sid ? script.sections.find((s) => s.id === sid)?.title : undefined);
  switch (kind) {
    case "section": case "text": case "transcript": return clip(oneLine(sec(id) ?? id), MAX_LABEL);
    case "animation": {
      const a = script.animations.find((x) => x.id === id);
      return clip(a ? oneLine(`${a.kind.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase())} · ${a.label}`) : id, MAX_LABEL);
    }
    case "decision": return clip(oneLine(script.decisions.find((x) => x.id === id)?.text ?? id), 80);
    case "guideline": return clip(oneLine(script.guidelines.find((x) => x.id === id)?.text ?? id), 80);
    case "direction": return clip(oneLine(script.directions.find((x) => x.id === id)?.text ?? id), 80);
    case "image": case "copy": return clip(id, MAX_LABEL); // publishing asset targets (EP-004) are not in a script
  }
}

/** The target of a whole object (section, animation, decision, guideline, direction). */
export function objectTarget(script: Script, kind: Exclude<ScriptTarget["kind"], "text" | "transcript">, id: string, auto: boolean): ScriptTarget {
  return { kind, id, label: targetLabel(script, kind, id), scriptVersion: auto ? null : script.version };
}

/** Chip text of a target in the composer and on cards: `§ Hook · “quote…”`, or the object's label. */
export function targetChipText(t: ScriptTarget): string {
  const label = t.label ?? t.id;
  if (t.kind === "section") return `§ ${label}`;
  if (t.kind === "text" || t.kind === "transcript") return t.quote ? `§ ${label} · “${clip(oneLine(t.quote), 60)}”` : `§ ${label}`;
  // labels written by the UI / agents usually already name the variant ("Cover 9:16 · B"): never say it twice
  if (t.kind === "image") return t.variant && !label.toUpperCase().endsWith(` · ${t.variant.toUpperCase()}`) ? `${label} · ${t.variant.toUpperCase()}` : label;
  if (t.kind === "copy") return t.quote ? `${label} · “${clip(oneLine(t.quote), 60)}”` : label;
  return label;
}

export function targetKindLabel(kind: ScriptTarget["kind"]): string {
  return kind === "text" ? "Script text" : kind[0].toUpperCase() + kind.slice(1);
}

/** Minimal structural view of a DOM node: enough for real nodes and for test doubles. */
export interface NodeLike {
  nodeType: number;
  textContent: string | null;
  parentNode: NodeLike | null;
  childNodes: ArrayLike<NodeLike>;
  nextSibling?: NodeLike | null;
  previousSibling?: NodeLike | null;
  dataset?: Record<string, string | undefined>;
}
export interface RangeLike {
  startContainer: NodeLike;
  startOffset: number;
  endContainer: NodeLike;
  endOffset: number;
}
/** The flat word arrays of the script view (`WordIndex`): just what the selection needs. */
export interface WordsLike { text: readonly string[]; start: ArrayLike<number>; end: ArrayLike<number> }

/** What a selection in the script turns into: the target, the time span it covers (transcript) and whether it was clipped. */
export interface SelectionTarget {
  target: ScriptTarget;
  /** span of the selected words, transcript only */
  selection?: TimeSpan;
  /** the selection crossed fields or sections and was cut to where it started */
  clipped: boolean;
  /** what to highlight (Frameback's own highlight, independent of the native selection) */
  highlight: Highlight;
}

/** The stretch of script text the Frameback highlight covers: transcript words (display indexes) or text offsets. */
export type Highlight =
  | { kind: "transcript"; id: string; g0: number; g1: number }
  | { kind: "text"; id: string; field: "title" | "purpose" | "text"; start: number; end: number };

const ELEMENT = 1, TEXT = 3;
const isEl = (n: NodeLike | null | undefined): n is NodeLike => !!n && n.nodeType === ELEMENT;

/** Nearest ancestor-or-self element carrying `data-target-kind` (and, for `text`, `data-target-field`). */
function ownerOf(n: NodeLike | null): NodeLike | null {
  for (let cur = n; cur; cur = cur.parentNode) if (isEl(cur) && cur.dataset?.targetKind) return cur;
  return null;
}

/** Nearest ancestor-or-self element carrying `data-w`. */
function wordOf(n: NodeLike | null): NodeLike | null {
  for (let cur = n; cur; cur = cur.parentNode) {
    if (isEl(cur) && cur.dataset?.w != null) return cur;
    if (isEl(cur) && cur.dataset?.targetKind) return null;
  }
  return null;
}

/** UTF-16 offset of (node, offset) inside the text of `root`, counting every text node in document order. */
export function textOffsetIn(root: NodeLike, node: NodeLike, offset: number): number {
  let total = 0, done = false;
  const walk = (n: NodeLike) => {
    if (done) return;
    if (n === node) {
      if (n.nodeType === TEXT) total += offset;
      else for (let i = 0; i < Math.min(offset, n.childNodes.length); i++) total += n.childNodes[i].textContent?.length ?? 0;
      done = true;
      return;
    }
    if (n.nodeType === TEXT) { total += n.textContent?.length ?? 0; return; }
    for (let i = 0; i < n.childNodes.length && !done; i++) walk(n.childNodes[i]);
  };
  walk(root);
  return done ? total : -1;
}

const contains = (root: NodeLike, n: NodeLike) => { for (let c: NodeLike | null = n; c; c = c.parentNode) if (c === root) return true; return false; };

/** The word element a boundary point belongs to: `edge` start takes the next word, end the previous one. */
function boundaryWord(root: NodeLike, node: NodeLike, offset: number, edge: "start" | "end"): NodeLike | null {
  const direct = wordOf(node);
  if (direct && contains(root, direct)) return direct;
  // between words: the boundary sits on the paragraph or on a space text node
  let from: NodeLike | null = null;
  if (node.nodeType === TEXT) from = edge === "start" ? node.nextSibling ?? null : node.previousSibling ?? null;
  else from = (edge === "start" ? node.childNodes[offset] : node.childNodes[offset - 1]) ?? null;
  const step = (n: NodeLike) => (edge === "start" ? n.nextSibling ?? null : n.previousSibling ?? null);
  for (let cur = from; cur; cur = step(cur)) {
    if (isEl(cur) && cur.dataset?.w != null) return cur;
    const inner = isEl(cur) ? wordOf(cur) : null;
    if (inner) return inner;
  }
  return null;
}

/**
 * Turn a selection (range) inside the script into a comment target.
 * - script text (`data-target-kind="text"`, with a `data-target-field`): `{kind:"text", id, field, quote, offsets}`;
 *   offsets are UTF-16 in the field, end exclusive, trimmed of surrounding whitespace;
 * - transcript paragraphs: whole words, `{kind:"transcript", id, quote}` plus the span of the words;
 * - a selection that crosses fields or sections is cut to the field/section where it started (`clipped`).
 * Anything else (titles, decisions, buttons…) returns null. `quote` is capped at SCRIPT_LIMITS.quote.
 */
export function selectionTarget(range: RangeLike, words: WordsLike, script: Script, auto: boolean): SelectionTarget | null {
  const a = ownerOf(range.startContainer);
  if (!a) return null;
  const kind = a.dataset!.targetKind, id = a.dataset!.targetId;
  if (!id) return null;
  const scriptVersion = auto ? null : script.version;
  const label = targetLabel(script, kind === "text" ? "text" : "transcript", id);
  const b = ownerOf(range.endContainer);

  if (kind === "text") {
    const field = a.dataset!.targetField;
    if (field !== "title" && field !== "purpose" && field !== "text") return null;
    const full = a.textContent ?? "";
    const start = textOffsetIn(a, range.startContainer, range.startOffset);
    let end = b === a ? textOffsetIn(a, range.endContainer, range.endOffset) : full.length;
    const clipped = b !== a;
    if (start < 0 || end < 0) return null;
    return finishText({ id, field, full, start, end, label, scriptVersion, clipped });
  }

  if (kind === "transcript") {
    const sameSection = !!b && b.dataset!.targetKind === "transcript" && b.dataset!.targetId === id;
    const first = boundaryWord(a, range.startContainer, range.startOffset, "start");
    let last: NodeLike | null;
    if (sameSection) last = boundaryWord(b!, range.endContainer, range.endOffset, "end");
    else last = lastWordOf(a);
    if (!first || !last) return null;
    const g0 = Number(first.dataset!.w), g1 = Number(last.dataset!.w);
    return transcriptSelection(words, script, auto, id, g0, g1, !sameSection);
  }
  return null;
}

/**
 * A run of transcript words [g0, g1] (display indexes, inclusive) of section `id` as a comment target: the quote (capped
 * at SCRIPT_LIMITS.quote), the span from the first word's start to the last word's end, and the highlight to draw.
 * Shared by the mouse selection (DOM range -> words) and the touch selection (long-press + drag over words).
 */
export function transcriptSelection(words: WordsLike, script: Script, auto: boolean, id: string, g0: number, g1: number, clipped = false): SelectionTarget | null {
  if (!Number.isFinite(g0) || !Number.isFinite(g1) || g1 < g0 || g0 < 0 || g1 >= words.text.length) return null;
  let quote = "";
  let gEnd = g0;
  for (let g = g0; g <= g1; g++) {
    const next = quote ? `${quote} ${words.text[g]}` : words.text[g];
    if (next.length > SCRIPT_LIMITS.quote) break;
    quote = next;
    gEnd = g;
  }
  if (!quote) return null;
  let s = words.start[g0], e = words.end[gEnd];
  if (e < s) [s, e] = [e, s];
  return {
    target: { kind: "transcript", id, quote, label: targetLabel(script, "transcript", id), scriptVersion: auto ? null : script.version },
    selection: { start: s, end: e > s ? e : null },
    clipped,
    highlight: { kind: "transcript", id, g0, g1: gEnd },
  };
}

/**
 * A stretch [start, end) of the text of one field (`full`) as a comment target (BL-082: the selection handles move the
 * edges of a written-script selection). Same trimming and cap as a native selection.
 */
export function textSelection(script: Script, auto: boolean, id: string, field: "title" | "purpose" | "text", full: string, start: number, end: number): SelectionTarget | null {
  return finishText({ id, field, full, start, end, label: targetLabel(script, "text", id), scriptVersion: auto ? null : script.version, clipped: false });
}

function lastWordOf(root: NodeLike): NodeLike | null {
  for (let i = root.childNodes.length - 1; i >= 0; i--) {
    const c = root.childNodes[i];
    if (isEl(c) && c.dataset?.w != null) return c;
  }
  return null;
}

function finishText(p: { id: string; field: "title" | "purpose" | "text"; full: string; start: number; end: number; label: string; scriptVersion: number | null; clipped: boolean }): SelectionTarget | null {
  let { start, end } = p;
  if (end < start) [start, end] = [end, start];
  end = Math.min(end, p.full.length, start + SCRIPT_LIMITS.quote);
  while (start < end && /\s/.test(p.full[start])) start++;
  while (end > start && /\s/.test(p.full[end - 1])) end--;
  if (end <= start) return null;
  return {
    target: { kind: "text", id: p.id, field: p.field, quote: p.full.slice(start, end), offsets: { start, end }, label: p.label, scriptVersion: p.scriptVersion },
    clipped: p.clipped,
    highlight: { kind: "text", id: p.id, field: p.field, start, end },
  };
}
