/**
 * One name and one colour per speaker, shared by the transcript (BL-119) and the multicam lanes (BL-118), so both always
 * show the same person the same way (PROTOCOL §6 "Speakers").
 *
 * Precedence, for label and colour separately: the timeline's top-level `speakers` map, then the matching
 * `multicam.speakers[i]`, then the raw id (label) / the palette in order of first appearance (colour).
 *
 * A speaker's id is the `meta.speaker` value of its words, which is also its multicam id and the `<id>` of its
 * `speaker-<id>` track. Sidecars written before that rule may put the display name in `meta.speaker`: a multicam speaker
 * whose `label` equals it (or whose track is `speaker-<value in lower case>`) is taken as the same person.
 *
 * Pure and DOM-free (speakers.test.ts).
 */
import type { Timeline, TimelineItem } from "@core/schema";
import { timelineWords } from "@core/script";

/** Colours in order of first appearance (readable on the dark theme). Beyond the palette, colours repeat. */
export const SPEAKER_COLORS = ["#5cc8ff", "#ffb35c", "#7ee0a1", "#f08cd8", "#d8c75a", "#b9a2ff"] as const;
/** The colour keys of PROTOCOL §6.1 (`blue`, `orange`, …) as CSS colours of the same family. */
export const SPEAKER_COLOR_KEYS: Record<string, string> = {
  blue: "#5cc8ff", orange: "#ffb35c", green: "#7ee0a1", pink: "#f08cd8", yellow: "#d8c75a", purple: "#b9a2ff", teal: "#4fd1c5", red: "#ff7a7a",
};

export interface SpeakerStyle {
  /** the speaker id (`meta.speaker` of the words / the multicam id) */
  key: string;
  label: string;
  /** a CSS colour */
  color: string;
}

type SpeakerEntry = { label?: string; color?: string };
type Lookup = { speakers?: Record<string, SpeakerEntry> | null; multicam?: Timeline["multicam"] | null; tracks?: Timeline["tracks"] };

const speakerKey = (w: TimelineItem): string | null => (typeof w.meta?.speaker === "string" && w.meta.speaker.trim() !== "" ? w.meta.speaker : null);
const own = <T>(rec: Record<string, T> | null | undefined, key: string): T | undefined =>
  rec && Object.prototype.hasOwnProperty.call(rec, key) ? rec[key] : undefined;
const colorOf = (key: string | undefined): string | undefined => (key ? own(SPEAKER_COLOR_KEYS, key) : undefined);

/** The multicam speaker that is `key`: same id, else (older sidecars) same label or track. */
function multicamOf(tl: Lookup, key: string) {
  const list = tl.multicam?.speakers ?? [];
  return list.find((s) => s.id === key)
    ?? list.find((s) => s.label === key || (s.track ?? `speaker-${s.id}`) === `speaker-${key.toLowerCase()}`);
}

/**
 * Every speaker of a timeline, keyed by id: the words' speakers in order of first appearance, then the multicam speakers
 * no word names (a silent screen lane, a person who never speaks). Multicam ids that matched a word key by label are
 * also keys of the map (same style object), so the lanes find the transcript's style by their own id.
 */
export function speakerStyles(timeline: (Lookup & Partial<Timeline>) | null | undefined, words?: TimelineItem[]): Map<string, SpeakerStyle> {
  const out = new Map<string, SpeakerStyle>();
  if (!timeline) return out;
  const tl = timeline as Lookup;
  let n = 0;
  const add = (key: string) => {
    if (out.has(key)) return;
    const top = own(tl.speakers ?? undefined, key);
    const mc = multicamOf(tl, key);
    const style: SpeakerStyle = {
      key,
      label: top?.label?.trim() || (mc ? own(tl.speakers ?? undefined, mc.id)?.label?.trim() : undefined) || mc?.label || key,
      color: colorOf(top?.color) ?? (mc ? colorOf(own(tl.speakers ?? undefined, mc.id)?.color) : undefined) ?? colorOf(mc?.color) ?? SPEAKER_COLORS[n % SPEAKER_COLORS.length],
    };
    n++;
    out.set(key, style);
    if (mc && !out.has(mc.id)) out.set(mc.id, style);
  };
  const list = words ?? timelineWords(timeline as Timeline);
  for (const w of list) {
    const key = speakerKey(w);
    if (key !== null) add(key);
  }
  for (const s of tl.multicam?.speakers ?? []) add(s.id);
  return out;
}
