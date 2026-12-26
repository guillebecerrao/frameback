/**
 * Publishing package (BL-061, EP-004 P5): pure helpers for PublishPackage.tsx — URLs, labels, the status of each
 * element as the strip shows it (✓ final · ◐ in process · — not produced), where each chip leads, and what the phone
 * offers. No DOM access at import time.
 */
import type { FileEntry, PackageElement, PackageElementKey, PackageStatus, PiecePackage } from "@core/api";
import { CHOSEN_NOT_FINAL, NOT_FINAL } from "@core/board";
import { stillFinal } from "./finalState";

/** BL-156: the state of a chosen cover, as a label of its own. */
export const CHOSEN_LABEL = `Chosen but ${NOT_FINAL}`;

// ---------------------------------------------------------------------- URLs ----

export function packageUrl(projectPath: string, piece?: string | null): string {
  const q = new URLSearchParams({ path: projectPath });
  if (piece) q.set("piece", piece);
  return `/api/project/package?${q}`;
}

export function packageZipUrl(projectPath: string, piece: string): string {
  return `/media/project/package?${new URLSearchParams({ path: projectPath, piece })}`;
}

// -------------------------------------------------------------------- labels ----

export const ELEMENT_LABELS: Record<PackageElementKey, string> = {
  video: "Video",
  subtitles: "Subtitles",
  "thumb-16x9": "Thumb 16:9",
  "cover-9x16": "Cover 9:16",
  "cover-4x5": "Cover 4:5",
  post: "Text",
};

/** BL-127: final, but the owner reopened it for changes (the final file is still the one to publish). */
export const isReopened = (e: Pick<PackageElement, "status" | "finalState">): boolean => e.status === "final" && !!e.finalState?.reopened;

/** ✓ final · ◐ in process (in review or a variant chosen) · — not produced. */
export function statusGlyph(status: PackageStatus, reopened = false): "✓" | "◐" | "—" {
  if (reopened) return "◐";
  return status === "final" ? "✓" : status === "missing" ? "—" : "◐";
}

const vv = (n: number | null | undefined) => (n == null ? "" : `v${String(n).padStart(2, "0")}`);

/** BL-139: the same words in the Review list: "B v02 chosen", next to the final that still stands. */
export const chosenAfterText = (c: { variant: string | null; version: number | null }): string => [c.variant?.toUpperCase(), vv(c.version), "chosen"].filter(Boolean).join(" ");

/** The short state next to the label: `final`, `v03`, `★ b · v02`, `not produced`. */
export function statusText(e: Pick<PackageElement, "status" | "version" | "chosen" | "chosenAfter" | "finalState">): string {
  if (isReopened(e)) return "reopened";
  if (e.status === "final") return e.chosenAfter ? `final · ${chosenAfterText(e.chosenAfter)}` : "final";
  if (e.status === "missing") return "not produced";
  if (e.status === "chosen") return `★ ${e.chosen ?? "?"}${e.version != null ? ` · ${vv(e.version)}` : ""}`;
  return e.version != null ? vv(e.version) : "in review";
}

/** Accessible, readable status: "Cover 9:16: variant b (v02) chosen but not approved as final". */
export function statusLong(e: Pick<PackageElement, "key" | "status" | "version" | "chosen" | "chosenAfter" | "finalState">): string {
  const label = ELEMENT_LABELS[e.key];
  if (isReopened(e)) return `${label}: reopened, ${stillFinal(e.finalState!.version)}`;
  if (e.status === "final") return `${label}: final${e.chosenAfter ? `; ${chosenAfterText(e.chosenAfter)} after it but ${NOT_FINAL}` : ""}`;
  if (e.status === "missing") return `${label}: not produced yet`;
  if (e.status === "chosen") return `${label}: variant ${e.chosen} (${vv(e.version)}) ${CHOSEN_NOT_FINAL}`;
  return `${label}: in review${e.version != null ? ` (${vv(e.version)})` : ""}`;
}

/** "3 of 6 final". */
export function finalCount(pkg: Pick<PiecePackage, "elements">): { final: number; total: number; text: string } {
  const reopened = pkg.elements.filter(isReopened).length;
  const final = pkg.elements.filter((e) => e.status === "final").length - reopened;
  const total = pkg.elements.length;
  return { final, total, text: `${final} of ${total} final${reopened ? ` · ${reopened} reopened` : ""}` };
}

// -------------------------------------------------------------- where it leads ----

export type ChipTarget =
  /** the review of the current version (open it first when `rid` is null) */
  | { kind: "review"; file: string; rid: string | null }
  /** a folder of the Files section */
  | { kind: "files"; dir: string };

/**
 * Where a chip leads: the element's viewer. Video, covers and text → the review of their current version (the cover
 * and post viewers of BL-059/BL-060); subtitles → the video's review; anything without a current version → the
 * folder that holds its final, or the piece's deliveries folder where the agent will put it.
 */
export function chipTarget(pkg: Pick<PiecePackage, "piece" | "elements">, e: PackageElement, layout: { deliveries: string; final: string } = { deliveries: "entregas", final: "final" }): ChipTarget {
  const review = e.key === "subtitles" ? pkg.elements.find((x) => x.key === "video")?.review : e.review;
  if (review) return { kind: "review", file: review.file, rid: review.rid };
  if (e.file) return { kind: "files", dir: e.file.path.includes("/") ? e.file.path.slice(0, e.file.path.lastIndexOf("/")) : "" };
  return { kind: "files", dir: `${layout.deliveries}/${pkg.piece}` };
}

// --------------------------------------------------------------------- phone ----

/** The file of an element as a Files entry (what "Save to phone" of BL-048 takes). */
export function asFileEntry(e: PackageElement): FileEntry | null {
  if (!e.file) return null;
  return { name: e.file.name, path: e.file.path, type: "file", size: e.file.size, mtime: e.file.mtime, class: e.status === "final" ? "final" : "current", media: e.file.media };
}

/** Elements with a file to hand over, in strip order (what the phone lists to save one by one). */
export function downloadable(pkg: Pick<PiecePackage, "elements">): PackageElement[] {
  return pkg.elements.filter((e) => e.file);
}

/** May the owner approve this element as final from the package (template projects only)? */
export function canApprove(e: Pick<PackageElement, "approve" | "status">, template: "v1" | "none"): boolean {
  return template === "v1" && !!e.approve && e.status !== "final";
}
