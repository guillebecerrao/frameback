import { useCallback, useEffect, useRef, useState } from "react";
import type { ScriptVersionDoc, ScriptVersionInfo } from "@core/api";
import { api } from "../api/client";

/**
 * Script version selector (BL-042). The header chip of the script pane becomes a menu listing v1…vN (the
 * `review.previous` chain) and "Original" when the producer delivered one. Older versions are fetched on demand and
 * are strictly read-only: the pane gets `readOnly`, the banner says so, and "Back to current" is one tap.
 */
export interface ScriptVersionsState {
  /** all choices, oldest first, current last, "Original" after it; empty = no selector */
  versions: ScriptVersionInfo[];
  /** the older version being viewed (loaded), or null = the current one */
  viewing: ScriptVersionDoc | null;
  /** an older version was picked and is still loading (or failed to load) */
  pending: { id: string; label: string; error: string | null } | null;
  pick: (id: string) => void;
  backToCurrent: () => void;
}

export function useScriptVersions(rid: string | undefined, currentKey: string): ScriptVersionsState {
  const [versions, setVersions] = useState<ScriptVersionInfo[]>([]);
  const [viewId, setViewId] = useState<string | null>(null);
  const [doc, setDoc] = useState<ScriptVersionDoc | null>(null);
  const [error, setError] = useState<string | null>(null);

  // the list follows the review (and its script version: a new freeze may add an original)
  useEffect(() => {
    setViewId(null);
    setDoc(null);
    if (!rid) { setVersions([]); return; }
    let live = true;
    api.scriptVersions(rid).then((l) => { if (live) setVersions(l.versions); }, () => { if (live) setVersions([]); });
    return () => { live = false; };
  }, [rid, currentKey]);

  useEffect(() => {
    setDoc(null);
    setError(null);
    if (!rid || !viewId) return;
    let live = true;
    api.scriptVersion(rid, viewId).then(
      (d) => { if (live) setDoc(d); },
      (e) => { if (live) setError(e instanceof Error ? e.message : "Could not load this version"); },
    );
    return () => { live = false; };
  }, [rid, viewId]);

  const pick = useCallback((id: string) => {
    const info = versions.find((v) => v.id === id);
    setViewId(!info || info.isCurrent ? null : id);
  }, [versions]);
  const backToCurrent = useCallback(() => setViewId(null), []);
  const info = viewId ? versions.find((v) => v.id === viewId) : undefined;
  return {
    versions,
    viewing: viewId && doc?.info.id === viewId ? doc : null,
    pending: viewId && doc?.info.id !== viewId ? { id: viewId, label: info?.label ?? viewId, error } : null,
    pick,
    backToCurrent,
  };
}

const optionText = (v: ScriptVersionInfo) =>
  v.kind === "original" ? "Original" : `${v.label}${v.isCurrent ? " · current" : ""}`;
const optionHint = (v: ScriptVersionInfo) =>
  v.kind === "original" ? "written before recording" : v.reviewId ?? "";

/** The chip: `v2` when there is nothing to choose, otherwise a button that opens the list. */
export function VersionSelector({ state, currentLabel, currentVersion }: { state: ScriptVersionsState; currentLabel: string; currentVersion: number }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const { versions, viewing, pending } = state;
  const shown = viewing?.info ?? versions.find((v) => v.id === pending?.id) ?? null;

  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); (root.current?.querySelector("button") as HTMLElement | null)?.focus(); } };
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", down); document.removeEventListener("keydown", key); };
  }, [open]);

  if (!versions.length) {
    return <span className="sp-version" data-script-version={currentVersion} title="Script version of this video">{currentLabel}</span>;
  }
  const label = shown ? shown.label : currentLabel;
  const selectedId = shown?.id ?? versions.find((v) => v.isCurrent)?.id;
  return (
    <span className="sp-vsel" ref={root}>
      <button
        type="button"
        className={`sp-version sp-version-btn${shown ? " old" : ""}`}
        data-script-version={shown ? shown.version ?? "original" : currentVersion}
        aria-haspopup="listbox"
        aria-expanded={open}
        title="Script version"
        onClick={() => setOpen((o) => !o)}
      >
        {label}<span className="sp-caret" aria-hidden>▾</span>
      </button>
      {open && (
        <ul className="sp-vmenu" role="listbox" aria-label="Script versions">
          {versions.map((v) => (
            <li key={v.id} role="option" aria-selected={v.id === selectedId}>
              <button
                type="button"
                className={`sp-vopt${v.id === selectedId ? " on" : ""}`}
                data-version-id={v.id}
                onClick={() => { setOpen(false); state.pick(v.id); }}
              >
                <span className="sp-vopt-name">{optionText(v)}</span>
                <span className="sp-vopt-hint">{optionHint(v)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </span>
  );
}

/** "Viewing v3 — not the current version" + one-tap way back. Shown under the header. */
export function VersionBanner({ state }: { state: ScriptVersionsState }) {
  const shown = state.viewing?.info ?? null;
  const pending = state.pending;
  if (!shown && !pending) return null;
  const name = shown ? (shown.kind === "original" ? "the original script" : shown.label) : pending!.label;
  return (
    <div className="sp-banner sp-viewing" role="status" data-viewing-old>
      <span>
        <strong>Viewing {name} — not the current version.</strong>{" "}
        {pending ? (pending.error ?? "Loading…") : "Read-only: you cannot comment here, and the video shows the current version."}
      </span>
      <button type="button" className="btn small primary sp-viewing-back" onClick={state.backToCurrent}>Back to current</button>
    </div>
  );
}
