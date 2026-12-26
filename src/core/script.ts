/**
 * Script sidecar helpers (docs/PROTOCOL.md §8). Pure functions, no I/O, no Node-only APIs: safe to import from the
 * server, the CLI, the MCP server and the web UI.
 *
 * - parseScript: size limit + JSON + schema + integrity, resolves `ranges` from `beats` and collects warnings.
 * - scriptStatus: does the script belong to the video under review (ok | stale | unverified)?
 * - sectionWords: the transcript of each section, taken from the frozen timeline's `words` track (never duplicated).
 * - deriveRangesFromBeats / deriveAutoScript: placement and fallback built from the timeline.
 * - resolveTargetTime / validateTarget / findTarget / sectionAt: everything an anchor `target` needs.
 * - proposalFields / resolveProposal: script change proposals (BL-041, PROTOCOL §8.7).
 */
import { z } from "zod";
import {
  ANIMATION_KINDS,
  SCRIPT_KIND,
  SCRIPT_LIMITS,
  SCHEMA_VERSION,
  Script,
  type ScriptAnimation,
  type ScriptDecision,
  type ScriptDirection,
  type ScriptGuideline,
  type ScriptRange,
  type ScriptSection,
  type ScriptStatus,
  type ProposalInput,
  type ScriptTarget,
  type TimeSpan,
  type Timeline,
  type TimelineItem,
} from "./schema.js";

/** Durations differing by more than this (seconds) make a script without hash `stale`. */
export const SCRIPT_DURATION_TOLERANCE_S = 0.5;
/** Fallback auto-script: sections without a beat are cut in blocks of about this many seconds. */
export const AUTO_BLOCK_S = 60;
/** Contiguity tolerance (seconds) when merging cut items into ranges. */
const EPS = 1e-3;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const fix2 = (n: number) => n.toFixed(2);

// ------------------------------------------------------------------ parse ----

export interface ParseScriptOptions {
  /** frozen timeline of the review: lets sections without `ranges` be placed from their `beats` */
  timeline?: Timeline | null;
  /** known video duration (seconds): ranges/animations past it produce warnings (else `video.duration` is used) */
  videoDuration?: number | null;
}

export type ParseScriptResult =
  | { ok: true; script: Script; warnings: string[] }
  | { ok: false; errors: string[]; warnings: string[] };

/**
 * Parse and resolve a script sidecar. Accepts the raw file (string or bytes) or an already-parsed JSON value
 * (the byte limit is then checked on its JSON serialization).
 *
 * The returned script is the RESOLVED document that gets frozen: sections without `ranges` get them derived from
 * `beats` (warning "ranges derived from beats"), and every section's `ranges` is an array afterwards.
 * Errors (the script must be ignored): too large, not JSON, schema violation, duplicate ids, unknown section
 * references, or `source: "auto"` (reserved for Frameback).
 */
