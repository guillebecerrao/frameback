import { useEffect, useRef, type RefObject } from "react";
import { resolveTargetTime } from "@core/script";
import { transcriptSelection } from "../lib/anchor";
import { getHighlightState, getTouchOrigin, hasTouchHighlight, setTouchHighlight, subscribeHighlight } from "../lib/script-highlight";
import type { ScriptView } from "../lib/script-view";

/** Press this long on a word, without moving, to start a selection (before that, a drag scrolls). */
export const LONG_PRESS_MS = 380;
/** A finger that moves farther than this before the press matured is scrolling, not selecting. */
const SLOP = 10;
/** Distance from the top/bottom edge of the pane at which a drag auto-scrolls. */
const EDGE = 56;

/**
 * Touch selection for the script (BL-038 r2). iOS gives no usable native selection over the transcript words (each is a
 * tappable span that seeks), so Frameback owns it:
 *  - long-press a word: it becomes the anchor and is highlighted; drag to extend (the pane scrolls near its edges);
 *  - lift the finger: the selection stays (with the Comment action); tap another word of the same section to move the
 *    far end, or the Cancel action / tapping elsewhere to drop it;
 *  - a plain tap still seeks and a plain vertical drag still scrolls: nothing is intercepted before the press matures.
 * Mouse and keyboard never reach this (touch events only).
 *
 * Returns `tap(gi)`: the click handler of the pane calls it for a tapped word; true = consumed (extended the selection),
 * and `consumeClick()`: true for the click the browser synthesizes right after a drag selection ended.
 */
