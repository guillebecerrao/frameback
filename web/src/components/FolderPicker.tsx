/**
 * "Save as"-style folder picker under the projects root (EP-005 R3): crumbs from the root, the sub-folders of the
 * current folder (projects are shown, never entered), and "+ New folder" inline. Controlled: `value` is the folder
 * relative to the root ("" = the root).
 */
import { useEffect, useRef, useState } from "react";
import type { FoldersResponse } from "@core/api";
import { ApiError, api } from "../api/client";
import { ChevronIcon, FolderIcon } from "./icons";

export interface FolderPickerProps {
  value: string;
  onChange: (path: string) => void;
  /** reports whether a project may be created in the current folder (depth) */
  onInfo?: (info: { canCreateProject: boolean } | null) => void;
}

export function FolderPicker({ value, onChange, onInfo }: FolderPickerProps) {
  const [data, setData] = useState<FoldersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const info = useRef(onInfo);
  info.current = onInfo;

  useEffect(() => {
    let live = true;
    setError(null);
    api.folders(value).then(
      (d) => { if (live) { setData(d); info.current?.({ canCreateProject: d.canCreateProject }); } },
      (e: unknown) => { if (live) { setData(null); setError((e as Error).message); info.current?.(null); } },
    );
    return () => { live = false; };
  }, [value, tick]);

  useEffect(() => { if (adding) input.current?.focus(); }, [adding]);

  const segs = value ? value.split("/") : [];
  const crumbs = [{ label: "Projects root", path: "" }, ...segs.map((s, i) => ({ label: s, path: segs.slice(0, i + 1).join("/") }))];

  const add = async () => {
    const n = name.trim();
    if (!n) return;
    setBusy(true);
    setAddError(null);
    try {
      const r = await api.createFolder({ parent: value, name: n });
      setAdding(false);
      setName("");
      onChange(r.path);
    } catch (e) {
      const sug = e instanceof ApiError && typeof e.body?.suggestion === "string" ? e.body.suggestion : null;
      setAddError(sug ? `${(e as Error).message}. Try “${sug}”.` : (e as Error).message);
      setTick((t) => t + 1);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="folder-picker">
      <nav className="folder-crumbs" aria-label="Folder">
        {crumbs.map((c, i) => (
          <span key={c.path || "/"} className="folder-crumb">
            {i > 0 && <span aria-hidden className="folder-crumb-sep">›</span>}
            {i === crumbs.length - 1 ? <strong aria-current="location">{c.label}</strong> : <button type="button" className="link" onClick={() => onChange(c.path)}>{c.label}</button>}
          </span>
        ))}
      </nav>
      {error && <p className="warn-box" role="alert">{error}</p>}
      <ul className="folder-list" aria-label="Sub-folders">
        {data?.folders.map((f) => (
          <li key={f.path}>
            {f.project ? (
              <span className="folder-row folder-row--project" title="A project: new projects go next to it, not inside">
                <FolderIcon /> <span className="folder-name">{f.name}</span> <span className="folder-tag">project</span>
              </span>
            ) : (
              <button type="button" className="folder-row" onClick={() => onChange(f.path)}>
                <FolderIcon /> <span className="folder-name">{f.name}</span> <ChevronIcon />
              </button>
            )}
          </li>
        ))}
        {data && data.folders.length === 0 && <li className="muted folder-empty">No sub-folders here.</li>}
        {data?.truncated && <li className="muted folder-empty">More folders exist than can be shown.</li>}
      </ul>
      {data?.canCreateFolder && (adding ? (
        <div className="folder-add">
          {/* not a <form>: the picker lives inside the New project form; Enter creates the folder, not the project */}
          <input ref={input} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void add(); } }} placeholder="Folder name" aria-label="New folder name" maxLength={80} autoCapitalize="off" />
          <button type="button" className="btn primary" disabled={busy || !name.trim()} onClick={() => void add()}>{busy ? "Creating…" : "Create folder"}</button>
          <button type="button" className="btn" onClick={() => { setAdding(false); setAddError(null); }}>Cancel</button>
        </div>
      ) : (
        <button type="button" className="btn folder-add-btn" onClick={() => setAdding(true)}>+ New folder</button>
      ))}
      {addError && <p className="warn-box" role="alert">{addError}</p>}
    </div>
  );
}
