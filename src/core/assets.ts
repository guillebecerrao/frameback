/**
 * Publishing asset reviews (EP-004, BL-057, PROTOCOL §10) — pure helpers of the contract: where an asset review lives,
 * and which anchors, requests and choices fit the subject of a review. The server (P2), CLI/MCP (P6) and UI (P3/P4)
 * use them; nothing here touches the disk.
 */
import { classify, parseAssetName, type AssetName, type ClassifyOptions } from "./project.js";
import type { PostBlock } from "./post.js";
import { validateCopyTarget } from "./post.js";
import { subjectKindOf, type Anchor, type CommentRequest, type Review } from "./schema.js";

export type AssetProblemCode = "invalid_target" | "invalid_request" | "invalid_choice";
export interface AssetProblem {
  code: AssetProblemCode;
  reason: string;
}

const problem = (code: AssetProblemCode, reason: string): AssetProblem => ({ code, reason });

/**
 * Review id (= review folder name, PROTOCOL §1) of the asset review a versioned asset file belongs to: its stem
 * without the variant letter, so every variant of one artifact + version shares one review.
 * `ia_charla_reel-1-hook_cover-9x16_b_v02.jpg` → `ia_charla_reel-1-hook_cover-9x16_v02`;
 * `…_post_v01.md` → `…_post_v01`. Null for videos, finals and names without a version.
 */
export function assetReviewStem(asset: Pick<AssetName, "artifact" | "variant" | "version" | "stem">): string | null {
  if (asset.artifact === "video" || asset.version == null) return null;
  if (!asset.variant) return asset.stem;
  const stripped = asset.stem.replace(new RegExp(`_${asset.variant}(_v[0-9]{2,})$`), "$1");
  return stripped === asset.stem ? null : stripped;
}

/**
 * Variant id of an asset file inside its image-set: its letter, or `a` for a lone file without a letter
 * (`…_thumb-16x9_v02.jpg`). Null for the post text and videos.
 */
export function variantIdOf(asset: Pick<AssetName, "artifact" | "variant">): string | null {
  if (asset.artifact === "video" || asset.artifact === "post") return null;
  return asset.variant ?? "a";
}

/**
 * Does this anchor fit the review's subject? (Shapes are already enforced by the schema.)
 * - video review: no `image` / `copy` targets (script targets are checked against the script, PROTOCOL §8.6);
 * - image-set: a general comment (`scope: "video"` = the whole set) or an `image` target on this artifact and one of
 *   its variants (with or without region); nothing timed, no script target;
 * - post: a general comment (the whole post) or a `copy` target that fits the parsed post (`validateCopyTarget`).
 * `post` = the blocks of the review's post text (required to check a `copy` target).
 */
export function validateAssetAnchor(review: Pick<Review, "subject">, anchor: Anchor, post?: readonly PostBlock[] | null): AssetProblem | null {
  const subject = review.subject;
  const kind = anchor.target?.kind;
  if (!subject || subject.kind === "video") {
    if (kind === "image" || kind === "copy") return problem("invalid_target", `a ${kind} target is only allowed in a ${kind === "image" ? "image-set" : "post"} review`);
    return null;
  }
  if (anchor.scope === "video") return null;
  const t = anchor.target;
  if (subject.kind === "image-set") {
    if (!t || t.kind !== "image") return problem("invalid_target", "an image-set review accepts a general comment or an image target (no time, no script)");
    if (t.id !== subject.artifact) return problem("invalid_target", `this review is about ${subject.artifact}, not ${t.id}`);
    if (!subject.variants.some((v) => v.id === t.variant)) return problem("invalid_target", `variant "${t.variant}" does not exist in this review`);
    return null;
  }
  if (!t || t.kind !== "copy") return problem("invalid_target", "a post review accepts a general comment or a copy target (no time, no script)");
  if (!post) return problem("invalid_target", "the post text of this review could not be read");
  const why = validateCopyTarget(post, t);
  return why ? problem("invalid_target", why) : null;
}

/**
 * Does a request (`Comment.request`) fit the review it is sent in? (PROTOCOL §10.5, §10.9)
 * - the shape: `redo` `from: "scratch"` carries no `basedOn`; `from: "version"` needs one;
 * - image-set review: `variants` (as before) and `redo`; `artifact`, when given, is this review's; `basedOn` is one of
 *   its variant letters, or a full stem of this artifact; `generate` is refused (it exists: redo or variants);
 * - post review: `redo`, and `variants` that names `post` (BL-057 `variants` without artifact stay refused); `generate` refused;
 * - video review (or none): `variants` / `generate` / `redo` for the piece's assets, with `artifact` given (the piece
 *   is the review's own). BL-057 `variants` without `artifact` stay refused here.
 */