export function parseScript(input: string | Uint8Array | unknown, opts: ParseScriptOptions = {}): ParseScriptResult {
  const warnings: string[] = [];
  const fail = (...errors: string[]): ParseScriptResult => ({ ok: false, errors, warnings });

  let raw: unknown;
  if (typeof input === "string" || input instanceof Uint8Array) {
    const bytes = typeof input === "string" ? new TextEncoder().encode(input).length : input.byteLength;
    if (bytes > SCRIPT_LIMITS.maxBytes) return fail(`script is ${bytes} bytes; the limit is ${SCRIPT_LIMITS.maxBytes} bytes (2 MB)`);
    const text = (typeof input === "string" ? input : new TextDecoder("utf-8").decode(input)).replace(/^﻿/, "");
    try {
      raw = JSON.parse(text);
    } catch {
      return fail("script is not valid JSON");
    }
  } else {
    let json: string | undefined;
    try {
      json = JSON.stringify(input);
    } catch {
      return fail("script is not serializable JSON");
    }
    const bytes = new TextEncoder().encode(json ?? "").length;
    if (bytes > SCRIPT_LIMITS.maxBytes) return fail(`script is ${bytes} bytes; the limit is ${SCRIPT_LIMITS.maxBytes} bytes (2 MB)`);
    raw = input;
  }

  const res = Script.safeParse(raw);
  if (!res.success) return fail(...formatIssues(res.error));
  const parsed = res.data;
  if (parsed.source === "auto") return fail(`source: "auto" is reserved for the script Frameback derives; use "prewritten" or "inferred"`);

  // resolve placement
  const sections: ScriptSection[] = parsed.sections.map((s) => {
    if (s.ranges != null) return { ...s, ranges: sortRanges(s.ranges) };
    const beats = s.beats ?? [];
    if (beats.length && opts.timeline) {
      const derived = deriveRangesFromBeats(beats, opts.timeline);
      if (derived.length) {
        warnings.push(`section "${s.id}": ranges derived from beats (${beats.join(", ")})`);
        return { ...s, ranges: derived };
      }
    }
    if (beats.length && !s.omitted) warnings.push(`section "${s.id}": no ranges and no timeline cuts match its beats; shown as not placed`);
    return { ...s, ranges: [] };
  });
  const ordered = videoOrder(sections);
  if (ordered.some((s, i) => s !== sections[i])) warnings.push("sections reordered to their order in the video");
  const script: Script = { ...parsed, sections: ordered };

  // warnings (never fatal)
  if (!sections.length) warnings.push("script has no sections");
  const duration = opts.videoDuration ?? script.video.duration ?? null;
  for (const s of sections) {
    if (s.omitted && s.ranges!.length) warnings.push(`section "${s.id}" is omitted but has ranges; its ranges are ignored`);
    if (duration != null) {
      for (const r of s.ranges!) {
        if (r.end > duration + SCRIPT_DURATION_TOLERANCE_S) warnings.push(`section "${s.id}": range ${fix2(r.start)}–${fix2(r.end)}s extends past the video (${fix2(duration)}s)`);
      }
    }
  }
  if (duration != null) {
    for (const a of script.animations) {
      if ((a.end ?? a.start) > duration + SCRIPT_DURATION_TOLERANCE_S) warnings.push(`animation "${a.id}" at ${fix2(a.start)}s is past the video (${fix2(duration)}s)`);
    }
  }
  warnings.push(...overlapWarnings(sections));
  const decisionIds = new Set(script.decisions.map((d) => d.id));
  for (const d of script.decisions) {
    if (d.supersedes != null && !decisionIds.has(d.supersedes)) warnings.push(`decision "${d.id}" supersedes "${d.supersedes}", which is not in this version`);
  }
  return { ok: true, script, warnings };
}

/**
 * Sections in the order they appear in the video (first placed range), stable. A section without a placed range
 * (omitted or unplaced) stays right after the section that preceded it in the producer's array.
 */
function videoOrder(sections: ScriptSection[]): ScriptSection[] {
  let prevKey = Number.NEGATIVE_INFINITY;
  const keyed = sections.map((s, idx) => {
    const first = placedRanges(s)[0];
    if (first) prevKey = first.start;
    return { s, idx, key: first ? first.start : prevKey };
  });
  return keyed.sort((a, b) => a.key - b.key || a.idx - b.idx).map((k) => k.s);
}

function formatIssues(err: z.ZodError): string[] {
  return err.issues.slice(0, 20).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
}

function sortRanges(ranges: ScriptRange[]): ScriptRange[] {
  return [...ranges].sort((a, b) => a.start - b.start);
}

/** Placed (not omitted) ranges of a section, in time order. */
function placedRanges(s: ScriptSection): ScriptRange[] {
  return s.omitted ? [] : s.ranges ?? [];
}

function overlapWarnings(sections: ScriptSection[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < sections.length; i++) {
    for (let j = i + 1; j < sections.length; j++) {
      for (const a of placedRanges(sections[i])) {
        for (const b of placedRanges(sections[j])) {
          const s = Math.max(a.start, b.start);
          const e = Math.min(a.end, b.end);
          if (e - s > EPS) {
            out.push(`sections "${sections[i].id}" and "${sections[j].id}" overlap at ${fix2(s)}–${fix2(e)}s; words there belong to "${sections[i].id}"`);
          }
        }
      }
    }
  }
  return out;
}

// ----------------------------------------------------------------- status ----

/**
 * Does the script match the video under review?
 * - `ok`: both hashes known and equal (case-insensitive).
 * - `stale`: hashes known and different; or no hash to compare and both durations known and differing by > 0.5 s.
 * - `unverified`: anything else (nothing to compare, or only the durations agree — a duration is not an identity).
 */
export function scriptStatus(
  script: Pick<Script, "video">,
  video: { hash?: string | null; duration?: number | null },
): ScriptStatus {
  const sh = script.video.hash?.toLowerCase() ?? null;
  const vh = video.hash?.toLowerCase() ?? null;
  if (sh && vh) return sh === vh ? "ok" : "stale";
  const sd = script.video.duration ?? null;
  const vd = video.duration ?? null;
  if (sd != null && vd != null && Math.abs(sd - vd) > SCRIPT_DURATION_TOLERANCE_S) return "stale";
  return "unverified";
}

