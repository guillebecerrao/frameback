/**
 * "Upload to raw" (EP-006 N8, BL-050): pick files (phone camera roll or desktop), a queue with progress, speed, pause /
 * resume and retry, automatic resume after a network drop, and re-choosing the file after the tab was closed.
 * The engine lives in lib/uploads.ts (one queue per project for the life of the page); this is only its view.
 * Owner / local only: FilesView never mounts it for reviewers, and it renders nothing for them either.
 */
import { holdReload } from "../lib/freshness";
import { useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { Principal } from "@core/api";
import { formatBytes, formatRate, queueFor, type UploadItem } from "../lib/uploads";

const ACCEPT = "video/*,image/*,audio/*,.mp4,.mov,.m4v,.webm,.mkv,.heic,.heif,.m4a,.mp3,.wav,.aac,.caf,.ogg,.opus,.pdf,.md,.txt,.srt,.vtt";

export interface UploadQueueProps {
  projectPath: string;
  principal?: Principal;
  /** called when a file finished: the Files list reloads so it shows up without a page refresh */
  onUploaded?: (finalName: string | null) => void;
  /** BL-068: extra buttons in the bar ("Add context"); `lead` puts them before "Upload to raw" */
  actions?: ReactNode;
  lead?: boolean;
}

function eta(it: UploadItem): string {
  if (!it.speed || it.state !== "uploading") return "";
  const s = Math.round((it.size - it.offset) / it.speed);
  if (s < 60) return `${s} s left`;
  if (s < 3600) return `${Math.round(s / 60)} min left`;
  return `${(s / 3600).toFixed(1)} h left`;
}

function statusText(it: UploadItem): string {
  switch (it.state) {
    case "queued": return "Waiting for a free slot";
    // BL-111 r3: only what the server confirmed counts (offset and speed); "sending" bytes are not uploaded yet
    case "uploading": return [`${formatBytes(it.offset)} of ${formatBytes(it.size)}`, it.speed ? formatRate(it.speed) : "", eta(it)].filter(Boolean).join(" · ");
    case "paused": return `Paused at ${formatBytes(it.offset)} of ${formatBytes(it.size)}`;
    case "done": {
      const where = it.dest === "context" ? "contexto/" : "raw/";
      return it.finalName && it.finalName !== it.name ? `Saved in ${where} as ${it.finalName}` : `Saved in ${where}`;
    }
    default: return it.message ?? "";
  }
}

export function UploadQueue({ projectPath, principal, onUploaded, actions, lead }: UploadQueueProps) {
  const q = queueFor(projectPath);
  const items = useSyncExternalStore(q.subscribe, q.getItems, q.getItems);
  const input = useRef<HTMLInputElement>(null);
  const cb = useRef(onUploaded);
  cb.current = onUploaded;
  const active = items.some((i) => i.state === "uploading" || i.state === "waiting" || i.state === "queued");

  useEffect(() => q.onDone((i) => cb.current?.(i.finalName)), [q]);
  // BL-161: a page from an older build never reloads by itself while files are on their way (or paused half way)
  const holding = items.some((i) => i.state === "uploading" || i.state === "waiting" || i.state === "queued" || i.state === "paused");
  useEffect(() => (holding ? holdReload("upload") : undefined), [holding]);

  // warn before closing the tab while bytes are still moving; wake the retries when the network or the tab is back
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (!q.active) return;
      e.preventDefault();
      e.returnValue = "";
    };
    const nudge = () => q.nudge();
    const visible = () => document.visibilityState === "visible" && q.nudge();
    window.addEventListener("beforeunload", warn);
    window.addEventListener("online", nudge);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener("online", nudge);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [q]);

  // keep the screen awake while uploading where the browser lets us (the lock is released by the browser when hidden)
  useEffect(() => {
    if (!active) return;
    let lock: { release(): Promise<void> } | null = null;
    let cancelled = false;
    const nav = navigator as Navigator & { wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void> }> } };
    const take = () => {
      if (cancelled || lock || document.visibilityState !== "visible") return;
      nav.wakeLock?.request("screen").then((l) => (cancelled ? void l.release() : (lock = l)), () => {});
    };
    const again = () => {
      lock = null;
      take();
    };
    take();
    document.addEventListener("visibilitychange", again);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", again);
      void lock?.release().catch(() => {});
    };
  }, [active]);

  if (principal === "reviewer") return null;

  const pick = () => input.current?.click();
  const onFiles = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ""; // the same file can be chosen again
    if (files.length) q.add(files);
  };
  const hasDone = items.some((i) => i.state === "done");

  return (
    <section className="upq" aria-label="Upload to raw">
      <div className="upq-bar">
        {lead && actions}
        <button type="button" className={lead ? "files-btn upq-pick" : "files-btn files-btn--primary upq-pick"} onClick={pick}>
          Upload to raw
        </button>
        {!lead && actions}
        {hasDone && (
          <button type="button" className="upq-link" onClick={() => q.clearDone()}>
            Clear finished
          </button>
        )}
        <input ref={input} type="file" multiple accept={ACCEPT} className="upq-input" onChange={onFiles} data-testid="upload-input" tabIndex={-1} aria-hidden />
      </div>
      {active && (
        <p className="upq-warn" role="status">
          Keep this tab open while files upload. If the connection drops it continues by itself.
        </p>
      )}
      {items.length > 0 && (
        <ul className="upq-list">
          {items.map((it) => (
            <li key={it.id} className={`upq-item upq-item--${it.state}`}>
              <div className="upq-head">
                <span className="upq-name" title={it.name}>{it.name}</span>
                <span className="upq-size">{formatBytes(it.size)}</span>
              </div>
              <div
                className="upq-track"
                role="progressbar"
                aria-label={`Upload of ${it.name}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={it.size ? Math.round((it.offset / it.size) * 100) : it.state === "done" ? 100 : 0}
              >
                {/* BL-111 r3: the faint segment is what the browser handed to the network, not yet confirmed by the Mac */}
                {it.state === "uploading" && it.size > 0 && (it.sentTo ?? 0) > it.offset && (
                  <span className="upq-sending" data-testid="upload-sending" style={{ left: `${(it.offset / it.size) * 100}%`, width: `${Math.min(100, (((it.sentTo ?? 0) - it.offset) / it.size) * 100)}%` }} />
                )}
                <span className="upq-fill" style={{ width: `${it.state === "done" ? 100 : it.size ? Math.min(100, (it.offset / it.size) * 100) : 0}%` }} />
              </div>
              <p className={it.state === "error" ? "upq-status upq-status--error" : "upq-status"} role={it.state === "error" ? "alert" : undefined}>
                {it.state === "done" && <span aria-hidden>✓ </span>}
                {statusText(it)}
              </p>
              {it.state === "uploading" && it.slow && it.speed > 0 && (
                <p className="upq-slow" data-testid="upload-slow">Slow connection to the Mac (≈{formatRate(it.speed)}). The upload continues.</p>
              )}
              <div className="upq-actions">
                {(it.state === "uploading" || it.state === "waiting" || it.state === "queued") && (
                  <button type="button" onClick={() => q.pause(it.id)}>Pause</button>
                )}
                {it.state === "paused" && it.file && <button type="button" onClick={() => q.resume(it.id)}>Resume</button>}
                {it.state === "error" && it.file && <button type="button" onClick={() => q.resume(it.id)}>Retry</button>}
                {it.state === "needs-file" && <button type="button" onClick={pick}>Choose file</button>}
                {it.state !== "done" && <button type="button" onClick={() => void q.remove(it.id)}>Cancel</button>}
                {it.state === "done" && <button type="button" onClick={() => void q.remove(it.id)}>Dismiss</button>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
