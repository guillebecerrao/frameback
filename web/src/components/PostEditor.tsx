/**
 * Editor of the post text (BL-137, EP-004; PROTOCOL §10.12): one plain text field per platform block. Save creates the
 * next version; the file that was open never changes. What is typed is kept on this device until it is saved. If a
 * version arrives meanwhile nothing is saved or replaced until the owner says what to do with their text.
 *
 * In the page on a computer; on a phone it covers the screen and follows the visible area, so Save stays above the
 * keyboard (`useComposeSurface`, as the comment composer does).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PostTextState, SavePostTextResponse } from "@core/api";
import type { PostBlock } from "@core/post";
import { api, ApiError } from "../api/client";
import { useComposeSurface } from "../hooks/useComposeSurface";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useToasts } from "../hooks/useToasts";
import { COARSE_QUERY, MOBILE_QUERY } from "../lib/layout";
import { blockProblem, cleanInput, deviceStore, liveBlock, loadDraft, sameBase, sortTexts, storeDraft, versionLabel } from "../lib/postEdit";
import { blockCount, blockTitle } from "../lib/postReview";
import "./PostEditor.css";

const POLL_MS = 10_000;

/** What can be edited, or null: not loaded yet, not allowed (a reviewer gets 403) or not readable. Read again when `refresh` changes. */
export function usePostText(rid: string | null, refresh: unknown): { state: PostTextState; hasDraft: boolean } | null {
  const [state, setState] = useState<{ state: PostTextState; hasDraft: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    if (!rid) { setState(null); return; }
    api.postText(rid).then(
      (s) => live && setState(s.error ? null : { state: s, hasDraft: !!loadDraft(deviceStore(), s.key) }),
      () => live && setState(null),
    );
    return () => { live = false; };
  }, [rid, refresh]);
  return state;
}

interface Props {
  rid: string;
  onClose: () => void;
  /** a version was saved (and approved as final when `approved`) */
  onSaved: (res: SavePostTextResponse, approved: boolean) => void;
}

