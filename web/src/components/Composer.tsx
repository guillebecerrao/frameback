import { sentNotice } from "../lib/finalState";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { FREED_LOCKED } from "../lib/space";
import { createPortal } from "react-dom";
import { ACTIONS, CATEGORIES, PRIORITIES, type Action, type Category, type Priority, type ReviewState, type Timeline } from "@core/schema";
import { buildAnchor, suggestCategory, targetChipText, targetKindLabel, type Draft } from "../lib/anchor";
import { CATEGORY_ICON, PRIORITY_LABEL } from "../lib/comments";
import { formatSpan, frameIndex } from "../lib/time";
import { nudgeDraft } from "../lib/viewport";
import { useComposeSurface } from "../hooks/useComposeSurface";
import { useAnchoredCard } from "../hooks/useAnchoredCard";
import { LockIcon, SendIcon } from "./icons";

export interface ComposerPayload {
  category: Category;
  action: Action | null;
  priority: Priority;
  body: string;
}

interface ComposerProps {
  draft: Draft;
  fps: number;
  timeline: Timeline | null;
  onChange: (d: Draft) => void;
  onSend: (payload: ComposerPayload) => Promise<void>;
  onCancel: () => void;
  /** current text, so the host can protect an unsent draft from Esc */
  onBody?: (text: string) => void;
  /** phone layout: own surface pinned to the visual viewport (above the keyboard), options collapsed, frame nudge */
  compact?: boolean;
  duration?: number;
  /** called with the new start when the anchor is nudged, so the video follows */
  onNudge?: (t: number) => void;
  /** desktop: a card anchored under the highlighted script text instead of the comments panel (never over the text) */
  floating?: boolean;
  /** phone: collapsed to a pill that shows the draft, so the region behind can be adjusted (BL-029 r2) */
  minimized?: boolean;
  onMinimize?: () => void;
  onRestore?: () => void;
  /** EP-004 (BL-059): text the composer starts with (a preset such as "Ask for variants") */
  initialBody?: string;
  /** EP-004: placeholder of the text field (default: about the video) */
  placeholder?: string;
  /** EP-004: what a general comment is about ("Whole video" by default; "Whole set" for covers) */
  generalLabel?: string;
  /** EP-004: an extra row under the anchor chips (the variants request of the covers view) */
  extra?: ReactNode;
}

