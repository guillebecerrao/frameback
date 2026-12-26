/** Pure logic of the bottom sheet (no DOM), so it can be unit-tested. */

export const SNAPS = ["peek", "half", "full"] as const;
export type SheetSnap = (typeof SNAPS)[number];

/** Tab model: adding a panel to the sheet means adding one entry here, nothing else. */
export interface SheetTabDef<R = unknown> {
  id: string;
  label: string;
  /** small count shown next to the label; 0 and undefined are not shown */
  badge?: number | string;
  render: () => R;
}

/** Tap on the handle: peek -> half -> full -> peek. */
export function nextSnap(snap: SheetSnap): SheetSnap {
  return SNAPS[(SNAPS.indexOf(snap) + 1) % SNAPS.length];
}

/** Dragging less than this many px counts as a tap. */
export const TAP_SLOP = 8;
/** Dragging at least this many px up/down skips straight to the far end. */
export const FLING = 220;

/** Where a drag of `dy` px (negative = up) that started at `from` should settle. */
export function snapFromDrag(from: SheetSnap, dy: number): SheetSnap {
  if (Math.abs(dy) < TAP_SLOP) return nextSnap(from);
  const i = SNAPS.indexOf(from);
  const steps = Math.abs(dy) >= FLING ? 2 : 1;
  const to = dy < 0 ? i + steps : i - steps;
  return SNAPS[Math.min(SNAPS.length - 1, Math.max(0, to))];
}

/** The tab to show: the requested one if it exists, otherwise the first. */
export function resolveActiveTab<T extends { id: string }>(tabs: readonly T[], requested: string | undefined): T | undefined {
  return tabs.find((t) => t.id === requested) ?? tabs[0];
}

export const tabDomId = (sheetId: string, tabId: string) => `${sheetId}-tab-${tabId}`;
export const panelDomId = (sheetId: string, tabId: string) => `${sheetId}-panel-${tabId}`;
