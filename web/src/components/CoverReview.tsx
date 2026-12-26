/**
 * Covers side by side (EP-004 P3, BL-059): the view of an image-set review (`review.subject.kind === "image-set"`).
 *
 * Desktop / tablet: every variant of the version in one row at the same height; drag on a cover = region, click = point
 * (comment anchored to `target{kind:image,id,variant}` + `region`, never a time); ★ chooses a variant (one per review);
 * "More like B" / "Ask for variants" is a composer preset that sends a `request {kind:"variants", count, basedOn}`; a
 * Feed view shows the covers at their real feed size. Format and version selectors; earlier versions are read only.
 * Phone portrait: a 2-column grid; a tap opens the variant full screen with the comments sheet (EP-003 pattern) and the
 * BL-029 r2 region flow (draw → Comment / Redraw / Cancel → composer that minimizes to a pill). Phone landscape: the
 * same-height row with the comments as a side panel.
 */
import { FREED_LOCKED } from "../lib/space";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReviewBundle, ReviewableVideo } from "@core/api";
import { CHOSEN_NOT_FINAL } from "@core/board";
import type { Comment, CommentPatch, CommentRequest, HumanStatus, Region, Review } from "@core/schema";
import { api } from "../api/client";
import type { ReviewApi } from "../hooks/useReview";
import { useToasts } from "../hooks/useToasts";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { usePhoneLayout } from "../hooks/usePhoneLayout";
import { MOBILE_QUERY } from "../lib/layout";
import type { Draft } from "../lib/anchor";
import { isAdjustingRegion, regionPhase, type RegionEvent, type RegionPhase } from "../lib/regionDraft";
import type { SheetSnap } from "../lib/sheet";
import { formatRoute, navigate, onLinkClick } from "../lib/routes";
import {
  ARTIFACT_LABEL, ARTIFACT_SHORT, IMAGE_ARTIFACT_IDS, canCommentOn, formatChoices, imageAnchor, imageTarget, isImageArtifact, isLatestVersion, latestVersion,
  presetBody, type VariantsRequest, variantOf, variantsRequest, versionLabel, VARIANTS_MAX, VARIANTS_MIN, VARIANTS_DEFAULT,
} from "../lib/coverReview";
import type { ImageArtifactId } from "../lib/feedPreview";
import { Composer, type ComposerPayload } from "./Composer";
import { CommentsPanel } from "./CommentsPanel";
import { Sheet, type SheetTab } from "./Sheet";
import { ApproveFinalButton, useApprovedAsFinal } from "./TopBar";
import { useFrame } from "./AppShell";
import { BackToIcon, CommentIcon, LockIcon } from "./icons";
import { CompareRow, FullStage, RegionBar } from "./CoverReviewParts";
import { CoverReviewFeed } from "./CoverReviewFeed";
import { usePresence } from "../hooks/usePresence";
import { commentNote, commentStep, liveLine, openReviewAsk, reviewAsks } from "../lib/requestLive";
import { DuplicateNotice, LiveRequestItem } from "./LiveRequest";
import { FreedNotice } from "./FreeSpace";
import "./CoverReview.css";

interface Props {
  rid: string;
  bundle: ReviewBundle;
  review: Review;
  comments: Comment[];
  /** kept for the caller (App passes it to every review view); the cover view shows no live/agent status (BL-105 r2) */
  live: boolean;
  api: ReviewApi;
}

type Mode = "compare" | "feed";
/** Covers have no frame rate; the comment components still take one (only for timed comments, which never happen here). */
const NO_FPS = 30;
const GENERAL_LABEL = "Whole set";
const PREV = "\u0000previous";
const NEXT = "\u0000next";