export function Composer({ draft, fps, timeline, onChange, onSend, onCancel, onBody, compact = false, duration = Infinity, onNudge, floating = false, minimized = false, onMinimize, onRestore, initialBody = "", placeholder, generalLabel = "Whole video", extra }: ComposerProps) {
  const [category, setCategory] = useState<Category>(() => suggestCategory(draft));
  const [touched, setTouched] = useState(false);
  const [action, setAction] = useState<Action | null>(null);
  const [priority, setPriority] = useState<Priority>("should");
  const [body, setBody] = useState(initialBody);
  const [sending, setSending] = useState(false);
  const [more, setMore] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  useAnchoredCard(floating && !compact, card);
  useComposeSurface(compact && !minimized, surface);
  const wasMin = useRef(false);
  useEffect(() => {
    const el = surface.current;
    if (minimized && el) { el.style.top = ""; el.style.height = ""; el.classList.remove("kb", "short"); area.current?.blur(); }
    if (!minimized && wasMin.current) area.current?.focus({ preventScroll: true });
    wasMin.current = minimized;
  }, [minimized]);

  useEffect(() => {
    const el = area.current;
    el?.focus({ preventScroll: true });
    if (el && initialBody) el.setSelectionRange(el.value.length, el.value.length); // a preset: keep typing after it
  }, []);
  useEffect(() => { onBody?.(body); }, [body, onBody]);
  useEffect(() => {
    if (!touched) setCategory(suggestCategory(draft));
  }, [draft, touched]);

  const anchor = buildAnchor(draft, fps, timeline);
  const isRange = anchor.time?.end != null;
  const target = draft.target ?? null;
  const general = draft.scope === "video";
  // a script target owns the time; a general comment (BL-080) has none
  const timeLocked = target != null || general;
  const canSend = body.trim().length > 0 && !sending;

  const nudge = (delta: number) => {
    const next = nudgeDraft(draft, delta, fps, duration);
    if (next === draft) return;
    onChange(next);
    onNudge?.(next.start);
  };

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    try {
      await onSend({ category, action, priority, body: body.trim() });
    } finally {
      setSending(false);
    }
  };

  const form = (
    <form className={`composer${compact ? " compact" : ""}`} onSubmit={(e) => { e.preventDefault(); void send(); }} aria-label="New comment">
      <div className="anchor-chips">
        {general && (
          <Chip label="General">
            <span data-general-chip>{generalLabel}</span>
          </Chip>
        )}
        {target && (
          <Chip label={targetKindLabel(target.kind)} onClear={draft.timeless || floating ? undefined : () => onChange({ ...draft, target: null })}>
            <span className="anchor-target" data-target-chip>{targetChipText(target)}</span>
          </Chip>
        )}
        {anchor.time && (
          <Chip label={isRange ? "Range" : "Time"} onClear={isRange && !timeLocked ? () => onChange({ ...draft, end: null }) : undefined}>
            <span className="mono">{formatSpan(draft.start, anchor.time.end, fps)}</span>
            <span className="muted"> · f{frameIndex(draft.start, fps)}</span>
          </Chip>
        )}
        {compact && !timeLocked && (
          <span className="nudge" role="group" aria-label="Adjust time">
            <button type="button" onClick={() => nudge(-1)} aria-label="Back one frame">−1f</button>
            <button type="button" onClick={() => nudge(1)} aria-label="Forward one frame">+1f</button>
          </span>
        )}
        {draft.region && (
          <Chip label="Region" onClear={() => onChange({ ...draft, region: null })}>
            {draft.region.shape === "rect"
              ? `${Math.round(draft.region.w * 100)}% × ${Math.round(draft.region.h * 100)}%`
              : `point ${Math.round(draft.region.x * 100)}, ${Math.round(draft.region.y * 100)}`}
          </Chip>
        )}
        {draft.entity && (
          <Chip label={entityLabel(draft.entity.track, draft.entity.type)} onClear={() => onChange({ ...draft, entity: null })}>
            {draft.entity.label ?? draft.entity.id}
          </Chip>
        )}
        {anchor.source && <Chip label="Source"><span className="mono">{anchor.source.name} @ {anchor.source.time.toFixed(2)}s</span></Chip>}
      </div>
      {extra}
      {target?.quote && <blockquote className="transcript">“{target.quote}”</blockquote>}
      {anchor.transcript && !target?.quote && <blockquote className="transcript">“{anchor.transcript}”</blockquote>}

      {compact && (
        <button type="button" className="more-toggle" aria-expanded={more} onClick={() => setMore((v) => !v)}>
          {more ? "Fewer options" : "More options"}
        </button>
      )}
      <div className="chip-row compact" hidden={compact && !more}>
        <label className="field">
          <span className="row-label">Category</span>
          <select value={category} onChange={(e) => { setCategory(e.target.value as Category); setTouched(true); }} aria-label="Category">
            {CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY_ICON[c]} {c}</option>)}
          </select>
        </label>
        <label className="field">
          <span className="row-label">Action</span>
          <select value={action ?? ""} onChange={(e) => setAction((e.target.value || null) as Action | null)} aria-label="Action">
            <option value="">any</option>
            {ACTIONS.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        </label>
        <div className="seg" role="group" aria-label="Priority">
          {PRIORITIES.map((pr) => (
            <button type="button" key={pr} className={`${priority === pr ? "on" : ""} pr-${pr}`} aria-pressed={priority === pr} onClick={() => setPriority(pr)}>
              {PRIORITY_LABEL[pr]}
            </button>
          ))}
        </div>
      </div>

      <textarea
        ref={area}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); }
        }}
        placeholder={placeholder ?? (general ? "What should change across the whole video? (pace, tone, music, length…)" : "What should change? Be specific — the agent reads the frame and this text.")}
        rows={3}
        aria-label="Comment text"
      />
      <div className="composer-actions">
        <span className="hint kb-only"><kbd>⌘↵</kbd> send · <kbd>Esc</kbd> cancel</span>
        {compact && onMinimize && <button type="button" className="btn min-btn" onClick={onMinimize} aria-label="Minimize to adjust the region">Minimize</button>}
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn primary" disabled={!canSend}><SendIcon />{sending ? "Sending…" : "Send"}</button>
      </div>
    </form>
  );
  if (floating && !compact) {
    // BL-038 r2: placed by `useAnchoredCard` (below the highlighted text, scrolling the script if needed)
    return createPortal(<div className="fb-float" ref={card} style={{ left: 12, top: 12 }} data-floating-composer>{form}</div>, document.body);
  }
  if (!compact) return form;
  // Phone (BL-030 r2): a dedicated surface on <body>, above the sheet and the action bar, sized from the visual
  // viewport so Cancel/Send sit right above the keyboard however the browser handles it. Outside the sheet, so no
  // ancestor's overflow, transform or re-render can hide or clip it.
  return createPortal(
    <div className={`fb-compose${minimized ? " min" : ""}`} ref={surface}>
      {minimized && (
        <div className="fb-compose-pill" role="group" aria-label="Comment draft">
          <button type="button" className="pill-main" onClick={onRestore} aria-label="Resume the comment">
            <span className="pill-text">{body.trim() || "Comment draft"}</span>
          </button>
          <button type="button" className="pill-x" onClick={onCancel} aria-label="Discard the comment">×</button>
        </div>
      )}
      <div className="fb-compose-backdrop" aria-hidden onClick={() => area.current?.blur()} />
      {form}
    </div>,
    document.body,
  );
}

