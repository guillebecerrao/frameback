/**
 * EP-004 fixtures (BL-057, PROTOCOL §10) for P2–P7: a project of the template with one piece (`reel-1-hook`) holding
 * its video, three cover-9x16 variants of v02 (a jpg, b jpg, c png; d listed but missing on disk), the v01 round in
 * `anteriores/` (delivered, variant b chosen, a variants request), a lone cover-4x5 without a review yet and a post
 * text with its review. `attacks/` holds hostile inputs (svg disguised as jpg, a real svg, XSS in the post text,
 * control characters, duplicate blocks, invalid UTF-8, a review whose variant files escape the project).
 * Image bytes are real (tiny ffmpeg renders); the mp4 and raw/a.mov are empty placeholders.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ASSET_FIXTURES = path.dirname(fileURLToPath(import.meta.url));
export const ASSET_PROJECT = path.join(ASSET_FIXTURES, "project", "2026-11-22_ia_charla");
export const ASSET_PIECE_DIR = path.join(ASSET_PROJECT, "entregas", "reel-1-hook");
export const ASSET_ATTACKS = path.join(ASSET_FIXTURES, "attacks");

/** Review dirs (`<dir>/review/<stem without variant>/`, PROTOCOL §1 + §10.2). */
export const ASSET_REVIEWS = {
  coverV01: path.join(ASSET_PIECE_DIR, "anteriores", "review", "ia_charla_reel-1-hook_cover-9x16_v01"),
  coverV02: path.join(ASSET_PIECE_DIR, "review", "ia_charla_reel-1-hook_cover-9x16_v02"),
  postV01: path.join(ASSET_PIECE_DIR, "review", "ia_charla_reel-1-hook_post_v01"),
} as const;

export const ASSET_FILES = {
  post: path.join(ASSET_PIECE_DIR, "ia_charla_reel-1-hook_post_v01.md"),
  /** no review yet: what `frameback open` / open-review should turn into an image-set of one variant (`a`) */
  lonelyCover4x5: path.join(ASSET_PIECE_DIR, "ia_charla_reel-1-hook_cover-4x5_v01.jpg"),
  /** listed in coverV02 as variant d, absent on disk (the "missing file" placeholder) */
  missingVariant: path.join(ASSET_PIECE_DIR, "ia_charla_reel-1-hook_cover-9x16_d_v02.jpg"),
} as const;

export const ASSET_ATTACK_FILES = {
  svgAsJpg: path.join(ASSET_ATTACKS, "ia_charla_reel-1-hook_cover-9x16_d_v02.jpg"),
  svg: path.join(ASSET_ATTACKS, "ia_charla_reel-1-hook_cover-9x16_e_v02.svg"),
  postXss: path.join(ASSET_ATTACKS, "ia_charla_reel-1-hook_post_v01.md"),
  postControlChars: path.join(ASSET_ATTACKS, "post-control-chars.md"),
  postDuplicate: path.join(ASSET_ATTACKS, "post-duplicate.md"),
  postInvalidUtf8: path.join(ASSET_ATTACKS, "post-invalid-utf8.md"),
  /** schema-valid manifest whose variant files leave the project: the server must confine them (P2/P7) */
  reviewVariantEscape: path.join(ASSET_ATTACKS, "review-variant-escape.json"),
} as const;

/** Hostile names a packager must sanitize or refuse (P5 zip, zip slip). */
export const HOSTILE_ZIP_NAMES = [
  "../../evil.jpg",
  "final/../../../etc/passwd",
  "/etc/passwd",
  "C:\\Windows\\evil.jpg",
  "a\u0000b.jpg",
  "<img src=x onerror=alert(1)>.jpg",
  "..",
  ".hidden.jpg",
] as const;
