/**
 * Editing the post text by hand (BL-137, PROTOCOL §10.12): the rules behind PostEditor. What was typed lives only in this
 * browser until it is saved: a draft in localStorage holds the blocks that were touched and the version they started
 * from, so a reload loses nothing and a version that arrived meanwhile is noticed. No DOM (postEdit.test.ts).
 */
import type { PostTextState } from "@core/api";
import { countChars, headingLineOf, normalizeBlockText, type PostBlock } from "@core/post";

export interface PostDraft {
  base: PostTextState["base"];
  /** block id → what the owner wrote; blocks nobody touched are not here */
  texts: Record<string, string>;
}
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const draftKey = (key: string) => `frameback.post-draft.${key}`;

/** This browser's storage, or null where it is blocked (the editor still works, without surviving a reload). */
export function deviceStore(): Store | null {
  try { return window.localStorage; } catch { return null; }
}

export function loadDraft(store: Store | null, key: string): PostDraft | null {
  try {
    const d = JSON.parse(store?.getItem(draftKey(key)) ?? "null") as PostDraft | null;
    if (!d || typeof d.base?.name !== "string" || typeof d.base.hash !== "string" || typeof d.base.version !== "number" || !d.texts || typeof d.texts !== "object") return null;
    const texts = Object.fromEntries(Object.entries(d.texts).filter(([, t]) => typeof t === "string"));
    return Object.keys(texts).length ? { base: { name: d.base.name, version: d.base.version, hash: d.base.hash }, texts } : null;
  } catch { return null; }
}

/** False when the browser could not keep it (storage full or blocked). An empty draft is removed. */
export function storeDraft(store: Store | null, key: string, d: PostDraft): boolean {
  try {
    if (!store) return false;
    if (Object.keys(d.texts).length) store.setItem(draftKey(key), JSON.stringify(d));
    else store.removeItem(draftKey(key));
    return true;
  } catch { return false; }
}

/** What a paste may carry without being seen (the file takes plain text only): everything below space but tab and line break. */
export const cleanInput = (text: string): string => text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");

export const sameBase = (a: PostTextState["base"], b: PostTextState["base"]): boolean => a.name === b.name && a.hash === b.hash;
export const versionLabel = (v: number): string => `v${String(v).padStart(2, "0")}`;

/** `…_post_v03.md` → 3; null for a name without a version. */
export const versionOfName = (name: string): number | null => Number(/_v(\d{2,})\.md$/.exec(name)?.[1] ?? 0) || null;

/** Splits what was typed against a version: what differs from it, and the text of blocks that version does not have. */
export function sortTexts(texts: Record<string, string>, blocks: readonly PostBlock[]): { changed: Record<string, string>; orphans: Record<string, string> } {
  const changed: Record<string, string> = {};
  const orphans: Record<string, string> = {};
  for (const [id, text] of Object.entries(texts)) {
    const b = blocks.find((x) => x.id === id);
    if (!b) { if (text.trim()) orphans[id] = text; }
    else if (normalizeBlockText(text) !== b.text) changed[id] = text;
  }
  return { changed, orphans };
}

/** Why this text cannot be saved in this block, in words for the person, or null. */
export function blockProblem(block: Pick<PostBlock, "heading">, text: string): string | null {
  const line = headingLineOf(normalizeBlockText(text));
  if (line) return `Line ${line} starts with “## ”, which starts another platform in this file. Add or remove a character at the start of that line.`;
  if (block.heading === null && !text.trim()) return "This text cannot be empty.";
  return null;
}

/** The block as it would read with `text`, for the counter. */
export const liveBlock = (b: PostBlock, text: string): Pick<PostBlock, "chars" | "limit"> => ({ chars: countChars(normalizeBlockText(text)), limit: b.limit });
