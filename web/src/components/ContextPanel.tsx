/**
 * "Add context" for the agent (EP-005 §5, BL-068): a note, links, a voice note or files (PDF, audio, images) into the
 * project's `contexto/`, from the phone or the desktop. Opened from Files (always visible; primary in the Context
 * folder). Notes and links go through `POST /api/project/context`; voice notes and files go through the same resumable
 * upload queue as raw/ (dest `context`), so their progress shows in the Files upload list.
 * Owner / local only. Text is rendered as text (React escapes); links are never opened or fetched.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, ApiError } from "../api/client";
import { MAX_CONTEXT_BYTES, MAX_LINKS, parseLinks, utf8Bytes } from "../lib/contextNotes";
import { queueFor } from "../lib/uploads";
import { browserRecorderEnv, formatDuration, micProblemText, recorderProblem, VoiceRecorder } from "../lib/voiceNote";
import { Modal } from "./Modal";

type Tab = "note" | "link" | "voice" | "file";
const TABS: { id: Tab; label: string }[] = [
  { id: "note", label: "Note" },
  { id: "link", label: "Links" },
  { id: "voice", label: "Voice" },
  { id: "file", label: "File" },
];

const AUDIO_ACCEPT = "audio/*,.m4a,.mp3,.wav,.aac,.caf,.ogg,.opus,.webm";
const FILE_ACCEPT = "application/pdf,audio/*,image/*,.pdf,.m4a,.mp3,.wav,.aac,.caf,.ogg,.opus,.webm,.jpg,.jpeg,.png,.heic,.heif,.webp,.gif,.md,.txt,.srt,.vtt";

export interface ContextPanelProps {
  projectPath: string;
  /** the folder name for the messages (`contexto` unless the manifest renames it) */
  folder?: string;
  initialTab?: Tab;
  onClose: () => void;
  /** a note/link was written, or files were handed to the upload queue: Files reloads / shows the queue */
  onAdded?: (what: { kind: "note" | "link"; file: string } | { kind: "upload"; count: number }) => void;
}

function errText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 403) return "Only the project owner can add context.";
    if (e.status === 413) return "Too long: notes are limited to 64 KB.";
    if (e.status === 429) return "Too many notes in a minute. Wait a moment and try again.";
    return e.message;
  }
  return (e as Error)?.message ?? "Something went wrong.";
}

