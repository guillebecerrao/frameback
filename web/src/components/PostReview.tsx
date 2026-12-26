import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FREED_LOCKED } from "../lib/space";
import type { ReviewBundle } from "@core/api";
import type { PostBlock } from "@core/post";
import { CATEGORIES, PRIORITIES, type Category, type Comment, type CommentPatch, type HumanStatus, type Priority, type Review, type ScriptTarget } from "@core/schema";
import { api } from "../api/client";
import type { ReviewApi } from "../hooks/useReview";
import { useToasts } from "../hooks/useToasts";
import { canEdit } from "../lib/comments";
import { blockCount, blockTarget, blockTitle, commentsByBlock, findTokens, fragmentTarget, locateFragment, pieces, trimSelection, withMissing, type Mark } from "../lib/postReview";
import { CATEGORY_ICON, PRIORITY_LABEL } from "../lib/comments";
import { CommentsPanel } from "./CommentsPanel";
import { CommentIcon, LockIcon, SendIcon } from "./icons";
import { useFrame } from "./AppShell";
import { PostEditor, usePostText } from "./PostEditor";
import { navigate } from "../lib/routes";
import { FreedNotice } from "./FreeSpace";
import { openWork } from "../lib/videoCover";
import { versionOfName, versionLabel } from "../lib/postEdit";

/**
 * Review of the post text (BL-060, EP-004 P4): one card per platform block with the text exactly as written (plain
 * text nodes, never HTML or Markdown), a counter against the platform limit, hashtags and mentions tinted (visual
 * only), a fragment comment from a text selection (target `copy` with quote + UTF-16 offsets inside the block), a
 * general comment about the whole post and a Copy button per block. The comments panel is the same one the video review uses.
 */
interface Props {
  rid: string;
  bundle: ReviewBundle;
  review: Review;
  comments: Comment[];
  live: boolean;
  api: ReviewApi;
}

type Draft = { id: number; target: ScriptTarget | null; general: boolean };
interface Sel { block: string; start: number; end: number; quote: string }

