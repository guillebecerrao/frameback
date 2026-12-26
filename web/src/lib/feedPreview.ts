/**
 * Feed preview geometry (EP-004 §4, BL-059): each cover/thumbnail at the size it really has in a feed, with the crop of
 * the profile grid and the zones the platform UI covers. Neutral on purpose (no platform brand); numbers are normalized
 * (0–1) to the image, so the view draws them as CSS percentages. Pure.
 *
 * - thumb-16x9: a YouTube-like list card, 320 px wide (180 px high); the duration badge covers the bottom right.
 * - cover-9x16: a tile of 1/3 of a 3-column profile grid; the profile grid crops it to 3:4 (center), and the reel
 *   player covers the top bar, the caption at the bottom and the buttons on the right.
 * - cover-4x5: a tile of 1/3 of the grid width, with the 1:1 crop of the grid on top (10 % cut at the top and bottom).
 */
import type { Region } from "@core/schema";

export type ImageArtifactId = "cover-9x16" | "cover-4x5" | "thumb-16x9";

export interface NBox { x: number; y: number; w: number; h: number }
export interface SafeZone extends NBox {
  /** stable id (tests, data attributes) */
  id: string;
  /** what covers it, for the label on the overlay */
  label: string;
}

/** Width of a thumbnail in a feed list (spec: 320 px). */
export const THUMB_FEED_WIDTH = 320;
/** The profile grid: 3 columns and a 2 px gutter. */
export const GRID_COLUMNS = 3;
export const GRID_GAP = 2;
/** Width of the phone profile mock (a common phone width). */
export const PROFILE_WIDTH = 390;

/** width / height of an artifact. */
export function artifactRatio(artifact: ImageArtifactId): number {
  if (artifact === "thumb-16x9") return 16 / 9;
  if (artifact === "cover-4x5") return 4 / 5;
  return 9 / 16;
}

/** Width of one tile of the profile grid. */
export function tileWidth(gridWidth: number, columns = GRID_COLUMNS, gap = GRID_GAP): number {
  if (!(gridWidth > 0)) return 0;
  return (gridWidth - gap * (columns - 1)) / columns;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Size (CSS px) of the artifact as the feed shows it: thumb 320 px wide; covers at 1/3 of the grid width, at their own
 * ratio (the grid crop is drawn on top, see `gridCrop`).
 */
export function feedSize(artifact: ImageArtifactId, gridWidth = PROFILE_WIDTH): { width: number; height: number } {
  if (artifact === "thumb-16x9") return { width: THUMB_FEED_WIDTH, height: round2(THUMB_FEED_WIDTH / artifactRatio(artifact)) };
  const w = tileWidth(gridWidth);
  return { width: round2(w), height: round2(w / artifactRatio(artifact)) };
}

/** Ratio (width / height) of the profile grid tile for an artifact: 1:1 for 4:5, 3:4 for 9:16; null = no crop. */
export function gridTileRatio(artifact: ImageArtifactId): number | null {
  if (artifact === "cover-4x5") return 1;
  if (artifact === "cover-9x16") return 3 / 4;
  return null;
}

/** The part of the image the profile grid shows (centered crop to `gridTileRatio`), or null when nothing is cut. */
export function gridCrop(artifact: ImageArtifactId): NBox | null {
  const tile = gridTileRatio(artifact);
  if (tile == null) return null;
  const img = artifactRatio(artifact);
  if (tile >= img) {
    // the tile is wider than the image: full width, cut at the top and bottom
    const h = img / tile;
    return { x: 0, y: round4((1 - h) / 2), w: 1, h: round4(h) };
  }
  const w = tile / img;
  return { x: round4((1 - w) / 2), y: 0, w: round4(w), h: 1 };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** Zones of the image the platform UI covers (text there gets hidden). */
export function safeZones(artifact: ImageArtifactId): SafeZone[] {
  if (artifact === "thumb-16x9") return [{ id: "duration", label: "Duration", x: 0.8, y: 0.82, w: 0.17, h: 0.12 }];
  if (artifact === "cover-9x16") {
    return [
      { id: "top", label: "Top bar", x: 0, y: 0, w: 1, h: 0.1 },
      { id: "actions", label: "Buttons", x: 0.84, y: 0.4, w: 0.16, h: 0.38 },
      { id: "caption", label: "Caption", x: 0, y: 0.78, w: 1, h: 0.22 },
    ];
  }
  // 4:5: what the 1:1 grid tile cuts
  const crop = gridCrop(artifact)!;
  return [
    { id: "grid-top", label: "Cut in the grid", x: 0, y: 0, w: 1, h: crop.y },
    { id: "grid-bottom", label: "Cut in the grid", x: 0, y: round4(crop.y + crop.h), w: 1, h: round4(1 - crop.y - crop.h) },
  ];
}

const boxOf = (r: Region): NBox => (r.shape === "rect" ? { x: r.x, y: r.y, w: r.w, h: r.h } : { x: r.x, y: r.y, w: 0, h: 0 });
const intersects = (a: NBox, b: NBox) => a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;

/** The safe zones a region touches (a point inside, or a rectangle overlapping): "this text sits under the caption". */
export function zonesTouched(region: Region, zones: readonly SafeZone[]): SafeZone[] {
  const b = boxOf(region);
  return zones.filter((z) => z.w > 0 && z.h > 0 && intersects(b, z));
}

/** CSS percentages of a normalized box. */
export function boxStyle(b: NBox): { left: string; top: string; width: string; height: string } {
  return { left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%` };
}