// ------------------------------------------------------------------ words ----

/** The word items of a timeline (track `words`, else the first track with `word` items), sorted by start. */
export function timelineWords(timeline: Timeline | null | undefined): TimelineItem[] {
  if (!timeline) return [];
  const isWord = (i: TimelineItem) => i.type === "word";
  const track = timeline.tracks.find((t) => t.id === "words" && t.items.some(isWord)) ?? timeline.tracks.find((t) => t.items.some(isWord));
  if (!track) return [];
  return track.items.filter(isWord).sort((a, b) => a.start - b.start);
}

const center = (w: TimelineItem) => (w.start + (w.end ?? w.start)) / 2;

/** Words of one range of a section, in time order. */
export interface SectionWordRun {
  range: ScriptRange;
  words: TimelineItem[];
}

/**
 * The transcript of every section: the timeline words whose CENTER falls in one of the section's ranges
 * (half-open `[start, end)`), grouped per range in time order. Overlaps: a word belongs to the first section in
 * `sections[]` order. Omitted or unplaced sections get `[]`. Without a `words` track every run is empty.
 * Every section id is a key of the result.
 */
export function sectionWords(script: Pick<Script, "sections">, timeline: Timeline | null | undefined): Map<string, SectionWordRun[]> {
  const words = timelineWords(timeline);
  const centers = words.map(center);
  const taken = new Uint8Array(words.length);
  const out = new Map<string, SectionWordRun[]>();
  for (const s of script.sections) {
    const runs: SectionWordRun[] = [];
    for (const range of sortRanges(placedRanges(s))) {
      const list: TimelineItem[] = [];
      // centers are not strictly sorted when words overlap; starts are. Scan from the first word that could qualify.
      for (let i = lowerBound(words, range.start - 60); i < words.length && words[i].start < range.end; i++) {
        if (!taken[i] && centers[i] >= range.start && centers[i] < range.end) {
          taken[i] = 1;
          list.push(words[i]);
        }
      }
      runs.push({ range, words: list });
    }
    out.set(s.id, runs);
  }
  return out;
}

/** First index whose start >= t (items sorted by start). */
function lowerBound(items: TimelineItem[], t: number): number {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].start < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The section shown as active at time t: the first section (array order) with a placed range containing t. */
export function sectionAt(script: Pick<Script, "sections">, t: number): string | null {
  for (const s of script.sections) {
    for (const r of placedRanges(s)) if (t >= r.start && t < r.end) return s.id;
  }
  return null;
}

// ------------------------------------------------------- timeline → script ----

interface Cut {
  start: number;
  end: number;
  beat: string | null;
}

/** Cut items of the primary track (`cuts`, else the first track with `range` items), output order, positive length. */
function cutItems(timeline: Timeline | null | undefined): Cut[] {
  if (!timeline) return [];
  const usable = (items: TimelineItem[]) => items.filter((i) => i.type === "range" && i.end != null && i.end > i.start);
  const track = timeline.tracks.find((t) => t.id === "cuts" && usable(t.items).length > 0) ?? timeline.tracks.find((t) => usable(t.items).length > 0);
  if (!track) return [];
  return usable(track.items)
    .map((i) => ({ start: i.start, end: i.end!, beat: typeof i.meta?.beat === "string" && i.meta.beat !== "" ? i.meta.beat : null }))
    .sort((a, b) => a.start - b.start);
}

/** Union of spans, merging those that touch (within 1 ms), in time order. */
function mergeSpans(spans: { start: number; end: number }[]): ScriptRange[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: ScriptRange[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end + EPS) last.end = r3(Math.max(last.end, s.end));
    else out.push({ start: r3(s.start), end: r3(s.end) });
  }
  return out;
}

/** Ranges of the cut items whose `meta.beat` is one of `beats` (exact match), merged where contiguous. */
export function deriveRangesFromBeats(beats: readonly string[], timeline: Timeline | null | undefined): ScriptRange[] {
  const wanted = new Set(beats);
  return mergeSpans(cutItems(timeline).filter((c) => c.beat !== null && wanted.has(c.beat)));
}

const KNOWN_ANIMATION_KINDS = new Set<string>(ANIMATION_KINDS);
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const stripControls = (s: string) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");

