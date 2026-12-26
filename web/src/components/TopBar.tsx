import { useEffect, useRef, useState, type ReactNode } from "react";
import { FREED_LOCKED } from "../lib/space";
import type { ReviewBundle, ReviewPresence } from "@core/api";
import { isOpenComment } from "@core/review-tally";
import type { Comment, Review } from "@core/schema";
import { filterCounts } from "../lib/comments";
import { hasSomethingToProcess, openWork, pendingCover } from "../lib/videoCover";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { NO_HOVER_QUERY } from "../lib/layout";
import { navigate, onLinkClick } from "../lib/routes";
import { useFrame } from "./AppShell";
import { AgentPresence } from "./AgentPresence";
import { ApproveFinalDialog, TEMPLATE_REQUIRED, useSeen } from "./ApproveFinalDialog";
import { ReopenFinalDialog, type ReopenAction } from "./ReopenFinalDialog";
import { REOPENED, canKeep, stillFinal, unsentCount, unsentText } from "../lib/finalState";

const CHOOSE_FIRST = "Choose a variant first (star one)";
import { BackToIcon, ChevronIcon, HelpIcon, MoreIcon, SendIcon } from "./icons";

interface TopBarProps {
  bundle: ReviewBundle;
  review: Review;
  comments: Comment[];
  live: boolean;
  onProcess: () => void;
  onHelp: () => void;
  /** phone layout: name + version, Live and an overflow menu (everything else lives in it) */
  compact?: boolean;
  /** BL-077: is an agent listening (null until the first answer, or on an older server) */
  presence?: ReviewPresence | null;
}

const STATE_LABEL: Record<Review["state"], string> = {
  reviewing: "Reviewing",
  submitted: "Sent to agent",
  processing: "Processing",
  delivered: "Delivered",
  closed: "Closed",
};

export const APPROVED_AS_FINAL = "Approved as final";
/** BL-105 r2: a review with no open comment (the cover change counts as one) has nothing to send. */
export const NOTHING_TO_PROCESS = "Nothing to send yet: no open comments";

/** BL-100: Process review is only for a review still being worked on; an approved final has nothing left to send. */
export function processState(state: Review["state"], approvedAsFinal: boolean, coverPending = false, somethingToProcess = true, freed = false): { enabled: boolean; title: string } {
  if (freed) return { enabled: false, title: FREED_LOCKED }; // EP-009
  // BL-105: a cover change is a pending change like a comment: it re-enables the send even when the version is an approved final
  if (approvedAsFinal && coverPending && state === "reviewing") return { enabled: true, title: "Send the cover change to the agent" };
  if (approvedAsFinal) return { enabled: false, title: APPROVED_AS_FINAL };
  // BL-105 r2: enabled exactly when there is something to process (an open comment; the cover change is one)
  if (state === "reviewing" && !somethingToProcess && !coverPending) return { enabled: false, title: NOTHING_TO_PROCESS };
  if (state === "reviewing") return { enabled: true, title: "Send everything to the agent" };
  return { enabled: false, title: "This review was already sent" };
}

/** Is the version on screen already registered as an approved final of its piece? (false outside the project frame, and while it is reopened, BL-127) */
export function useApprovedAsFinal(bundle: ReviewBundle): boolean {
  const frame = useFrame();
  const { file } = approvalFileOf(frame?.reviewFile ?? null, bundle);
  return !!file && !!frame?.approvedFiles?.includes(file) && !(frame.finalState?.reopened && frame.finalState.source === file);
}

/**
 * BL-127: "Reopen for changes" / "Keep as final" for the version on screen. `action`: what is offered now (null: it is
 * not the final, or a newer version exists and one of them has to be approved). `standing`: "v03 is still the final",
 * on every version of a piece whose final is reopened.
 */
