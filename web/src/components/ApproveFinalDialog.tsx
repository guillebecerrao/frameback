/**
 * "Approve as final" confirmation (EP-006 N9, SPEC §8.2). Asks the server what the approval would do (dryRun: source,
 * destination, subtitles, the final it replaces, open comments) and only then lets the owner confirm. Frameback copies
 * the file to final/<piece>/ (BL-090); nothing is moved out of the deliveries and nothing is deleted (a replaced final
 * goes to final/<piece>/.previous/). Names are rendered as text.
 *
 * What is approved is what is seen: the dialog shows the cover or the whole text exactly as the server checked it (`seen`), and
 * approving sends that token back. A video is watched on the page, so the page says what it opened (`useSeen`); without that, or
 * once the file changed, it is shown here.
 */
import { useEffect, useRef, useState } from "react";
import type { ApproveDraftResponse, ApproveFinalPreview, ApproveFinalResponse } from "@core/api";
import { parsePost } from "@core/post";
import { api, ApiError } from "../api/client";
import { fileUrl } from "../lib/files";
import { blockTitle } from "../lib/postReview";
import { Modal } from "./Modal";
import { formatRoute } from "../lib/routes";

export const TEMPLATE_REQUIRED = "Adopt the template first";
/** Longer hint: the AdoptBar (BL-053) sits at the top of every page of a project without the template. */
export const TEMPLATE_REQUIRED_HINT = `${TEMPLATE_REQUIRED} (“Adopt template…” at the top of the page) to approve finals.`;

const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);

function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === "template_required") return `${TEMPLATE_REQUIRED}: this project has no proyecto.json yet. Use “Adopt template…” at the top of the page.`;
    if (e.code === "not_versioned") return "Only a versioned file (…_v07) in the deliveries can be approved as final.";
    if (e.code === "no_space") return "There is not enough free space on the computer. Nothing was changed.";
    if (e.status === 403) return "Approving as final is only available to the project owner.";
    return e.message;
  }
  return (e as Error)?.message ?? "Something went wrong.";
}

/** The token of a video when the page that plays it opened it; null: not known. */
export function useSeen(projectPath: string | undefined, file: string | null, enabled: boolean): string | null {
  const [seen, setSeen] = useState<{ key: string; token: string } | null>(null);
  const key = enabled && projectPath && file ? `${projectPath} ${file}` : null;
  useEffect(() => {
    if (!key) return;
    let live = true;
    api.approveFinalPreview({ path: projectPath!, file: file! }).then((p) => live && setSeen({ key, token: p.seen }), () => undefined);
    return () => { live = false; };
  }, [key, projectPath, file]);
  return seen && seen.key === key ? seen.token : null;
}

/** The file of that token, and nothing else. `onShown` once it is on screen; `onGone` when it cannot be shown. */
function Content({ projectPath, preview, onShown, onGone }: { projectPath: string; preview: ApproveFinalPreview; onShown: () => void; onGone: () => void }) {
  const src = fileUrl(projectPath, preview.from, { seen: preview.seen });
  const isText = preview.artifact === "post";
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (!isText) return;
    let live = true;
    fetch(src).then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status))))).then((t) => { if (live) { setText(t); onShown(); } }, () => live && onGone());
    return () => { live = false; };
  }, [src]);
  if (preview.artifact === "video") return <video className="final-cover" src={src} controls playsInline preload="metadata" aria-label="The video you are about to approve" data-approve-preview />;
  if (!isText) return <img className="final-cover" src={src} alt="The cover you are about to approve" onLoad={onShown} onError={onGone} data-approve-preview />;
  if (text === null) return <p className="muted">Loading the text…</p>;
  const post = parsePost(text);
  return (
    <div className="final-text" tabIndex={0} role="region" aria-label="The text you are about to approve" data-approve-preview>
      {post.ok ? post.blocks.map((b) => <section key={b.id}><h4>{blockTitle(b)}</h4><p>{b.text}</p></section>) : <p>{text}</p>}
    </div>
  );
}