/**
 * Fallback when there is no script sidecar (Frameback without a script producer). Never frozen.
 * Sections: consecutive cuts with the same `meta.beat`; cuts without a beat are grouped in blocks of ~60 s;
 * without cuts but with words, a single "Transcript" section. Ids `auto-1`, `auto-2`… Animations: items of the
 * `motion` and `broll` tracks (ids `auto-a1`…). Returns null when no section can be built.
 * The result has `source: "auto"`, `scriptId: "auto"`, `version: 1`; anchors to it record `scriptVersion: null`.
 */
export function deriveAutoScript(timeline: Timeline | null | undefined): Script | null {
  if (!timeline) return null;
  const sections: ScriptSection[] = [];
  const add = (title: string, beat: string | null, spans: { start: number; end: number }[]) =>
    sections.push({
      id: `auto-${sections.length + 1}`,
      title: clip(stripControls(title), SCRIPT_LIMITS.shortText) || `Part ${sections.length + 1}`,
      purpose: null,
      ranges: mergeSpans(spans),
      beats: beat ? [clip(stripControls(beat), SCRIPT_LIMITS.shortText)] : null,
      text: null,
      omitted: false,
    });

  const cuts = cutItems(timeline);
  if (cuts.length) {
    let i = 0;
    while (i < cuts.length) {
      const beat = cuts[i].beat;
      let j = i;
      while (j + 1 < cuts.length && cuts[j + 1].beat === beat) j++;
      const run = cuts.slice(i, j + 1);
      if (beat !== null) {
        add(beat, beat, run);
      } else {
        let block: Cut[] = [];
        let blockDur = 0;
        for (const c of run) {
          block.push(c);
          blockDur += c.end - c.start;
          if (blockDur >= AUTO_BLOCK_S) {
            add(`Part ${sections.length + 1}`, null, block);
            block = [];
            blockDur = 0;
          }
        }
        if (block.length) add(`Part ${sections.length + 1}`, null, block);
      }
      i = j + 1;
    }
  } else {
    const words = timelineWords(timeline);
    if (words.length) {
      const lastEnd = Math.max(...words.map((w) => w.end ?? w.start));
      const end = Math.max(timeline.duration ?? 0, lastEnd);
      if (end > 0) add("Transcript", null, [{ start: 0, end }]);
    }
  }
  if (!sections.length) return null;

  const draft = { sections } as Pick<Script, "sections">;
  const animations: ScriptAnimation[] = [];
  for (const track of timeline.tracks.filter((t) => t.id === "motion" || t.id === "broll")) {
    for (const item of [...track.items].sort((a, b) => a.start - b.start)) {
      const kind = KNOWN_ANIMATION_KINDS.has(item.type) ? item.type : /^[a-z0-9_-]{1,40}$/.test(item.type) ? item.type : "other";
      const end = item.end != null && item.end >= item.start ? item.end : null;
      animations.push({
        id: `auto-a${animations.length + 1}`,
        section: sectionAt(draft, item.start),
        kind,
        label: clip(stripControls(item.label ?? "") || kind, SCRIPT_LIMITS.shortText),
        text: null,
        start: item.start,
        end,
      });
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: SCRIPT_KIND,
    scriptId: "auto",
    version: 1,
    source: "auto",
    producer: { name: "frameback", version: null },
    createdAt: null,
    video: { file: clip(stripControls(timeline.video ?? ""), SCRIPT_LIMITS.shortText), duration: timeline.duration ?? null, hash: null },
    title: "Auto script",
    summary: null,
    sections,
    guidelines: [],
    decisions: [],
    animations,
    directions: [],
    original: null,
  };
}

// ----------------------------------------------------------------- target ----

export type ScriptObject =
  | { kind: "section"; section: ScriptSection }
  | { kind: "animation"; animation: ScriptAnimation }
  | { kind: "decision"; decision: ScriptDecision }
  | { kind: "guideline"; guideline: ScriptGuideline }
  | { kind: "direction"; direction: ScriptDirection };

/**
 * The object a target points at, or null. `text` and `transcript` resolve to their section.
 * (Only the current script is targetable: `original` never is.)
 */
export function findTarget(script: Script, target: Pick<ScriptTarget, "kind" | "id">): ScriptObject | null {
  switch (target.kind) {
    case "section":
    case "text":
    case "transcript": {
      const section = script.sections.find((s) => s.id === target.id);
      return section ? { kind: "section", section } : null;
    }
    case "animation": {
      const animation = script.animations.find((a) => a.id === target.id);
      return animation ? { kind: "animation", animation } : null;
    }
    case "decision": {
      const decision = script.decisions.find((d) => d.id === target.id);
      return decision ? { kind: "decision", decision } : null;
    }
    case "guideline": {
      const guideline = script.guidelines.find((g) => g.id === target.id);
      return guideline ? { kind: "guideline", guideline } : null;
    }
    case "direction": {
      const direction = script.directions.find((d) => d.id === target.id);
      return direction ? { kind: "direction", direction } : null;
    }
    case "image":
    case "copy":
      return null; // publishing asset targets (EP-004) never point into a script
  }
}

/**
 * Why a target is not valid for this script, or null when it is. Checks that the object exists, that a `text`
 * target's field has text and its offsets fit inside it, and that a `transcript` target's section is placed.
 * (The shape rules — field/quote/offsets per kind, lengths — are already enforced by the schema.)
 */
export function validateTarget(script: Script, target: ScriptTarget): string | null {
  const obj = findTarget(script, target);
  if (!obj) return `${target.kind} "${target.id}" does not exist in script version ${script.version}`;
  if (target.kind === "text" && obj.kind === "section") {
    const value = target.field ? obj.section[target.field] : null;
    if (value == null || value === "") return `section "${target.id}" has no ${target.field}`;
    if (target.offsets && target.offsets.end > value.length) return `offsets ${target.offsets.start}–${target.offsets.end} are outside ${target.field} (length ${value.length})`;
  }
  if (target.kind === "transcript" && obj.kind === "section" && !placedRanges(obj.section).length) {
    return `section "${target.id}" is not in this cut, it has no transcript`;
  }
  return null;
}

const spanOfRange = (r: ScriptRange): TimeSpan => ({ start: r.start, end: r.end });

export interface ResolveTargetOptions {
  /** frozen timeline: lets a `transcript` target be located by its quote among the section's words */
  timeline?: Timeline | null;
  /** the exact span the reviewer selected (composer): wins for `transcript` targets */
  selection?: TimeSpan | null;
}

/**
 * The `anchor.time` a target implies, or null when it has none (missing object, global item, omitted/unplaced
 * section).
 * - section → its first range; animation → its span (`end` null = point);
 * - text / decision / guideline / direction → the first range of their (placed) section;
 * - transcript → `selection` if given; else the span of the first occurrence of `quote` among the section's words
 *   (case/punctuation-insensitive) when a timeline is given; else the section's first range.
 */
export function resolveTargetTime(script: Script, target: ScriptTarget, opts: ResolveTargetOptions = {}): TimeSpan | null {
  const obj = findTarget(script, target);
  if (!obj) return null;
  const firstRangeOf = (sectionId: string | null | undefined): TimeSpan | null => {
    if (sectionId == null) return null;
    const s = script.sections.find((x) => x.id === sectionId);
    const r = s ? placedRanges(s)[0] : undefined;
    return r ? spanOfRange(r) : null;
  };
  switch (obj.kind) {
    case "animation":
      return { start: obj.animation.start, end: obj.animation.end ?? null };
    case "decision":
      return firstRangeOf(obj.decision.section);
    case "guideline":
      return firstRangeOf(obj.guideline.section);
    case "direction":
      return firstRangeOf(obj.direction.section);
    case "section": {
      const placed = placedRanges(obj.section);
      if (!placed.length) return null;
      if (target.kind === "transcript") {
        if (opts.selection) return { start: opts.selection.start, end: opts.selection.end ?? null };
        if (opts.timeline && target.quote) {
          const runs = sectionWords(script, opts.timeline).get(obj.section.id) ?? [];
          const hit = findQuote(runs.flatMap((r) => r.words), target.quote);
          if (hit) return hit;
        }
      }
      return spanOfRange(placed[0]);
    }
  }
}

const norm = (s: string) => s.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "");

