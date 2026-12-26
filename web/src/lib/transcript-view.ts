/**
 * View-model of the "Transcript" view of the script pane (BL-119): the whole conversation as one ordered list of turns,
 * grouped by `meta.speaker` of the timeline's words, with "Name:" and a stable colour per speaker (Descript-like).
 *
 * It is a `ScriptView` (same flat word arrays, same `para` rows), so everything the script view does with words works
 * unchanged here: the current word lit while playing, click to seek, selection → `transcript` comment (PROTOCOL §8.6),
 * the commented words underlined, virtualization. What it adds: each `para` row knows its turn and speaker, and
 * `turnOf[gi]` gives the turn of every word (the playing turn is highlighted).
 *
 * Rows never cross a section of the script, because a `transcript` comment anchors to ONE section (`target.id`): a turn
 * that spans two sections is two rows (only the first shows the name). Words outside every placed section (a producer
 * script that does not cover the whole video) are shown and seekable but cannot be commented on (`sectionId: ""`).
 *
 * Pure and DOM-free (transcript-view.test.ts).
 */
import type { Script, Timeline, TimelineItem } from "@core/schema";
import { sectionWords, timelineWords } from "@core/script";
import { speakerStyles } from "./speakers";
import { PARA_MAX_WORDS, PARA_PAUSE_S, PARA_SENTENCE_MIN_WORDS, type ScriptRow, type ScriptView } from "./script-view";

/** Colours per speaker, in order of first appearance (shared with the multicam lanes: lib/speakers.ts). */
export { SPEAKER_COLORS } from "./speakers";

export interface Speaker {
  /** the `meta.speaker` value of the words */
  key: string;
  /** what is shown: the sidecar's `speakers[key].label`, else the key itself */
  label: string;
  color: string;
}

export interface TranscriptView extends ScriptView {
  /** speakers in order of first appearance; [] when no word carries `meta.speaker` */
  speakers: Speaker[];
  /** turn index of every word (display index = time order here) */
  turnOf: Int32Array;
  /** turns in time order */
  turns: { start: number; end: number; speaker: string | null }[];
}

const SENTENCE_END = /[.?!…]["'”’)\]]*$/;
const speakerKey = (w: TimelineItem): string | null => (typeof w.meta?.speaker === "string" && w.meta.speaker.trim() !== "" ? w.meta.speaker : null);

/**
 * Speakers of the words, in order of first appearance, with their label and colour (stable for a given transcript).
 * Label and colour come from the one resolver the multicam lanes use too (lib/speakers.ts, PROTOCOL §6 "Speakers").
 */
export function speakersOf(timeline: Timeline | null | undefined, words: TimelineItem[] = timelineWords(timeline)): Speaker[] {
  const styles = speakerStyles(timeline, words);
  const out: Speaker[] = [];
  const seen = new Set<string>();
  for (const w of words) {
    const key = speakerKey(w);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    const st = styles.get(key)!;
    out.push({ key, label: st.label, color: st.color });
  }
  return out;
}

export function buildTranscriptView(script: Script, timeline: Timeline | null | undefined, auto = false): TranscriptView {
  const words = timelineWords(timeline);
  const speakers = speakersOf(timeline, words);
  const hasSpeakers = speakers.length > 0;

  // the section of every word (same rule as the script view: center in a placed range, first section wins)
  const sectionOf = new Map<TimelineItem, string>();
  for (const [sid, runs] of sectionWords(script, timeline)) for (const run of runs) for (const w of run.words) sectionOf.set(w, sid);

  const rows: ScriptRow[] = [];
  const targets = new Map<string, number>();
  const sectionRow = new Map<string, number>();
  const n = words.length;
  const text: string[] = new Array(n);
  const starts = new Float64Array(n);
  const ends = new Float64Array(n);
  const wordRow = new Int32Array(n);
  const turnOf = new Int32Array(n);
  const turns: TranscriptView["turns"] = [];

  let w0 = -1;
  let rowSection = "";
  let rowHead = false;
  const flush = (end: number) => {
    if (w0 < 0) return;
    const turn = turns.length - 1;
    const row = rows.push({
      kind: "para", key: `t:${w0}`, sectionId: rowSection, w0, w1: end, start: starts[w0], end: ends[end - 1],
      turn, speaker: turns[turn].speaker, turnHead: rowHead,
    }) - 1;
    for (let i = w0; i < end; i++) wordRow[i] = row;
    if (rowSection && !sectionRow.has(rowSection)) { sectionRow.set(rowSection, row); targets.set(`transcript:${rowSection}`, row); }
    w0 = -1;
    rowHead = false;
  };

  let prev: TimelineItem | null = null;
  for (let i = 0; i < n; i++) {
    const w = words[i];
    const sid = sectionOf.get(w) ?? "";
    const sp = speakerKey(w);
    const pause = prev ? w.start - (prev.end ?? prev.start) : 0;
    // a new turn: the speaker changes; without any speaker labels, a long pause starts a new (unnamed) turn
    const newTurn = !prev || (hasSpeakers ? sp !== speakerKey(prev) : pause > PARA_PAUSE_S);
    if (newTurn) {
      flush(i);
      turns.push({ start: w.start, end: w.end ?? w.start, speaker: sp });
      rowHead = true;
    } else if (w0 >= 0) {
      const len = i - w0;
      const sentence = len >= PARA_SENTENCE_MIN_WORDS && SENTENCE_END.test(prev!.label ?? "");
      if (sid !== rowSection || len >= PARA_MAX_WORDS || sentence || (hasSpeakers && pause > PARA_PAUSE_S * 3)) flush(i);
    }
    if (w0 < 0) { w0 = i; rowSection = sid; }
    text[i] = w.label ?? "";
    starts[i] = w.start;
    ends[i] = w.end != null && w.end > w.start ? w.end : w.start;
    turnOf[i] = turns.length - 1;
    const t = turns[turns.length - 1];
    t.end = Math.max(t.end, ends[i]);
    prev = w;
  }
  flush(n);

  // display order is time order: byTime is the identity
  const byTime = Int32Array.from({ length: n }, (_, i) => i);
  return {
    script, auto, rows, hasTranscript: n > 0, sectionRow, targets,
    words: { text, start: starts, end: ends, row: wordRow, byTime, timeStarts: starts },
    speakers, turnOf, turns,
  };
}