export function useReopenFinal(bundle: ReviewBundle, comments: Comment[]) {
  const frame = useFrame();
  const [open, setOpen] = useState<ReopenAction | null>(null);
  const isVideo = !bundle.asset;
  const state = isVideo ? frame?.finalState ?? null : null;
  const file = frame?.reviewFile ?? null;
  const isSource = !!state && !!file && state.source === file;
  const action: ReopenAction | null = !isSource || frame?.project?.template !== "v1" ? null : !state.reopened ? "reopen" : canKeep(state) ? "keep" : null;
  const openComments = comments.filter(isOpenComment).length;
  const dialog = open && frame?.project && file ? (
    <ReopenFinalDialog action={open} projectPath={frame.project.path} file={file} version={state?.version ?? null} openComments={openComments} onClose={() => setOpen(null)} onChanged={() => frame.refresh?.()} />
  ) : null;
  return {
    action,
    label: action === "reopen" ? "Reopen for changes" : "Keep as final",
    /** this version is the final, reopened */
    reopened: isSource && !!state.reopened,
    standing: state?.reopened ? stillFinal(state.version) : null,
    ask: () => setOpen(action),
    dialog,
  };
}

/** BL-127: under the top bar, on the desktop and on the phone, while this version is the reopened final. */
export function ReopenedBanner({ bundle, comments }: { bundle: ReviewBundle; comments: Comment[] }) {
  const r = useReopenFinal(bundle, comments);
  if (!r.reopened) return r.dialog; // it may still be saying what is scheduled (BL-134)
  return (
    <div className="banner info reopened-banner" role="status">
      <span><strong>{REOPENED} for changes.</strong> {r.standing} until you approve another version.</span>
      {r.action === "keep" && <button className="btn small" onClick={r.ask}>{r.label}</button>}
      {r.dialog}
    </div>
  );
}

const carriesOf = (b: ReviewBundle) => b.timeline?.cover ?? null;

/** How many comments wait on a final that is not reopened, when Process review is disabled because of it (else 0). */
function useUnsentOnFinal(bundle: ReviewBundle, review: Review, comments: Comment[]): number {
  const approved = useApprovedAsFinal(bundle);
  // a pending cover change keeps Process review enabled on a final (BL-105), and it sends every comment
  return approved && !bundle.asset && review.state === "reviewing" && !pendingCover(comments, carriesOf(bundle)) ? unsentCount(openWork(comments, carriesOf(bundle))) : 0;
}

/**
 * BL-127: next to the disabled Process review (under the top bar on the desktop, above the action bar on the phone): why
 * the comments written on a closed final do not go out, and the way to send them.
 */
export function UnsentOnFinal({ bundle, review, comments }: { bundle: ReviewBundle; review: Review; comments: Comment[] }) {
  const r = useReopenFinal(bundle, comments);
  const n = useUnsentOnFinal(bundle, review, comments);
  if (n === 0 || r.action !== "reopen") return r.dialog; // it may still be saying what is scheduled (BL-134)
  return (
    <div className="banner info unsent-final" role="status">
      <span>{unsentText(n)}</span>
      <button className="btn small" onClick={r.ask}>{r.label}</button>
      {r.dialog}
    </div>
  );
}

