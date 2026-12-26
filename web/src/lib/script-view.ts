/**
 * View-model of the script pane (BL-037): the resolved script document + the frozen timeline become a flat list of
 * rows (global header, section headers, transcript paragraphs, animation chips, range separators) that the pane
 * virtualizes, plus flat word arrays for the per-frame "current word" lookup.
 *
 * Pure and DOM-free: everything here is unit tested (script-view.test.ts).
 * - Order = `script.sections[]` (Frameback froze them in video order).
 * - Transcript = the timeline `words` track split per section by `sectionWords` (never duplicated in the script).
 * - Animations are interleaved in their section's transcript at their start time; global or unplaced ones go to
 *   the header (global) or right under their section header.
 */
import type {
  Script, ScriptAnimation, ScriptDecision, ScriptDirection, ScriptGuideline, ScriptRange, ScriptSection, Timeline, TimelineItem,
} from "@core/schema";
import { deriveAutoScript, sectionAt, sectionWords, timelineWords } from "@core/script";

/** Paragraph cuts: a pause longer than this always starts a new paragraph. */
export const PARA_PAUSE_S = 1;
/** Hard cap of words per paragraph (the unit of virtualization). */
export const PARA_MAX_WORDS = 60;
/** Sentence-final punctuation starts a new paragraph once the paragraph has at least this many words. */
export const PARA_SENTENCE_MIN_WORDS = 20;
/** Between two words the previous one stays "current" for this long (no flicker in short pauses). */
export const WORD_HOLD_S = 0.6;

export interface SectionItems {
  guidelines: ScriptGuideline[];
  decisions: ScriptDecision[];
  directions: ScriptDirection[];
}

export type ScriptRow =
  | ({ kind: "head"; key: string; animations: ScriptAnimation[] } & SectionItems)
  | ({ kind: "section"; key: string; section: ScriptSection; ordinal: number; placed: boolean; words: number } & SectionItems)
  /** separator before the 2nd, 3rd… range of a multi-range section */
  | { kind: "range"; key: string; sectionId: string; range: ScriptRange; rangeIndex: number }
  /** words [w0, w1) of the flat word arrays */
  | {
      kind: "para"; key: string; sectionId: string; w0: number; w1: number; start: number; end: number;
      /** BL-119, Transcript view only: the turn this paragraph belongs to, its speaker key, and whether it opens the turn */
      turn?: number; speaker?: string | null; turnHead?: boolean;
    }
  | { kind: "anim"; key: string; sectionId: string | null; anim: ScriptAnimation }
  | { kind: "note"; key: string; sectionId: string; text: string };

export interface WordIndex {
  /** in display order (index = global word index `gi`, the `data-w` of its span) */
  text: string[];
  start: Float64Array;
  end: Float64Array;
  /** row (index in `rows`) holding each word */
  row: Int32Array;
  /** display indexes sorted by start time (display order differs from time order with multi-range sections) */
  byTime: Int32Array;
  /** `start` in `byTime` order, for the binary search */
  timeStarts: Float64Array;
}

export interface ScriptView {
  script: Script;
  /** derived from the timeline (no script sidecar) */
  auto: boolean;
  rows: ScriptRow[];
  words: WordIndex;
  /** the timeline has a words track at all */
  hasTranscript: boolean;
  /** section id → index of its header row */
  sectionRow: Map<string, number>;
  /**
   * `${kind}:${id}` → row index of the object (section, animation, decision, guideline, direction; transcript = its
   * section). Hook for BL-038 (scroll to a comment's target) and BL-041 (show a proposal in place).
   */
  targets: Map<string, number>;
}

/** The document the pane shows: the frozen script, else the auto-script derived from the timeline, else nothing. */
export function resolveScriptDoc(script: Script | null | undefined, timeline: Timeline | null | undefined): { script: Script; auto: boolean } | null {
  if (script) return { script, auto: false };
  const auto = deriveAutoScript(timeline);
  return auto && auto.sections.length ? { script: auto, auto: true } : null;
}

