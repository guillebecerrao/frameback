/**
 * BL-175 — the timeline's lanes: which group each one belongs to and the ids their folds are saved under (in the same
 * list as the speaker lanes' folds, lib/multicam.ts). Pure, shared by the desktop and the phone timelines.
 */

/** Height of a folded lane (px): a strip that still shows where there is something. */
export const FOLDED_H = 14;

export type GroupId = "review" | "picture" | "audio" | "text";

/**
 * The groups, top to bottom, and what goes in each: the page's own lanes by name and the producer's tracks by track id
 * (`speakers` covers the speaker lanes too). This table is the whole grouping: edit it to move a lane.
 */
export const LANE_GROUPS: readonly { id: GroupId; label: string; lanes: readonly string[] }[] = [
  { id: "review", label: "Review", lanes: ["comments", "changes", "reels"] },
  { id: "picture", label: "Picture", lanes: ["filmstrip", "speakers", "animations", "graphics", "cuts"] },
  { id: "audio", label: "Audio", lanes: ["audio"] },
  { id: "text", label: "Text", lanes: ["words", "captions"] },
];

/** A producer track the table does not name goes with the text when all it holds is words or captions, else Picture. */
export function groupOfTrack(track: { id: string; items: { type: string }[] }): GroupId {
  const listed = LANE_GROUPS.find((g) => g.lanes.includes(track.id));
  if (listed) return listed.id;
  return track.items.length > 0 && track.items.every((i) => i.type === "word" || i.type === "caption") ? "text" : "picture";
}

/** Fold ids. The colon keeps them apart from speaker ids, which are saved bare. */
export const foldId = {
  comments: "lane:comments",
  changes: "lane:changes",
  reels: "lane:reels",
  animations: "lane:animations",
  wave: "lane:audio",
  track: (id: string) => `track:${id}`,
  audio: (id: string) => `audio:${id}`,
  /** a folded group is one row of its own; each lane keeps its own fold underneath */
  group: (id: GroupId) => `group:${id}`,
};

/** `folded` with `ids` folded or unfolded; every other id (also one this video does not have) is left as it was. */
export function withFolded(folded: ReadonlySet<string>, ids: readonly string[], value: boolean): Set<string> {
  const next = new Set(folded);
  for (const id of ids) if (value) next.add(id); else next.delete(id);
  return next;
}

/**
 * What "Fold all" and "Unfold all" act on, given the lanes each group has: a group with a header (more than one lane)
 * folds as a whole, a lone lane folds by itself. Unfolding opens both the groups and every lane.
 */
export function foldPlan(groups: readonly { id: GroupId; lanes: readonly string[] }[]): { fold: string[]; unfold: string[] } {
  return {
    fold: groups.flatMap((g) => (g.lanes.length > 1 ? [foldId.group(g.id)] : [...g.lanes])),
    unfold: groups.flatMap((g) => (g.lanes.length ? [foldId.group(g.id), ...g.lanes] : [])),
  };
}

/** The marks of several lanes on one strip: those that cover the most go first, so the sparse ones stay on top. */
export function broadestFirst<T extends { start: number; end: number }>(layers: readonly (readonly T[])[]): T[] {
  const covered = (l: readonly T[]) => l.reduce((n, m) => n + (m.end - m.start), 0);
  return [...layers].sort((a, b) => covered(b) - covered(a)).flat();
}
