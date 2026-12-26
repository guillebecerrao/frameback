import { useCallback, useEffect, useRef, useState } from "react";
import type { ReloadSidecarsResult, SidecarsStatus } from "@core/api";
import { api } from "../api/client";
import { laterHides, rememberLater, sidecarNoticeText, sidecarsFingerprint, reloadSummary } from "../lib/sidecars";

const storage = (): Storage | null => { try { return window.localStorage; } catch { return null; } };

/** How often the pane asks whether the producer wrote new sidecars (also on focus / when the tab becomes visible). */
const POLL_MS = 15_000;

/**
 * BL-119: "New transcript available: Load it". The producer (e.g. an editing agent) may write `<video>.timeline.json`
 * or `<video>.script.json` after the review was created, or rewrite them; the review keeps what it froze until the
 * owner loads the new ones. Shown only to the owner and the local client (capability `review.sidecars`); a reviewer
 * link never sees it. Loading re-freezes the sidecars for this review; comments on the script/transcript keep their
 * anchors or are reported as detached (PROTOCOL §8.10). The pane itself refreshes through the review's event stream.
 */
export function SidecarNotice({ rid }: { rid: string }) {
  const [allowed, setAllowed] = useState(false);
  const [status, setStatus] = useState<SidecarsStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ReloadSidecarsResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const live = useRef(true);

  useEffect(() => {
    live.current = true;
    api.me().then((me) => live.current && setAllowed(me.capabilities.includes("review.sidecars")), () => live.current && setAllowed(false));
    return () => { live.current = false; };
  }, []);

  const check = useCallback(async () => {
    try {
      const st = await api.sidecars(rid);
      if (live.current) setStatus(st);
    } catch { /* the next tick tries again */ }
  }, [rid]);

  useEffect(() => {
    if (!allowed) return;
    void check();
    const id = setInterval(() => { if (document.visibilityState !== "hidden") void check(); }, POLL_MS);
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => { clearInterval(id); window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onFocus); };
  }, [allowed, check]);

  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.reloadSidecars(rid);
      if (!live.current) return;
      setResult(r);
      await check();
    } catch (e) {
      if (live.current) setError((e as Error).message || "Could not load it");
    } finally {
      if (live.current) setBusy(false);
    }
  };

  if (!allowed) return null;
  if (result) {
    const s = reloadSummary(result);
    return (
      <div className={`sp-banner ${s.tone}`} role="status" data-sidecar-result>
        <span>{s.text}</span>
        {result.comments.detached.length > 0 && <span className="sp-detached"> Detached: {result.comments.detached.join(", ")}.</span>}
        <button type="button" className="btn small sp-banner-btn" onClick={() => setResult(null)}>OK</button>
      </div>
    );
  }
  // BL-161: "Later" holds on this device until a sidecar is written again, not only while the page is open
  if (!status?.available || dismissed === sidecarsFingerprint(status) || laterHides(storage(), rid, status)) return null;
  const later = () => { rememberLater(storage(), rid, status); setDismissed(sidecarsFingerprint(status)); };
  return (
    <div className="sp-banner new" role="status" data-sidecar-notice>
      <span><strong>{sidecarNoticeText(status)}</strong> Comments on the script keep their place, or are marked detached.</span>
      <span className="sp-banner-actions">
        <button type="button" className="btn small primary" disabled={busy} onClick={() => void load()} data-load-sidecars>{busy ? "Loading…" : "Load it"}</button>
        <button type="button" className="btn small" disabled={busy} onClick={later}>Later</button>
      </span>
      {error && <span className="sp-banner-error" role="alert">{error}</span>}
    </div>
  );
}