/** Span of the first run of consecutive words whose normalized tokens equal the quote's tokens. */
function findQuote(words: TimelineItem[], quote: string): TimeSpan | null {
  const tokens = quote.split(/\s+/).map(norm).filter(Boolean);
  if (!tokens.length) return null;
  const labels = words.map((w) => norm(w.label ?? ""));
  outer: for (let i = 0; i + tokens.length <= words.length; i++) {
    for (let k = 0; k < tokens.length; k++) if (labels[i + k] !== tokens[k]) continue outer;
    const last = words[i + tokens.length - 1];
    return { start: words[i].start, end: last.end ?? last.start };
  }
  return null;
}

// --------------------------------------------------------------- proposals ----

/** The texts a proposal on `target` may replace, as `[field, value]`, in display order (only non-empty ones). */
export function proposalFields(script: Script, target: Pick<ScriptTarget, "kind" | "id" | "field">): [string, string][] {
  const obj = findTarget(script, target);
  if (!obj) return [];
  const pick = (pairs: [string, string | null | undefined][]) => pairs.filter((p): p is [string, string] => !!p[1]);
  switch (obj.kind) {
    case "section":
      if (target.kind === "text") return target.field ? pick([[target.field, obj.section[target.field]]]) : [];
      return pick([["title", obj.section.title], ["purpose", obj.section.purpose], ["text", obj.section.text]]);
    case "animation":
      return pick([["label", obj.animation.label], ["text", obj.animation.text]]);
    case "decision":
      return pick([["text", obj.decision.text]]);
    case "guideline":
      return pick([["text", obj.guideline.text]]);
    case "direction":
      return pick([["text", obj.direction.text]]);
  }
}