export function PostEditor({ rid, onClose, onSaved }: Props) {
  const toasts = useToasts();
  const small = useMediaQuery(MOBILE_QUERY);
  const coarse = useMediaQuery(COARSE_QUERY);
  const full = small || coarse;
  const surface = useRef<HTMLDivElement>(null);
  /** the version on screen, the one what was typed started from, and one that arrived and waits for a decision */
  const [shown, setShown] = useState<PostTextState | null>(null);
  const [basis, setBasis] = useState<PostTextState["base"] | null>(null);
  const [incoming, setIncoming] = useState<PostTextState | null>(null);
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [kept, setKept] = useState(true);
  const [discarding, setDiscarding] = useState(false);
  const now = useRef({ shown, incoming, texts, busy });
  now.current = { shown, incoming, texts, busy };
  useComposeSurface(full && !!shown, surface);

  const adopt = useCallback((s: PostTextState, mine: Record<string, string>) => {
    const { changed, orphans } = sortTexts(mine, s.blocks);
    setShown(s);
    setBasis(s.base);
    setIncoming(null);
    setTexts({ ...changed, ...orphans });
    setDiscarding(false);
  }, []);

  /** Looks at the newest version. With nothing typed it is simply shown; otherwise the owner decides. */
  const check = useCallback(async () => {
    const s = await api.postText(rid);
    const { shown: cur, incoming: wait, texts: mine } = now.current;
    if (!cur) {
      const draft = loadDraft(deviceStore(), s.key);
      if (!draft || sameBase(draft.base, s.base)) return adopt(s, draft?.texts ?? {});
      const left = sortTexts(draft.texts, s.blocks);
      if (!s.error && !Object.keys(left.changed).length && !Object.keys(left.orphans).length) return adopt(s, {});
      setShown(s);
      setBasis(draft.base);
      setTexts(draft.texts);
      setIncoming(s);
      return;
    }
    if (sameBase((wait ?? cur).base, s.base)) return;
    // what was typed already differs from nothing, or the new version already says it: nothing to decide
    const typed = sortTexts(mine, cur.blocks);
    const left = sortTexts({ ...typed.changed, ...typed.orphans }, s.blocks);
    if (!s.error && !Object.keys(left.changed).length && !Object.keys(left.orphans).length) {
      adopt(s, {});
      toasts.info(`${versionLabel(s.base.version)} arrived: you are now editing it.`);
    } else setIncoming(s);
  }, [rid, adopt, toasts]);

  useEffect(() => {
    let live = true;
    const tick = () => { if (live && document.visibilityState === "visible" && !now.current.busy) void check().catch((e: Error) => { if (live && !now.current.shown) setError(e.message); }); };
    tick();
    const t = setInterval(tick, POLL_MS);
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    return () => { live = false; clearInterval(t); window.removeEventListener("focus", tick); document.removeEventListener("visibilitychange", tick); };
  }, [check]);

  const sorted = sortTexts(texts, shown?.blocks ?? []);
  const dirty = Object.keys(sorted.changed).length > 0;
  const orphans = Object.entries(sorted.orphans);
  useEffect(() => {
    if (!shown || !basis) return;
    // while a version waits, what was typed is kept whole: it belongs to the version it started from
    const keep = incoming ? texts : { ...sorted.changed, ...sorted.orphans };
    setKept(storeDraft(deviceStore(), shown.key, { base: basis, texts: keep }));
    // `sorted` follows from texts and shown
  }, [texts, shown, basis, incoming]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (full && shown) surface.current?.focus({ preventScroll: true }); }, [full, !!shown]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!shown || !basis) {
    return <div className="pe pe-loading">{error ? <p className="pp-error" role="alert">{error} <button type="button" className="btn small" onClick={onClose}>Close</button></p> : <p className="muted">Loading…</p>}</div>;
  }

  const problem = shown.blocks.map((b) => (texts[b.id] === undefined ? null : blockProblem(b, texts[b.id]))).find(Boolean) ?? null;
  const canSave = dirty && !problem && !incoming && !busy && !shown.error;
  const save = async (approve: boolean) => {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    let res: SavePostTextResponse;
    try {
      res = await api.savePostText(rid, { base: { name: shown.base.name, hash: shown.base.hash }, blocks: Object.entries(sorted.changed).map(([id, text]) => ({ id, text })) });
    } catch (e) {
      // somebody else saved or delivered first: nothing was written, show what is there now
      if (e instanceof ApiError && e.status === 409) await check().catch(() => setError((e as Error).message));
      else setError((e as Error).message);
      setBusy(false);
      return;
    }
    storeDraft(deviceStore(), shown.key, { base: { ...shown.base, name: res.name, version: res.version }, texts: sorted.orphans });
    const v = versionLabel(res.version);
    let approved = false;
    if (approve && res.approve) {
      try {
        await api.approveFinal(res.approve);
        approved = true;
      } catch (e) {
        toasts.error(new Error(`${v} was saved, but it is not the final yet: ${(e as Error).message}`));
      }
    }
    if (approved || !approve) toasts.info(approved ? `${v} saved and approved as final.` : `${v} saved. The agent starts from it.`);
    setBusy(false);
    onSaved(res, approved);
  };

  const next = incoming ? versionLabel(incoming.base.version) : "";
  const body = (
    <>
      <header className="pe-head">
        <h2>Edit text <span className="muted">· from {versionLabel(shown.base.version)}</span></h2>
        {(dirty || orphans.length > 0) && !incoming && (discarding
          ? <><button type="button" className="btn small danger" onClick={() => { setTexts({}); setDiscarding(false); }}>Yes, discard</button><button type="button" className="btn small" onClick={() => setDiscarding(false)}>Keep</button></>
          : <button type="button" className="btn small" onClick={() => setDiscarding(true)}>Discard changes</button>)}
        <button type="button" className="btn small" onClick={onClose} disabled={busy}>Close</button>
      </header>
      <div className="pe-scroll" data-compose-scroll>
        {shown.finalVersion !== null && <p className="pe-note">{versionLabel(shown.finalVersion)} is the final. It stays the final until you approve another version.</p>}
        {(shown.state === "submitted" || shown.state === "processing") && <p className="pe-note">The agent has a round of feedback on {versionLabel(shown.base.version)}. Saving ends that round; its open comments move to your version.</p>}
        {incoming && (
          <div className="pe-conflict" role="alert">
            <p><strong>{sameBase(incoming.base, shown.base) ? `There is a newer version than the one you edited (${versionLabel(basis.version)}): ${next}.` : incoming.base.name === shown.base.name ? `${next} changed while you were editing.` : `${next} arrived while you were editing.`}</strong> Nothing was saved or replaced.</p>
            {incoming.error ? <p>{next} cannot be read: {incoming.error}. Your text stays here.</p> : (
              <div className="pe-conflict-actions">
                <button type="button" className="btn primary" onClick={() => adopt(incoming, sortTexts(texts, shown.blocks).changed)}>Keep my text on top of {next}</button>
                <button type="button" className="btn" onClick={() => adopt(incoming, {})}>Discard mine, use {next}</button>
              </div>
            )}
          </div>
        )}
        {shown.blocks.map((b) => (
          <BlockField key={b.id} block={b} text={texts[b.id] ?? b.text} theirs={incoming && sorted.changed[b.id] !== undefined ? { label: next, text: incoming.blocks.find((x) => x.id === b.id)?.text ?? null } : null} disabled={busy}
            onChange={(t) => { setTexts((all) => ({ ...all, [b.id]: cleanInput(t) })); setDiscarding(false); }} />
        ))}
        {orphans.map(([id, text]) => (
          <section key={id} className="pe-block pe-orphan">
            <p className="pe-problem">{shown.blocks.length ? `${versionLabel(shown.base.version)} has no “${id}” block. This is what you wrote; copy it if you need it. It is not saved in the file.` : "This is what you wrote."}</p>
            <textarea className="pe-orphan-text" readOnly value={text} aria-label={`Your text for ${id}`} rows={4} />
          </section>
        ))}
      </div>
      <footer className="pe-bar">
        <p className={`pe-status${error || problem ? " bad" : ""}`} role="status">
          {error ?? (problem ? "Fix the marked text to save." : null) ?? (incoming ? "Choose what to do with your text first." : dirty ? (kept ? "Not saved yet. Kept on this device." : "Not saved yet. This browser cannot keep it: save before closing.") : "No changes.")}
        </p>
        <div className="pe-bar-actions">
          {shown.approve && <button type="button" className="btn" onClick={() => void save(true)} disabled={!canSave}>Save and approve as final</button>}
          <button type="button" className="btn primary" onClick={() => void save(false)} disabled={!canSave}>{busy ? "Saving…" : "Save"}</button>
        </div>
      </footer>
    </>
  );
  if (!full) return <section className="pe" aria-label="Edit the post text" data-post-editor>{body}</section>;
  return createPortal(<div ref={surface} className="pe pe-full" role="dialog" aria-modal="true" aria-label="Edit the post text" tabIndex={-1} data-post-editor>{body}</div>, document.body);
}

