import { useLayoutEffect, type RefObject } from "react";
import { composeBox } from "../lib/composeBox";

/** Height under which the surface tightens (transcript one line, shorter field). */
const SHORT = 480;

/**
 * Pins the phone compose surface (BL-030 r2) to what the user can actually see: `top`/`height` follow
 * `window.visualViewport` (see `composeBox`), on visualViewport resize AND scroll, window resize/scroll, focus
 * changes, and a light poll as a safety net for WebKit builds that skip an event while the keyboard animates.
 * While it is open the page behind does not scroll; any scroll iOS did to reveal the field is undone at the end.
 */
export function useComposeSurface(enabled: boolean, ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return;
    const vv = window.visualViewport;
    const root = document.documentElement;
    const startY = window.scrollY;
    let last = "";
    root.classList.add("fb-composing");

    const apply = () => {
      const b = composeBox({ innerHeight: window.innerHeight, vvHeight: vv ? vv.height : null, vvOffsetTop: vv ? vv.offsetTop : null, scrollY: window.scrollY });
      const key = `${b.top}/${b.height}/${b.keyboard}`;
      if (key !== last) {
        last = key;
        el.style.top = `${b.top}px`;
        el.style.height = `${b.height}px`;
        el.classList.toggle("kb", b.keyboard);
        el.classList.toggle("short", b.height < SHORT);
        el.dataset.vv = `${Math.round(window.innerHeight)}|${vv ? Math.round(vv.height) : "-"}|${vv ? Math.round(vv.offsetTop) : "-"}|${Math.round(window.scrollY)}`;
      }
      // Keyboard down but iOS left the document scrolled: put it back so nothing sits under the browser bar.
      if (b.pageScrolled && !b.keyboard && document.activeElement?.tagName !== "TEXTAREA") window.scrollTo(0, startY);
    };
    const timers: number[] = [];
    const settle = () => { apply(); for (const ms of [120, 350, 700]) timers.push(window.setTimeout(apply, ms)); };
    // The page behind must not scroll under a finger; the card itself still scrolls.
    const blockScroll = (e: TouchEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest(".composer, [data-compose-scroll]")) e.preventDefault();
    };

    apply();
    vv?.addEventListener("resize", apply);
    vv?.addEventListener("scroll", apply);
    window.addEventListener("resize", apply);
    window.addEventListener("scroll", apply);
    document.addEventListener("focusin", settle);
    document.addEventListener("focusout", settle);
    el.addEventListener("touchmove", blockScroll, { passive: false });
    const poll = window.setInterval(apply, 250);
    return () => {
      vv?.removeEventListener("resize", apply);
      vv?.removeEventListener("scroll", apply);
      window.removeEventListener("resize", apply);
      window.removeEventListener("scroll", apply);
      document.removeEventListener("focusin", settle);
      document.removeEventListener("focusout", settle);
      el.removeEventListener("touchmove", blockScroll);
      window.clearInterval(poll);
      timers.forEach((t) => window.clearTimeout(t));
      root.classList.remove("fb-composing");
      if (window.scrollY !== startY) window.scrollTo(0, startY);
    };
  }, [enabled, ref]);
}
