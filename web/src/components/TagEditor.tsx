/**
 * EP-010 (BL-149): the tags of a piece. The agent proposes, the owner settles: what is saved here stays, whatever the agent
 * writes later. Values already in use are offered first, so a tag is not written in two ways.
 */
import { useState } from "react";
import { MAX_TAGS_PER_FIELD, MAX_TAG_CHARS, TAG_FIELDS, cleanTag, tagKey, type PieceTags, type TagField, type TagValues } from "@core/tags";
import { api } from "../api/client";
import { TAG_LABEL, settledOf } from "../lib/dashboard";
import { Modal } from "./Modal";

/** values offered before typing */
const OFFERED = 10;

interface TagEditorProps {
  project: string;
  piece: string;
  name: string;
  tags: PieceTags;
  inUse: TagValues;
  onSaved: (tags: PieceTags) => void;
  onClose: () => void;
}

export function TagEditor({ project, piece, name, tags, inUse, onSaved, onClose }: TagEditorProps) {
  const [draft, setDraft] = useState<TagValues>({ topic: tags.topic.values, format: tags.format.values, style: tags.style.values });
  const [typed, setTyped] = useState<Record<TagField, string>>({ topic: "", format: "", style: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const has = (f: TagField, v: string) => draft[f].some((x) => tagKey(x) === tagKey(v));
  const toggle = (f: TagField, v: string) => setDraft((d) => ({ ...d, [f]: has(f, v) ? d[f].filter((x) => tagKey(x) !== tagKey(v)) : [...d[f], v] }));
  /** what is typed, spelled as it already is somewhere; null = nothing to add */
  const pending = (f: TagField): string | null => {
    const v = cleanTag(typed[f]);
    return v && !has(f, v) ? inUse[f].find((x) => tagKey(x) === tagKey(v)) ?? v : null;
  };
  const add = (f: TagField) => {
    const v = pending(f);
    if (v && draft[f].length < MAX_TAGS_PER_FIELD) setDraft((d) => ({ ...d, [f]: [...d[f], v] }));
    setTyped((t) => ({ ...t, [f]: "" }));
  };

  const save = async () => {
    // what was typed and not added counts too
    const next = Object.fromEntries(TAG_FIELDS.map((f) => { const v = pending(f); return [f, v && draft[f].length < MAX_TAGS_PER_FIELD ? [...draft[f], v] : draft[f]]; })) as TagValues;
    const change = settledOf(tags, next);
    if (!Object.keys(change).length) return onClose();
    setBusy(true);
    setError(null);
    try {
      onSaved((await api.setTags({ path: project, piece, tags: change })).tags);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <Modal title={`Tags of ${name}`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className="modal-body tag-edit">
          {TAG_FIELDS.map((f) => {
            const full = draft[f].length >= MAX_TAGS_PER_FIELD;
            const typing = tagKey(typed[f]);
            const offered = inUse[f].filter((v) => !has(f, v) && (!typing || tagKey(v).includes(typing))).slice(0, OFFERED);
            return (
              <fieldset key={f}>
                <legend>{TAG_LABEL[f]}{tags[f].by === "agent" && <span className="muted"> · proposed by the agent</span>}</legend>
                <div className="dash-tags">
                  {draft[f].map((v) => <button key={v} type="button" className="dash-tag is-on" aria-label={`Remove ${v}`} onClick={() => toggle(f, v)}>{v} <span aria-hidden>×</span></button>)}
                  {!full && offered.map((v) => <button key={v} type="button" className="dash-tag" aria-label={`Add ${v}`} onClick={() => { toggle(f, v); setTyped((t) => ({ ...t, [f]: "" })); }}><span aria-hidden>+</span> {v}</button>)}
                </div>
                {full ? <span className="muted">{MAX_TAGS_PER_FIELD} is the most a piece can have here.</span> : (
                  <div className="tag-new">
                    <input value={typed[f]} maxLength={MAX_TAG_CHARS} placeholder={`Another ${TAG_LABEL[f].toLowerCase()}`} aria-label={`Another ${TAG_LABEL[f].toLowerCase()}`} autoComplete="off" enterKeyHint="done"
                      onChange={(e) => setTyped((t) => ({ ...t, [f]: e.target.value }))}
                      onKeyDown={(e) => { if (e.key === "Enter" && typed[f].trim()) { e.preventDefault(); add(f); } }} />
                    <button type="button" className="btn" disabled={!pending(f)} onClick={() => add(f)}>Add</button>
                  </div>
                )}
              </fieldset>
            );
          })}
          {error && <p className="t-bad" role="alert">{error}</p>}
        </div>
        <footer className="modal-foot">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={busy}>{busy ? "Saving…" : "Save tags"}</button>
        </footer>
      </form>
    </Modal>
  );
}