const SENTENCE_END = /[.?!…]["'”’)\]]*$/;
const speakerOf = (w: TimelineItem) => (typeof w.meta?.speaker === "string" ? w.meta.speaker : null);

function bySection<T extends { section?: string | null }>(items: T[]): { global: T[]; of: Map<string, T[]> } {
  const global: T[] = [];
  const of = new Map<string, T[]>();
  for (const it of items) {
    if (it.section == null) global.push(it);
    else {
      const list = of.get(it.section);
      if (list) list.push(it);
      else of.set(it.section, [it]);
    }
  }
  return { global, of };
}

/** Index of the range of `ranges` that holds `t`, else the nearest one. */
function rangeFor(ranges: ScriptRange[], t: number): number {
  let best = 0, bestD = Infinity;
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (t >= r.start && t < r.end) return i;
    const d = t < r.start ? r.start - t : t - r.end;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

export function buildScriptView(script: Script, timeline: Timeline | null | undefined, auto = false): ScriptView {
  const rows: ScriptRow[] = [];
  const targets = new Map<string, number>();
  const sectionRow = new Map<string, number>();
  const text: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  const wordRow: number[] = [];
  const hasTranscript = timelineWords(timeline).length > 0;
  const runs = sectionWords(script, timeline);

  const g = bySection(script.guidelines);
  const d = bySection(script.decisions);
  const r = bySection(script.directions);

  // Animations: producer's section, else the section placed at their start; global when neither.
  const placedIds = new Set(script.sections.filter((s) => !s.omitted && (s.ranges?.length ?? 0) > 0).map((s) => s.id));
  const globalAnims: ScriptAnimation[] = [];
  const sectionAnims = new Map<string, ScriptAnimation[]>(); // under the header (section not placed)
  const runAnims = new Map<string, ScriptAnimation[][]>(); // per section, per range
  const sorted = [...script.animations].sort((a, b) => a.start - b.start);
  for (const a of sorted) {
    const sid = a.section ?? sectionAt(script, a.start);
    if (sid == null) { globalAnims.push(a); continue; }
    if (!placedIds.has(sid)) {
      (sectionAnims.get(sid) ?? sectionAnims.set(sid, []).get(sid)!).push(a);
      continue;
    }
    const sec = script.sections.find((s) => s.id === sid)!;
    const list = runAnims.get(sid) ?? runAnims.set(sid, (sec.ranges ?? []).map(() => [])).get(sid)!;
    list[rangeFor(sec.ranges ?? [], a.start)].push(a);
  }

  const push = (row: ScriptRow) => { rows.push(row); return rows.length - 1; };
  const target = (kind: string, id: string, row: number) => targets.set(`${kind}:${id}`, row);

  const head = push({ kind: "head", key: "head", guidelines: g.global, decisions: d.global, directions: r.global, animations: globalAnims });
  for (const it of g.global) target("guideline", it.id, head);
  for (const it of d.global) target("decision", it.id, head);
  for (const it of r.global) target("direction", it.id, head);
  for (const it of globalAnims) target("animation", it.id, head);

  script.sections.forEach((s, ordinal) => {
    const placed = !s.omitted && (s.ranges?.length ?? 0) > 0;
    const sruns = runs.get(s.id) ?? [];
    const words = sruns.reduce((n, run) => n + run.words.length, 0);
    const items: SectionItems = { guidelines: g.of.get(s.id) ?? [], decisions: d.of.get(s.id) ?? [], directions: r.of.get(s.id) ?? [] };
    const hr = push({ kind: "section", key: `s:${s.id}`, section: s, ordinal, placed, words, ...items });
    sectionRow.set(s.id, hr);
    target("section", s.id, hr);
    target("text", s.id, hr);
    target("transcript", s.id, hr);
    for (const it of items.guidelines) target("guideline", it.id, hr);
    for (const it of items.decisions) target("decision", it.id, hr);
    for (const it of items.directions) target("direction", it.id, hr);
    for (const a of sectionAnims.get(s.id) ?? []) target("animation", a.id, push({ kind: "anim", key: `a:${a.id}`, sectionId: s.id, anim: a }));
    if (!placed) return;

    const perRange = runAnims.get(s.id);
    let firstPara = -1;
    sruns.forEach((run, ri) => {
      if (ri > 0) push({ kind: "range", key: `r:${s.id}:${ri}`, sectionId: s.id, range: run.range, rangeIndex: ri });
      const anims = perRange?.[ri] ?? [];
      let ai = 0;
      let w0 = -1; // first word of the open paragraph (global index)
      const flush = () => {
        if (w0 < 0) return;
        const w1 = text.length;
        const row = push({ kind: "para", key: `p:${s.id}:${w0}`, sectionId: s.id, w0, w1, start: starts[w0], end: ends[w1 - 1] });
        for (let i = w0; i < w1; i++) wordRow[i] = row;
        if (firstPara < 0) firstPara = row;
        w0 = -1;
      };
      let prev: TimelineItem | null = null;
      for (const w of run.words) {
        if (ai < anims.length && anims[ai].start <= w.start) {
          flush();
          while (ai < anims.length && anims[ai].start <= w.start) {
            const a = anims[ai++];
            target("animation", a.id, push({ kind: "anim", key: `a:${a.id}`, sectionId: s.id, anim: a }));
          }
          prev = null;
        }
        if (w0 >= 0 && prev) {
          const n = text.length - w0;
          const pause = w.start - (prev.end ?? prev.start) > PARA_PAUSE_S;
          const sp = speakerOf(prev), sw = speakerOf(w);
          const speaker = sp !== null && sw !== null && sp !== sw;
          const sentence = n >= PARA_SENTENCE_MIN_WORDS && SENTENCE_END.test(prev.label ?? "");
          if (pause || speaker || sentence || n >= PARA_MAX_WORDS) flush();
        }
        if (w0 < 0) w0 = text.length;
        text.push(w.label ?? "");
        starts.push(w.start);
        ends.push(w.end != null && w.end > w.start ? w.end : w.start);
        wordRow.push(-1);
        prev = w;
      }
      flush();
      while (ai < anims.length) {
        const a = anims[ai++];
        target("animation", a.id, push({ kind: "anim", key: `a:${a.id}`, sectionId: s.id, anim: a }));
      }
    });
    if (hasTranscript && words === 0) push({ kind: "note", key: `n:${s.id}`, sectionId: s.id, text: "No speech in this part." });
  });

  const n = text.length;
  const byTime = Int32Array.from({ length: n }, (_, i) => i).sort((a, b) => starts[a] - starts[b] || a - b);
  const timeStarts = Float64Array.from(byTime, (i) => starts[i]);
  return {
    script, auto, rows, hasTranscript, sectionRow, targets,
    words: { text, start: Float64Array.from(starts), end: Float64Array.from(ends), row: Int32Array.from(wordRow), byTime, timeStarts },
  };
}

/** Global index of the word being spoken at `t`, or -1. The previous word holds through pauses shorter than `hold`. */
export function activeWord(words: WordIndex, t: number, hold = WORD_HOLD_S): number {
  const ts = words.timeStarts;
  let lo = 0, hi = ts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ts[mid] <= t) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return -1;
  const gi = words.byTime[lo - 1];
  return t < words.end[gi] + hold ? gi : -1;
}

/** The section shown as active at `t` (same rule as the core: first section in order whose placed range holds t). */
export function activeSection(view: ScriptView, t: number): string | null {
  return sectionAt(view.script, t);
}

/** Time a click on a row seeks to (null = not seekable). */
export function rowSeekTime(row: ScriptRow): number | null {
  switch (row.kind) {
    case "section": return row.placed ? row.section.ranges![0].start : null;
    case "range": return row.range.start;
    case "para": return row.start;
    case "anim": return row.anim.start;
    default: return null;
  }
}

/** Rough row height (px) before it is measured, for a pane `width` px wide. Measured heights replace it. */
export function estimateRowHeight(row: ScriptRow, width: number, words?: WordIndex): number {
  const cols = Math.max(12, Math.floor((Math.max(160, width) - 40) / 7.6)); // ~7.6 px per character at 15 px
  const lines = (chars: number) => Math.max(1, Math.ceil(chars / cols));
  switch (row.kind) {
    case "head": {
      const n = row.guidelines.length + row.decisions.length + row.animations.length;
      return 72 + n * 26 + (row.directions.length ? 34 : 0);
    }
    case "section": {
      const s = row.section;
      const n = row.guidelines.length + row.decisions.length;
      return 64 + (s.purpose ? lines(s.purpose.length) * 20 : 0) + n * 26 + (row.directions.length ? 34 : 0) + (s.text ? 34 : 0);
    }
    case "range": return 30;
    case "anim": return 38;
    case "note": return 30;
    case "para": {
      let chars = 0;
      for (let i = row.w0; i < row.w1; i++) chars += (words ? words.text[i].length : 5) + 1;
      return 16 + lines(chars) * 26 + (row.turnHead ? 24 : 0);
    }
  }
}
