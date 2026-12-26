/**
 * "New project" (EP-005 R3, SPEC §4): pick where (folder picker under the root, new sub-folder inline), recording date
 * (default today), broad topic and situation (the folder-name parts are suggested transliterated: no accents, ñ or
 * uppercase), optional pieces to declare, the final path shown before confirming. Creates
 * `YYYY-MM-DD_<topic>_<situation>/` with raw/, contexto/ and proyecto.json, then lands in its Files ▸ Raw with
 * "Upload to raw" ready. Self-contained: `NewProjectButton` is the entry point any page can host (Inicio does).
 * Owner / local only: the button asks /api/me and renders nothing without `project.create`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api } from "../api/client";
import { formatRoute, navigate } from "../lib/routes";
import { BASE_PIECES, MAX_PART, NAME_PART_RE, finalPath, isRealDate, pieceId, projectFolderName, slugPart, today } from "../lib/projectName";
import { FolderPicker } from "./FolderPicker";
import { Modal } from "./Modal";

/** The "New project" button; renders nothing for a caller that may not create projects or without a root. */
export function NewProjectButton({ rootConfigured = true, className = "btn primary" }: { rootConfigured?: boolean; className?: string }) {
  const [allowed, setAllowed] = useState(false);
  const [open, setOpen] = useState(false);
  // stable: Modal re-runs its focus effect when onClose changes, and the page above re-renders on every key press
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    let live = true;
    api.me().then((me) => live && setAllowed(me.root && me.capabilities.includes("project.create")), () => live && setAllowed(false));
    return () => { live = false; };
  }, []);
  if (!allowed || !rootConfigured) return null;
  return (
    <>
      <button type="button" className={`${className} new-project-btn`} onClick={() => setOpen(true)}>+ New project</button>
      {open && <NewProjectSheet onClose={close} />}
    </>
  );
}

/** A part of the name: what the user typed, and the transliterated value (editable once touched). */
function usePart() {
  const [text, setText] = useState("");
  const [slug, setSlug] = useState<string | null>(null); // null = follow the text
  const value = slug ?? slugPart(text);
  return { text, setText, value, setSlug, edited: slug !== null };
}