/** Chip label for a picked timeline entity, named after what it is rather than its raw type. */
function entityLabel(track: string, type: string): string {
  if (track === "cuts") return "Cut";
  if (track === "transitions") return "Transition";
  if (track === "words") return "Word";
  if (track === "captions") return "Caption";
  return type === "range" ? "Item" : type;
}

function Chip({ label, children, onClear }: { label: string; children: React.ReactNode; onClear?: () => void }) {
  return (
    <span className="anchor-chip">
      <span className="anchor-chip-label">{label}</span>
      <span>{children}</span>
      {onClear && <button type="button" className="chip-x" onClick={onClear} aria-label={`Clear ${label}`}>×</button>}
    </span>
  );
}

export function LockedComposer({ state, final, freed, canReopen, onReopen }: { state: ReviewState; final: boolean; freed?: boolean; canReopen: boolean; onReopen: () => void }) {
  const sent = state === "submitted" || state === "processing" ? sentNotice(state, final) : null; // the same words as the notice on top
  const until = final ? "until you take it back" : "until you add more feedback";
  const text: Record<string, string> = {
    submitted: `This review was sent to the agent. New comments are locked ${until}.`,
    processing: `The agent is processing this review. New comments are locked ${until}.`,
    delivered: canReopen
      ? "This review was marked delivered, but there is no newer version yet. Reopen it to keep commenting here."
      : "A new version was delivered. Open it to keep reviewing; this version's comments are read-only.",
    closed: canReopen ? "This review is closed. Reopen it to keep commenting on this version." : "This review is closed.",
  };
  return (
    <div className="locked">
      <LockIcon />
      <p>{freed ? FREED_LOCKED : text[state] ?? "Comments are locked."}</p>
      {canReopen && <button className="btn" onClick={onReopen}>{sent?.action ?? "Reopen review"}</button>}
    </div>
  );
}