/** Where a proposal's `before` sits in the frozen script: the field and its UTF-16 offsets; null if it is not there. */
export function locateProposal(script: Script, p: { target: Pick<ScriptTarget, "kind" | "id" | "field">; before: string }): { field: string; start: number; end: number } | null {
  for (const [field, value] of proposalFields(script, p.target)) {
    if (p.before === "") return { field, start: value.length, end: value.length };
    const i = value.indexOf(p.before);
    if (i >= 0) return { field, start: i, end: i + p.before.length };
  }
  return null;
}

const firstChars = (s: string, n: number) => Array.from(s).slice(0, n).join("");

/**
 * Validate a proposal against the review's frozen (producer) script and complete its target (BL-041).
 * Rules: the target exists (same rule as `invalid_target`); `transcript` targets are refused (the transcript is what
 * was said, a proposal changes the written script: target the section `text` instead); `after` differs from
 * `before`; and `before` is the current text of the target or an exact part of it ("" = an addition). A `before`
 * that does not match is REJECTED, not warned: the UI places the suggestion by finding `before` in the frozen text,
 * so a mismatch could not be shown in place and would mislead the reviewer.
 * The completed target gets `scriptVersion`, a `label` and, for `text`, `quote` (the replaced text, ≤ 500) and
 * `offsets`.
 */
export function resolveProposal(script: Script, input: ProposalInput): { ok: true; target: ScriptTarget } | { ok: false; error: string } {
  const t = input.target;
  const fail = (error: string) => ({ ok: false as const, error });
  if (t.kind === "transcript") return fail("a proposal cannot target the transcript (what was said): target the section text (kind text, field text) instead");
  if (t.kind === "text" && t.field == null) return fail("kind=text requires field (title | purpose | text)");
  if (t.kind !== "text" && t.field != null) return fail("field is only allowed for kind=text");
  if (input.after === input.before) return fail("after is the same as before: nothing to propose");
  const obj = findTarget(script, t);
  if (!obj) return fail(`${t.kind} "${t.id}" does not exist in script version ${script.version}`);
  const fields = proposalFields(script, t);
  if (t.kind === "text" && !fields.length) return fail(`section "${t.id}" has no ${t.field}`);
  const at = locateProposal(script, { target: t, before: input.before });
  if (!at) {
    const where = t.kind === "text" ? `${t.field} of section "${t.id}"` : `text of ${t.kind} "${t.id}"`;
    return fail(`before does not match the frozen script: it must be the current ${where} (or an exact part of it), copied exactly`);
  }
  const label =
    t.label ??
    (obj.kind === "section" ? obj.section.title : obj.kind === "animation" ? obj.animation.label : null);
  const target: ScriptTarget = { kind: t.kind, id: t.id, scriptVersion: script.version, ...(label ? { label: firstChars(label, SCRIPT_LIMITS.label) } : {}) };
  if (t.kind === "text") {
    const value = fields[0][1];
    target.field = t.field;
    if (input.before) {
      target.quote = firstChars(input.before, SCRIPT_LIMITS.quote);
      target.offsets = { start: at.start, end: at.end };
    } else {
      target.quote = t.quote ?? firstChars(value, SCRIPT_LIMITS.quote);
    }
  }
  const problem = validateTarget(script, target);
  return problem ? fail(problem) : { ok: true, target };
}