export function PostReview({ rid, bundle, review, comments, api: store }: Props) {
  const toasts = useToasts();
  const asset = bundle.asset?.kind === "post" ? bundle.asset : null;
  const blocks = asset?.blocks ?? [];
  const editable = canEdit(review.state) && !bundle.freed; // EP-009: no new round from a version whose file is gone
  const [draft, setDraft] = useState<Draft | null>(null);
  const [sel, setSel] = useState<Sel | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [hideResolved, setHideResolved] = useState(false);
  const counter = useRef(0);
  const refs = useRef(new Map<string, HTMLElement>());

  useEffect(() => { document.title = `${asset?.name ?? review.id} · Frameback`; }, [asset?.name, review.id]);

  // BL-137: the owner edits the text here (a reviewer gets 403 and sees no button). Always the newest version.
  const inFrame = !!useFrame();
  const [editing, setEditing] = useState(false);
  const edit = usePostText(rid, `${editing}|${bundle.versions.length}`);
  const reviewHref = (id: string) => `${location.pathname}?r=${encodeURIComponent(id)}`;
  const goTo = (id: string) => { if (inFrame) navigate(reviewHref(id)); else location.assign(reviewHref(id)); };
  const shownComments = useMemo(() => (asset?.error ? comments : withMissing(blocks, comments)), [asset?.error, blocks, comments]);

  const byBlock = useMemo(() => commentsByBlock(blocks, comments), [blocks, comments]);
  /** a message of the agent nobody answered is nothing to send (BL-158) */
  const toSend = openWork(comments).length > 0;
  const focused = comments.find((c) => c.id === focusId) ?? null;

  // ---- selection: a settled selection inside ONE block text becomes a "Comment on selection" offer
  useEffect(() => {
    const read = () => {
      const s = window.getSelection();
      if (!s || s.rangeCount === 0 || s.isCollapsed) { setSel((cur) => (cur && draft ? cur : null)); return; }
      const r = s.getRangeAt(0);
      const el = (r.commonAncestorContainer instanceof Element ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement)?.closest<HTMLElement>("[data-pr-text]");
      if (!el) { setSel(null); return; }
      const id = el.dataset.prText!;
      const block = blocks.find((b) => b.id === id);
      if (!block) { setSel(null); return; }
      const pre = document.createRange();
      pre.selectNodeContents(el);
      pre.setEnd(r.startContainer, r.startOffset);
      const start = pre.toString().length;
      const end = start + r.toString().length;
      const t = trimSelection(block.text, start, end);
      setSel(t ? { block: id, start: t.start, end: t.end, quote: block.text.slice(t.start, t.end) } : null);
    };
    document.addEventListener("selectionchange", read);
    return () => document.removeEventListener("selectionchange", read);
  }, [blocks, draft]);

  const startFragment = (block: PostBlock, s: Sel | null) => {
    if (!editable) { lockedHint(); return; }
    const target = s ? fragmentTarget(block, s.start, s.end) : blockTarget(block);
    if (!target) return;
    window.getSelection()?.removeAllRanges();
    setSel(null);
    setDraft({ id: ++counter.current, target, general: false });
  };
  const startGeneral = () => {
    if (!editable) { lockedHint(); return; }
    setDraft({ id: ++counter.current, target: null, general: true });
  };

  const guard = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    try { return await fn(); } catch (err) { toasts.error(err); return undefined; }
  };
  const send = async (p: { category: Category; priority: Priority; body: string }) => {
    if (!draft) return;
    const anchor = draft.general ? { scope: "video" as const } : { target: draft.target! };
    const created = await guard(() => api.createComment(rid, { comment: { anchor, category: p.category, priority: p.priority, body: p.body } }));
    if (created) {
      store.applyComment(created);
      setDraft(null);
      setFocusId(created.id);
      toasts.info(`Comment ${created.id} sent. The agent can see it now.`);
    }
  };
  const patch = async (id: string, p: CommentPatch) => { const c = await guard(() => api.patchComment(rid, id, p)); if (c) store.applyComment(c); };
  const del = async (id: string) => { const c = await guard(() => api.deleteComment(rid, id)); if (c) store.applyComment(c); };
  const status = async (id: string, st: HumanStatus) => { const c = await guard(() => api.setStatus(rid, id, st)); if (c) store.applyComment(c); };
  const reply = async (id: string, text: string, about?: { path: string }) => { const c = await guard(() => api.reply(rid, id, text, about)); if (c) store.applyComment(c); };
  const submit = async () => {
    const r = await guard(() => api.submit(rid));
    if (r) { store.applyReview(r); setDraft(null); toasts.info("Sent to the agent."); }
  };
  const reopen = async () => { const r = await guard(() => api.reopen(rid)); if (r) store.applyReview(r); };
  const lockedHint = () => toasts.info("Comments are locked for this review. Use “Add more feedback” to comment again.");

  const focusComment = useCallback((c: Comment) => {
    setFocusId(c.id);
    const t = c.anchor.target;
    if (t?.kind === "copy") refs.current.get(t.id)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, []);

  const composer = (d: Draft) => (
    <PostComposer key={d.id} draft={d} onSend={send} onCancel={() => setDraft(null)} />
  );

  return (
    <div className="pr-app">
      <header className="pr-top">
        <div className="brand"><span className="brand-mark" aria-hidden /><span className="brand-name">Frameback</span></div>
        <div className="pr-title">
          <h1 title={asset?.name}>{asset?.name ?? review.id}</h1>
          <span className="muted">Post text · {review.state}{blocks.length ? ` · ${blocks.length} ${blocks.length === 1 ? "block" : "blocks"}` : ""}</span>
        </div>
        <div className="pr-top-actions">
          {editable
            ? <button className="btn primary" onClick={submit} disabled={!toSend} title={toSend ? "Send everything to the agent" : "Write a comment first"}><SendIcon /> Submit round</button>
            : !bundle.freed && (review.state === "submitted" || review.state === "processing") && <button className="btn" onClick={reopen}>Add more feedback</button>}
        </div>
      </header>
      <div className="pr-body">
        <main className="pr-main" aria-label="Post text">
          {!editable && <div className="pr-locked"><LockIcon /> {bundle.freed ? FREED_LOCKED : `Comments are locked (${review.state}).`}</div>}
          {bundle.freed && <FreedNotice freed={bundle.freed} what="text" />}
          {asset?.error && !bundle.freed && <div className="banner warn" role="alert"><span><strong>Cannot show this post text.</strong> {asset.error.reason}</span></div>}
          {asset && !asset.error && blocks.length === 0 && <p className="muted">This post text is empty.</p>}
          {!editing && (
            <div className="pr-versions" data-post-versions>
              {bundle.versions.map((v) => {
                const n = versionOfName(v.name);
                const text = <>{n === null ? v.name : versionLabel(n)} <span className="muted">· {v.edited ? (edit ? "edited by you" : "edited by the owner") : "agent"}</span></>;
                return v.isCurrent ? <span key={v.name} className="pr-version" aria-current="true" title={v.name}>{text}</span>
                  : v.rid ? <a key={v.name} className="pr-version" title={v.name} href={reviewHref(v.rid)} onClick={(e) => { if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); goTo(v.rid!); } }}>{text}</a>
                  : <span key={v.name} className="pr-version" title={v.name}>{text}</span>;
              })}
              {edit && <button type="button" className="btn" onClick={() => { setDraft(null); setEditing(true); }} data-edit-text>{edit.hasDraft ? "Continue editing" : "Edit text"}</button>}
            </div>
          )}
          {editing && <PostEditor rid={rid} onClose={() => setEditing(false)} onSaved={(res) => { setEditing(false); if (res.rid && res.rid !== rid) goTo(res.rid); }} />}
          {!editing && blocks.map((b) => (
            <BlockCard
              key={b.id}
              block={b}
              sel={sel?.block === b.id ? sel : null}
              draftTarget={draft?.target?.kind === "copy" && draft.target.id === b.id ? draft.target : null}
              focus={focused?.anchor.target?.kind === "copy" && focused.anchor.target.id === b.id ? focused.anchor.target : null}
              marks={byBlock.get(b.id) ?? []}
              editable={editable}
              register={(el) => { if (el) refs.current.set(b.id, el); else refs.current.delete(b.id); }}
              onComment={(s) => startFragment(b, s)}
              composer={draft && !draft.general && draft.target?.kind === "copy" && draft.target.id === b.id ? composer(draft) : null}
            />
          ))}
        </main>
        <div className="pr-side">
          {draft?.general && <div className="pr-general-composer">{composer(draft)}</div>}
          <CommentsPanel
            rid={rid}
            comments={shownComments}
            fps={30}
            state={review.state}
            focusId={focusId}
            composer={null}
            hideResolvedOnTimeline={hideResolved}
            onHideResolvedOnTimeline={setHideResolved}
            draftId={draft ? draft.id : null}
            onFocus={focusComment}
            onPatch={patch}
            onDelete={del}
            onStatus={status}
            onReply={reply}
            embedded
            script={null}
            onGeneralComment={startGeneral}
            emptyHint={<div className="empty"><h3>Review the post text</h3><p>Select a phrase in a block and comment on it, or add a general comment about the whole post. Every comment is saved the moment you send it.</p></div>}
          />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------- block card ----

