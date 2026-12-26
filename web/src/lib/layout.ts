/**
 * Layout breakpoints, in one place. Keep in sync with the `@media` blocks in styles.css:
 *   mobile  (portrait phone)  <= 700px   one column, bottom sheet, action bar
 *   tablet  701px - 1100px    today's two-column layout, narrower side panel
 *   desktop >= 1101px         unchanged
 */
export const MOBILE_QUERY = "(max-width: 700px)";
/** Devices without hover (touch): hide keyboard hints and shortcut help. */
export const NO_HOVER_QUERY = "(hover: none)";
/** Touch device: the phone layouts only ever apply to these. */
export const COARSE_QUERY = "(pointer: coarse)";

/** Size gate of the phone-landscape layout (BL-028). Orientation is NOT part of it: see `decidePhoneLandscape`. */
export const LANDSCAPE_MAX_HEIGHT = 500;
export const LANDSCAPE_MAX_WIDTH = 1000;

export interface LayoutInput {
  /** `screen.orientation.type` ("portrait-primary", "landscape-secondary"...), when the browser has it */
  orientationType?: string | null;
  /** legacy `window.orientation` (0, 90, -90, 180), when the browser has it */
  legacyAngle?: number | null;
  viewportW: number;
  viewportH: number;
  coarse: boolean;
  /** the virtual keyboard is up: a text field has focus or the visual viewport is shorter than the layout one */
  keyboardOpen: boolean;
  /** the previous decision, kept while nothing reliable says otherwise */
  previous?: boolean;
}

/**
 * Is the phone held sideways? (BL-028 rework.) The keyboard shrinks the layout viewport on Chrome for iOS and
 * Android, so a portrait phone can briefly report width > height: `(orientation: landscape)` would flip the layout
 * under the user's fingers. The DEVICE orientation decides instead; the viewport shape is only a last resort,
 * and never while the keyboard is up.
 */
export function decidePhoneLandscape(i: LayoutInput): boolean {
  if (!i.coarse || i.viewportH > LANDSCAPE_MAX_HEIGHT || i.viewportW > LANDSCAPE_MAX_WIDTH) return false;
  if (i.orientationType) return i.orientationType.startsWith("landscape");
  if (i.legacyAngle != null) return Math.abs(i.legacyAngle) === 90;
  if (!i.keyboardOpen) return i.viewportW > i.viewportH;
  return i.previous ?? false;
}

// ------------------------------------------------------------ script layout (BL-036) ----
// Desktop and tablet only. On the phone there is no split: the script is a tab of the bottom Sheet.

export type LayoutMode = "video" | "split" | "script";
export const LAYOUT_MODES: readonly LayoutMode[] = ["video", "split", "script"];
export const LAYOUT_KEY = "frameback.layout";
export const RATIO_MIN = 0.25;
export const RATIO_MAX = 0.75;
export const RATIO_DEFAULT = 0.4;
/** Arrow keys on the divider move 2 %; `[` / `]` anywhere move 5 %. */
export const RATIO_KEY_STEP = 0.02;
export const RATIO_SHORTCUT_STEP = 0.05;
/** Below this width the comments panel becomes an overlay drawer (when the script is on screen). */
export const DRAWER_QUERY = "(max-width: 1100px)";
/** Below this width a split does not fit: it falls back to the script alone. */
export const SPLIT_MIN_WIDTH = 760;
export const SPLIT_QUERY = `(min-width: ${SPLIT_MIN_WIDTH}px)`;

export interface LayoutState { mode: LayoutMode; ratio: number }

export const isLayoutMode = (v: unknown): v is LayoutMode => v === "video" || v === "split" || v === "script";

/** The share of the script column, kept inside its bounds; anything that is not a number gives the default. */
export function clampRatio(r: unknown): number {
  if (typeof r !== "number" || !Number.isFinite(r)) return RATIO_DEFAULT;
  return Math.min(RATIO_MAX, Math.max(RATIO_MIN, r));
}

/** Default when nothing is remembered: split when the video has a script, otherwise today's video-only view. */
export function defaultLayout(hasScript: boolean): LayoutState {
  return { mode: hasScript ? "split" : "video", ratio: RATIO_DEFAULT };
}

/** Parse the stored value; anything unreadable falls back to `fallback`. Never throws. */
export function parseLayout(raw: string | null | undefined, fallback: LayoutState): LayoutState {
  if (!raw) return fallback;
  try {
    const v = JSON.parse(raw) as { mode?: unknown; ratio?: unknown } | null;
    if (!v || typeof v !== "object") return fallback;
    return { mode: isLayoutMode(v.mode) ? v.mode : fallback.mode, ratio: clampRatio(v.ratio ?? fallback.ratio) };
  } catch {
    return fallback;
  }
}

/** Minimal storage surface, so tests can pass a fake (or one that throws). */
export interface KeyValueStore { getItem(k: string): string | null; setItem(k: string, v: string): void }
const browserStore = (): KeyValueStore | null => { try { return localStorage; } catch { return null; } };

export function readLayout(hasScript: boolean, store: KeyValueStore | null = browserStore()): LayoutState {
  const fallback = defaultLayout(hasScript);
  try { return store ? parseLayout(store.getItem(LAYOUT_KEY), fallback) : fallback; } catch { return fallback; }
}