export function validateCommentRequest(review: Pick<Review, "subject">, request: CommentRequest | null | undefined): AssetProblem | null {
  if (request == null) return null;
  const bad = (why: string) => problem("invalid_request", why);
  const subject = review.subject;
  const artifact = request.artifact ?? null;
  const basedOn = request.kind === "generate" ? null : request.basedOn ?? null;
  // BL-105: a cover change belongs to the piece's VIDEO review only (a general comment there)
  if (request.kind === "cover") {
    if (subject && subject.kind !== "video") return bad("a cover request goes in the video's review, not in an asset review");
    if (artifact == null && basedOn == null) return bad("a cover request names the artifact (cover-9x16, thumb-16x9 or cover-4x5) or the stem of the cover");
    if (artifact != null && artifact !== "cover-9x16" && artifact !== "thumb-16x9" && artifact !== "cover-4x5") return bad("only cover-9x16, thumb-16x9 or cover-4x5 can be a video's cover");
    if (basedOn != null && artifact != null && !basedOn.includes(`_${artifact}_`)) return bad(`basedOn: "${basedOn}" is not a ${artifact} file`);
    if (basedOn != null && !/_(cover-9x16|thumb-16x9|cover-4x5)_(?:[a-z]_)?v[0-9]{2,}$/.test(basedOn)) return bad("basedOn: the full stem of a cover-9x16, thumb-16x9 or cover-4x5 file (…_cover-9x16_b_v03)");
    return null;
  }
  // BL-163: "do not mute" belongs to a video review
  if (request.kind === "unmute") {
    if (subject && subject.kind !== "video") return bad("an unmute request goes in the video's review, not in an asset review");
    const timed = request.start != null || request.end != null;
    if (request.scope === "piece" && timed) return bad("an unmute request for the whole piece carries no start or end");
    if (request.scope === "range" && (request.start == null || request.end == null || request.end <= request.start)) return bad("an unmute request for a range needs start < end (seconds)");
    return null;
  }
  if (request.kind === "redo") {
    if (request.from === "scratch" && basedOn != null) return bad("a redo from scratch carries no basedOn");
    if (request.from === "version" && basedOn == null) return bad("a redo on top of a version needs a basedOn (the stem of the file)");
  }
  if (subject?.kind === "image-set") {
    if (request.kind === "generate") return bad(`${subject.artifact} already exists in this review: ask for a redo or variants`);
    if (artifact != null && artifact !== subject.artifact) return bad(`this review is about ${subject.artifact}, not ${artifact}`);
    if (basedOn != null) {
      if (basedOn.length === 1 ? !subject.variants.some((v) => v.id === basedOn) : !basedOn.includes(`_${subject.artifact}_`)) {
        return bad(`basedOn: "${basedOn}" is not a variant of this review or a ${subject.artifact} file`);
      }
    }
    return null;
  }
  if (subject?.kind === "post") {
    if (request.kind === "generate") return bad("the post text already exists in this review: ask for a redo or variants");
    if (request.kind === "variants" && artifact == null) return bad("a variants request in a post review must name the artifact (post)");
    if (artifact != null && artifact !== "post") return bad(`this review is about post, not ${artifact}`);
    return null;
  }
  // video review: the request is about a piece asset, which the request itself names
  if (artifact == null) return bad(`a ${request.kind} request in a video review needs an artifact (cover-9x16, cover-4x5, thumb-16x9, post)`);
  return null;
}

/** `POST /api/reviews/:rid/choice {variant}`: image-set reviews only; `null` clears the choice. */
export function validateChoice(review: Pick<Review, "subject">, variant: string | null): AssetProblem | null {
  const subject = review.subject;
  if (subject?.kind !== "image-set") return problem("invalid_choice", `a ${subjectKindOf(review)} review has no variants to choose from`);
  if (variant === null) return null;
  if (!subject.variants.some((v) => v.id === variant)) return problem("invalid_choice", `variant "${variant}" does not exist in this review`);
  return null;
}

// ------------------------------------------------------------- files (BL-058) --

/** Image files an image-set review accepts (PROTOCOL §10.1): by extension AND magic bytes (`sniffImage`); never svg. */
export const ASSET_IMAGE_EXTENSIONS = ["jpg", "jpeg", "png", "webp"] as const;
/** At most 40 MB per image (PROTOCOL §10.1). */
export const MAX_ASSET_IMAGE_BYTES = 40 * 1024 * 1024;
export type AssetImageType = "jpeg" | "png" | "webp";

