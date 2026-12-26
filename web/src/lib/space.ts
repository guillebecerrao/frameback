import type { ArchivePart, ReleasePart } from "@core/space";

/** EP-009: small texts of "Free up space" and "Archive project". */
export const FREED_LOCKED = "The file of this version was removed, so it is read only: comment on a newer version.";
export const NOT_RECORDED = "Frameback could not write this down in the project (is its disk full or read-only?). The files are safe in the Trash; it tries again each time the project is opened.";

export function formatDay(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("en", { month: "short", day: "numeric", year: "numeric" });
}

/** Ticked when the owner has not chosen. */
export const DEFAULT_PARTS: readonly ArchivePart[] = ["originals", "finals", "record"];

/** What each part of a project is, for someone who never saw its folders. */
export const PART_TEXT: Record<ArchivePart, { label: string; hint: string }> = {
  originals: { label: "Originals", hint: "The footage and audio you recorded. It cannot be made again." },
  finals: { label: "Finals", hint: "Approved videos, covers, texts and subtitles." },
  record: { label: "Comments, history and context", hint: "It weighs little and tells how the video was made." },
  workshop: { label: "Edit folder", hint: "The agent's working files. Needed to change the edit later; usually the heaviest." },
  versions: { label: "Versions", hint: "The videos, covers and texts of every round." },
  other: { label: "Other files", hint: "Files outside the folders of the template." },
};
export const RELEASE_TEXT: Record<ReleasePart["part"], string> = { originals: "Originals", workshop: "Edit folder", versions: "Versions before the final" };

/** Whole percent; 100 only when it is all done. */
export const percent = ({ done, total }: { done: number; total: number }): number => (total <= 0 ? 0 : done >= total ? 100 : Math.min(99, Math.floor((done / total) * 100)));
