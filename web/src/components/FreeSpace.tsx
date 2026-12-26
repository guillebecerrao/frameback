/**
 * EP-009 (BL-146): "Free up space" on a finished piece. Shows which versions would go to the Trash, how much that frees
 * and what stays; one OK does it. Not offered without an approved final, nor while something is going on in the piece
 * (it says what). Names are rendered as text.
 */
import { useCallback, useEffect, useState } from "react";
import type { FreedInfo, CleanupPlan, CleanupResult, SpaceBlocker } from "@core/space";
import { api, ApiError } from "../api/client";
import { formatSize } from "../lib/files";
import { NOT_RECORDED, formatDay } from "../lib/space";
import { ELEMENT_LABELS } from "../lib/publishPackage";
import { Modal } from "./Modal";
import "./Space.css";

const baseName = (file: string) => file.slice(file.lastIndexOf("/") + 1);
const labelOf = (artifact: string) => (ELEMENT_LABELS as Record<string, string>)[artifact] ?? artifact;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** The neutral notice of a review whose file was freed. Never an error. */
export function FreedNotice({ freed, what = "file" }: { freed: FreedInfo; what?: string }) {
  return (
    <div className="banner info" role="status" data-freed>
      <span>
        <strong>The {what} of this version was removed to free up space.</strong> {freed.by === "archive" ? "It left this computer when the project was archived, on" : "It was moved to the Trash on"} {formatDay(freed.at)}. Its comments and history are still here.
      </span>
    </div>
  );
}

export function Blockers({ blockers }: { blockers: SpaceBlocker[] }) {
  return <ul className="sp-blockers">{blockers.map((b) => <li key={b.message}>{b.message}</li>)}</ul>;
}

export function FreeSpaceCard({ projectPath, piece, onChanged }: { projectPath: string; piece: string; onChanged: () => void }) {
  const [plan, setPlan] = useState<CleanupPlan | null>(null);
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<CleanupResult | null>(null);
  const load = useCallback(() => api.cleanupPlan(projectPath, piece).then(setPlan, () => setPlan(null)), [projectPath, piece]);
  useEffect(() => { void load(); }, [load]);

  if (done) return (
    <section className="pp-zip" aria-label="Free up space">
      <div className="pp-zip-text" role="status">
        <strong>{plural(done.removed.length, "file")} in the Trash · {formatSize(done.bytes)}</strong>
        <span className="muted">They are in the folder “{done.trashName}”. The space is free when you empty the Trash; until then you can take them back.</span>
        {!done.recorded && <span className="warn-box" role="alert">{NOT_RECORDED}</span>}
      </div>
    </section>
  );
  if (!plan || !plan.finals.length || !plan.remove.length) return null;
  const why = plan.unavailable ?? null;
  return (
    <section className="pp-zip" aria-label="Free up space">
      <div className="pp-zip-text">
        <strong>Free up space</strong>
        <span className="muted">{plural(plan.remove.length, "earlier version")} of this piece · {formatSize(plan.bytes)}. The final stays.</span>
        {why && <span className="muted">{why}</span>}
        {!why && plan.blockers.length > 0 && <div className="muted">Not now: <Blockers blockers={plan.blockers} /></div>}
      </div>
      {!why && !plan.blockers.length && <button type="button" className="files-btn pp-zip-btn" onClick={() => setOpen(true)}>See what would go…</button>}
      {open && <FreeSpaceDialog projectPath={projectPath} plan={plan} onClose={() => setOpen(false)} onStale={load} onDone={(r) => { setOpen(false); setDone(r); onChanged(); }} />}
    </section>
  );
}

function FreeSpaceDialog({ projectPath, plan, onClose, onStale, onDone }: { projectPath: string; plan: CleanupPlan; onClose: () => void; onStale: () => Promise<void>; onDone: (r: CleanupResult) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      onDone(await api.cleanup({ path: projectPath, piece: plan.piece, planHash: plan.planHash, confirm: true }));
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.status === 409) await onStale();
      setBusy(false);
    }
  };
  return (
    <Modal title="Free up space" onClose={busy ? () => undefined : onClose}>
      <div className="modal-body final-dialog sp-dialog">
        <h3>Goes to the Trash · {plural(plan.remove.length, "file")} · {formatSize(plan.bytes)}</h3>
        <p className="muted">The space comes back when you empty the Trash.</p>
        <ul className="sp-files" tabIndex={0} aria-label="Files that go to the Trash">
          {plan.remove.map((f) => <li key={f.file}><span className="muted">{labelOf(f.artifact)}</span><span className="mono sp-name">{baseName(f.file)}</span><span className="muted">{formatSize(f.size)}</span></li>)}
        </ul>
        <h3>Stays on this computer{plan.keep.length > 0 && ` · ${plural(plan.keep.length, "version")}, the finals and everything else`}</h3>
        <p>The final files, subtitles and timelines, every comment, the history and the publishing records.</p>
        {plan.keep.length > 0 && <ul className="sp-files">{plan.keep.map((k) => <li key={k.file}><span className="mono sp-name">{baseName(k.file)}</span><span className="muted">{k.why}</span></li>)}</ul>}
        {plan.noFinal.length > 0 && <p className="muted">{plan.noFinal.map(labelOf).join(", ")}: no approved final, so every version stays.</p>}
        <p className="warn-box">You will not be able to play these versions again here. The space is free when you empty the Trash; until then you can take them back from it.</p>
        <p className="muted">If another project uses one of these files, Frameback cannot know: it only looks at the links inside this project.</p>
        {error && <p className="warn-box" role="alert">{error}</p>}
      </div>
      <footer className="modal-foot final-dialog">
        <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="btn primary" onClick={confirm} disabled={busy || !plan.remove.length || plan.blockers.length > 0}>{busy ? "Moving…" : `Move ${plural(plan.remove.length, "file")} to the Trash`}</button>
      </footer>
    </Modal>
  );
}