/**
 * The parsed name of a file that can be the subject of an asset review: a versioned (`_vNN`), non-final cover/thumb
 * image (`jpg|jpeg|png|webp`) or post text (`.md`). Null for videos, finals, sidecars, svg and anything else.
 */
export function reviewableAssetName(name: string): AssetName | null {
  const parsed = parseAssetName(name);
  if (!parsed.ok) return null;
  const a = parsed.asset;
  if (a.artifact === "video" || a.final || a.version == null || a.sidecar) return null;
  if (a.artifact === "post") return a.ext === "md" && a.variant === null ? a : null;
  return (ASSET_IMAGE_EXTENSIONS as readonly string[]).includes(a.ext) ? a : null;
}

/**
 * May this project file be opened as an asset review (BL-058, sibling of `isReviewableVideo`)? A current or previous
 * asset of the showcase (`entregas/<piece>/` or its `anteriores/`) that `reviewableAssetName` accepts. Lexical and pure.
 */
export function isReviewableAsset(relPath: string, opts: ClassifyOptions = {}): boolean {
  const cls = classify(relPath, opts);
  if (cls.class !== "current" && cls.class !== "previous") return false;
  const name = relPath.slice(relPath.lastIndexOf("/") + 1);
  return reviewableAssetName(name) !== null;
}

/** The artifact a file belongs to, without variant and version: `ia_charla_reel-1-hook_cover-9x16`. */
export function artifactBaseOf(asset: Pick<AssetName, "topic" | "situation" | "piece" | "artifact">): string {
  return `${asset.topic}_${asset.situation}_${asset.piece}_${asset.artifact}`;
}

/** The image type an extension promises (`jpg`/`jpeg` → jpeg). Null for anything an image-set does not accept. */
export function imageTypeOfExt(ext: string): AssetImageType | null {
  const e = ext.toLowerCase();
  if (e === "jpg" || e === "jpeg") return "jpeg";
  if (e === "png") return "png";
  if (e === "webp") return "webp";
  return null;
}

/** The image type the first bytes prove (JPEG SOI, PNG signature, RIFF/WEBP), or null (svg, html, anything else). */
export function sniffImage(head: Uint8Array): AssetImageType | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (head.length >= 8 && png.every((b, i) => head[i] === b)) return "png";
  const ascii = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  if (head.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  return null;
}

export const IMAGE_CONTENT_TYPES: Readonly<Record<AssetImageType, string>> = Object.freeze({ jpeg: "image/jpeg", png: "image/png", webp: "image/webp" });

/**
 * Pixel size from the header of a sniffed image (PNG IHDR, JPEG SOFn, WebP VP8/VP8L/VP8X), or null when the header
 * cannot tell. Reads only `head` (the first KBs are enough for every file a producer writes; else null).
 */
export function imageSize(head: Uint8Array): { width: number; height: number } | null {
  const type = sniffImage(head);
  const u16be = (i: number) => (head[i] << 8) | head[i + 1];
  const u16le = (i: number) => head[i] | (head[i + 1] << 8);
  const u24le = (i: number) => head[i] | (head[i + 1] << 8) | (head[i + 2] << 16);
  const ok = (w: number, h: number) => (w > 0 && h > 0 ? { width: w, height: h } : null);
  if (type === "png") {
    if (head.length < 24) return null;
    const w = ((head[16] << 24) >>> 0) + (head[17] << 16) + (head[18] << 8) + head[19];
    const h = ((head[20] << 24) >>> 0) + (head[21] << 16) + (head[22] << 8) + head[23];
    return ok(w, h);
  }
  if (type === "jpeg") {
    let i = 2;
    while (i + 9 < head.length) {
      if (head[i] !== 0xff) return null;
      const marker = head[i + 1];
      if (marker === 0xff) { i++; continue; }
      const len = u16be(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return ok(u16be(i + 7), u16be(i + 5));
      if (len < 2) return null;
      i += 2 + len;
    }
    return null;
  }
  if (type === "webp") {
    if (head.length < 30) return null;
    const chunk = String.fromCharCode(...head.subarray(12, 16));
    if (chunk === "VP8X") return ok(u24le(24) + 1, u24le(27) + 1);
    if (chunk === "VP8 ") return ok(u16le(26) & 0x3fff, u16le(28) & 0x3fff);
    if (chunk === "VP8L") {
      const b = head.subarray(21, 25);
      return ok(1 + (((b[1] & 0x3f) << 8) | b[0]), 1 + (((b[3] & 0x0f) << 10) | (b[2] << 2) | ((b[1] & 0xc0) >> 6)));
    }
  }
  return null;
}
