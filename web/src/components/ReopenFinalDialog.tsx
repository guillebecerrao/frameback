/**
 * BL-127: "Reopen for changes" on the approved final of a piece's video, and its undo, "Keep as final". A short
 * confirmation that says what happens; neither touches `final/` (PROTOCOL §9.9.1). Names are rendered as text.
 */
import { useState } from "react";
import { api, ApiError } from "../api/client";
import { versionLabel } from "../lib/finalState";
import { hasScheduled } from "../lib/publishTo";
import type { ScheduledOfPiece } from "@core/publish";
import { Modal } from "./Modal";
import { ScheduledAfterReopen } from "./PublishStatus";

export type ReopenAction = "reopen" | "keep";

export function ReopenFinalDialog({ action, projectPath, file, version, openComments, onClose, onChanged }: {
  action: ReopenAction;
  projectPath: string;
  /** the version on screen, relative to the project */
  file: string;
  version: number | null;
  openComments: number;
  onClose: () => void;
  /** also after a refusal: what is on screen was out of date (another device) */
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** BL-134: reopened, with something scheduled on social networks */
  const [scheduled, setScheduled] = useState<ScheduledOfPiece | null>(null);
  const v = versionLabel(version);
  const title = action === "reopen" ? "Reopen for changes" : "Keep as final";
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await (action === "reopen" ? api.reopenFinal : api.keepFinal)({ path: projectPath, file });
      onChanged();
      if (action === "reopen" && hasScheduled(res.scheduled)) return setScheduled(res.scheduled);
      onClose();
    } catch (e) {
      setError(e instanceof ApiError && e.status === 403 ? "Only the project owner can do this." : (e as Error).message);
      if (e instanceof ApiError && e.status === 409) onChanged();
      setBusy(false);
    }
  };
  if (scheduled) {
    return (
      <Modal title="What was scheduled" onClose={onClose}>
        <div className="modal-body final-dialog"><ScheduledAfterReopen projectPath={projectPath} scheduled={scheduled} /></div>
        <footer className="modal-foot final-dialog"><button className="btn primary" onClick={onClose} autoFocus>Done</button></footer>
      </Modal>
    );
  }
  return (
    <Modal title={title} onClose={onClose}>
      <div className="modal-body final-dialog">
        {action === "reopen" ? (
          <>
            <p>You can comment and press Process review again, and the agent prepares the next version.</p>
            <p>{v} is still the final, and its file does not change, until you approve another version. You can undo this while there is no newer version.</p>
          </>
        ) : (
          <>
            <p>{v} stays the final, as before you reopened it. The final file did not change.</p>
            {openComments > 0 && <p className="warn-box"><strong>{openComments} open comment{openComments === 1 ? "" : "s"}</strong> will be kept but not worked on. Reopen the final again to send {openComments === 1 ? "it" : "them"}.</p>}
          </>
        )}
        {error && <p className="warn-box" role="alert">{error}</p>}
      </div>
      <footer className="modal-foot final-dialog">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" onClick={() => void confirm()} disabled={busy} autoFocus>{title}</button>
      </footer>
    </Modal>
  );
}