export function ContextPanel({ projectPath, folder = "contexto", initialTab = "note", onClose, onAdded }: ContextPanelProps) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [saved, setSaved] = useState<string | null>(null);
  const added = (msg: string) => setSaved(msg);
  // Modal re-runs its focus effect when `onClose` changes: keep it stable, or every parent render steals the focus
  // from the text field
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const close = useCallback(() => closeRef.current(), []);

  return (
    <Modal title="Add context for the agent" onClose={close}>
      <div className="modal-body ctx">
        <p className="ctx-intro">Saved in <code>{folder}/</code> of this project. The agent reads it when it starts working.</p>
        <div className="ctx-tabs" role="tablist" aria-label="Kind of context">
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" id={`ctx-tab-${t.id}`} aria-selected={tab === t.id} aria-controls={`ctx-panel-${t.id}`} className="ctx-tab" onClick={() => { setTab(t.id); setSaved(null); }}>
              {t.label}
            </button>
          ))}
        </div>
        <div role="tabpanel" id={`ctx-panel-${tab}`} aria-labelledby={`ctx-tab-${tab}`} className="ctx-panel">
          {saved ? (
            <div className="ctx-done" role="status">
              <p>✓ {saved}</p>
              <div className="ctx-actions">
                <button type="button" className="files-btn" onClick={() => setSaved(null)}>Add more</button>
                <button type="button" className="files-btn files-btn--primary" onClick={close}>Done</button>
              </div>
            </div>
          ) : (
            <>
              {tab === "note" && <NoteForm projectPath={projectPath} folder={folder} onSaved={(file) => { onAdded?.({ kind: "note", file }); added(`Note saved as ${file}`); }} />}
              {tab === "link" && <LinkForm projectPath={projectPath} folder={folder} onSaved={(file) => { onAdded?.({ kind: "link", file }); added(`Links saved as ${file}`); }} />}
              {tab === "voice" && <VoiceForm projectPath={projectPath} folder={folder} onQueued={(n) => { onAdded?.({ kind: "upload", count: n }); added(`Voice note uploading to ${folder}/ — follow it in the upload list.`); }} />}
              {tab === "file" && <FileForm projectPath={projectPath} folder={folder} onQueued={(n) => { onAdded?.({ kind: "upload", count: n }); added(`${n === 1 ? "File" : `${n} files`} uploading to ${folder}/ — follow ${n === 1 ? "it" : "them"} in the upload list.`); }} />}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

// -------------------------------------------------------------------- note ----

function NoteForm({ projectPath, onSaved }: { projectPath: string; folder: string; onSaved: (file: string) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bytes = useMemo(() => utf8Bytes(text), [text]);
  const tooBig = bytes > MAX_CONTEXT_BYTES - 1;
  const save = async () => {
    if (!text.trim() || tooBig || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.addContext({ path: projectPath, kind: "note", text });
      onSaved(r.file);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="ctx-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <label className="ctx-label" htmlFor="ctx-note">Note</label>
      <textarea id="ctx-note" className="ctx-text" rows={7} value={text} onChange={(e) => setText(e.target.value)} placeholder="What should the agent know? Ideas, the hook, who it's for, what to avoid…" autoFocus />
      <p className={tooBig ? "ctx-meta ctx-meta--error" : "ctx-meta"}>{tooBig ? "Too long: notes are limited to 64 KB." : `${(bytes / 1024).toFixed(1)} of 64 KB`}</p>
      {error && <p className="ctx-error" role="alert">{error}</p>}
      <div className="ctx-actions">
        <button type="submit" className="files-btn files-btn--primary" disabled={!text.trim() || tooBig || busy}>{busy ? "Saving…" : "Save note"}</button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------- links ----

function LinkForm({ projectPath, onSaved }: { projectPath: string; folder: string; onSaved: (file: string) => void }) {
  const [links, setLinks] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const parsed = useMemo(() => parseLinks(links), [links]);
  const problem =
    parsed.invalid.length > 0
      ? `Not a link (must start with http:// or https://): ${parsed.invalid.slice(0, 2).join(" ")}${parsed.invalid.length > 2 ? "…" : ""}`
      : parsed.urls.length > MAX_LINKS
        ? `At most ${MAX_LINKS} links at a time.`
        : utf8Bytes(note) + utf8Bytes(links) > MAX_CONTEXT_BYTES - 64
          ? "Too long: limited to 64 KB."
          : null;
  const can = parsed.urls.length > 0 && !problem && !busy;
  const save = async () => {
    if (!can) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.addContext({ path: projectPath, kind: "link", urls: parsed.urls, ...(note.trim() ? { text: note } : {}) });
      onSaved(r.file);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="ctx-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <label className="ctx-label" htmlFor="ctx-links">Links (one per line)</label>
      <textarea id="ctx-links" className="ctx-text" rows={4} value={links} onChange={(e) => setLinks(e.target.value)} placeholder="https://…" inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false} autoFocus />
      <label className="ctx-label" htmlFor="ctx-link-note">What are they for? (optional)</label>
      <input id="ctx-link-note" className="ctx-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. pacing reference for the reel" />
      <p className={problem ? "ctx-meta ctx-meta--error" : "ctx-meta"}>{problem ?? (parsed.urls.length ? `${parsed.urls.length} link${parsed.urls.length === 1 ? "" : "s"}. Frameback never opens them; the agent will.` : "Frameback never opens the links; the agent will.")}</p>
      {error && <p className="ctx-error" role="alert">{error}</p>}
      <div className="ctx-actions">
        <button type="submit" className="files-btn files-btn--primary" disabled={!can}>{busy ? "Saving…" : "Save links"}</button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------- voice ----

function VoiceForm({ projectPath, onQueued }: { projectPath: string; folder: string; onQueued: (n: number) => void }) {
  const recorder = useMemo(() => new VoiceRecorder(browserRecorderEnv(), { ua: typeof navigator !== "undefined" ? navigator.userAgent : "" }), []);
  const state = useSyncExternalStore(recorder.subscribe, recorder.get, recorder.get);
  const pre = useMemo(() => recorderProblem(browserRecorderEnv()), []);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => () => recorder.reset(), [recorder]);

  const send = (files: File[]) => {
    if (!files.length) return;
    queueFor(projectPath).add(files, "context");
    onQueued(files.length);
  };
  const pickAudio = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    send(files);
  };
  const problem = state.s === "error" ? state.problem : pre;
  const uploadButton = (
    <>
      <button type="button" className="files-btn" onClick={() => input.current?.click()}>Upload an audio file</button>
      <input ref={input} type="file" accept={AUDIO_ACCEPT} className="upq-input" onChange={pickAudio} data-testid="ctx-audio-input" tabIndex={-1} aria-hidden />
    </>
  );

  return (
    <div className="ctx-form ctx-voice">
      {problem && (
        <p className="ctx-error" role="alert">{micProblemText(problem)}</p>
      )}
      {(state.s === "idle" || state.s === "error" || state.s === "asking") && (
        <div className="ctx-actions">
          {!pre && (
            <button type="button" className="files-btn files-btn--primary ctx-rec" onClick={() => void recorder.start()} disabled={state.s === "asking"}>
              <span className="ctx-rec-dot" aria-hidden /> {state.s === "asking" ? "Allow the microphone…" : state.s === "error" ? "Try again" : "Record"}
            </button>
          )}
          {uploadButton}
        </div>
      )}
      {state.s === "recording" && (
        <div className="ctx-recording">
          <p className="ctx-timer" role="timer" aria-live="off"><span className="ctx-rec-dot ctx-rec-dot--live" aria-hidden /> Recording {formatDuration(state.elapsed)}</p>
          <div className="ctx-actions">
            <button type="button" className="files-btn files-btn--primary" onClick={() => void recorder.stop()}>Stop</button>
            <button type="button" className="files-btn" onClick={() => recorder.reset()}>Cancel</button>
          </div>
        </div>
      )}
      {state.s === "recorded" && (
        <div className="ctx-recorded">
          {state.url && <audio src={state.url} controls preload="metadata" className="ctx-audio" />}
          <p className="ctx-meta">{state.file.name} · {formatDuration(state.ms)}</p>
          <div className="ctx-actions">
            <button type="button" className="files-btn files-btn--primary" onClick={() => send([state.file])}>Save voice note</button>
            <button type="button" className="files-btn" onClick={() => recorder.reset()}>Discard</button>
          </div>
        </div>
      )}
      <p className="ctx-meta">Speak freely: the agent transcribes it. Keep this page open until the upload finishes.</p>
    </div>
  );
}

// -------------------------------------------------------------------- file ----

function FileForm({ projectPath, onQueued }: { projectPath: string; folder: string; onQueued: (n: number) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const pick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (!files.length) return;
    queueFor(projectPath).add(files, "context");
    onQueued(files.length);
  };
  return (
    <div className="ctx-form">
      <p className="ctx-meta">PDFs, audio, screenshots or text files. Same types and size limit as raw/.</p>
      <div className="ctx-actions">
        <button type="button" className="files-btn files-btn--primary" onClick={() => input.current?.click()}>Choose files</button>
      </div>
      <input ref={input} type="file" multiple accept={FILE_ACCEPT} className="upq-input" onChange={pick} data-testid="ctx-file-input" tabIndex={-1} aria-hidden />
    </div>
  );
}