interface CardProps {
  block: PostBlock;
  sel: Sel | null;
  draftTarget: ScriptTarget | null;
  focus: ScriptTarget | null;
  marks: { id: string; range: { start: number; end: number } | null }[];
  editable: boolean;
  register: (el: HTMLElement | null) => void;
  onComment: (sel: Sel | null) => void;
  composer: React.ReactNode;
}

function BlockCard({ block, sel, draftTarget, focus, marks, editable, register, onComment, composer }: CardProps) {
  const count = blockCount(block);
  const tokens = useMemo(() => findTokens(block.text), [block.text]);
  const allMarks = useMemo(() => {
    const out: Mark[] = [];
    for (const m of marks) if (m.range) out.push({ ...m.range, kind: "comment" });
    const f = focus && locateFragment(block.text, focus);
    if (f) out.push({ ...f, kind: "focus" });
    const d = draftTarget && locateFragment(block.text, draftTarget);
    if (d) out.push({ ...d, kind: "draft" });
    return out;
  }, [marks, focus, draftTarget, block.text]);
  const parts = useMemo(() => pieces(block.text, tokens, allMarks), [block.text, tokens, allMarks]);
  const [copied, setCopied] = useState(false);
  const toasts = useToasts();
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    const ok = await copyText(block.text);
    if (!ok) { toasts.info("Could not copy. Select the text and copy it by hand."); return; }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1800);
  };
  const noun = count.level === "over" ? "over" : "left";

  return (
    <section className={`pr-card lvl-${count.level}`} ref={register} data-block={block.id} aria-label={blockTitle(block)}>
      <header className="pr-card-head">
        <h2>{blockTitle(block)}</h2>
        <span className={`pr-count lvl-${count.level}`} data-count={block.chars} aria-label={count.limit != null ? `${block.chars} of ${count.limit} characters` : `${block.chars} characters`}>
          {count.limit != null ? `${block.chars} / ${count.limit}` : `${block.chars} chars`}
        </span>
        <button type="button" className={`btn small pr-copy${copied ? " done" : ""}`} onClick={copy} disabled={block.text === ""} aria-label={`Copy ${blockTitle(block)} text`}>
          {copied ? "Copied" : "Copy"}
        </button>
      </header>
      {count.level === "over" && <p className="pr-warn" role="alert" data-over>Over the platform limit by {-(count.left ?? 0)} characters ({count.limit} allowed).</p>}
      {count.level === "near" && <p className="pr-near">{count.left} {noun} before the limit.</p>}
      {block.text === ""
        ? <p className="pr-empty muted">This block is empty.</p>
        : (
          <div className="pr-text" data-pr-text={block.id} lang="und">
            {parts.map((p) => (
              <span key={p.start} className={`${p.token ? `pr-${p.token}` : ""}${p.mark ? ` pr-mk-${p.mark}` : ""}`.trim() || undefined}>{p.text}</span>
            ))}
          </div>
        )}
      {composer}
      {editable && block.text !== "" && !composer && (
        <footer className={`pr-card-foot${sel ? " has-sel" : ""}`}>
          {sel ? (
            <button type="button" className="btn primary pr-sel-btn" data-comment-selection onPointerDown={(e) => e.preventDefault()} onClick={() => onComment(sel)}>
              <CommentIcon /> Comment on “{sel.quote.length > 40 ? `${sel.quote.slice(0, 39)}…` : sel.quote}”
            </button>
          ) : (
            <>
              <span className="muted pr-foot-hint">Select text to comment on it</span>
              <button type="button" className="btn small" onClick={() => onComment(null)} data-comment-block>Comment on this block</button>
            </>
          )}
        </footer>
      )}
    </section>
  );
}

