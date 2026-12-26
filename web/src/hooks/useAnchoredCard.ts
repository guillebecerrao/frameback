import { useLayoutEffect, type RefObject } from "react";
import { extremes, placeCard, type Box } from "../lib/anchorCard";

/**
 * Keeps a fixed-position card next to the Frameback highlight (`.fb-sel`) of the script: below it, scrolling the script
 * up first when that is the only way to make room (see `placeCard`). Re-places on scroll, resize and card resize, and
 * with a light poll as a safety net (virtualized rows re-render under it). Does nothing when `enabled` is false.
 */
export function useAnchoredCard(enabled: boolean, ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return;
    let last = "";
    const apply = () => {
      const marks = [...document.querySelectorAll<HTMLElement>(".fb-sel")];
      const rects: Box[] = [];
      for (const m of marks) for (const r of Array.from(m.getClientRects())) if (r.width > 0 || r.height > 0) rects.push(r);
      const ex = extremes(rects);
      const box = el.getBoundingClientRect();
      const p = placeCard(ex?.first ?? null, ex?.last ?? null, { w: box.width || 400, h: el.scrollHeight || box.height || 300 }, window.innerWidth, window.innerHeight);
      if (p.scrollBy > 0) {
        const sc = marks[0]?.closest<HTMLElement>(".sp-scroller");
        const before = sc?.scrollTop ?? 0;
        sc?.scrollBy({ top: p.scrollBy, behavior: "auto" });
        if (sc && sc.scrollTop !== before) { requestAnimationFrame(apply); return; } // re-place from the new geometry
      }
      const key = `${p.left}/${p.top}/${p.maxHeight}/${p.side}`;
      if (key === last) return;
      last = key;
      el.style.left = `${p.left}px`;
      el.style.top = `${p.top}px`;
      el.style.maxHeight = `${p.maxHeight}px`;
      el.dataset.side = p.side;
    };
    apply();
    window.addEventListener("resize", apply);
    window.addEventListener("scroll", apply, true);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(apply) : null;
    ro?.observe(el);
    const poll = window.setInterval(apply, 250);
    return () => {
      window.removeEventListener("resize", apply);
      window.removeEventListener("scroll", apply, true);
      ro?.disconnect();
      window.clearInterval(poll);
    };
  }, [enabled, ref]);
}
