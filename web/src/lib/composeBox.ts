/**
 * Geometry of the phone compose surface (BL-030 r2).
 *
 * The surface is `position: fixed`, so its box lives in LAYOUT-viewport coordinates. `visualViewport.offsetTop`
 * and `visualViewport.height` are given in those same coordinates, so `top = offsetTop, height = height` covers
 * exactly what the user can see, whatever the browser does when the keyboard opens:
 *   - Chrome for iOS / Android shrink the layout viewport: innerHeight and vv.height drop together, offsetTop 0.
 *   - Safari keeps the layout viewport and shrinks only the visual one: innerHeight stays, vv.height drops.
 *   - iOS scrolls to reveal the focused field: vv.offsetTop (and often window.scrollY) grow.
 * No keyboard inset is ever subtracted from innerHeight, so nothing can be counted twice (the r1 bug: `bottom:
 * innerHeight - vv.height` on a layout viewport that had ALREADY shrunk pushed the sheet above the top edge).
 * `scrollY` does not move a fixed box; it is only reported so the caller can undo the page scroll afterwards.
 */

/** Below this the surface is useless anyway; never collapse further (a stale or bogus visualViewport). */
export const MIN_COMPOSE_HEIGHT = 160;

export interface ComposeBoxInput {
  innerHeight: number;
  /** `visualViewport.height`, or null when the browser has no visualViewport */
  vvHeight: number | null;
  /** `visualViewport.offsetTop` */
  vvOffsetTop: number | null;
  scrollY: number;
}

export interface ComposeBox {
  top: number;
  height: number;
  /** the visible area is clearly shorter than the layout viewport: a keyboard (or similar) covers part of it */
  keyboard: boolean;
  /** the document itself was scrolled (iOS scroll-into-view); restore it when composing ends */
  pageScrolled: boolean;
}

const finite = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);

export function composeBox(i: ComposeBoxInput): ComposeBox {
  const inner = finite(i.innerHeight) && i.innerHeight > 0 ? i.innerHeight : 0;
  const pageScrolled = finite(i.scrollY) && i.scrollY > 0.5;
  if (!finite(i.vvHeight) || i.vvHeight <= 0 || inner === 0) {
    return { top: 0, height: Math.max(inner, MIN_COMPOSE_HEIGHT), keyboard: false, pageScrolled };
  }
  const maxTop = Math.max(0, inner - MIN_COMPOSE_HEIGHT);
  const top = Math.round(Math.min(Math.max(finite(i.vvOffsetTop) ? i.vvOffsetTop : 0, 0), maxTop));
  // vv.height can briefly exceed what is left of a layout viewport that already shrank: clamp so Send stays on screen.
  const height = Math.round(Math.max(MIN_COMPOSE_HEIGHT, Math.min(i.vvHeight, inner - top)));
  return { top, height, keyboard: inner - i.vvHeight > 80, pageScrolled };
}