/** Writes `text` to the clipboard exactly as given; falls back to a hidden textarea where the async API is missing (http, old Safari). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fall through */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:0;left:0;opacity:0;font-size:16px";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch { return false; }
}

// ---------------------------------------------------------------------------------------- composer ----

function PostComposer({ draft, onSend, onCancel }: { draft: Draft; onSend: (p: { category: Category; priority: Priority; body: string }) => Promise<void>; onCancel: () => void }) {
  const [body, setBody] = useState("");
  const [category, setCategory] = useState<Category>(draft.general ? "other" : "caption");
  const [priority, setPriority] = useState<Priority>("should");
  const [sending, setSending] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const root = useRef<HTMLFormElement>(null);
  useEffect(() => {
    area.current?.focus({ preventScroll: true });
    root.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, []);
  const quote = draft.target?.quote ?? null;
  return (
    <form
      ref={root}
      className="pr-composer"
      data-post-composer
      onSubmit={async (e) => { e.preventDefault(); if (!body.trim() || sending) return; setSending(true); try { await onSend({ category, priority, body }); } finally { setSending(false); } }}
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onCancel(); } }}
    >
      <div className="pr-composer-about">
        {draft.general ? "General comment about the whole post" : <>On <q className="pr-quote">{quote && quote.length > 120 ? `${quote.slice(0, 119)}…` : quote}</q></>}
      </div>
      <textarea ref={area} aria-label="Comment text" rows={3} value={body} onChange={(e) => setBody(e.target.value)} placeholder={draft.general ? "Tone, length, what is missing…" : "What should change here?"} />
      <div className="pr-composer-opts">
        <label>Type
          <select value={category} onChange={(e) => setCategory(e.target.value as Category)} aria-label="Category">
            {CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY_ICON[c]} {c}</option>)}
          </select>
        </label>
        <label>Priority
          <select value={priority} onChange={(e) => setPriority(e.target.value as Priority)} aria-label="Priority">
            {PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
          </select>
        </label>
      </div>
      <div className="pr-composer-actions">
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn primary" disabled={!body.trim() || sending}><SendIcon /> Send</button>
      </div>
    </form>
  );
}
