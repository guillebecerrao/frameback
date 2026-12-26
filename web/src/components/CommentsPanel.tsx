import { useEffect, useRef, useState, type ReactNode } from "react";
import { CATEGORIES, PRIORITIES, type Attachment, type Category, type Comment, type CommentPatch, type HumanStatus, type Priority, type ReviewState, type Script } from "@core/schema";
import { snapshotUrl } from "../api/client";
import {
  AGENT_LABEL, CATEGORY_ICON, FILTERS, PRIORITY_LABEL, canEdit, canVerify, filterCounts, hasUnansweredQuestion, isAnsweredWaiting, isCarriedOpen, isStale, matchesFilter,
  needsVerification, sortByTime, partitionResolved, firstLine, isResolved, isGeneral, type FilterId,
} from "../lib/comments";
import { formatSpan, formatTimecode } from "../lib/time";
import { targetChipText, targetKindLabel } from "../lib/anchor";
import { requestText } from "../lib/coverReview";
import { CheckIcon, EditIcon, RegionIcon, TrashIcon } from "./icons";
import { Modal } from "./Modal";
import { ProposalView } from "./ProposalView";
import { canAcceptInState, isCurrentProposal } from "../lib/script-proposals";
import { findAttachment, hidesBody, isAgentOpened, type AttachmentAddress } from "../lib/attachments";
import { answeredPath, attachmentGroup } from "../lib/audioOptions";
import { AboutChip, AttachmentViewer, ThreadAttachments, type ViewerTarget } from "./Attachments";

interface PanelProps {
  rid: string;
  comments: Comment[];
  fps: number;
  state: ReviewState;
  focusId: string | null;
  composer: ReactNode;
  hideResolvedOnTimeline: boolean;
  onHideResolvedOnTimeline: (v: boolean) => void;
  /** id of the draft being composed, or null */
  draftId: number | null;
  onFocus: (c: Comment) => void;
  onPatch: (id: string, patch: CommentPatch) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onStatus: (id: string, status: HumanStatus) => Promise<void>;
  /** `about` (BL-089): the attachment of this thread the reply is about */
  onReply: (id: string, text: string, about?: { path: string }) => Promise<void>;
  /** inside the mobile sheet: the tab already names and counts the panel, so no title and no side border */
  embedded?: boolean;
  /** BL-041: the producer script under review (null = none / auto-script): decides whether a proposal is current */
  script?: Script | null;
  /** BL-041: accept an agent's script change proposal */
  onAcceptProposal?: (id: string, revision: number) => Promise<void>;
  /** BL-080: start a general comment about the whole video (shown only while the review accepts comments) */
  onGeneralComment?: () => void;
  /** BL-060: what to show when there are no comments, for reviews that are not about a video (the post text) */
  emptyHint?: ReactNode;
  /** EP-004 (BL-059): what a general comment is about ("Whole video" by default, "Whole set" in a covers review) */
  generalLabel?: string;
}

/** The place of a comment without time: the variant of a cover (EP-004), else the script. */
const placeLabel = (c: Comment) => (c.anchor.target?.kind === "image" ? (c.anchor.target.variant ?? "").toUpperCase() || "Image" : "Script");