export function useTouchSelection(p: { scroller: RefObject<HTMLDivElement | null>; view: ScriptView; enabled: boolean }) {
  const { scroller, view, enabled } = p;
  const viewRef = useRef(view);
  viewRef.current = view;
  /** the selection being built: section + anchor and head word (display indexes) */
  const sel = useRef<{ sid: string; a: number; h: number; mouse?: boolean } | null>(null);
  const suppressUntil = useRef(0);

  const apply = useRef((a: number, h: number, sid: string) => {
    const v = viewRef.current;
    const g0 = Math.min(a, h), g1 = Math.max(a, h);
    const r = transcriptSelection(v.words, v.script, v.auto, sid, g0, g1);
    if (!r) return;
    sel.current = { sid, a, h };
    const span = resolveTargetTime(v.script, r.target, { selection: r.selection ?? null });
    setTouchHighlight(r.highlight, span, r);
  });
  const clear = useRef(() => { sel.current = null; setTouchHighlight(null, null); });

  useEffect(() => {
    const sc = scroller.current;
    if (!sc || !enabled) return;
    let timer = 0, raf = 0;
    let mode: "idle" | "armed" | "drag" = "idle";
    let x0 = 0, y0 = 0, x = 0, y = 0;
    let armed: { gi: number; sid: string } | null = null;
    /** the finger moved since the press matured: only then does the pane auto-scroll at its edges */
    let dragged = false;

    const wordAt = (el: Element | null): HTMLElement | null => el?.closest<HTMLElement>("[data-w]") ?? null;
    const sidOf = (w: HTMLElement) => w.closest<HTMLElement>('[data-target-kind="transcript"]')?.dataset.targetId ?? null;
    /** the word under the finger; between words, the nearest one of the same section's paragraph */
    const hit = (px: number, py: number, sid: string): number | null => {
      const el = document.elementFromPoint(px, py);
      const w = wordAt(el);
      if (w) return sidOf(w) === sid ? Number(w.dataset.w) : null;
      const para = el?.closest<HTMLElement>('[data-target-kind="transcript"]');
      if (!para || para.dataset.targetId !== sid) return null;
      let best = -1, bestD = Infinity;
      para.querySelectorAll<HTMLElement>("[data-w]").forEach((c) => {
        const r = c.getBoundingClientRect();
        const dx = px < r.left ? r.left - px : px > r.right ? px - r.right : 0;
        const dy = py < r.top ? r.top - py : py > r.bottom ? py - r.bottom : 0;
        const d = dy * 4 + dx;
        if (d < bestD) { bestD = d; best = Number(c.dataset.w); }
      });
      return best >= 0 ? best : null;
    };
    const update = () => {
      if (mode !== "drag" || !sel.current) return;
      const gi = hit(x, y, sel.current.sid);
      if (gi != null && gi !== sel.current.h) apply.current(sel.current.a, gi, sel.current.sid);
    };
    const edgeScroll = () => {
      raf = 0;
      if (mode !== "drag") return;
      if (!dragged) { raf = requestAnimationFrame(edgeScroll); return; }
      const box = sc.getBoundingClientRect();
      const dy = y < box.top + EDGE ? -Math.ceil((box.top + EDGE - y) / 6) : y > box.bottom - EDGE ? Math.ceil((y - (box.bottom - EDGE)) / 6) : 0;
      if (dy) { sc.scrollTop += Math.max(-24, Math.min(24, dy)); update(); }
      raf = requestAnimationFrame(edgeScroll);
    };
    const stopTimers = () => { window.clearTimeout(timer); timer = 0; if (raf) cancelAnimationFrame(raf); raf = 0; };

    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) { stopTimers(); mode = "idle"; return; }
      const t = e.touches[0];
      x0 = x = t.clientX; y0 = y = t.clientY;
      const w = wordAt(e.target as Element);
      const sid = w ? sidOf(w) : null;
      if (!w || !sid) { mode = "idle"; return; }
      mode = "armed";
      armed = { gi: Number(w.dataset.w), sid };
      timer = window.setTimeout(() => {
        if (mode !== "armed" || !armed) return;
        mode = "drag";
        dragged = false;
        suppressUntil.current = performance.now() + 60_000; // until the touch ends
        apply.current(armed.gi, armed.gi, armed.sid);
        try { navigator.vibrate?.(8); } catch { /* not supported */ }
        window.getSelection()?.removeAllRanges();
        raf = requestAnimationFrame(edgeScroll);
      }, LONG_PRESS_MS);
    };
    const onMove = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!t) return;
      x = t.clientX; y = t.clientY;
      if (mode === "armed") {
        if (Math.hypot(x - x0, y - y0) > SLOP) { stopTimers(); mode = "idle"; }
        return;
      }
      if (mode === "drag") {
        if (e.cancelable) e.preventDefault(); // the finger now selects: the pane must not scroll under it
        if (Math.hypot(x - x0, y - y0) > SLOP) dragged = true;
        update();
      }
    };
    const onEnd = () => {
      stopTimers();
      if (mode === "drag") suppressUntil.current = performance.now() + 350; // swallow the synthetic click
      mode = "idle";
    };
    // Long-press must not open the browser's own callout / selection on a word we are selecting.
    const onMenu = (e: Event) => { if (mode !== "idle" || hasTouchHighlight()) e.preventDefault(); };

    sc.addEventListener("touchstart", onStart, { passive: true });
    sc.addEventListener("touchmove", onMove, { passive: false });
    sc.addEventListener("touchend", onEnd, { passive: true });
    sc.addEventListener("touchcancel", onEnd, { passive: true });
    sc.addEventListener("contextmenu", onMenu);
    return () => {
      stopTimers();
      sc.removeEventListener("touchstart", onStart);
      sc.removeEventListener("touchmove", onMove);
      sc.removeEventListener("touchend", onEnd);
      sc.removeEventListener("touchcancel", onEnd);
      sc.removeEventListener("contextmenu", onMenu);
    };
  }, [scroller, enabled]);

  // the Comment / Cancel action (or anything else) dropped the highlight: forget the selection too
  // BL-082: the selection handles may move the edges (or take over a mouse selection): follow them
  useEffect(() => subscribeHighlight(() => {
    if (sel.current && !hasTouchHighlight()) { sel.current = null; return; }
    const st = getHighlightState();
    if (st.phase !== "touch" || st.highlight?.kind !== "transcript") return;
    const hh = st.highlight, s = sel.current;
    if (!s) { if (getTouchOrigin() === "handles") sel.current = { sid: hh.id, a: hh.g0, h: hh.g1, mouse: true }; }
    else if (Math.min(s.a, s.h) !== hh.g0 || Math.max(s.a, s.h) !== hh.g1) sel.current = { ...s, sid: hh.id, a: hh.g0, h: hh.g1 };
  }), []);
  // leaving the pane (tab change, unmount) drops a half-built selection
  useEffect(() => () => { if (sel.current) clear.current(); }, []);
  // a new script (version switch) invalidates the word indexes
  useEffect(() => { if (sel.current) clear.current(); }, [view]);

  return {
    /** a word was tapped: with a touch selection of the same section the tap moves its far end instead of seeking */
    tap(gi: number, sid: string | null): boolean {
      const s = sel.current;
      if (!s) return false;
      if (s.mouse) { clear.current(); return false; } // a mouse selection (moved by its handles): a click is a plain seek
      if (sid !== s.sid) { clear.current(); return false; }
      apply.current(s.a, gi, s.sid);
      return true;
    },
    /** a tap that is not on a word drops the touch selection */
    drop(): void { if (sel.current) clear.current(); },
    consumeClick(): boolean { return performance.now() < suppressUntil.current; },
    active: () => sel.current != null,
    clear: () => clear.current(),
  };
}