export function BlockField({ block, text, theirs, disabled, onChange }: { block: PostBlock; text: string; theirs: { label: string; text: string | null } | null; disabled: boolean; onChange: (text: string) => void }) {
  const live = liveBlock(block, text);
  const count = blockCount(live);
  const problem = blockProblem(block, text);
  const title = blockTitle(block);
  return (
    <section className="pe-block" data-edit-block={block.id}>
      <div className="pe-block-head">
        <strong>{title}</strong>
        <span className={`pr-count lvl-${count.level}`} aria-label={count.limit != null ? `${count.chars} of ${count.limit} characters` : `${count.chars} characters`}>{count.limit != null ? `${count.chars} / ${count.limit}` : `${count.chars} chars`}</span>
      </div>
      {/* the copy under the field gives it its height: it grows with the text, no scroll inside a scroll */}
      <div className="pe-grow" data-text={text}>
        <textarea value={text} onChange={(e) => onChange(e.target.value)} aria-label={`${title} text`} aria-invalid={!!problem} disabled={disabled} spellCheck rows={1} />
      </div>
      {problem && <p className="pe-problem" role="alert">{problem}</p>}
      {count.level === "over" && <p className="pe-problem">Over the platform limit by {-(count.left ?? 0)} characters. You can still save it.</p>}
      {theirs && (
        <details className="pe-theirs" open>
          <summary>What {theirs.label} says</summary>
          <p>{theirs.text === null ? "This block is not in that version." : theirs.text || "(empty)"}</p>
        </details>
      )}
    </section>
  );
}