export function CoverReview({ rid, bundle: loaded, review, comments, api: store }: Props) {
  const toasts = useToasts();
  const frame = useFrame();
  // BL-156: what is chosen here is in the review at once, and the bundle is not read again for it: without this, "Approve as final" waits for a reload
  const bundle = useMemo<ReviewBundle>(() => (loaded.asset?.kind === "image-set" ? { ...loaded, asset: { ...loaded.asset, choice: review.choice ?? null } } : loaded), [loaded, review.choice]);
  const asset = bundle.asset?.kind === "image-set" ? bundle.asset : null;
  const subject = review.subject?.kind === "image-set" ? review.subject : null;
  const artifact: ImageArtifactId = isImageArtifact(asset?.artifact) ? asset!.artifact : isImageArtifact(subject?.artifact) ? subject!.artifact : "cover-9x16";
  const variants = asset?.variants ?? [];
  const { landscape, keyboardOpen } = usePhoneLayout();
  const phone = useMediaQuery(MOBILE_QUERY) || landscape;
  const latest = isLatestVersion(bundle.versions, !!bundle.next);
  const newest = latestVersion(bundle.versions);
  const editable = canCommentOn(review.state, latest) && !bundle.freed;
  const canChoose = latest;
  const chosen = review.choice?.variant ?? null;

  const [mode, setMode] = useState<Mode>("compare");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [request, setRequest] = useState<VariantsRequest | null>(null);
  const [preset, setPreset] = useState("");
  const [focusId, setFocusId] = useState<string | null>(null);
  const [full, setFull] = useState<string | null>(null);
  const [rphase, setRphase] = useState<RegionPhase>("idle");
  const rdo = useCallback((e: RegionEvent) => setRphase((p) => regionPhase(p, e)), []);
  const [sheetSnap, setSheetSnap] = useState<SheetSnap>("peek");
  const [hideResolved, setHideResolved] = useState(false);
  const counter = useRef(0);
  const body = useRef("");
  // BL-114: the variants asks of this review, live where they were made; an open one is not asked again by default
  const presence = usePresence(rid, comments.length);
  const listening = presence?.status === "listening" ? true : presence?.status === "none" ? false : null;
  const asks = useMemo(() => reviewAsks(comments).slice(0, 3), [comments]);
  const [dupAsk, setDupAsk] = useState<{ twin: Comment; basedOn: string | null } | null>(null);
  const sending = useRef(false);
  const armedAt = useRef(0);

  useEffect(() => { document.title = `${ARTIFACT_LABEL[artifact]} ${versionLabel(review.id)} · Frameback`; }, [artifact, review.id]);
  // a variant that vanished from the set (refresh) closes its full screen
  useEffect(() => { if (full && !variants.some((v) => v.id === full)) setFull(null); }, [full, variants]);

  const draftVariant = draft && draft.scope !== "video" ? draft.target?.variant ?? null : null;
  const canReopen = !bundle.freed && review.state !== "reviewing" && !((review.state === "delivered" || review.state === "closed") && bundle.next);
  const lockedHint = () => toasts.info(bundle.freed ? FREED_LOCKED : !latest ? "This is an earlier version: it is read only." : canReopen ? "Comments are locked. Use “Add more feedback” to comment again." : "Comments are locked for this review.");

  // ---- drafts
  const newVariantDraft = (variant: string, region: Region | null): Draft => ({ id: ++counter.current, start: 0, end: null, entity: null, region, target: imageTarget(artifact, variant), timeless: true, scope: null });
  const onVariant = (d: Draft, variant: string, region: Region | null): Draft => ({ ...d, scope: null, target: imageTarget(artifact, variant), region, timeless: true });

  /** a comment on `variant` (with a region or the whole cover); an open draft keeps its text and moves there */
  const startOn = (variant: string, region: Region | null) => {
    if (!editable) { lockedHint(); return; }
    setDraft((d) => (d ? onVariant(d, variant, region) : newVariantDraft(variant, region)));
    if (request && request.basedOn && request.basedOn !== variant) setRequest(variantsRequest(request.count, variant));
  };

  const onRegion = (variant: string, region: Region) => {
    if (!editable) { lockedHint(); return; }
    if (!phone) { startOn(variant, region); rdo("comment"); return; }
    // phone (BL-029 r2): the region stays with handles and a bar; the composer opens on "Comment"
    const same = draft && draftVariant === variant;
    setDraft((d) => (d ? onVariant(d, variant, region) : newVariantDraft(variant, region)));
    rdo(same && draft?.region ? "adjust" : "draw");
  };

  const commentOn = (variant: string) => {
    startOn(variant, null);
    if (editable) rdo("comment");
  };

  const startGeneral = () => {
    if (!editable) { lockedHint(); return; }
    setDraft((d) => (d ? { ...d, scope: "video", target: null, region: null } : { id: ++counter.current, start: 0, end: null, entity: null, region: null, target: null, timeless: true, scope: "video" }));
    rdo("comment");
  };

  /** "Ask for variants" preset: a fresh composer with the request and a starting text (`anyway`: past an open twin) */
  const askVariants = (basedOn: string | null, anyway = false) => {
    if (!editable) { lockedHint(); return; }
    const twin = anyway ? null : openReviewAsk(comments);
    if (twin) { setDupAsk({ twin, basedOn }); return; }
    setDupAsk(null);
    setRequest(variantsRequest(VARIANTS_DEFAULT, basedOn));
    setPreset(presetBody(VARIANTS_DEFAULT, basedOn));
    setDraft(basedOn ? newVariantDraft(basedOn, null) : { id: ++counter.current, start: 0, end: null, entity: null, region: null, target: null, timeless: true, scope: "video" });
    rdo("comment");
  };

  const cancel = () => {
    body.current = "";
    setDraft(null);
    setRequest(null);
    setPreset("");
    rdo("end");
  };
  const redraw = () => { setDraft(null); rdo("redraw"); };

  // ---- mutations
  const guard = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    try { return await fn(); } catch (err) { toasts.error(err); return undefined; }
  };
  const send = async (payload: ComposerPayload) => {
    if (!draft || sending.current) return; // BL-114: a double tap sends one comment
    sending.current = true;
    try { await sendOnce(payload); } finally { sending.current = false; }
  };
  const sendOnce = async (payload: ComposerPayload) => {
    if (!draft) return;
    const variant = draft.scope === "video" ? null : draft.target?.variant ?? null;
    const anchor = imageAnchor(artifact, variant, variant ? draft.region : null);
    const created = await guard(() => api.createComment(rid, { comment: { anchor, ...payload, ...(request ? { request } : {}) } }));
    if (created) {
      store.applyComment(created);
      cancel();
      setFocusId(created.id);
      toasts.info(request ? `Asked for ${request.count} more variant${request.count === 1 ? "" : "s"}. The agent can see it now.` : `Comment ${created.id} sent. The agent can see it now.`);
    }
  };
  const choose = async (variant: string) => {
    if (!canChoose) return;
    const next = chosen === variant ? null : variant;
    const r = await guard(() => api.choose(rid, next));
    if (r) { store.applyReview(r); frame?.refresh?.(); toasts.info(next ? `★ ${next.toUpperCase()} ${CHOSEN_NOT_FINAL}.` : "Choice cleared."); }
  };
  const patch = async (id: string, p: CommentPatch) => { const c = await guard(() => api.patchComment(rid, id, p)); if (c) store.applyComment(c); };
  const remove = async (id: string) => { const c = await guard(() => api.deleteComment(rid, id)); if (c) store.applyComment(c); };
  const status = async (id: string, s: HumanStatus) => { const c = await guard(() => api.setStatus(rid, id, s)); if (c) store.applyComment(c); };
  const reply = async (id: string, text: string, about?: { path: string }) => { const c = await guard(() => api.reply(rid, id, text, about)); if (c) store.applyComment(c); };
  const reopen = async () => { const r = await guard(() => api.reopen(rid)); if (r) store.applyReview(r); };

  const focusComment = (c: Comment) => {
    setFocusId(c.id);
    const v = variantOf(c);
    if (!v) return;
    setMode("compare");
    if (phone && !landscape) { setFull(v); return; }
    requestAnimationFrame(() => document.querySelector(`.cr-compare [data-variant="${v}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" }));
  };

  // ---- keyboard: Esc never throws away typed text on the first press
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    if (e.key !== "Escape" || document.querySelector('[aria-modal="true"]')) return;
    const t = e.target as HTMLElement;
    const typing = t.matches("input, textarea, select, [contenteditable='true']");
    if (draft && body.current.trim()) {
      e.preventDefault();
      if (typing) t.blur();
      else if (Date.now() - armedAt.current < 2500) { armedAt.current = 0; cancel(); }
      else { armedAt.current = Date.now(); toasts.info("Press Esc again to discard this comment."); }
      return;
    }
    if (draft) { e.preventDefault(); cancel(); return; }
    if (full) { e.preventDefault(); setFull(null); }
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);
  const setBody = useCallback((t: string) => { body.current = t; }, []);

  // ---- composer (+ the variants request row)
  const requestRow = editable && draft ? (
    request ? (
      <div className="cr-request" role="group" aria-label="Ask for more variants" data-request-row>
        <span className="anchor-chip-label">Ask for</span>
        <span className="cr-stepper">
          <button type="button" onClick={() => setRequest(variantsRequest(request.count - 1, request.basedOn ?? null))} disabled={request.count <= VARIANTS_MIN} aria-label="Fewer variants">−</button>
          <output aria-label="Number of variants" data-request-count>{request.count}</output>
          <button type="button" onClick={() => setRequest(variantsRequest(request.count + 1, request.basedOn ?? null))} disabled={request.count >= VARIANTS_MAX} aria-label="More variants">+</button>
        </span>
        <span>more {request.count === 1 ? "variant" : "variants"} based on</span>
        <select
          value={request.basedOn ?? ""} aria-label="Based on"
          onChange={(e) => {
            const b = e.target.value || null;
            setRequest(variantsRequest(request.count, b));
            setDraft((d) => d && (b ? onVariant(d, b, draftVariant === b ? d.region : null) : { ...d, scope: "video", target: null, region: null }));
          }}
        >
          <option value="">any (the agent picks)</option>
          {variants.filter((v) => !v.missing).map((v) => <option key={v.id} value={v.id}>{v.id.toUpperCase()}</option>)}
        </select>
        <button type="button" className="chip-x" onClick={() => setRequest(null)} aria-label="Do not ask for variants">×</button>
      </div>
    ) : (
      <button type="button" className="link small cr-request-add" onClick={() => setRequest(variantsRequest(VARIANTS_DEFAULT, draftVariant))}>+ Also ask for more variants</button>
    )
  ) : null;

  const composer = !editable ? (
    latest ? <LockedNote state={review.state} freed={!!bundle.freed} canReopen={canReopen} onReopen={reopen} /> : <EarlierNote newest={newest} />
  ) : draft && !(phone && isAdjustingRegion(rphase)) ? (
    <Composer
      key={draft.id}
      draft={draft}
      fps={NO_FPS}
      timeline={null}
      onChange={setDraft}
      onSend={send}
      onCancel={cancel}
      onBody={setBody}
      compact={phone}
      minimized={phone && rphase === "minimized"}
      onMinimize={() => rdo("minimize")}
      onRestore={() => rdo("restore")}
      initialBody={preset}
      generalLabel={GENERAL_LABEL}
      placeholder={draft.scope === "video" ? "What should change across every variant? (text, colors, framing…)" : "What should change on this cover? Be specific — the agent sees the region and this text."}
      extra={requestRow}
    />
  ) : null;

  const commentsPanel = (
    <CommentsPanel
      rid={rid}
      comments={comments}
      fps={NO_FPS}
      state={review.state}
      focusId={focusId}
      composer={phone && editable ? null : composer}
      hideResolvedOnTimeline={hideResolved}
      onHideResolvedOnTimeline={setHideResolved}
      draftId={editable && draft ? draft.id : null}
      onFocus={focusComment}
      onPatch={patch}
      onDelete={remove}
      onStatus={status}
      onReply={reply}
      embedded={phone}
      script={null}
      onGeneralComment={editable ? startGeneral : undefined}
      generalLabel={GENERAL_LABEL}
      emptyHint={<CoversEmpty editable={editable} phone={phone && !landscape} />}
    />
  );
  const sheetTabs: SheetTab[] = [{ id: "comments", label: "Comments", badge: comments.length, render: () => commentsPanel }];

  const cardActions = {
    canChoose, editable,
    onChoose: (v: string) => void choose(v),
    onComment: commentOn,
    onAsk: (v: string) => askVariants(v),
    onOpen: (v: string) => { setFull(v); setSheetSnap("peek"); },
    onRegion,
  };
  const empty = variants.length === 0;
  const content = mode === "feed" && !empty
    ? <CoverReviewFeed artifact={artifact} variants={variants} chosen={chosen} />
    : empty
      ? <p className="muted cr-empty">The agent has not produced covers for this piece yet.</p>
      : (
        <CompareRow
          {...cardActions}
          variants={variants} artifact={artifact} comments={comments} focusId={focusId} hideResolved={hideResolved}
          chosen={chosen} draftVariant={draftVariant} draftRegion={draft?.region ?? null}
          grid={phone && !landscape}
          tapOpen={phone}
        />
      );

  const askTitleOf = (c: Comment) => {
    const r = c.request;
    if (r?.kind !== "variants") return "Request";
    return `${r.count} more ${r.count === 1 ? "variant" : "variants"}${r.basedOn ? ` like ${r.basedOn.toUpperCase()}` : ""}`;
  };
  const seeAsk = (c: Comment) => { setDupAsk(null); focusComment(c); if (phone) setSheetSnap("half"); };
  const askStrip = (dupAsk || asks.length > 0) ? (
    <section className="cr-asks" aria-label="Your asks to the agent" data-review-asks>
      {dupAsk ? (
        <DuplicateNotice
          title={askTitleOf(dupAsk.twin)} step={commentStep(dupAsk.twin.agent?.status, dupAsk.twin.human.status)}
          line={liveLine(commentStep(dupAsk.twin.agent?.status, dupAsk.twin.human.status), listening, commentNote(dupAsk.twin))}
          onSee={() => seeAsk(dupAsk.twin)} onAnyway={() => askVariants(dupAsk.basedOn, true)}
        />
      ) : (
        <ul className="live-req-list" aria-live="polite">
          {asks.map((c) => {
            const step = commentStep(c.agent?.status, c.human.status);
            return (
              <LiveRequestItem
                key={c.id} id={c.id} title={askTitleOf(c)} step={step}
                line={liveLine(step, listening, step === "done" || step === "declined" ? commentNote(c) : null)}
                highlight={focusId === c.id}
                meta={c.agent?.status === "needs_info" ? "The agent asked something: see the comment." : null}
              />
            );
          })}
        </ul>
      )}
    </section>
  ) : null;

  const toolbar = (
    <CoverToolbar
      bundle={bundle} artifact={artifact} mode={mode} onMode={setMode} compact={phone}
      editable={editable} onAsk={() => askVariants(null)} onGeneral={startGeneral}
      extra={landscape ? (
        <>
          <button className={`icon-btn ls-comments${sheetSnap !== "peek" ? " on" : ""}`} onClick={() => setSheetSnap((s) => (s === "peek" ? "half" : "peek"))} aria-expanded={sheetSnap !== "peek"} aria-label="Comments">
            <CommentIcon />{comments.length > 0 && <span className="count">{comments.length}</span>}
          </button>
        </>
      ) : undefined}
    />
  );

  // the top bar names the artifact + version ("Cover 9:16 · v02"), not the long file name of variant a
  const topBundle = useMemo(() => ({ ...bundle, videoName: `${ARTIFACT_LABEL[artifact]} · ${versionLabel(review.id)}` }), [bundle, artifact, review.id]);
  const banner = <>{bundle.freed && <FreedNotice freed={bundle.freed} what="image" />}<CoverBanner rid={rid} review={review} bundle={bundle} latest={latest} newest={newest} onReopen={reopen} /></>;
  const fullV = phone && full ? variants.find((v) => v.id === full) ?? null : null;
  const classes = `app cr-app${phone ? " is-mobile" : ""}${landscape ? " is-landscape" : ""}${keyboardOpen ? " kb-open" : ""}${phone && !landscape && sheetSnap === "full" ? " sheet-full" : ""}`;

  let page: React.ReactNode;
  if (fullV) {
    // phone: one variant full screen + the comments sheet
    const drafting = draftVariant === fullV.id;
    const L = fullV.id.toUpperCase();
    page = (
      <div className={`cr-full${landscape ? " side" : ""}`} data-full={fullV.id}>
        <header className="cr-full-head">
          <button className="icon-btn" onClick={() => { if (isAdjustingRegion(rphase)) cancel(); setFull(null); }} aria-label="Back to all variants"><BackToIcon /></button>
          <strong className="cr-full-title">{L}</strong>
          <span className="muted cr-full-name">{ARTIFACT_LABEL[artifact]} · {versionLabel(review.id)}</span>
          <span className="spacer" />
          <button type="button" className={`btn small cr-star${chosen === fullV.id ? " on" : ""}`} aria-pressed={chosen === fullV.id} disabled={!canChoose || fullV.missing} onClick={() => void choose(fullV.id)} data-choose={fullV.id}>
            {chosen === fullV.id ? "★ Chosen" : "☆ Choose"}
          </button>
          <button type="button" className="btn small" disabled={!editable || fullV.missing} onClick={() => askVariants(fullV.id)} data-ask-variant={fullV.id}>More like {L}</button>
          {landscape && (
            <button className={`icon-btn ls-comments${sheetSnap !== "peek" ? " on" : ""}`} onClick={() => setSheetSnap((s) => (s === "peek" ? "half" : "peek"))} aria-label="Comments">
              <CommentIcon />{comments.length > 0 && <span className="count">{comments.length}</span>}
            </button>
          )}
        </header>
        {dupAsk && askStrip}
        <div className="cr-full-body">
          <FullStage
            v={fullV} artifact={artifact} comments={comments} focusId={focusId} hideResolved={hideResolved}
            draftRegion={drafting ? draft?.region ?? null : null} editable={editable}
            onRegion={(r) => onRegion(fullV.id, r)}
            bar={editable && drafting && isAdjustingRegion(rphase) ? <RegionBar region={draft?.region ?? null} onComment={() => rdo("comment")} onRedraw={redraw} onCancel={cancel} /> : null}
          />
          <Sheet label="Review panels" tabs={sheetTabs} snap={sheetSnap} onSnap={setSheetSnap} side={landscape} />
        </div>
        {!landscape && (
          <nav className="action-bar" aria-label="Review actions">
            <button className="btn primary big" onClick={() => (editable ? commentOn(fullV.id) : lockedHint())} disabled={fullV.missing} data-comment-variant={fullV.id}>
              <CommentIcon /> Comment on {L}
            </button>
          </nav>
        )}
      </div>
    );
  } else if (phone) {
    page = (
      <>
        <CoverHeader bundle={topBundle} title={topBundle.videoName} compact />
        {banner}
        <div className="cr-mbody">
          <main className="cr-main">{toolbar}{askStrip}{content}</main>
          <Sheet label="Review panels" tabs={sheetTabs} snap={sheetSnap} onSnap={setSheetSnap} side={landscape} />
        </div>
        {!landscape && (
          <nav className="action-bar" aria-label="Review actions">
            <button className="btn primary big" onClick={startGeneral} aria-label="General comment" data-general-comment>
              <CommentIcon /> + General comment
            </button>
          </nav>
        )}
      </>
    );
  } else {
    page = (
      <>
        <CoverHeader bundle={topBundle} title={topBundle.videoName} />
        {banner}
        <div className="cr-body">
          <main className="cr-main">{toolbar}{askStrip}{content}</main>
          {commentsPanel}
        </div>
      </>
    );
  }

  return (
    <div className={classes} style={landscape ? ({ "--ls-panel-w": "min(42vw, 360px)" } as React.CSSProperties) : undefined} data-cover-review={artifact}>
      {page}
      {/* phone: the composer portals to its own surface (BL-030 r2); mounted here so no sheet change unmounts it */}
      {phone && editable && composer}
    </div>
  );
}

// ------------------------------------------------------------------ header ----

/**
 * BL-105 r2: the cover-variants view has its own header, never the video review's top bar: no Process review, no review
 * state or comment counts, no video version navigation. Only back to Publish, what is on screen, and Approve as final (★
 * choose lives on each cover). A ★ choice is sent to the agent from the piece's VIDEO review, as its cover change
 * (PROTOCOL §10.10); comments on the covers reach a listening agent the moment they are saved.
 */
function CoverHeader({ bundle, title, compact = false }: { bundle: ReviewBundle; title: string; compact?: boolean }) {
  const frame = useFrame();
  const project = frame?.project?.path ?? null;
  const back = project ? formatRoute(project, "publish", frame?.piece ? [frame.piece] : []) : null;
  return (
    <header className={`cr-header${compact ? " compact" : ""}`} data-cover-header>
      {back && <a className="btn small cr-back" href={back} onClick={(e) => onLinkClick(e, back)}>‹ Publish</a>}
      <strong className="cr-header-title">{title}</strong>
      <span className="spacer" />
      <ApproveFinalButton bundle={bundle} />
    </header>
  );
}

// ------------------------------------------------------------------ toolbar ----

/** Format ▾ · Version ▾ · Compare | Feed · Ask for variants · General comment. */
function CoverToolbar({ bundle, artifact, mode, onMode, compact, editable, onAsk, onGeneral, extra }: {
  bundle: ReviewBundle;
  artifact: ImageArtifactId;
  mode: Mode;
  onMode: (m: Mode) => void;
  compact: boolean;
  editable: boolean;
  onAsk: () => void;
  onGeneral: () => void;
  extra?: React.ReactNode;
}) {
  const formats = useFormats(bundle.rid, artifact);
  const go = (rid: string) => navigate(`${location.pathname}?r=${encodeURIComponent(rid)}`);
  const listed = (name: string) => bundle.versions.some((v) => v.name === name);
  const showPrev = !!bundle.previous && !listed(bundle.previous.name);
  const showNext = !!bundle.next && !listed(bundle.next.name);
  const openFormat = async (a: ImageArtifactId) => {
    const row = formats.rows[a];
    if (!row || !formats.project) return;
    try {
      go(row.rid ?? (await api.openReview({ path: formats.project, file: row.file })).rid);
    } catch { /* the selector stays where it was */ }
  };
  return (
    <div className="cr-toolbar" role="toolbar" aria-label="Covers">
      <label className="cr-select">
        <span className="sr-only">Format</span>
        <select value={artifact} onChange={(e) => void openFormat(e.target.value as ImageArtifactId)} aria-label="Format" disabled={!formats.project}>
          {IMAGE_ARTIFACT_IDS.map((a) => (
            <option key={a} value={a} disabled={a !== artifact && !formats.rows[a]}>
              {compact ? ARTIFACT_SHORT[a] : ARTIFACT_LABEL[a]}{a !== artifact && formats.project && !formats.rows[a] ? (compact ? " —" : " — not produced") : ""}
            </option>
          ))}
        </select>
      </label>
      <label className="cr-select">
        <span className="sr-only">Version</span>
        <select
          aria-label="Version" value={bundle.versions.find((v) => v.isCurrent)?.name ?? ""} disabled={bundle.versions.length + (showPrev ? 1 : 0) + (showNext ? 1 : 0) < 2}
          onChange={(e) => {
            // the previous / next version found by name (also in anteriores/): the server registers it and redirects
            if (e.target.value === PREV || e.target.value === NEXT) { const to = e.target.value === PREV ? bundle.previous : bundle.next; if (to) location.assign(to.url); return; }
            const v = bundle.versions.find((x) => x.name === e.target.value);
            if (v?.rid && !v.isCurrent) go(v.rid);
          }}
        >
          {showPrev && <option value={PREV}>{versionLabel(bundle.previous!.name)}{compact ? "" : " · read only"}</option>}
          {bundle.versions.length === 0 && <option value="">{versionLabel(bundle.review.id)}</option>}
          {bundle.versions.map((v, i) => (
            <option key={v.name} value={v.name} disabled={!v.rid && !v.isCurrent}>
              {versionLabel(v.name)}{compact ? "" : i < bundle.versions.length - 1 || (v.isCurrent && bundle.next) ? " · read only" : " · current"}{!v.rid && !v.isCurrent && !compact ? " · not opened" : ""}
            </option>
          ))}
          {showNext && <option value={NEXT}>{versionLabel(bundle.next!.name)}{compact ? "" : " · current"}</option>}
        </select>
      </label>
      <div className="seg cr-mode" role="group" aria-label="View">
        <button type="button" className={mode === "compare" ? "on" : ""} aria-pressed={mode === "compare"} onClick={() => onMode("compare")}>Compare</button>
        <button type="button" className={mode === "feed" ? "on" : ""} aria-pressed={mode === "feed"} onClick={() => onMode("feed")}>Feed</button>
      </div>
      <span className="spacer" />
      {!compact && editable && <button type="button" className="btn small" onClick={onGeneral} data-general-comment>+ General comment</button>}
      {editable && (
        <button type="button" className="btn small primary cr-ask" onClick={onAsk} title="Ask the agent for more variants" data-ask-variants>
          {compact ? "+ Variants" : "Ask for variants"}
        </button>
      )}
      {extra}
    </div>
  );
}

/** The other image artifacts of this piece (owner inside the project frame; a reviewer sees only their review). */
function useFormats(rid: string, artifact: ImageArtifactId): { project: string | null; rows: Partial<Record<ImageArtifactId, ReviewableVideo>> } {
  const frame = useFrame();
  const project = frame?.project?.path ?? null;
  const [rows, setRows] = useState<Partial<Record<ImageArtifactId, ReviewableVideo>>>({});
  const piece = frame?.piece ?? null;
  useEffect(() => {
    if (!project) return;
    let cancelled = false;
    api.project(project).then((d) => {
      if (cancelled) return;
      // the piece of this review (its own row), else the frame's
      const own = (d.reviewables ?? []).find((r) => r.rid === rid)?.piece ?? piece;
      setRows(own ? formatChoices(d.reviewables ?? [], own) : {});
    }, () => { /* no selector */ });
    return () => { cancelled = true; };
  }, [project, piece, artifact, rid]);
  return { project, rows };
}

// ------------------------------------------------------------------ notes ----

function CoverBanner({ rid, review, bundle, latest, newest, onReopen }: { rid: string; review: Review; bundle: ReviewBundle; latest: boolean; newest: { name: string; rid: string } | null; onReopen: () => void }) {
  const owner = !!useFrame()?.project;
  const approved = useApprovedAsFinal(bundle);
  if (!latest) {
    return (
      <div className="banner info" role="status" data-earlier>
        <span><strong>Earlier version ({versionLabel(review.id)}).</strong> Read only: no comments and no choice here.</span>
        {newest && <button className="btn small primary" onClick={() => navigate(`${location.pathname}?r=${encodeURIComponent(newest.rid)}`)}>Open {versionLabel(newest.name)} →</button>}
      </div>
    );
  }
  if (review.state === "submitted" || review.state === "processing") {
    if (bundle.freed) return null;
    return (
      <div className="banner info" role="status">
        <span className="spinner" aria-hidden />
        <span><strong>Sent to agent. It is working on the covers.</strong> Comments are locked.</span>
        <button className="btn small" onClick={onReopen}>Add more feedback</button>
      </div>
    );
  }
  if (review.state === "delivered" && bundle.next) {
    return (
      <div className="banner success" role="status">
        <span><strong>New version ready:</strong> {bundle.next.name}</span>
        <a className="btn small primary" href={`/media/${encodeURIComponent(rid)}/next`}>Open it →</a>
      </div>
    );
  }
  // BL-156: the same words as the dashboard
  if (owner && review.choice && !approved) return <div className="banner info" role="status" data-chosen-not-final><span><strong>{review.choice.variant.toUpperCase()} is {CHOSEN_NOT_FINAL}.</strong> Only what you approve is published.</span></div>;
  return null;
}

function LockedNote({ state, freed, canReopen, onReopen }: { state: Review["state"]; freed: boolean; canReopen: boolean; onReopen: () => void }) {
  return (
    <div className="locked">
      <LockIcon />
      <p>{freed ? FREED_LOCKED : state === "submitted" || state === "processing" ? "These covers were sent to the agent. Comments are locked until you add more feedback." : "Comments are locked for this review."}</p>
      {canReopen && <button className="btn" onClick={onReopen}>{state === "submitted" || state === "processing" ? "Add more feedback" : "Reopen review"}</button>}
    </div>
  );
}

function EarlierNote({ newest }: { newest: { name: string; rid: string } | null }) {
  return (
    <div className="locked" data-earlier-note>
      <LockIcon />
      <p>This is an earlier version. It is read only: open the newest version to comment or choose.</p>
      {newest && <button className="btn" onClick={() => navigate(`${location.pathname}?r=${encodeURIComponent(newest.rid)}`)}>Open {versionLabel(newest.name)}</button>}
    </div>
  );
}

function CoversEmpty({ editable, phone }: { editable: boolean; phone: boolean }) {
  return (
    <div className="empty">
      <h3>Review the covers side by side</h3>
      {editable ? (
        <ol>
          {phone ? <li>Tap a cover to open it full screen, then drag to outline a region or tap for a point.</li> : <li>Drag on a cover to outline a region, or click for a point, and say what should change.</li>}
          <li>Tap ☆ to choose the variant you want for this piece.</li>
          <li>Use “More like …” or “Ask for variants” to ask the agent for new ones.</li>
        </ol>
      ) : <p>This review is read only.</p>}
      <p>Every comment is saved the moment you send it, so the agent can start working while you keep reviewing.</p>
    </div>
  );
}
