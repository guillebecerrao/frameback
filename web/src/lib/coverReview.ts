/**
 * Covers side by side (EP-004 P3, BL-059): the pure part of the image-set review view — labels, the same-height row,
 * the anchors and requests the view sends (PROTOCOL §10.3/§10.5), versions (earlier = read only) and the rows of the
 * Publish section. No DOM, no fetch.
 */
import { unmuteText } from "./muted";
import type { ReviewBundle, ReviewableVideo } from "@core/api";
import type { Anchor, Comment, CommentRequest, Region, ReviewState, ScriptTarget } from "@core/schema";
import { artifactRatio, type ImageArtifactId } from "./feedPreview";

export const IMAGE_ARTIFACT_IDS: readonly ImageArtifactId[] = ["cover-9x16", "cover-4x5", "thumb-16x9"];

export const ARTIFACT_LABEL: Readonly<Record<ImageArtifactId, string>> = {
  "cover-9x16": "Cover 9:16",
  "cover-4x5": "Cover 4:5",
  "thumb-16x9": "Thumbnail 16:9",
};

/** Short labels for the phone toolbar. */
export const ARTIFACT_SHORT: Readonly<Record<ImageArtifactId, string>> = { "cover-9x16": "9:16", "cover-4x5": "4:5", "thumb-16x9": "16:9" };

export const isImageArtifact = (v: unknown): v is ImageArtifactId => typeof v === "string" && (IMAGE_ARTIFACT_IDS as readonly string[]).includes(v);

/** Bounds of a variants request (schema REQUEST_LIMITS, repeated so the UI clamps before the server refuses). */
export const VARIANTS_MIN = 1;
export const VARIANTS_MAX = 6;
export const VARIANTS_DEFAULT = 3;

/** width / height of a variant: its pixels when known, else the artifact's ratio (also for a missing file). */
export function variantRatio(v: { width: number | null; height: number | null; missing?: boolean }, artifact: ImageArtifactId): number {
  if (!v.missing && v.width && v.height && v.width > 0 && v.height > 0) return v.width / v.height;
  return artifactRatio(artifact);
}

/**
 * Height that puts every variant side by side at the SAME height inside `availW × availH` (gaps between them), never
 * below `minH` (then the row scrolls sideways) nor above `maxH`.
 */
export function rowHeight(ratios: readonly number[], availW: number, availH: number, gap = 12, minH = 160, maxH = Infinity): number {
  const n = ratios.length;
  if (n === 0 || !(availW > 0) || !(availH > 0)) return minH;
  const sum = ratios.reduce((s, r) => s + (r > 0 ? r : 1), 0);
  const byWidth = (availW - gap * (n - 1)) / sum;
  return Math.max(minH, Math.floor(Math.min(byWidth, availH, maxH)));
}

/** `target` of a comment on one variant (`label` = "Cover 9:16 · B"). */
export function imageTarget(artifact: ImageArtifactId, variant: string): ScriptTarget {
  return { kind: "image", id: artifact, variant, label: `${ARTIFACT_LABEL[artifact]} · ${variant.toUpperCase()}` };
}

/**
 * The anchor of a comment on a variant: `target{kind:image,id,variant}` (+ `region` when one was drawn), never a time
 * (PROTOCOL §10.3). Null variant = a general comment about the whole set (`scope: "video"`).
 */
export function imageAnchor(artifact: ImageArtifactId, variant: string | null, region: Region | null = null): Anchor {
  if (!variant) return { scope: "video" };
  return { target: imageTarget(artifact, variant), ...(region ? { region } : {}) };
}

export const clampCount = (n: number): number => Math.min(VARIANTS_MAX, Math.max(VARIANTS_MIN, Math.round(Number.isFinite(n) ? n : VARIANTS_DEFAULT)));

/** "Ask for variants": `{kind:"variants", count, basedOn?}` (count clamped 1–6; no basedOn = the agent decides). */
export type VariantsRequest = Extract<CommentRequest, { kind: "variants" }>;
export function variantsRequest(count: number, basedOn: string | null = null): VariantsRequest {
  return { kind: "variants", count: clampCount(count), ...(basedOn ? { basedOn } : {}) };
}

/** What the request asks, as plain text: "3 more variants · based on B". */
export function requestText(r: CommentRequest | null | undefined): string | null {
  if (r?.kind === "unmute") return unmuteText(r); // BL-163
  if (!r || r.kind !== "variants") return null;
  return `${r.count} more variant${r.count === 1 ? "" : "s"}${r.basedOn ? ` · based on ${r.basedOn.toUpperCase()}` : ""}`;
}

/** The text a "Ask for variants" composer starts with (the reviewer edits it). */
export function presetBody(count: number, basedOn: string | null): string {
  const n = clampCount(count);
  return basedOn ? `${n} more variant${n === 1 ? "" : "s"} based on ${basedOn.toUpperCase()}: ` : `${n} more variant${n === 1 ? "" : "s"}: `;
}

