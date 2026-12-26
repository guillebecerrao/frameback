/**
 * EP-010 (BL-149, PROTOCOL §9.16): what a piece is about (topic), its format and its editing style, to filter and compare.
 * The agent proposes them in its own file; what the owner settles lives in another one, written only by Frameback, and wins
 * field by field. So a correction is never overwritten, whatever the agent writes later. Pure.
 */
export const TAG_FIELDS = ["topic", "format", "style"] as const;
export type TagField = (typeof TAG_FIELDS)[number];
export const MAX_TAG_CHARS = 40;
export const MAX_TAGS_PER_FIELD = 8;

export type TagValues = Record<TagField, string[]>;
/** `by` null: nobody said anything. `owner` with no values: the owner says that none applies. */
export type PieceTags = Record<TagField, { values: string[]; by: "agent" | "owner" | null }>;

/** Two spellings of one tag: case, accents and repeated spaces do not count. */
export const tagKey = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

/** One value as it is kept, or null when it is not a tag. */
export function cleanTag(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.normalize("NFC").replace(/\s+/g, " ").trim();
  return s && [...s].length <= MAX_TAG_CHARS && !/\p{C}/u.test(s) && tagKey(s) ? s : null;
}

/** The valid values of a list, each tag once. */
export function cleanTags(v: unknown): string[] {
  const out: string[] = [];
  for (const x of Array.isArray(v) ? v.slice(0, 100) : []) {
    const s = cleanTag(x);
    if (s && !out.some((o) => tagKey(o) === tagKey(s))) out.push(s);
  }
  return out.slice(0, MAX_TAGS_PER_FIELD);
}

/** A field that is there counts, also when it is empty; what is not a list is as if it were not there. */
export function parseTags(v: unknown): Partial<TagValues> {
  const o = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  return Object.fromEntries(TAG_FIELDS.filter((f) => Array.isArray(o[f])).map((f) => [f, cleanTags(o[f])]));
}

export function mergeTags(proposed: Partial<TagValues>, settled: Partial<TagValues>): PieceTags {
  const of = (f: TagField): PieceTags[TagField] => {
    if (settled[f]) return { values: settled[f], by: "owner" };
    return proposed[f]?.length ? { values: proposed[f], by: "agent" } : { values: [], by: null };
  };
  return { topic: of("topic"), format: of("format"), style: of("style") };
}

/**
 * One spelling for each tag in all the projects (the owner's if there is one, then the most used), and the values in use by
 * field, the most used first: what the editor suggests. Nothing is written: the files keep what they said.
 */
export function unifyTags(all: readonly PieceTags[]): { tags: PieceTags[]; values: TagValues } {
  const spell = (f: TagField) => {
    const found = new Map<string, { uses: number; forms: Map<string, number> }>();
    for (const t of all) for (const v of t[f].values) {
      const e = found.get(tagKey(v)) ?? { uses: 0, forms: new Map<string, number>() };
      e.uses++;
      e.forms.set(v, (e.forms.get(v) ?? 0) + (t[f].by === "owner" ? 1e6 : 1));
      found.set(tagKey(v), e);
    }
    return new Map([...found].map(([k, e]) => [k, { uses: e.uses, text: [...e.forms].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0] }]));
  };
  const by = { topic: spell("topic"), format: spell("format"), style: spell("style") };
  const values = (f: TagField) => [...by[f].values()].sort((a, b) => b.uses - a.uses || a.text.localeCompare(b.text)).map((x) => x.text);
  const one = (t: PieceTags, f: TagField) => ({ ...t[f], values: t[f].values.map((v) => by[f].get(tagKey(v))!.text) });
  return {
    tags: all.map((t) => ({ topic: one(t, "topic"), format: one(t, "format"), style: one(t, "style") })),
    values: { topic: values("topic"), format: values("format"), style: values("style") },
  };
}
