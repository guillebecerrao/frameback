import { useEffect, useRef, useState } from "react";
import { entryOf, isWriting, nextStep, reloadHeld } from "../lib/freshness";

/** Something a reload would lose: text being written, an upload, an open comment (BL-161). */
const unsaved = () => isWriting(document) || reloadHeld();

/** How often an open page asks whether Frameback was updated (also when it is shown again or gets the focus). */
const CHECK_MS = 5 * 60_000;
/** A page counts as "just shown" for this long after it loads, comes back from the browser's cache or to the tab. */
const JUST_SHOWN_MS = 8_000;
const TRIED_KEY = "frameback:reloaded-for";

const tried = (): string | null => { try { return sessionStorage.getItem(TRIED_KEY); } catch { return null; } };
const markTried = (build: string) => { try { sessionStorage.setItem(TRIED_KEY, build); } catch { /* reloads once per page anyway */ } };

/**
 * BL-161: after a Frameback update, a page from the older build (a restored tab, the browser's back cache, a tab left
 * open) notices it and reloads by itself when that is safe: just shown again or out of sight, with nothing being
 * written, uploaded or drawn. Otherwise it offers "Reload". It never reloads over a half-written comment.
 */
export function UpdateNotice() {
  const [offer, setOffer] = useState(false);
  const shownAt = useRef(Date.now());
  const mine = useRef<string | null>(null);

  useEffect(() => {
    const own = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute("src") ?? null;
    mine.current = own && own.startsWith("/assets/") ? own : null;
    if (!mine.current) return; // the dev server: nothing to compare
    let busy = false;
    const check = async () => {
      if (busy) return;
      busy = true;
      try {
        const res = await fetch("/", { cache: "no-store", credentials: "same-origin" });
        const served = res.ok ? entryOf(await res.text()) : null;
        const step = nextStep({
          mine: mine.current, served, writing: unsaved(), hidden: document.visibilityState === "hidden",
          justShown: Date.now() - shownAt.current < JUST_SHOWN_MS, triedFor: tried(),
        });
        if (step === "reload" && served) {
          markTried(served);
          window.location.reload();
        } else setOffer(step === "offer");
      } catch { /* offline or the server is restarting: the next check */ } finally {
        busy = false;
      }
    };
    const shown = () => { shownAt.current = Date.now(); void check(); };
    const onVisible = () => { if (document.visibilityState === "visible") shown(); else void check(); };
    const onPageShow = (e: PageTransitionEvent) => { if (e.persisted) shown(); };
    void check();
    const id = setInterval(() => void check(), CHECK_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("focus", shown);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("focus", shown);
    };
  }, []);

  if (!offer) return null;
  const reload = () => {
    if (unsaved() && !window.confirm("Reloading loses what you are writing or uploading. Reload anyway?")) return;
    window.location.reload();
  };
  return (
    <div className="update-notice" role="status" data-update-notice>
      <span>Frameback was updated.</span>
      <button type="button" className="btn small primary" onClick={reload} data-update-reload>Reload</button>
    </div>
  );
}