/** The variant a comment is about (image target), or null (general comment, other targets). */
export function variantOf(c: Pick<Comment, "anchor">): string | null {
  const t = c.anchor.target;
  return t && t.kind === "image" && t.variant ? t.variant : null;
}

/** Live comments on one variant (deleted ones never draw a region). */
export function commentsOn(comments: readonly Comment[], variant: string): Comment[] {
  return comments.filter((c) => variantOf(c) === variant && c.human.status !== "deleted");
}

/** `v02` from a file or review name (`…_v02.jpg`), else the name. */
export function versionLabel(name: string): string {
  const m = /_v(\d{2,})(?:\.[a-z0-9]+)?$/i.exec(name);
  return m ? `v${m[1]}` : name;
}

/**
 * Is the review on screen the newest version of its artifact? (earlier versions are read only, no comments, no ★)
 * `hasNext`: a next version was delivered (`bundle.next`), e.g. when this one was archived in `anteriores/`.
 */
export function isLatestVersion(versions: ReviewBundle["versions"], hasNext = false): boolean {
  if (hasNext) return false;
  if (versions.length === 0) return true;
  const i = versions.findIndex((v) => v.isCurrent);
  return i < 0 || i === versions.length - 1;
}

/** The newest version the viewer can open (another rid), for the "earlier version" banner. */
export function latestVersion(versions: ReviewBundle["versions"]): { name: string; rid: string } | null {
  const last = versions[versions.length - 1];
  return last && !last.isCurrent && last.rid ? { name: last.name, rid: last.rid } : null;
}

/** Comments and ★ are possible only while reviewing the newest version. */
export const canCommentOn = (state: ReviewState, latest: boolean): boolean => latest && state === "reviewing";

/** The image artifact named in a file or review id (`…_cover-9x16_b_v02.jpg` → `cover-9x16`), or null. */
export function artifactOfName(name: string): ImageArtifactId | null {
  const m = /_(cover-9x16|cover-4x5|thumb-16x9)(?:_[a-z])?_v\d{2,}/.exec(name);
  return m && isImageArtifact(m[1]) ? m[1] : null;
}

/** NN of `_vNN`, or null. */
export function versionOf(name: string): number | null {
  const m = /_v(\d{2,})(?:\.[a-z0-9]+)?$/i.exec(name);
  return m ? Number(m[1]) : null;
}

// ------------------------------------------------------------------ Publish ----

export interface PublishRow {
  row: ReviewableVideo;
  /** image artifact, or "post" for the post text */
  artifact: ImageArtifactId | "post";
  label: string;
  version: number | null;
}

export interface PublishGroup {
  piece: string | null;
  rows: PublishRow[];
}

const ARTIFACT_ORDER: Record<PublishRow["artifact"], number> = { "cover-9x16": 0, "cover-4x5": 1, "thumb-16x9": 2, post: 3 };

/**
 * The asset reviews of a project for the Publish section, grouped by piece (project piece order, then by id; rows
 * without a piece last), each group ordered by artifact and newest version first.
 */
export function publishGroups(reviewables: readonly ReviewableVideo[], pieceOrder: readonly string[] = []): PublishGroup[] {
  const groups = new Map<string | null, PublishRow[]>();
  for (const row of reviewables) {
    if (!row.subject) continue;
    const artifact = row.subject === "post" ? "post" : artifactOfName(row.name);
    if (!artifact) continue;
    const version = row.version ?? versionOf(row.name);
    const label = artifact === "post" ? "Post text" : ARTIFACT_LABEL[artifact];
    const k = row.piece ?? null;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push({ row, artifact, label, version });
  }
  const rank = (p: string | null) => (p === null ? Number.MAX_SAFE_INTEGER : pieceOrder.includes(p) ? pieceOrder.indexOf(p) : pieceOrder.length);
  return [...groups.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || (a ?? "").localeCompare(b ?? ""))
    .map(([piece, rows]) => ({
      piece,
      rows: rows.sort((a, b) => ARTIFACT_ORDER[a.artifact] - ARTIFACT_ORDER[b.artifact] || (b.version ?? 0) - (a.version ?? 0)),
    }));
}

/** The newest review of each image artifact of a piece (the format selector of the covers view). */
export function formatChoices(reviewables: readonly ReviewableVideo[], piece: string | null): Partial<Record<ImageArtifactId, ReviewableVideo>> {
  const out: Partial<Record<ImageArtifactId, ReviewableVideo>> = {};
  for (const r of reviewables) {
    if (r.subject !== "image-set" || (piece != null && r.piece !== piece)) continue;
    const a = artifactOfName(r.name);
    if (!a) continue;
    const prev = out[a];
    if (!prev || (r.version ?? versionOf(r.name) ?? 0) > (prev.version ?? versionOf(prev.name) ?? 0)) out[a] = r;
  }
  return out;
}