export function NewProjectSheet({ onClose }: { onClose: () => void }) {
  const [parent, setParent] = useState("");
  const [canHere, setCanHere] = useState(true);
  const [date, setDate] = useState(today());
  const topic = usePart();
  const situation = usePart();
  const [pieces, setPieces] = useState<string[]>([]);
  const [extraFormat, setExtraFormat] = useState<string>("reel");
  const [extraN, setExtraN] = useState("2");
  const [extraSlug, setExtraSlug] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  // on a phone the form is taller than the screen: bring the error (and its "Use …-2" fix) into view
  useEffect(() => { if (error) errorRef.current?.scrollIntoView({ block: "center" }); }, [error]);

  const name = projectFolderName(date, topic.value, situation.value);
  const extraId = pieceId(extraFormat, Number(extraN) || 0, extraSlug);
  const ready = !!name && canHere && !busy;
  const problems = useMemo(() => {
    const out: string[] = [];
    if (!isRealDate(date)) out.push("Pick the recording date.");
    if (!topic.value) out.push("Write the topic.");
    else if (!NAME_PART_RE.test(topic.value)) out.push("The topic may only have lowercase letters, digits and '-'.");
    if (!situation.value) out.push("Write the situation.");
    else if (!NAME_PART_RE.test(situation.value)) out.push("The situation may only have lowercase letters, digits and '-'.");
    if (!canHere) out.push("This folder is too deep for a project; pick one higher up.");
    return out;
  }, [date, topic.value, situation.value, canHere]);

  const toggle = (id: string) => setPieces((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  const create = async () => {
    if (!name) return;
    setBusy(true);
    setError(null);
    setSuggestion(null);
    try {
      const r = await api.createProject({ parent, date, topic: topic.value, situation: situation.value, ...(pieces.length ? { pieces } : {}) });
      onClose();
      // land in Files ▸ Raw of the new project, where "Upload to raw" is
      navigate(formatRoute(r.path, "files", [r.raw]));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Cannot create the project.");
      if (e instanceof ApiError && e.status === 409 && typeof e.body?.situation === "string") setSuggestion(e.body.situation);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="New project" onClose={onClose} wide>
      <form className="modal-body new-project" onSubmit={(e) => { e.preventDefault(); if (ready) void create(); }}>
        <section className="np-step">
          <h3>Where</h3>
          <FolderPicker value={parent} onChange={setParent} onInfo={(i) => setCanHere(i?.canCreateProject ?? false)} />
        </section>

        <section className="np-step np-fields">
          <div className="np-field">
            <label>
              <span>Recording date</span>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
            </label>
          </div>
          <div className="np-field">
            <label>
              <span>Topic <small className="muted">broad, e.g. “IA”, “Marca personal”</small></span>
              <input value={topic.text} onChange={(e) => topic.setText(e.target.value)} placeholder="IA" maxLength={120} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
            </label>
            <SlugLine label="topic" value={topic.value} onEdit={(v) => topic.setSlug(v)} />
          </div>
          <div className="np-field">
            <label>
              <span>Situation <small className="muted">what was recorded, e.g. “Entrevista en la calle”</small></span>
              <input value={situation.text} onChange={(e) => situation.setText(e.target.value)} placeholder="Entrevista en la calle" maxLength={160} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
            </label>
            <SlugLine label="situation" value={situation.value} onEdit={(v) => situation.setSlug(v)} />
          </div>
        </section>

        <section className="np-step">
          <h3>Pieces <small className="muted">optional: declared in proyecto.json; each one gets its <code>entregas/&lt;piece&gt;/</code> when the agent delivers it</small></h3>
          <div className="np-pieces" role="group" aria-label="Pieces">
            {[...BASE_PIECES, ...pieces.filter((p) => !(BASE_PIECES as readonly string[]).includes(p))].map((id) => (
              <button key={id} type="button" className="np-chip" aria-pressed={pieces.includes(id)} onClick={() => toggle(id)}>{id}</button>
            ))}
          </div>
          <div className="np-extra">
            <select value={extraFormat} onChange={(e) => setExtraFormat(e.target.value)} aria-label="Format of another piece">
              {BASE_PIECES.map((f) => <option key={f} value={f}>{f}</option>)}
            </select>
            <input inputMode="numeric" value={extraN} onChange={(e) => setExtraN(e.target.value.replace(/\D/g, "").slice(0, 2))} aria-label="Number" className="np-n" />
            <input value={extraSlug} onChange={(e) => setExtraSlug(e.target.value)} placeholder="slug, e.g. backstage" aria-label="Short name of the piece" maxLength={60} autoCapitalize="none" />
            <button type="button" className="btn" disabled={!extraId || extraId === extraFormat || pieces.includes(extraId)} onClick={() => { if (extraId) { setPieces((p) => [...p, extraId]); setExtraSlug(""); } }}>
              Add{extraId && extraId !== extraFormat ? ` ${extraId}` : ""}
            </button>
          </div>
        </section>

        <section className="np-step np-summary" aria-live="polite">
          <span className="muted">Will be created as</span>
          <code className="np-path">{name ? finalPath(parent, name) : `${parent ? `${parent}/` : ""}${date}_${topic.value || "<topic>"}_${situation.value || "<situation>"}/`}</code>
          <span className="muted small">with <code>raw/</code>, <code>contexto/</code> and <code>proyecto.json</code>{pieces.length ? ` (pieces: ${pieces.join(", ")})` : ""}. Nothing existing is ever overwritten.</span>
          {!name && problems.length > 0 && <span className="muted small">{problems[0]}</span>}
          {name && !canHere && <span className="muted small">{problems[problems.length - 1]}</span>}
        </section>

        {error && (
          <div className="warn-box" role="alert" ref={errorRef}>
            {error}
            {suggestion && (
              <>. <button type="button" className="link" onClick={() => { situation.setSlug(suggestion); setError(null); setSuggestion(null); }}>Use “{suggestion}”</button></>
            )}
          </div>
        )}

        <footer className="modal-foot np-foot">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!ready}>{busy ? "Creating…" : "Create project"}</button>
        </footer>
      </form>
    </Modal>
  );
}

/** The transliterated part, shown under the field; tap to adjust it by hand. */
function SlugLine({ label, value, onEdit }: { label: string; value: string; onEdit: (v: string | null) => void }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      <span className="np-slug">
        <input value={value} onChange={(e) => onEdit(e.target.value.toLowerCase())} aria-label={`Folder name part (${label})`} maxLength={MAX_PART} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
        <button type="button" className="link" onClick={() => { onEdit(null); setEditing(false); }}>Reset</button>
      </span>
    );
  }
  return (
    <span className="np-slug muted small">
      in the name: <code>{value || "—"}</code> <button type="button" className="link" onClick={() => setEditing(true)}>Edit</button>
    </span>
  );
}