export function TopBar({ bundle, review, comments, live, onProcess, onHelp, compact, presence = null }: TopBarProps) {
  const counts = filterCounts(comments);
  const approvedAsFinal = useApprovedAsFinal(bundle);
  const proc = processState(review.state, approvedAsFinal, !!pendingCover(comments, carriesOf(bundle)), hasSomethingToProcess(openWork(comments, carriesOf(bundle))), !!bundle.freed);
  const inFrame = !!useFrame()?.project;
  const reopen = useReopenFinal(bundle, comments);
  const unsent = useUnsentOnFinal(bundle, review, comments);
  if (compact) return <CompactTopBar bundle={bundle} review={review} comments={comments} counts={counts} live={live} onHelp={onHelp} presence={presence} />;
  return (
    <header className={`topbar${inFrame ? " in-frame" : ""}`}>
      <div className="brand" aria-label="Frameback">
        <span className="brand-mark" aria-hidden />
        <span className="brand-name">Frameback</span>
      </div>
      <BackToList />
      <Crumb />
      <VersionSwitcher bundle={bundle} />
      <ReviewStateChip state={review.state} final={approvedAsFinal} standing={reopen.standing} banner={reopen.reopened} />
      {review.round > 1 && <span className="round" title="Feedback rounds on this version: it went up because the review was reopened">Round {review.round}</span>}
      <div className="counts" aria-label="Comment counts">
        <span title="All comments"><b>{counts.all}</b> {counts.all === 1 ? "comment" : "comments"}</span>
        <span title="Waiting on the agent" className={counts.needs_action ? "c-action" : ""}><b>{counts.needs_action}</b> open</span>
        <span title="Prepared by the agent" className={counts.prepared ? "c-prepared" : ""}><b>{counts.prepared}</b> prepared</span>
        <span title="Applied in a render" className={counts.applied ? "c-applied" : ""}><b>{counts.applied}</b> applied</span>
        {counts.needs_info > 0 && <span title="The agent asked a question" className="c-info"><b>{counts.needs_info}</b> need info</span>}
      </div>
      <span className="spacer" />
      <AgentPresence presence={presence} />
      <span className={`live${live ? " on" : ""}`} title={live ? "Live: updates from the agent arrive instantly" : "Reconnecting to the server…"}>
        <i /> {live ? "Live" : "Offline"}
      </span>
      <button className="icon-btn" onClick={onHelp} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)"><HelpIcon /></button>
      {/* the reopened final offers its undo (in the banner) instead of approving the same file again; with unsent comments the notice below offers the reopening */}
      <ApproveFinalButton bundle={bundle} instead={reopen.action === null ? undefined : (reopen.action === "reopen" ? unsent === 0 : review.state !== "reviewing") && (
        <button className="btn big reopen-final" onClick={reopen.ask} title={reopen.action === "reopen" ? "Comment again and have the agent prepare the next version; this one stays the final meanwhile" : "Undo the reopening"}>{reopen.label}</button>
      )} />
      {reopen.dialog}
      <button className="btn primary big" onClick={onProcess} disabled={!proc.enabled} title={proc.title}>
        <SendIcon /> Process review
      </button>
    </header>
  );
}

/** BL-123: the version that is the piece's approved final reads "Final ✓", never its review state ("Reviewing"). */
export function ReviewStateChip({ state, final, standing, banner = false }: { state: Review["state"]; final: boolean; standing: string | null; /** this is the reopened version: the banner below says the rest while it is `reviewing` */ banner?: boolean }) {
  if (final) return <span className="state state-final" title={APPROVED_AS_FINAL}>Final ✓</span>;
  // BL-127: "Reopened" on every version of the piece, with the final that still stands; the review state when it says more
  return (
    <>
      {!(standing && state === "reviewing") && <span className={`state state-${state}`}>{STATE_LABEL[state]}</span>}
      {standing && <span className="state state-reopened" role="note" title={`${REOPENED} · ${standing}`} aria-label={`${REOPENED} · ${standing}`}>{banner && state === "reviewing" ? REOPENED : `${REOPENED} · ${standing}`}</span>}
    </>
  );
}

/**
 * BL-123: back to the list the review was opened from: "← Reviews" (the Review section's list) or the section the review
 * lives in (Publish for a cover). Only inside the project frame.
 */
export function backTarget(frame: ReturnType<typeof useFrame>): { href: string; label: string } | null {
  if (!frame?.project) return null;
  const item = frame.items.find((i) => i.current && i.id !== "home");
  if (!item) return null;
  return { href: item.href, label: item.id === "review" ? "Reviews" : item.label };
}

function BackToList({ compact = false }: { compact?: boolean }) {
  const back = backTarget(useFrame());
  if (!back) return null;
  return (
    <a className={`back-to-list${compact ? " compact" : ""}`} href={back.href} onClick={(e) => onLinkClick(e, back.href)} title={`Back to ${back.label}`} aria-label={`Back to ${back.label}`}>
      <span aria-hidden>←</span> {back.label}
    </a>
  );
}