const CHANGED = "The file changed while you were looking, so nothing was approved. This is how it is now: look at it before approving.";

export function ApproveFinalDialog({ projectPath, file, seen = null, onClose, onApproved }: {
  projectPath: string;
  /** versioned file, relative to the project */
  file: string;
  /** a video: what the page opened (`useSeen`) */
  seen?: string | null;
  onClose: () => void;
  onApproved?: (res: ApproveFinalResponse | ApproveDraftResponse) => void;
}) {
  const [preview, setPreview] = useState<ApproveFinalPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<ApproveFinalResponse | ApproveDraftResponse | null>(null);
  /** the token of what is on screen here */
  const [shown, setShown] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const opened = useRef(seen);

  useEffect(() => {
    let live = true;
    api.approveFinalPreview({ path: projectPath, file }).then(
      (p) => {
        if (!live) return;
        setPreview(p);
        if (opened.current && p.seen !== opened.current) setChanged(true);
      },
      (e) => live && setError(errorText(e)),
    );
    return () => { live = false; };
  }, [projectPath, file]);

  /** It could not be shown: either it changed again, and then the new one is shown, or it cannot be seen here. */
  const gone = async () => {
    const now = await api.approveFinalPreview({ path: projectPath, file }).catch(() => null);
    if (now && now.seen !== preview?.seen) { setPreview(now); setChanged(true); } else setError("This file cannot be shown here, so it cannot be approved from this screen.");
  };

  const isVideo = preview?.artifact === "video";
  /** BL-169 C4: a live version has no file to show: it is watched on its page */
  const isLive = !!preview && preview.from.endsWith(".round");
  // BL-164: a full-quality render is approved only after its review was opened on this very file
  const [notOpened, setNotOpened] = useState(false);
  const mustOpen = notOpened || (!!preview?.renderReady && !preview.renderReady.opened && preview.seen !== opened.current);
  const openHref = preview?.renderReady ? `${formatRoute(projectPath, "review", [preview.renderReady.piece])}${preview.renderReady.version != null ? `?v=${preview.renderReady.version}` : ""}` : null;
  const ready = isVideo || (!!preview && shown === preview.seen);
  const otherChosen = !!preview?.choice && preview.choice !== preview.variant;
  const open = preview?.openComments ?? 0;
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.approveFinal({ path: projectPath, file, acknowledgeOpen: open > 0, seen: preview!.seen, choice: preview!.choice });
      setDone(res);
      onApproved?.(res);
    } catch (e) {
      // comments, another content or another choice since the preview: show how it is now and ask again
      const code = e instanceof ApiError ? e.code : undefined;
      if (code === "open_comments" || code === "file_changed" || code === "choice_changed") {
        try { setPreview(await api.approveFinalPreview({ path: projectPath, file })); } catch { /* keep the old one */ }
      }
      if (code === "not_opened") { setNotOpened(true); return; }
      if (code === "file_changed") setChanged(true);
      else setError(code === "choice_changed" ? "The chosen cover changed while you were looking, so nothing was approved." : errorText(e));
    } finally {
      setBusy(false);
    }
  };

  /** the folder of a project-relative path (`final/reel/x.mp4` → `final/reel`) */
  const dirOf = (rel: string) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : rel);

  return (
    <Modal title={preview?.draft || file.endsWith(".round") ? "Approve · request full quality" : "Approve as final"} onClose={onClose}>
      <div className="modal-body final-dialog">
        {done && "requested" in done ? (
          <p className="ok-box" role="status" data-final-requested>
            Approved ✓ The agent now renders this edit in full quality. Frameback copies that render to the final folder once it checks it is the same edit.
          </p>
        ) : done ? (
          <p className="ok-box" role="status">
            {preview?.alreadyFinal ? <>Approved ✓ <strong>{done.final.file}</strong> stays the final.</> : <>Approved ✓ Copied to <strong>{done.final.file}</strong>{done.final.srt ? " with its subtitles" : ""}.</>}
            {done.replaced ? ` The previous final was kept in ${dirOf(done.replaced)}/.` : ""}
          </p>
        ) : (
          <>
            {changed && <p className="warn-box" role="alert" data-file-changed>{CHANGED}</p>}
            {preview && !isLive && (!isVideo || changed || !opened.current) && <Content key={preview.seen} projectPath={projectPath} preview={preview} onShown={() => setShown(preview.seen)} onGone={() => void gone()} />}
            {otherChosen && <p className="warn-box" data-other-chosen>You chose cover <strong>{preview!.choice!.toUpperCase()}</strong>, and this is <strong>{preview!.variant?.toUpperCase()}</strong>.</p>}
            {changed && preview?.seen.startsWith("stat:") && <p className="muted small">Large video: compared by its size, date and file, without reading it whole.</p>}
            {preview?.changedSinceFinal && <p className="warn-box" data-changed-since-final>The file of this version changed after it was approved. The final still is the earlier one. Approve to make this one the final.</p>}
            <p>{isLive
              ? "This is a live version. Approving it asks the agent for the full-quality render of the same edit; only that render can go to the final folder, after Frameback checks it and you watch it."
              : preview?.draft
              ? "This version is a low-resolution draft. Approving it asks the agent for the full-quality render of the same edit; only that render goes to the final folder, after Frameback checks it."
              : preview?.alreadyFinal
              ? "This version already is the final. Approving it again closes the reopening; the final file does not change."
              : "Frameback copies this version to the project’s final folder. The original stays where it is; nothing is deleted."}</p>
            {!preview && !error && <p className="muted">Checking…</p>}
            {preview && !preview.draft && (
              <dl className="final-names">
                <div><dt>Source</dt><dd>{baseName(preview.from)}</dd></div>
                <span className="final-arrow" aria-hidden>↓</span>
                <div><dt>Destination</dt><dd>{preview.to}</dd></div>
                {preview.srt && <div><dt>Subtitles</dt><dd>{preview.srt}</dd></div>}
              </dl>
            )}
            {preview?.replaces && (
              <p className="muted small">The current final <span className="mono">{baseName(preview.replaces)}</span> moves to {dirOf(preview.to)}/.previous/ (kept, not deleted).</p>
            )}
            {preview?.smallerThan && (
              <p className="warn-box" data-smaller-than>This version is {preview.smallerThan.thisWidth}×{preview.smallerThan.thisHeight}, smaller than <span className="mono">{baseName(preview.smallerThan.file)}</span> ({preview.smallerThan.width}×{preview.smallerThan.height}). Is it a low-resolution draft?</p>
            )}
            {preview?.qualityWarning && <p className="warn-box" data-quality-warning>{preview.qualityWarning}</p>}
            {mustOpen && (
              <p className="warn-box" role="alert" data-must-open>
                This is the full-quality render of an approved version. Open its review and watch it before approving it as final.
                {openHref && <> <a className="btn small" href={openHref} data-open-render>Open its review</a></>}
              </p>
            )}
            {open > 0 && (
              <p className="warn-box"><strong>{open} open comment{open === 1 ? "" : "s"}</strong> on this version. You can approve it anyway; the comments stay as they are.</p>
            )}
          </>
        )}
        {error && <p className="warn-box" role="alert">{error}</p>}
      </div>
      <footer className="modal-foot final-dialog">
        {done ? (
          <button className="btn primary" onClick={onClose} autoFocus>Done</button>
        ) : (
          <>
            <button className="btn" onClick={onClose}>Cancel</button>
            <button className="btn primary" onClick={() => void confirm()} disabled={!preview || !ready || busy || mustOpen} autoFocus>
              {busy ? (preview?.draft ? "Requesting…" : "Copying…") : preview?.draft ? (open > 0 ? "Approve anyway · request full quality" : "Request full quality") : open > 0 || otherChosen ? "Approve anyway" : "Approve as final"}
            </button>
          </>
        )}
      </footer>
    </Modal>
  );
}