/** Best effort: the layout is a per-browser convenience, so a failing storage is ignored. */
export function writeLayout(state: LayoutState, store: KeyValueStore | null = browserStore()): boolean {
  try {
    if (!store) return false;
    store.setItem(LAYOUT_KEY, JSON.stringify({ mode: state.mode, ratio: Math.round(state.ratio * 1000) / 1000 }));
    return true;
  } catch {
    return false;
  }
}

/** What is actually drawn: a split that does not fit (< 760 px) collapses to the script alone. */
export function effectiveMode(mode: LayoutMode, width: number): LayoutMode {
  return mode === "split" && width < SPLIT_MIN_WIDTH ? "script" : mode;
}

export const nudgeRatio = (ratio: number, delta: number): number => clampRatio(Math.round((ratio + delta) * 1000) / 1000);

/** Ratio for a pointer at `x`, given the left edge and total width of the script + video columns. */
export function ratioFromPointer(x: number, left: number, width: number): number {
  return width > 0 ? clampRatio((x - left) / width) : RATIO_DEFAULT;
}

/** Keys `1`/`2`/`3` pick a mode, `[`/`]` move the divider. Returns the next state, or null when the key is not ours. */
export function layoutKey(key: string, s: LayoutState): LayoutState | null {
  switch (key) {
    case "1": return { ...s, mode: "video" };
    case "2": return { ...s, mode: "split" };
    case "3": return { ...s, mode: "script" };
    case "[": return { mode: "split", ratio: nudgeRatio(s.ratio, -RATIO_SHORTCUT_STEP) };
    case "]": return { mode: "split", ratio: nudgeRatio(s.ratio, RATIO_SHORTCUT_STEP) };
    default: return null;
  }
}

// ---------------------------------------------------- landscape phone sizes (BL-028 r3) ----
// In landscape nothing floats over the picture: topbar, stage, controls and timeline stack in one column, and the
// side panel takes a share of the WIDTH (the video shrinks to what is left, always `contain`). Keep the numbers in
// sync with the `--ls-*` custom properties App sets and the landscape block of styles.css.

export const LS_PANEL_RATIO = 0.4;
export const LS_PANEL_MAX = 440;
export const LS_TIMELINE_MAX_RATIO = 0.35;
export const LS_TOPBAR_H = 40;
export const LS_CONTROLS_H = 48;
/** Collapsed timeline (mini-map only) and the height the expanded one asks for before the 35 % cap. */
export const LS_TIMELINE_COLLAPSED_H = 36;
export const LS_TIMELINE_WANTED_H = 150;

/** The timeline starts collapsed on every rotation into landscape; portrait keeps the remembered choice. */
export function timelineOpenFor(landscape: boolean, stored: boolean): boolean {
  return landscape ? false : stored;
}

export interface LandscapeInput {
  viewportW: number;
  viewportH: number;
  panelOpen: boolean;
  timelineOpen: boolean;
  /** encoded video size, to compute the `contain` box; 0 when unknown */
  videoW: number;
  videoH: number;
  /** left + right safe-area insets */
  safeX?: number;
}
export interface LandscapeSizes {
  panelW: number;
  mainW: number;
  timelineH: number;
  timelineMaxH: number;
  stageW: number;
  stageH: number;
  /** the video as drawn inside the stage (letterboxed, never cropped) */
  video: { x: number; y: number; w: number; h: number };
}

export function landscapeSizes(i: LandscapeInput): LandscapeSizes {
  const panelW = i.panelOpen ? Math.round(Math.min(i.viewportW * LS_PANEL_RATIO, LS_PANEL_MAX)) : 0;
  const mainW = i.viewportW - panelW;
  const timelineMaxH = Math.floor(i.viewportH * LS_TIMELINE_MAX_RATIO);
  const timelineH = i.timelineOpen ? Math.min(timelineMaxH, LS_TIMELINE_WANTED_H) : Math.min(timelineMaxH, LS_TIMELINE_COLLAPSED_H);
  const stageW = Math.max(0, mainW - (i.safeX ?? 0));
  const stageH = Math.max(0, i.viewportH - LS_TOPBAR_H - LS_CONTROLS_H - timelineH);
  const scale = i.videoW > 0 && i.videoH > 0 ? Math.min(stageW / i.videoW, stageH / i.videoH) : 0;
  const w = i.videoW * scale, h = i.videoH * scale;
  return { panelW, mainW, timelineH, timelineMaxH, stageW, stageH, video: { x: (stageW - w) / 2, y: (stageH - h) / 2, w, h } };
}

// ------------------------------------------------------------ navigation frame (BL-046) ----
// Owner / local only. The mode follows the DEVICE orientation (same decision as the review layout), not the viewport shape.

/** From this viewport width the rail is 72 px with labels; below it 56 px, icons only; at or below MOBILE_QUERY a bottom bar. */
export const RAIL_WIDE_MIN = 1101;
export const RAIL_WIDE_PX = 72;
export const RAIL_NARROW_PX = 56;
export const SECTION_BAR_PX = 52;
export type NavMode = "rail-wide" | "rail-narrow" | "bottom" | "none";

/**
 * Where the sections live. A phone held sideways has no rail and no bar (no room): the sections move to the `⋯` menu
 * ("none"). Keep the 700 and 1101 thresholds in sync with MOBILE_QUERY / styles.css.
 */
export function navMode(i: { landscape: boolean; width: number }): NavMode {
  if (i.landscape) return "none";
  if (i.width <= 700) return "bottom";
  return i.width >= RAIL_WIDE_MIN ? "rail-wide" : "rail-narrow";
}