export function CommentsPanel(p: PanelProps) {
  const [filter, setFilter] = useState<FilterId>("all");
  const counts = filterCounts(p.comments);
  const { active: shown, resolved } = partitionResolved(sortByTime(p.comments.filter((c) => matchesFilter(c, filter))));
  const [groupOpen, setGroupOpen] = useStoredFlag(`frameback.resolvedOpen.${p.rid}`);
  const [openRows, setOpenRows] = useState<Set<string>>(() => new Set());
  const focusedResolved = p.comments.some((c) => c.id === p.focusId && isResolved(c));
  const listRef = useRef<HTMLDivElement>(null);

  // A new draft always starts with its anchor chips in view.
  useEffect(() => {
    if (p.draftId != null) listRef.current?.scrollTo({ top: 0 });
  }, [p.draftId]);

  // A resolved comment picked elsewhere (timeline) must be visible.
  useEffect(() => {
    if (!p.focusId || !focusedResolved) return;
    setGroupOpen(true);
    setOpenRows((s) => (s.has(p.focusId!) ? s : new Set(s).add(p.focusId!)));
  }, [p.focusId, focusedResolved]);

  useEffect(() => {
    if (!p.focusId) return;
    const el = listRef.current?.querySelector(`[data-comment="${p.focusId}"]`);
    if (el) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    else if (focusedResolved) requestAnimationFrame(() => listRef.current?.querySelector(`[data-comment="${p.focusId}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  }, [p.focusId]);


  return (
    <aside className={`panel${p.embedded ? " embedded" : ""}`} aria-label="Comments">
      <header className="panel-head">
        {(!p.embedded || (p.onGeneralComment && canEdit(p.state))) && (
          <div className="panel-title">
            {!p.embedded && <h2>{p.comments.length === 1 ? "Comment" : "Comments"} <span className="count">{p.comments.length}</span></h2>}
            {p.onGeneralComment && canEdit(p.state) && (
              <button type="button" className="btn small general-btn" onClick={p.onGeneralComment} title="A comment about the whole video, not a moment (pace, tone, music, length…)" data-general-comment>
                + General comment
              </button>
            )}
          </div>
        )}
        <div className="filters" role="tablist" aria-label="Filter comments">
          {FILTERS.filter((f) => f.id === "all" || counts[f.id] > 0 || filter === f.id).map((f) => (
            <button key={f.id} role="tab" aria-selected={filter === f.id} className={filter === f.id ? "on" : ""} onClick={() => setFilter(f.id)}>
              {f.label}<span className="count">{counts[f.id]}</span>
            </button>
          ))}
        </div>
        {resolved.length > 0 && (
          <label className="hide-resolved">
            <input type="checkbox" checked={p.hideResolvedOnTimeline} onChange={(e) => p.onHideResolvedOnTimeline(e.target.checked)} />
            Hide resolved on timeline
          </label>
        )}
      </header>
      <div className="panel-body" ref={listRef}>
        {p.composer}
        {p.comments.length === 0 && p.draftId == null && (p.emptyHint ?? <EmptyState />)}
        {p.comments.length > 0 && shown.length === 0 && <p className="empty-filter">Nothing matches this filter.</p>}
        {shown.map((c) => (
          <CommentCard key={c.id} comment={c} {...p} focused={c.id === p.focusId} />
        ))}
        {resolved.length > 0 && (
          <section className="resolved-group" aria-label="Resolved comments">
            <button className="resolved-head" aria-expanded={groupOpen} onClick={() => setGroupOpen(!groupOpen)}>
              <span className={`chev${groupOpen ? " open" : ""}`} aria-hidden>▸</span>
              Resolved <span className="count">{resolved.length}</span>
            </button>
            {groupOpen && resolved.map((c) => {
              const open = openRows.has(c.id);
              if (open) {
                return (
                  <div key={c.id} className="resolved-open">
                    <CommentCard comment={c} {...p} focused={c.id === p.focusId} />
                    <button className="link small" onClick={() => setOpenRows((s) => { const n = new Set(s); n.delete(c.id); return n; })}>Collapse</button>
                  </div>
                );
              }
              return (
                <button
                  key={c.id} data-comment={c.id} className={`resolved-row${c.id === p.focusId ? " focused" : ""}`}
                  onClick={() => { p.onFocus(c); setOpenRows((s) => new Set(s).add(c.id)); }}
                >
                  <span className="mono rr-num">#{c.id.replace(/^c-0*/, "")}</span>
                  <span className="mono rr-tc">{isGeneral(c) ? (p.generalLabel ? "All" : "Video") : c.anchor.time ? formatSpan(c.anchor.time.start, c.anchor.time.end, p.fps) : placeLabel(c)}</span>
                  <span className="rr-text">{firstLine(c.body)}</span>
                  <CheckIcon />
                </button>
              );
            })}
          </section>
        )}
      </div>
    </aside>
  );
}

/** Boolean persisted per key in localStorage; storage failures just mean it is not remembered. */
function useStoredFlag(key: string): [boolean, (v: boolean) => void] {
  const read = () => { try { return localStorage.getItem(key) === "1"; } catch { return false; } };
  const [v, setV] = useState(read);
  useEffect(() => { setV(read()); }, [key]);
  const set = (next: boolean) => {
    setV(next);
    try { localStorage.setItem(key, next ? "1" : "0"); } catch { /* ignore */ }
  };
  return [v, set];
}

function EmptyState() {
  return (
    <div className="empty">
      <h3>Review the edit, frame by frame</h3>
      <ol>
        <li className="touch-only">Play or scrub, then tap <b>+ Comment here</b> to comment at that moment.</li>
        <li className="touch-only">Tap the region button on the controls, then drag on the video to point at something in the frame.</li>
        <li className="kb-only">Scrub or play, then press <kbd>C</kbd> to comment at the playhead.</li>
        <li className="kb-only">Press <kbd>I</kbd> / <kbd>O</kbd> or drag the timeline ruler to anchor a range.</li>
        <li className="kb-only">Press <kbd>R</kbd> and drag on the video to point at something in the frame.</li>
        <li className="kb-only">Click a cut, caption or word on the timeline to comment on that exact element.</li>
      </ol>
      <p>Every comment is saved the moment you send it, so your agent can start working while you keep reviewing.<span className="kb-only"> Press <kbd>?</kbd> for all shortcuts.</span></p>
    </div>
  );
}

// ------------------------------------------------------------------------- card ----

type CardProps = PanelProps & { comment: Comment; focused: boolean };

function CommentCard({ comment: c, rid, fps, state, focused, onFocus, onPatch, onDelete, onStatus, onReply, script, onAcceptProposal, generalLabel = "Whole video" }: CardProps) {
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [replying, setReplying] = useState(false);
  const [zoom, setZoom] = useState(false);
  /** BL-089: the attachment (or the compare grid of a message) open over the review */
  const [viewing, setViewing] = useState<ViewerTarget | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  const replyAbout = c.human.status === "deleted" ? null : (text: string, a: Attachment) => onReply(c.id, text, { path: a.path });
  /** BL-125: an audio option lives in the thread, so "About B" goes to its row; the rest opens in the viewer */
  const openAbout = (at: AttachmentAddress) => {
    const a = c.thread[at.message]?.attachments?.[at.index];
    if (!a || attachmentGroup(a) !== "audio") return setViewing(at);
    const row = cardRef.current?.querySelector<HTMLElement>(`[data-audio-option="${at.message}/${at.index}"]`);
    row?.scrollIntoView({ block: "nearest" });
    row?.querySelector("button")?.focus({ preventScroll: true });
  };
  const agentOpened = isAgentOpened(c);
  const editable = canEdit(state) && !agentOpened;
  const stale = isStale(c);
  const verify = canVerify(c, state);
  const question = hasUnansweredQuestion(c);
  const answeredWaiting = isAnsweredWaiting(c);
  const carriedOpen = isCarriedOpen(c);
  /** BL-158: a message of the agent is closed with one tap, in any state of the review; closed, it takes no reply that nobody would see */
  const closed = agentOpened && isResolved(c);
  const done = c.human.status === "verified" || c.human.status === "resolved_by_human";
  const region = c.anchor.region;
  const general = isGeneral(c);

  return (
    <article
      ref={cardRef}
      data-comment={c.id}
      data-general={general ? "" : undefined}
      className={`card st-${c.agent.status}${focused ? " focused" : ""}${question ? " ask" : ""}${done ? " done" : ""}${general ? " general" : ""}`}
    >
      <header className="card-head">
        {agentOpened ? (
          <span className="tc-link general-tag agent-opened" title="A message the agent opened itself (no comment of yours to answer)">
            <PinIcon /> From the agent
          </span>
        ) : general ? (
          <span className="tc-link general-tag" title={`General comment: about the ${generalLabel.toLowerCase()}, pinned at the top`}>
            <PinIcon /> {generalLabel}
          </span>
        ) : (
          <button className="tc-link mono" onClick={() => onFocus(c)} title={c.anchor.time ? "Seek to this comment" : c.anchor.target?.kind === "image" ? "Show on the cover" : "Show in the script"}>
            {c.anchor.time ? formatSpan(c.anchor.time.start, c.anchor.time.end, fps) : placeLabel(c)}
          </button>
        )}
        {!agentOpened && <span className="cat" title={c.category}><span aria-hidden>{CATEGORY_ICON[c.category]}</span>{c.category}</span>}
        {!agentOpened && c.action && <span className="muted small">{c.action}</span>}
        {!agentOpened && <span className={`prio pr-${c.priority}`}>{PRIORITY_LABEL[c.priority]}</span>}
        <span className="spacer" />
        {stale && <span className="badge stale" title="You edited this after the agent worked on it. The agent will re-plan.">STALE</span>}
        {!agentOpened && <span className={`badge agent st-${c.agent.status}`}>{AGENT_LABEL[c.agent.status]}</span>}
      </header>

      {editing ? (
        <EditForm
          comment={c}
          onCancel={() => setEditing(false)}
          onSave={async (patch) => { await onPatch(c.id, patch); setEditing(false); }}
        />
      ) : hidesBody(c) ? null : (
        <p className="body">{c.body}</p>
      )}

      {c.anchor.target && (
        <button
          type="button" className={`target-link${c.anchor.target.missing ? " missing" : ""}`} data-target-link={`${c.anchor.target.kind}:${c.anchor.target.id}`}
          onClick={() => onFocus(c)} title={c.anchor.target.kind === "image" ? "Show on the cover" : "Show in the script"}
        >
          <span className="target-kind">{targetKindLabel(c.anchor.target.kind)}</span>
          <span className="target-text">{targetChipText(c.anchor.target)}</span>
          {c.anchor.target.missing && <span className="muted small" data-detached> · {c.anchor.target.kind === "copy" ? "this text is no longer in this version" : "detached: no longer in the script"}</span>}
        </button>
      )}
      {(c.anchor.entity || region || c.anchor.source || c.request) && (
        <div className="meta">
          {c.request && <span className="meta-item request-chip" data-request>↻ {requestText(c.request)}</span>}
          {c.anchor.entity && <span className="meta-item">{c.anchor.entity.label ?? c.anchor.entity.id}</span>}
          {region && <span className="meta-item"><RegionIcon /> {region.shape}</span>}
          {c.anchor.source && <span className="meta-item mono">{c.anchor.source.name} @ {c.anchor.source.time.toFixed(2)}s</span>}
        </div>
      )}
      {c.anchor.transcript && <blockquote className="transcript">“{c.anchor.transcript}”</blockquote>}

      {c.snapshot && (
        <>
          <button className="thumb" onClick={() => setZoom(true)} aria-label={`Open snapshot of ${c.id}`}>
            <img src={snapshotUrl(rid, c.id, c.updatedAt)} alt="" loading="lazy" />
            {c.carriedFrom && <span className="thumb-badge">{c.carriedFrom.review.replace(/^.*_(v\d+)$/, "$1")} frame</span>}
          </button>
          {zoom && (
            <Modal title={`Snapshot ${c.id}`} onClose={() => setZoom(false)} wide bare>
              <img className="lightbox" src={snapshotUrl(rid, c.id, c.updatedAt)} alt={`Snapshot for ${c.id}`} onClick={() => setZoom(false)} />
            </Modal>
          )}
        </>
      )}

      {(c.agent.plan || c.agent.reply) && (
        <div className="agent-note">
          {c.agent.plan && <p><strong>Plan</strong> {c.agent.plan}</p>}
          {c.agent.reply && <p><strong>Agent</strong> {c.agent.reply}</p>}
          {c.agent.appliedIn && <p className="muted small">Applied in {c.agent.appliedIn}</p>}
        </div>
      )}

      {c.agent.proposal && c.human.status !== "deleted" && (() => {
        const current = isCurrentProposal(c.agent.proposal, script ?? null);
        const open = canAcceptInState(state);
        return (
          <ProposalView
            comment={c} where="card" outdated={!current}
            canAccept={current && open && !!onAcceptProposal}
            lockedReason={current && !open ? "The next version is already delivered." : null}
            onAccept={onAcceptProposal ? (id, rev) => void onAcceptProposal(id, rev) : undefined}
          />
        );
      })()}

      {verify && (
        <div className="verify">
          <span>{needsVerification(c) ? "Carried from the previous version. Is it fixed?" : "The agent applied it. Is it fixed?"}</span>
          <button className="btn small ok" onClick={() => onStatus(c.id, "verified")}><CheckIcon /> Verified</button>
          <button className="btn small" onClick={() => onStatus(c.id, "reopened")}>Reopen</button>
        </div>
      )}
      {carriedOpen && (
        <p className="muted small carried-line">Still open from the previous version (was #{c.carriedFrom?.id.replace(/^c-/, "")}).</p>
      )}
      {c.carriedFrom?.remap?.status === "lost" && (
        <p className="small carried-line remap-lost">This moment was cut in this version.</p>
      )}
      {c.carriedFrom?.time && c.anchor.time && c.carriedFrom.remap?.status !== "lost" && Math.abs(c.carriedFrom.time.start - c.anchor.time.start) > 0.02 && (
        <p className="muted small carried-line">Moved from {formatTimecode(c.carriedFrom.time.start, fps)} in {c.carriedFrom.review.replace(/^.*_(v\d+)$/, "$1")}{c.carriedFrom.remap?.status === "clamped" ? " (part of it was cut)" : ""}.</p>
      )}
      {verify && c.carriedFrom && <p className="muted small carried-line">Was #{c.carriedFrom.id.replace(/^c-/, "")} in the previous version.</p>}
      {c.human.status === "verified" && <p className="muted small verified-line"><CheckIcon /> Verified</p>}
      {c.human.status === "reopened" && <p className="muted small">Reopened — the agent will look again.</p>}

      {c.thread.length > 0 && (
        <ul className={`thread${hidesBody(c) ? " opened" : ""}`}>
          {c.thread.map((m, i) => {
            const aboutAt = m.about ? findAttachment(c.thread, m.about.path) : null;
            return (
              <li key={i} className={`msg ${m.author}${m.asks ? " asks" : ""}${m.attachments?.length ? " has-files" : ""}`}>
                {m.about && <AboutChip label={m.about.label || m.about.path.split("/").pop() || m.about.path} onOpen={aboutAt ? () => openAbout(aboutAt) : undefined} />}
                <strong>{m.author === "agent" ? (m.asks ? "Agent asks" : "Agent") : "You"}</strong> {m.text}
                {m.author === "agent" && m.attachments && m.attachments.length > 0 && (
                  <ThreadAttachments
                    rid={rid} commentId={c.id} message={i} items={m.attachments} asks={m.asks === true}
                    answered={answeredPath(c.thread, i)} onReplyAbout={replyAbout}
                    onOpen={(at) => setViewing(at === "compare" ? { message: i, compare: true } : at)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {viewing && (
        <AttachmentViewer
          rid={rid} commentId={c.id} thread={c.thread} target={viewing} onTarget={setViewing} onClose={() => setViewing(null)}
          onReplyAbout={replyAbout}
        />
      )}
      {answeredWaiting && !replying && !editing && <p className="muted small answered-line"><CheckIcon /> Answered, waiting for the agent.</p>}
      {(replying || question) && !editing && (
        <ReplyBox
          autoFocus={replying}
          placeholder={question ? "Answer the agent…" : "Reply…"}
          onSend={async (text) => { await onReply(c.id, text); setReplying(false); }}
        />
      )}

      {!editing && (
        <footer className="card-foot">
          {agentOpened && !replying && (
            <button type="button" className="btn small" onClick={() => onStatus(c.id, closed ? "open" : "resolved_by_human")} data-close-message>{closed ? "Open again" : <><CheckIcon /> {question ? "Close without answering" : "Close"}</>}</button>
          )}
          {!replying && !question && !closed && <button className="link" onClick={() => setReplying(true)}>Reply</button>}
          <span className="spacer" />
          {!agentOpened && <>
          <button className="icon-btn" disabled={!editable} onClick={() => setEditing(true)} title={editable ? "Edit" : "Locked while the review is not in progress"} aria-label="Edit comment"><EditIcon /></button>
          {confirmDelete ? (
            <>
              <button className="btn small danger" onClick={() => onDelete(c.id)}>Delete</button>
              <button className="btn small" onClick={() => setConfirmDelete(false)}>Keep</button>
            </>
          ) : (
            <button className="icon-btn" disabled={!editable} onClick={() => setConfirmDelete(true)} title={editable ? "Delete" : "Locked while the review is not in progress"} aria-label="Delete comment"><TrashIcon /></button>
          )}
          </>}
        </footer>
      )}
    </article>
  );
}

function ReplyBox({ onSend, placeholder, autoFocus }: { onSend: (text: string) => Promise<void>; placeholder: string; autoFocus?: boolean }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    try {
      await onSend(t);
      setText("");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="reply">
      <textarea
        value={text} rows={2} placeholder={placeholder} autoFocus={autoFocus} aria-label="Reply"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
      />
      <button className="btn small primary" disabled={!text.trim() || busy} onClick={() => void send()}>Reply</button>
    </div>
  );
}

function EditForm({ comment: c, onSave, onCancel }: { comment: Comment; onSave: (p: CommentPatch) => Promise<void>; onCancel: () => void }) {
  const [body, setBody] = useState(c.body);
  const [category, setCategory] = useState<Category>(c.category);
  const [priority, setPriority] = useState<Priority>(c.priority);
  const [busy, setBusy] = useState(false);

  const changed = body.trim() !== c.body || category !== c.category || priority !== c.priority;
  const save = async () => {
    if (!changed || !body.trim() || busy) return;
    const patch: CommentPatch = {};
    if (body.trim() !== c.body) patch.body = body.trim();
    if (category !== c.category) patch.category = category;
    if (priority !== c.priority) patch.priority = priority;
    setBusy(true);
    try {
      await onSave(patch);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="edit">
      <textarea
        value={body} rows={3} autoFocus aria-label="Edit comment text"
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void save(); }
          if (e.key === "Escape") { e.stopPropagation(); onCancel(); }
        }}
      />
      <div className="edit-row">
        <select value={category} onChange={(e) => setCategory(e.target.value as Category)} aria-label="Category">
          {CATEGORIES.map((x) => <option key={x}>{x}</option>)}
        </select>
        <select value={priority} onChange={(e) => setPriority(e.target.value as Priority)} aria-label="Priority">
          {PRIORITIES.map((x) => <option key={x} value={x}>{PRIORITY_LABEL[x]}</option>)}
        </select>
        <span className="spacer" />
        <button className="btn small" onClick={onCancel}>Cancel</button>
        <button className="btn small primary" disabled={!changed || !body.trim() || busy} onClick={() => void save()}>Save</button>
      </div>
    </div>
  );
}

/** Pin glyph of a general comment (BL-080): pinned at the top of the list, no place on the timeline. */
function PinIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 17v5" /><path d="M9 3h6l-1 7 4 3v2H6v-2l4-3z" />
    </svg>
  );
}
