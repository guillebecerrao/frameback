/** Polls GET /api/reviews/:rid/presence (BL-077): heartbeats are files, not events, so this cannot ride the SSE stream. */
import { useEffect, useState } from "react";
import type { ReviewPresence } from "@core/api";
import { api } from "../api/client";

const POLL_MS = 5_000;
const NUDGE_MS = 400;

/** `nudge` changes whenever the human does something (a comment, a submit): re-check shortly after. */
export function usePresence(rid: string, nudge: unknown): ReviewPresence | null {
  const [presence, setPresence] = useState<ReviewPresence | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      try {
        const p = await api.presence(rid);
        if (!cancelled) setPresence(p);
      } catch { /* older server or offline: keep the last value */ }
    };
    void load();
    const timer = setInterval(load, POLL_MS);
    window.addEventListener("focus", load);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener("focus", load);
    };
  }, [rid]);

  useEffect(() => {
    let cancelled = false;
    const t = setTimeout(() => {
      api.presence(rid).then((p) => { if (!cancelled) setPresence(p); }, () => {});
    }, NUDGE_MS);
    return () => { cancelled = true; clearTimeout(t); };
  }, [rid, nudge]);

  return presence;
}