/** `Project ▸ piece ▾` inside the project frame (BL-046); nothing outside it. The version switcher follows it. */
function Crumb() {
  const frame = useFrame();
  if (!frame?.project) return null;
  const { project, piece, pieces } = frame;
  const current = pieces.find((p) => p.id === piece);
  return (
    <nav className="crumb" aria-label="Breadcrumb">
      <a href={frame.items.find((i) => i.id === "review")?.href ?? frame.homeHref} onClick={(e) => onLinkClick(e, frame.items.find((i) => i.id === "review")?.href ?? frame.homeHref)} title={project.path}>{project.name}</a>
      <span className="crumb-sep" aria-hidden>▸</span>
      {pieces.length > 1 ? (
        <select className="crumb-piece" aria-label="Piece" value={piece ?? ""} onChange={(e) => { const p = pieces.find((x) => x.id === e.target.value); if (p) navigate(p.href); }}>
          {pieces.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
      ) : (
        <span className="crumb-piece-label">{current?.label ?? piece ?? "video"}</span>
      )}
      <span className="crumb-sep" aria-hidden>▸</span>
    </nav>
  );
}

function VersionSwitcher({ bundle }: { bundle: ReviewBundle }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);

  const many = bundle.versions.length > 1;
  return (
    <div className="versions" ref={ref}>
      <button className="video-name" onClick={() => many && setOpen((o) => !o)} aria-haspopup={many ? "listbox" : undefined} aria-expanded={many ? open : undefined} disabled={!many} title={bundle.videoName}>
        <span className="name">{bundle.videoName}</span>
        {many && <ChevronIcon />}
      </button>
      {open && (
        <ul className="menu" role="listbox" aria-label="Versions">
          {bundle.versions.map((v) => (
            <li key={v.name} role="option" aria-selected={v.isCurrent}>
              {v.isCurrent || !v.rid ? (
                <span className={`menu-item${v.isCurrent ? " current" : " disabled"}`} title={v.rid ? undefined : "Not opened in Frameback yet. Run `frameback open` on it."}>
                  {v.name}{v.isCurrent ? " · current" : " · not opened"}
                </span>
              ) : (
                <a className="menu-item" href={`/?r=${encodeURIComponent(v.rid)}`}>{v.name}</a>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * BL-051: "Approve as final" for the owner inside the project frame (never for a reviewer, who has no frame). A
 * project without the template shows it disabled with "Adopt the template first".
 */
export function approvalFileOf(reviewFile: string | null, bundle: ReviewBundle): { file: string | null; needsChoice: boolean } {
  const set = bundle.asset?.kind === "image-set" ? bundle.asset : null;
  if (!set || !reviewFile) return { file: reviewFile, needsChoice: false };
  // BL-096: a cover review approves the CHOSEN variant (same folder as the primary file), never the primary by accident
  const v = set.choice ? set.variants.find((x) => x.id === set.choice!.variant && !x.missing) : null;
  if (!v) return { file: reviewFile, needsChoice: true };
  const i = reviewFile.lastIndexOf("/");
  return { file: `${i >= 0 ? reviewFile.slice(0, i + 1) : ""}${v.name}`, needsChoice: false };
}

const REQUEST_FULL_QUALITY = "Approve · request full quality";

function useApproveFinal(bundle: ReviewBundle) {
  const frame = useFrame();
  const [open, setOpen] = useState(false);
  const project = frame?.project;
  const { file, needsChoice } = approvalFileOf(frame?.reviewFile ?? null, bundle);
  const available = !!project && !!file;
  const enabled = available && project!.template === "v1" && !needsChoice;
  const hint = needsChoice ? CHOOSE_FIRST : TEMPLATE_REQUIRED;
  const seen = useSeen(project?.path, file, enabled && !bundle.asset);
  const dialog = open && project && file ? (
    <ApproveFinalDialog projectPath={project.path} file={file} seen={seen} onClose={() => setOpen(false)} onApproved={() => frame?.refresh?.()} />
  ) : null;
  // approving a live version or a draft does not make it final: it asks for the full-quality render (BL-164, BL-169)
  const asks = !!bundle.live || bundle.timeline?.quality?.trim().toLowerCase() === "draft";
  return { available, enabled, hint, asks, label: asks ? REQUEST_FULL_QUALITY : "Approve as final", open: () => setOpen(true), dialog };
}

/** Also the cover-variants view's own control (BL-105 r2), outside any top bar. */
export function ApproveFinalButton({ bundle, instead }: { bundle: ReviewBundle; /** BL-127: what to offer in its place (the final can be reopened) */ instead?: ReactNode }) {
  const a = useApproveFinal(bundle);
  const approved = useApprovedAsFinal(bundle);
  if (!a.available) return null;
  // BL-107: the version that already is the final is not offered again
  // (the dialog stays mounted: it shows the result after the approval is registered)
  return (
    <>
      {instead !== undefined ? instead : approved ? <span className="approved-final-note" role="status">{APPROVED_AS_FINAL}</span> : (
        <button className="btn ok big approve-final" onClick={a.open} disabled={!a.enabled} title={!a.enabled ? a.hint : a.asks ? "Ask the agent for the full-quality render of this edit" : "Copy this version to the project's final folder"}>
          {a.label}
        </button>
      )}
      {a.dialog}
    </>
  );
}

// ------------------------------------------------------------------ phone layout ----

function CompactTopBar({ bundle, review, comments, counts, live, onHelp, presence }: {
  bundle: ReviewBundle;
  review: Review;
  comments: Comment[];
  counts: ReturnType<typeof filterCounts>;
  live: boolean;
  onHelp: () => void;
  presence: ReviewPresence | null;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const touch = useMediaQuery(NO_HOVER_QUERY);
  const frame = useFrame();
  const approve = useApproveFinal(bundle);
  const approvedAsFinal = useApprovedAsFinal(bundle);
  const reopen = useReopenFinal(bundle, comments);

  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);

  return (
    <header className={`topbar compact${frame ? " in-frame" : ""}`}>
      {frame && (backTarget(frame) ? <BackToList compact /> : (
        <a className="icon-btn back-home" href={frame.homeHref} onClick={(e) => onLinkClick(e, frame.homeHref)} aria-label="Projects" title="Projects"><BackToIcon /></a>
      ))}
      <span className="brand-mark" aria-label="Frameback" role="img" />
      <VersionSwitcher bundle={bundle} />
      <span className="spacer" />
      <AgentPresence presence={presence} compact />
      <span className={`live${live ? " on" : ""}`} title={live ? "Live: updates from the agent arrive instantly" : "Reconnecting to the server…"}>
        <i /> {live ? "Live" : "Offline"}
      </span>
      <div className="overflow" ref={ref}>
        <button className="icon-btn" onClick={() => setOpen((o) => !o)} aria-label="More" aria-haspopup="menu" aria-expanded={open}><MoreIcon /></button>
        {open && (
          <div className="menu overflow-menu" role="menu" aria-label="More">
            <div className="overflow-status">
              <ReviewStateChip state={review.state} final={approvedAsFinal} standing={reopen.standing} banner={reopen.reopened} />
              {review.round > 1 && <span className="round">Round {review.round}</span>}
            </div>
            {presence && <div className="overflow-presence"><AgentPresence presence={presence} inline /></div>}
            <dl className="overflow-counts" aria-label="Comment counts">
              <div><dt>Comments</dt><dd>{counts.all}</dd></div>
              <div><dt>Open</dt><dd className={counts.needs_action ? "c-action" : ""}>{counts.needs_action}</dd></div>
              <div><dt>Prepared</dt><dd className={counts.prepared ? "c-prepared" : ""}>{counts.prepared}</dd></div>
              <div><dt>Applied</dt><dd className={counts.applied ? "c-applied" : ""}>{counts.applied}</dd></div>
              {counts.needs_info > 0 && <div><dt>Need info</dt><dd className="c-info">{counts.needs_info}</dd></div>}
            </dl>
            {frame && frame.mode === "none" && frame.items.map((it) => (
              <a key={it.id} className="menu-item" role="menuitem" href={it.href} aria-current={it.current ? "page" : undefined} onClick={(e) => { setOpen(false); onLinkClick(e, it.href); }}>
                <it.icon /> {it.label}
              </a>
            ))}
            {reopen.action && (
              <button className="menu-item" role="menuitem" onClick={() => { setOpen(false); reopen.ask(); }}>↺ {reopen.label}</button>
            )}
            {approve.available && !approvedAsFinal && !reopen.action && (
              <button className="menu-item" role="menuitem" disabled={!approve.enabled} onClick={() => { setOpen(false); approve.open(); }} title={approve.enabled ? undefined : approve.hint}>
                ✓ {approve.enabled ? approve.label : `${approve.label} · ${approve.hint}`}
              </button>
            )}
            {!touch && (
              <button className="menu-item" role="menuitem" onClick={() => { setOpen(false); onHelp(); }}>
                <HelpIcon /> Keyboard shortcuts
              </button>
            )}
          </div>
        )}
      </div>
      {approve.dialog}
      {reopen.dialog}
    </header>
  );
}
